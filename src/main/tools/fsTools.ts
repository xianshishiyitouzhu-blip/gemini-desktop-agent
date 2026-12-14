import { randomUUID } from 'node:crypto'
import { existsSync, type Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import type {
  ArtifactMetadata,
  ArtifactRecord,
  AttachmentPayload,
  RegisteredTool,
  ToolChangePreview,
  ToolExecutionContext,
  ToolResultPayload
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import { sharedFileMutex } from './asyncFileMutex'
import { describeSyntaxRegression } from './codeChecks'
import { decodeTextBuffer, describeEncoding, encodeText, type TextFileEncoding } from './textEncoding'
import type { SnapshotManager } from './snapshotManager'

const MAX_READ_LINES = 800
const MAX_READ_BYTES = 46_080

const MULTIMODAL_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf'
}

export function resolveToolPath(rawPath: string, workspaceRoot: string): string {
  const cleaned = rawPath.trim()
  if (isAbsolute(cleaned)) return resolve(cleaned)
  return resolve(workspaceRoot, cleaned)
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function detectDominantEol(text: string): '\r\n' | '\n' {
  let crlfCount = 0
  let lfOnlyCount = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      if (i > 0 && text[i - 1] === '\r') crlfCount++
      else lfOnlyCount++
    }
  }
  return crlfCount > lfOnlyCount && crlfCount > 0 ? '\r\n' : '\n'
}

function normalizeToLf(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function restoreEol(lfText: string, eol: '\r\n' | '\n'): string {
  if (eol === '\n') return lfText
  return lfText.replace(/\n/g, '\r\n')
}

interface EditSpanMatch {
  startChar: number
  endChar: number
  replacementText: string
  matchTier: 'exact' | 'trailing-ws' | 'elastic-indent'
}

function computeLineStartOffsets(lfText: string): { lines: string[]; offsets: number[] } {
  const lines = lfText.split('\n')
  const offsets: number[] = new Array(lines.length)
  let cursor = 0
  for (let i = 0; i < lines.length; i++) {
    offsets[i] = cursor
    cursor += lines[i].length + 1
  }
  return { lines, offsets }
}

function getLeadingWhitespace(line: string): string {
  const m = /^[ \t]*/.exec(line)
  return m ? m[0] : ''
}

function stripCommonIndent(lines: string[]): { stripped: string[]; minIndent: string } {
  let minIndent: string | null = null
  for (const line of lines) {
    if (line.trim().length === 0) continue
    const ws = getLeadingWhitespace(line)
    if (minIndent === null || ws.length < minIndent.length) {
      minIndent = ws
    }
  }
  const base = minIndent ?? ''
  const stripped = lines.map((line) => {
    if (line.trim().length === 0) return ''
    return line.startsWith(base) ? line.slice(base.length) : line.trimStart()
  })
  return { stripped, minIndent: base }
}

/**
 * Three-tier fault-tolerant block matcher on LF-normalized file text:
 * Tier 1: Exact substring match (finds all non-overlapping occurrences)
 * Tier 2: Line-by-line trailing-whitespace-insensitive match
 * Tier 3: Unique elastic indentation match (only when matching at exactly 1 location)
 */
function locateEditMatches(
  lfSource: string,
  lfTarget: string,
  lfReplacement: string
): EditSpanMatch[] {
  if (lfTarget.length === 0) return []

  // Tier 1: Exact substring matches
  const exactMatches: EditSpanMatch[] = []
  let searchPos = 0
  while (searchPos <= lfSource.length - lfTarget.length) {
    const idx = lfSource.indexOf(lfTarget, searchPos)
    if (idx < 0) break
    exactMatches.push({
      startChar: idx,
      endChar: idx + lfTarget.length,
      replacementText: lfReplacement,
      matchTier: 'exact'
    })
    searchPos = idx + lfTarget.length
  }
  if (exactMatches.length > 0) return exactMatches

  const { lines: srcLines, offsets: srcOffsets } = computeLineStartOffsets(lfSource)
  const targetLines = lfTarget.split('\n')
  if (targetLines.length === 0 || targetLines.length > srcLines.length) {
    return []
  }

  // Tier 2: Trailing-whitespace normalized line block match
  const trimmedTarget = targetLines.map((l) => l.trimEnd())
  const tier2Matches: EditSpanMatch[] = []
  for (let i = 0; i <= srcLines.length - targetLines.length; i++) {
    let ok = true
    for (let j = 0; j < targetLines.length; j++) {
      if (srcLines[i + j].trimEnd() !== trimmedTarget[j]) {
        ok = false
        break
      }
    }
    if (ok) {
      const startChar = srcOffsets[i]
      const endLineIdx = i + targetLines.length - 1
      const endChar = srcOffsets[endLineIdx] + srcLines[endLineIdx].length
      tier2Matches.push({
        startChar,
        endChar,
        replacementText: lfReplacement,
        matchTier: 'trailing-ws'
      })
      i = endLineIdx
    }
  }
  if (tier2Matches.length > 0) return tier2Matches

  // Tier 3: Elastic indentation match (accepted ONLY if unique across the whole file)
  const { stripped: targetSkeleton, minIndent: targetBaseIndent } = stripCommonIndent(
    targetLines.map((l) => l.trimEnd())
  )
  const nonBlankCount = targetSkeleton.filter((l) => l.length > 0).length
  if (nonBlankCount === 0) return []

  const tier3Candidates: Array<{ startLine: number; endLine: number; actualBaseIndent: string }> = []
  for (let i = 0; i <= srcLines.length - targetLines.length; i++) {
    const windowLines = srcLines.slice(i, i + targetLines.length).map((l) => l.trimEnd())
    const { stripped: windowSkeleton, minIndent: actualBaseIndent } = stripCommonIndent(windowLines)
    let ok = true
    for (let j = 0; j < targetSkeleton.length; j++) {
      if (windowSkeleton[j] !== targetSkeleton[j]) {
        ok = false
        break
      }
    }
    if (ok) {
      tier3Candidates.push({
        startLine: i,
        endLine: i + targetLines.length - 1,
        actualBaseIndent
      })
    }
  }

  if (tier3Candidates.length === 1) {
    const cand = tier3Candidates[0]
    const startChar = srcOffsets[cand.startLine]
    const endChar = srcOffsets[cand.endLine] + srcLines[cand.endLine].length

    const replLines = lfReplacement.split('\n')
    const adjustedRepl = replLines
      .map((line) => {
        if (line.trim().length === 0) return ''
        const relative =
          targetBaseIndent.length > 0 && line.startsWith(targetBaseIndent)
            ? line.slice(targetBaseIndent.length)
            : line
        return cand.actualBaseIndent + relative
      })
      .join('\n')

    return [
      {
        startChar,
        endChar,
        replacementText: adjustedRepl,
        matchTier: 'elastic-indent'
      }
    ]
  }

  return []
}

function buildClosestSnippetHint(lfSource: string, lfTarget: string): string {
  const srcLines = lfSource.split('\n')
  const targetLines = lfTarget
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
  if (srcLines.length === 0 || targetLines.length === 0) {
    return 'File is empty or target contains only whitespace.'
  }

  const targetSet = new Set(targetLines)
  const windowSize = Math.min(srcLines.length, Math.max(targetLines.length, 3))
  let bestScore = -1
  let bestStart = 0

  for (let i = 0; i <= srcLines.length - windowSize; i++) {
    let score = 0
    for (let j = 0; j < windowSize; j++) {
      const trimmed = srcLines[i + j].trim()
      if (trimmed.length > 0 && targetSet.has(trimmed)) {
        score += 2
      } else if (trimmed.length > 2 && targetLines[0] && trimmed.includes(targetLines[0].slice(0, 16))) {
        score += 1
      }
    }
    if (score > bestScore) {
      bestScore = score
      bestStart = i
    }
  }

  if (bestScore <= 0) {
    return 'No similar lines found in file. Call read_file around the target section first.'
  }

  const previewStart = Math.max(0, bestStart - 1)
  const previewEnd = Math.min(srcLines.length, bestStart + windowSize + 2)
  const snippet = srcLines
    .slice(previewStart, previewEnd)
    .map((l, idx) => `${previewStart + idx + 1}: ${l}`)
    .join('\n')
  return `Closest region in file (lines ${previewStart + 1}-${previewEnd}):\n${snippet}`
}

function maybeUpsertArtifact(opts: {
  store: SqliteStore
  onArtifactUpserted?: (artifact: ArtifactRecord) => void
  ctx: ToolExecutionContext
  absPath: string
  content: string
  metadata?: ArtifactMetadata
}): ArtifactRecord | undefined {
  const normArtifactDir = resolve(opts.ctx.artifactDir)
  const normPath = resolve(opts.absPath)
  const isInsideArtifactDir =
    process.platform === 'win32'
      ? normPath.toLowerCase().startsWith(normArtifactDir.toLowerCase())
      : normPath.startsWith(normArtifactDir)

  if (!opts.metadata && !isInsideArtifactDir) {
    return undefined
  }

  const headingMatch = /^#\s+(.+)$/m.exec(opts.content)
  const title = headingMatch?.[1]?.trim() || basename(normPath)
  const record = opts.store.upsertArtifact({
    id: `art_${randomUUID().slice(0, 12)}`,
    conversationId: opts.ctx.conversationId,
    filePath: normPath,
    title,
    summary: opts.metadata?.Summary ?? `Artifact file ${basename(normPath)}`,
    userFacing: opts.metadata?.UserFacing ?? true,
    requestFeedback: opts.metadata?.RequestFeedback ?? false,
    content: opts.content,
    updatedAt: new Date().toISOString()
  })
  opts.onArtifactUpserted?.(record)
  return record
}

interface PlannedTextChange {
  absPath: string
  existedBefore: boolean
  beforeText: string
  finalContent: string
  encoding: TextFileEncoding
}

type PlanOutcome<T> = { ok: true; value: T } | { ok: false; error: string }

interface WriteOutcome {
  payload: ToolResultPayload
  /** Set when the file was written */
  change?: PlannedTextChange
}

function encodingNote(encoding: TextFileEncoding): string {
  return encoding === 'utf8' ? '' : `, kept ${describeEncoding(encoding)} encoding`
}

function toChangePreview(change: PlannedTextChange): ToolChangePreview {
  return {
    filePath: change.absPath,
    unifiedDiff: createTwoFilesPatch(
      change.absPath,
      change.absPath,
      change.beforeText,
      change.finalContent,
      change.existedBefore ? 'before' : '/dev/null',
      'after',
      { context: 3 }
    )
  }
}

/** Works out what write_file would write, without writing (shared by execute and approval previews). */
async function planWriteFile(
  args: Record<string, unknown>,
  workspaceRoot: string
): Promise<PlanOutcome<PlannedTextChange & { action: 'Created' | 'Overwrote' | 'Appended to' }>> {
  const rawPath = String(args.Path ?? '')
  if (!rawPath) return { ok: false, error: 'Error: Path is required.' }
  const content = typeof args.Content === 'string' ? args.Content : String(args.Content ?? '')
  const overwrite = Boolean(args.Overwrite)
  const append = Boolean(args.Append)
  if (overwrite && append) {
    return { ok: false, error: 'Error: Overwrite and Append cannot both be true.' }
  }

  const absPath = resolveToolPath(rawPath, workspaceRoot)
  const exists = existsSync(absPath)
  if (exists && !overwrite && !append) {
    return {
      ok: false,
      error: `Error: File already exists at ${absPath}. Set Overwrite=true to replace it, Append=true to append, or use edit_file for surgical edits.`
    }
  }
  if (!exists) {
    return {
      ok: true,
      value: {
        absPath,
        existedBefore: false,
        beforeText: '',
        finalContent: content,
        encoding: 'utf8',
        action: 'Created'
      }
    }
  }

  const decoded = decodeTextBuffer(await readFile(absPath))
  if (append) {
    if (!decoded.encoding) {
      return {
        ok: false,
        error: `Error: ${absPath} is not UTF-8, UTF-16 or GBK text; refusing to append to it so the file is not corrupted.`
      }
    }
    return {
      ok: true,
      value: {
        absPath,
        existedBefore: true,
        beforeText: decoded.text,
        finalContent: decoded.text + content,
        encoding: decoded.encoding,
        action: 'Appended to'
      }
    }
  }
  return {
    ok: true,
    value: {
      absPath,
      existedBefore: true,
      beforeText: decoded.text,
      finalContent: content,
      encoding: decoded.encoding ?? 'utf8',
      action: 'Overwrote'
    }
  }
}

/** Works out what edit_file would write, without writing (shared by execute and approval previews). */
async function planEditFile(
  args: Record<string, unknown>,
  workspaceRoot: string
): Promise<
  PlanOutcome<PlannedTextChange & { editCount: number; replacementCount: number; tierSummary: string }>
> {
  const rawPath = String(args.Path ?? '')
  if (!rawPath) return { ok: false, error: 'Error: Path is required.' }
  const absPath = resolveToolPath(rawPath, workspaceRoot)

  const editPairs: Array<{ Target: string; Replacement: string }> = []
  if (Array.isArray(args.Edits) && args.Edits.length > 0) {
    for (const item of args.Edits) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        editPairs.push({
          Target: String(rec.Target ?? ''),
          Replacement: String(rec.Replacement ?? '')
        })
      }
    }
  } else if (args.Target !== undefined && args.Replacement !== undefined) {
    editPairs.push({
      Target: String(args.Target),
      Replacement: String(args.Replacement)
    })
  } else {
    return {
      ok: false,
      error: 'Error: Provide either Target & Replacement, or a non-empty Edits array.'
    }
  }

  if (!existsSync(absPath)) {
    return { ok: false, error: `Error: File does not exist: ${absPath}` }
  }

  const decoded = decodeTextBuffer(await readFile(absPath))
  if (!decoded.encoding) {
    return {
      ok: false,
      error: `Error: ${absPath} is not UTF-8, UTF-16 or GBK text; refusing to edit it so the file is not corrupted. Check its encoding first (for example with read_file) and edit it with a tool that understands that encoding.`
    }
  }
  const rawOriginal = decoded.text
  const dominantEol = detectDominantEol(rawOriginal)
  const lfSource = normalizeToLf(rawOriginal)

  const allMatchedSpans: EditSpanMatch[] = []
  const failures: string[] = []

  for (let idx = 0; idx < editPairs.length; idx++) {
    const pair = editPairs[idx]!
    const lfTarget = normalizeToLf(pair.Target)
    const lfRepl = normalizeToLf(pair.Replacement)

    if (lfTarget.length === 0) {
      failures.push(`Edit #${idx + 1}: Target string cannot be empty.`)
      continue
    }

    const matches = locateEditMatches(lfSource, lfTarget, lfRepl)
    if (matches.length === 0) {
      const hint = buildClosestSnippetHint(lfSource, lfTarget)
      failures.push(`Edit #${idx + 1}: Target not found in ${absPath}.\n${hint}`)
      continue
    }
    allMatchedSpans.push(...matches)
  }

  if (failures.length > 0) {
    return {
      ok: false,
      error: `No edits were applied (${failures.length} failing edit(s)):\n\n${failures.join('\n\n')}`
    }
  }

  // Sort spans ascending and verify strict non-overlap
  allMatchedSpans.sort((a, b) => a.startChar - b.startChar)
  for (let i = 1; i < allMatchedSpans.length; i++) {
    const prev = allMatchedSpans[i - 1]!
    const curr = allMatchedSpans[i]!
    if (curr.startChar < prev.endChar) {
      return {
        ok: false,
        error:
          'Error: Overlapping edit spans detected in Edits array. Combine neighboring or overlapping edits into a single Target/Replacement block.'
      }
    }
  }

  // Apply spans from back to front on LF source
  let nextLf = lfSource
  for (let i = allMatchedSpans.length - 1; i >= 0; i--) {
    const span = allMatchedSpans[i]!
    nextLf = nextLf.slice(0, span.startChar) + span.replacementText + nextLf.slice(span.endChar)
  }

  return {
    ok: true,
    value: {
      absPath,
      existedBefore: true,
      beforeText: rawOriginal,
      finalContent: restoreEol(nextLf, dominantEol),
      encoding: decoded.encoding,
      editCount: editPairs.length,
      replacementCount: allMatchedSpans.length,
      tierSummary: Array.from(new Set(allMatchedSpans.map((s) => s.matchTier))).join(', ')
    }
  }
}

export function createFileSystemTools(deps: {
  store: SqliteStore
  snapshotManager: SnapshotManager
  onArtifactUpserted?: (artifact: ArtifactRecord) => void
}): RegisteredTool[] {
  /**
   * Tells the model at once when a write left the file with syntax errors it did not have before.
   * Runs after the file lock is released; the write itself is kept either way.
   */
  const withSyntaxNote = async (outcome: WriteOutcome): Promise<ToolResultPayload> => {
    const { payload, change } = outcome
    if (!change || !payload.ok || !deps.store.getAutoCheckSettings().enabled) return payload
    const note = await describeSyntaxRegression(
      change.absPath,
      change.existedBefore ? change.beforeText : null,
      change.finalContent
    ).catch(() => null)
    return note ? { ...payload, outputText: `${payload.outputText}\n\n${note}` } : payload
  }

  const readFileTool: RegisteredTool = {
    name: 'read_file',
    source: 'builtin',
    tier: 'core',
    description:
      'Read the contents of a text, image, or PDF file. Returns at most 800 lines or 46080 bytes with 1-based line numbers; images/PDFs are automatically attached for multimodal visual inspection.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Path: { type: 'string', description: 'Absolute or workspace-relative path of the file to read.' },
        StartLine: { type: 'integer', description: '1-based start line (inclusive).' },
        EndLine: { type: 'integer', description: '1-based end line (inclusive).' },
        ByteOffset: { type: 'integer', description: 'Byte offset into the selected range for continuation.' }
      },
      required: ['Path']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const rawPath = String(args.Path ?? '')
      if (!rawPath) {
        return { ok: false, outputText: 'Error: Path parameter is required.' }
      }
      const absPath = resolveToolPath(rawPath, ctx.workspaceRoot)
      if (!existsSync(absPath)) {
        return { ok: false, outputText: `Error: File does not exist: ${absPath}` }
      }

      const fileStat = await stat(absPath)
      if (fileStat.isDirectory()) {
        return {
          ok: false,
          outputText: `Error: Path is a directory, not a file: ${absPath}. Call list_dir({"DirectoryPath": "${absPath.replace(/\\/g, '/')}"}) to inspect its contents.`
        }
      }

      const ext = extname(absPath).toLowerCase()
      const multimodalMime = MULTIMODAL_MIME_MAP[ext]
      if (multimodalMime) {
        const attachment: AttachmentPayload = {
          filePath: absPath,
          mimeType: multimodalMime,
          displayName: basename(absPath)
        }
        return {
          ok: true,
          outputText: `Attached multimodal file "${basename(absPath)}" (${multimodalMime}, ${fileStat.size} bytes) for native visual/document analysis.`,
          attachments: [attachment]
        }
      }

      const rawBuf = await readFile(absPath)
      const hasUtf16Bom = rawBuf.length >= 2 && rawBuf[0] === 0xff && rawBuf[1] === 0xfe
      if (!hasUtf16Bom && isLikelyBinary(rawBuf)) {
        const hexPreview = rawBuf.subarray(0, 32).toString('hex')
        return {
          ok: false,
          outputText: `Binary file detected (${fileStat.size} bytes, head hex: ${hexPreview}). Cannot read as UTF-8 text.`
        }
      }

      const decoded = decodeTextBuffer(rawBuf)
      const text = normalizeToLf(decoded.text)
      const allLines = text.split('\n')
      const totalLines = allLines.length
      // Tell the model when a file is not plain UTF-8; edits keep the file's own encoding
      const encodingTag = !decoded.encoding
        ? ' [encoding: unknown, shown as UTF-8 with replacement characters; edit_file will refuse to modify it]'
        : decoded.encoding === 'utf8'
          ? ''
          : ` [encoding: ${describeEncoding(decoded.encoding)}]`

      const reqStart = typeof args.StartLine === 'number' ? Math.max(1, Math.floor(args.StartLine)) : 1
      const reqEnd =
        typeof args.EndLine === 'number'
          ? Math.min(totalLines, Math.floor(args.EndLine))
          : Math.min(totalLines, reqStart + MAX_READ_LINES - 1)

      if (reqStart > totalLines) {
        return {
          ok: true,
          outputText: `Showing lines 0-0 of ${totalLines} (StartLine ${reqStart} exceeds total lines ${totalLines}).`
        }
      }

      const cappedEnd = Math.min(reqEnd, reqStart + MAX_READ_LINES - 1, totalLines)
      const slicedLines = allLines.slice(reqStart - 1, cappedEnd)

      const byteOffset =
        typeof args.ByteOffset === 'number' && args.ByteOffset > 0 ? Math.floor(args.ByteOffset) : 0

      if (byteOffset > 0) {
        const joinedRaw = slicedLines
          .map((line, idx) => `${reqStart + idx}: ${line}`)
          .join('\n')
        const fullBuf = Buffer.from(joinedRaw, 'utf8')
        if (byteOffset >= fullBuf.byteLength) {
          return {
            ok: true,
            outputText: `ByteOffset ${byteOffset} reaches end of selected range (${fullBuf.byteLength} bytes).`
          }
        }
        const chunkBuf = fullBuf.subarray(byteOffset, byteOffset + MAX_READ_BYTES)
        const nextOffset = byteOffset + chunkBuf.byteLength
        const moreNote =
          nextOffset < fullBuf.byteLength
            ? ` (truncated at ${MAX_READ_BYTES} bytes; continue with ByteOffset=${nextOffset})`
            : ''
        return {
          ok: true,
          outputText: `Showing lines ${reqStart}-${cappedEnd} of ${totalLines}${encodingTag} [ByteOffset ${byteOffset}..${nextOffset}]${moreNote}\n${chunkBuf.toString('utf8')}`
        }
      }

      const outLines: string[] = []
      let usedBytes = 0
      let actualEndLine = reqStart - 1
      let truncatedByBytes = false

      for (let i = 0; i < slicedLines.length; i++) {
        const formatted = `${reqStart + i}: ${slicedLines[i]}`
        const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1
        if (usedBytes + lineBytes > MAX_READ_BYTES && outLines.length > 0) {
          truncatedByBytes = true
          break
        }
        if (usedBytes + lineBytes > MAX_READ_BYTES && outLines.length === 0) {
          // Single giant minified line
          const partial = Buffer.from(formatted, 'utf8').subarray(0, MAX_READ_BYTES).toString('utf8')
          outLines.push(partial)
          actualEndLine = reqStart + i
          return {
            ok: true,
            outputText: `Showing lines ${reqStart}-${actualEndLine} of ${totalLines}${encodingTag} (single long line truncated at ${MAX_READ_BYTES} bytes; continue with StartLine=${reqStart}, EndLine=${cappedEnd}, ByteOffset=${MAX_READ_BYTES})\n${outLines.join('\n')}`
          }
        }
        outLines.push(formatted)
        usedBytes += lineBytes
        actualEndLine = reqStart + i
      }

      const headerSuffix = truncatedByBytes
        ? ` (truncated by 46080-byte limit; continue with StartLine=${actualEndLine + 1})`
        : actualEndLine < totalLines && args.EndLine === undefined
          ? ` (continue with StartLine=${actualEndLine + 1})`
          : ''

      return {
        ok: true,
        outputText: `Showing lines ${reqStart}-${actualEndLine} of ${totalLines}${encodingTag}${headerSuffix}\n${outLines.join('\n')}`
      }
    }
  }

  const writeFileTool: RegisteredTool = {
    name: 'write_file',
    source: 'builtin',
    tier: 'core',
    description:
      'Create a new file, overwrite an existing file (Overwrite=true), or append (Append=true) with automatic CAS snapshot backup and atomic NTFS write. Existing files keep their encoding (UTF-8, UTF-8 BOM, UTF-16, GBK).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Path: { type: 'string', description: 'Absolute or workspace-relative path of the file.' },
        Content: { type: 'string', description: 'Full text content to write or append.' },
        Overwrite: { type: 'boolean', description: 'Replace existing file if true.' },
        Append: { type: 'boolean', description: 'Append to end of file if true.' },
        ArtifactMetadata: {
          type: 'object',
          description: 'Optional metadata when writing an artifact markdown document.',
          properties: {
            Summary: { type: 'string' },
            UserFacing: { type: 'boolean' },
            RequestFeedback: { type: 'boolean' }
          },
          required: ['Summary', 'UserFacing', 'RequestFeedback']
        }
      },
      required: ['Path', 'Content']
    },
    previewChange: async (args, ctx) => {
      const planned = await planWriteFile(args, ctx.workspaceRoot)
      return planned.ok ? toChangePreview(planned.value) : null
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const rawPath = String(args.Path ?? '')
      if (!rawPath) {
        return { ok: false, outputText: 'Error: Path is required.' }
      }
      const absPath = resolveToolPath(rawPath, ctx.workspaceRoot)

      const outcome = await sharedFileMutex.withLock(absPath, async (): Promise<WriteOutcome> => {
        const planned = await planWriteFile(args, ctx.workspaceRoot)
        if (!planned.ok) return { payload: { ok: false, outputText: planned.error } }
        const change = planned.value

        const snapshot = await deps.snapshotManager.recordAndWriteTextFile({
          conversationId: ctx.conversationId,
          turnIndex: ctx.turnIndex,
          toolCallId: ctx.callId,
          filePath: change.absPath,
          nextContent: change.finalContent,
          encoding: change.encoding
        })

        const metadata =
          args.ArtifactMetadata && typeof args.ArtifactMetadata === 'object'
            ? (args.ArtifactMetadata as ArtifactMetadata)
            : undefined

        const artifact = maybeUpsertArtifact({
          store: deps.store,
          onArtifactUpserted: deps.onArtifactUpserted,
          ctx,
          absPath: change.absPath,
          content: change.finalContent,
          metadata
        })

        return {
          change,
          payload: {
            ok: true,
            outputText: `${change.action} ${change.absPath} (${encodeText(change.finalContent, change.encoding).byteLength} bytes${encodingNote(change.encoding)}, snapshot ${snapshot.id}).`,
            uiMeta: {
              diffPatch: {
                filePath: change.absPath,
                unifiedDiff: snapshot.unifiedDiff,
                snapshotId: snapshot.id
              },
              artifact
            }
          }
        }
      })
      return withSyntaxNote(outcome)
    }
  }

  const editFileTool: RegisteredTool = {
    name: 'edit_file',
    source: 'builtin',
    tier: 'core',
    description:
      'Surgically edit an existing file using Target/Replacement or multiple non-overlapping Edits. Preserves CRLF/LF line endings and the file encoding (UTF-8, UTF-8 BOM, UTF-16, GBK) and applies all-or-nothing atomic snapshots.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Path: { type: 'string', description: 'Absolute or workspace-relative path of the file to modify.' },
        Target: { type: 'string', description: 'Exact block of existing text to replace (use $slot:xxx for multi-line).' },
        Replacement: { type: 'string', description: 'Replacement text for Target.' },
        Edits: {
          type: 'array',
          description: 'Multiple non-overlapping {Target, Replacement} pairs applied atomically.',
          items: {
            type: 'object',
            properties: {
              Target: { type: 'string' },
              Replacement: { type: 'string' }
            },
            required: ['Target', 'Replacement']
          }
        },
        ArtifactMetadata: {
          type: 'object',
          properties: {
            Summary: { type: 'string' },
            UserFacing: { type: 'boolean' },
            RequestFeedback: { type: 'boolean' }
          },
          required: ['Summary', 'UserFacing', 'RequestFeedback']
        }
      },
      required: ['Path']
    },
    previewChange: async (args, ctx) => {
      const planned = await planEditFile(args, ctx.workspaceRoot)
      return planned.ok ? toChangePreview(planned.value) : null
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const rawPath = String(args.Path ?? '')
      if (!rawPath) {
        return { ok: false, outputText: 'Error: Path is required.' }
      }
      const absPath = resolveToolPath(rawPath, ctx.workspaceRoot)

      const outcome = await sharedFileMutex.withLock(absPath, async (): Promise<WriteOutcome> => {
        const planned = await planEditFile(args, ctx.workspaceRoot)
        if (!planned.ok) return { payload: { ok: false, outputText: planned.error } }
        const change = planned.value

        const snapshot = await deps.snapshotManager.recordAndWriteTextFile({
          conversationId: ctx.conversationId,
          turnIndex: ctx.turnIndex,
          toolCallId: ctx.callId,
          filePath: change.absPath,
          nextContent: change.finalContent,
          encoding: change.encoding
        })

        const metadata =
          args.ArtifactMetadata && typeof args.ArtifactMetadata === 'object'
            ? (args.ArtifactMetadata as ArtifactMetadata)
            : undefined

        const artifact = maybeUpsertArtifact({
          store: deps.store,
          onArtifactUpserted: deps.onArtifactUpserted,
          ctx,
          absPath: change.absPath,
          content: change.finalContent,
          metadata
        })

        return {
          change,
          payload: {
            ok: true,
            outputText: `Applied ${change.editCount} edit(s) (${change.replacementCount} replacement(s), match mode: ${change.tierSummary}) in ${change.absPath}${encodingNote(change.encoding)} (snapshot ${snapshot.id}).`,
            uiMeta: {
              diffPatch: {
                filePath: change.absPath,
                unifiedDiff: snapshot.unifiedDiff,
                snapshotId: snapshot.id
              },
              artifact
            }
          }
        }
      })
      return withSyntaxNote(outcome)
    }
  }

  const listDirTool: RegisteredTool = {
    name: 'list_dir',
    source: 'builtin',
    tier: 'core',
    description:
      'List the direct children of a directory (distinguishing subdirectories with item counts vs files with exact byte sizes) for fast project structure exploration.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        DirectoryPath: {
          type: 'string',
          description: 'Absolute or workspace-relative path of the directory to list.'
        }
      },
      required: ['DirectoryPath']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const rawDir = String(
        args.DirectoryPath ?? (args as Record<string, unknown>).Path ?? ctx.workspaceRoot
      ).trim()
      if (!rawDir) {
        return { ok: false, outputText: 'Error: DirectoryPath parameter is required.' }
      }

      const absDir = resolveToolPath(rawDir, ctx.workspaceRoot)
      if (!existsSync(absDir)) {
        return { ok: false, outputText: `Error: Directory does not exist: ${absDir}` }
      }

      let dirStat: Awaited<ReturnType<typeof stat>>
      try {
        dirStat = await stat(absDir)
      } catch (err) {
        return {
          ok: false,
          outputText: `Error inspecting "${absDir}": ${(err as Error).message}`
        }
      }

      if (!dirStat.isDirectory()) {
        return {
          ok: false,
          outputText: `Error: Path is a file (${dirStat.size} bytes), not a directory: ${absDir}. Use read_file instead.`
        }
      }

      let entries: Dirent[]
      try {
        entries = await readdir(absDir, { withFileTypes: true })
      } catch (err) {
        return {
          ok: false,
          outputText: `Error reading directory "${absDir}": ${(err as Error).message}`
        }
      }

      if (entries.length === 0) {
        return {
          ok: true,
          outputText: `Directory ${absDir} is empty (0 entries).`
        }
      }

      const dirs: Array<{ name: string; childCount: number | null }> = []
      const files: Array<{ name: string; sizeBytes: number | null }> = []
      const MAX_LIST_ENTRIES = 350

      // Sort directories first, then files alphabetically (case-insensitive)
      const sorted = [...entries].sort((a, b) => {
        const aDir = a.isDirectory() ? 0 : 1
        const bDir = b.isDirectory() ? 0 : 1
        if (aDir !== bDir) return aDir - bDir
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      })

      const sliced = sorted.slice(0, MAX_LIST_ENTRIES)

      await Promise.all(
        sliced.map(async (ent) => {
          const fullChildPath = join(absDir, ent.name)
          if (ent.isDirectory()) {
            let childCount: number | null = null
            try {
              const sub = await readdir(fullChildPath)
              childCount = sub.length
            } catch {
              childCount = null
            }
            dirs.push({ name: ent.name, childCount })
          } else {
            let sizeBytes: number | null = null
            try {
              const st = await stat(fullChildPath)
              sizeBytes = st.size
            } catch {
              sizeBytes = null
            }
            files.push({ name: ent.name, sizeBytes })
          }
        })
      )

      dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      files.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))

      const lines: string[] = []
      for (const d of dirs) {
        const countLabel =
          d.childCount !== null ? `${d.childCount} item${d.childCount === 1 ? '' : 's'}` : 'unreadable'
        lines.push(`[DIR]  ${d.name}/ (${countLabel})`)
      }
      for (const f of files) {
        const sizeLabel = f.sizeBytes !== null ? `${f.sizeBytes} bytes` : 'unknown size'
        lines.push(`[FILE] ${f.name} (${sizeLabel})`)
      }

      const omitted = entries.length - sliced.length
      const footer =
        omitted > 0
          ? `\n...(omitted ${omitted} additional entries; use find_by_name with Pattern to filter)`
          : ''

      return {
        ok: true,
        outputText: `Contents of ${absDir} (${entries.length} total: ${entries.filter((e) => e.isDirectory()).length} dir(s), ${entries.filter((e) => !e.isDirectory()).length} file(s)):\n${lines.join('\n')}${footer}`
      }
    }
  }

  return [listDirTool, readFileTool, writeFileTool, editFileTool]
}
