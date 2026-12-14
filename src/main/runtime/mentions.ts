import { open, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ChatMessageRecord, MentionCandidate, MessageMention } from '@shared/index'
import { isPathInside } from './executionPolicy'

/** Folders the @ menu does not look into */
const SKIPPED_DIRS = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target'
])
const MAX_WALK_ENTRIES = 20_000
const MAX_CANDIDATES = 30
const WALK_CACHE_MS = 15_000

interface WalkEntry {
  kind: 'file' | 'folder'
  /** Relative path with / */
  path: string
  lower: string
  depth: number
}

const walkCache = new Map<string, { at: number; entries: WalkEntry[] }>()

async function walkFolder(root: string): Promise<WalkEntry[]> {
  const cached = walkCache.get(root)
  if (cached && Date.now() - cached.at < WALK_CACHE_MS) return cached.entries
  const entries: WalkEntry[] = []
  // Breadth first: shallow paths are found before the walk runs out
  let level: string[] = [root]
  let depth = 0
  while (level.length > 0 && entries.length < MAX_WALK_ENTRIES && depth < 12) {
    const next: string[] = []
    for (const dir of level) {
      let names: import('node:fs').Dirent[]
      try {
        names = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const ent of names) {
        if (entries.length >= MAX_WALK_ENTRIES) break
        const isDir = ent.isDirectory()
        if (isDir && SKIPPED_DIRS.has(ent.name)) continue
        if (!isDir && !ent.isFile()) continue
        const abs = join(dir, ent.name)
        const rel = relative(root, abs).split(sep).join('/')
        entries.push({ kind: isDir ? 'folder' : 'file', path: rel, lower: rel.toLowerCase(), depth })
        if (isDir) next.push(abs)
      }
    }
    level = next
    depth++
  }
  walkCache.set(root, { at: Date.now(), entries })
  return entries
}

/** Files and folders of a folder whose path contains the query: name matches first, then shallow ones */
export async function listMentionCandidates(workspacePath: string, query: string): Promise<MentionCandidate[]> {
  const root = resolve(workspacePath)
  try {
    if (!(await stat(root)).isDirectory()) return []
  } catch {
    return []
  }
  const entries = await walkFolder(root)
  const q = query.trim().toLowerCase().replace(/\\/g, '/')
  const scored: Array<{ entry: WalkEntry; score: number }> = []
  for (const entry of entries) {
    if (!q) {
      if (entry.depth === 0) scored.push({ entry, score: 0 })
      continue
    }
    const at = entry.lower.indexOf(q)
    if (at < 0) continue
    const name = entry.lower.slice(entry.lower.lastIndexOf('/') + 1)
    const score = name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2
    scored.push({ entry, score })
  }
  scored.sort(
    (a, b) =>
      a.score - b.score ||
      a.entry.depth - b.entry.depth ||
      (a.entry.kind === b.entry.kind ? 0 : a.entry.kind === 'folder' ? -1 : 1) ||
      a.entry.path.length - b.entry.path.length ||
      a.entry.path.localeCompare(b.entry.path)
  )
  return scored.slice(0, MAX_CANDIDATES).map(({ entry }) => ({ kind: entry.kind, path: entry.path }))
}

/** One line of text around the first match of the query */
export function searchSnippet(content: string, query: string, before = 36, after = 90): string {
  const flat = content.replace(/\s+/g, ' ').trim()
  const at = flat.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return flat.slice(0, before + after)
  const start = Math.max(0, at - before)
  const end = Math.min(flat.length, at + query.length + after)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

const FILE_TEXT_LIMIT = 8_000
const CONVERSATION_TEXT_LIMIT = 6_000
const FOLDER_LISTING_LIMIT = 80
const NOTICE_LIMIT = 24_000

async function readTextStart(path: string, limit: number): Promise<{ text: string; clipped: boolean } | null> {
  const handle = await open(path, 'r')
  try {
    const size = (await handle.stat()).size
    const buf = Buffer.alloc(Math.min(size, limit * 3))
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    const bytes = buf.subarray(0, bytesRead)
    if (bytes.includes(0)) return null
    const text = bytes.toString('utf8')
    const clipped = size > bytesRead || text.length > limit
    return { text: text.slice(0, limit), clipped }
  } finally {
    await handle.close()
  }
}

export interface MentionContext {
  /** The conversation's own folder (for a branch conversation: the branch's folder) */
  workspacePath: string
  conversationTitle: (conversationId: string) => string | null
  listMessages: (conversationId: string) => ChatMessageRecord[]
}

/**
 * What the agent is told about the things the user named with @: a file's text, a folder's
 * listing, the end of an earlier conversation. Paths outside the conversation's folder are refused.
 */
export async function describeMentions(ctx: MentionContext, mentions: MessageMention[]): Promise<string | null> {
  const root = resolve(ctx.workspacePath)
  const realRoot = await realpath(root).catch(() => root)
  const parts: string[] = []
  const seen = new Set<string>()
  for (const mention of mentions.slice(0, 12)) {
    if (mention.kind === 'conversation') {
      if (seen.has(`c:${mention.conversationId}`)) continue
      seen.add(`c:${mention.conversationId}`)
      const title = ctx.conversationTitle(mention.conversationId)
      if (title === null) continue
      const lines: string[] = []
      let size = 0
      const messages = ctx
        .listMessages(mention.conversationId)
        .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
      for (let i = messages.length - 1; i >= 0 && size < CONVERSATION_TEXT_LIMIT; i--) {
        const m = messages[i]!
        const line = `${m.role === 'user' ? 'User' : 'Agent'}: ${m.content.trim()}`
        lines.unshift(line.length > CONVERSATION_TEXT_LIMIT - size ? `${line.slice(0, CONVERSATION_TEXT_LIMIT - size)}…` : line)
        size += line.length
      }
      parts.push(
        `- Earlier conversation "${title || 'untitled'}"${lines.length < messages.length ? ' (its last messages)' : ''}:\n${
          lines.join('\n\n') || '(no messages)'
        }`
      )
      continue
    }
    const rel = mention.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!rel || isAbsolute(mention.path)) continue
    const abs = resolve(root, rel)
    if (!isPathInside(abs, root) || seen.has(abs)) continue
    seen.add(abs)
    try {
      // Not through a link that leads out of the folder
      if (!isPathInside(await realpath(abs), realRoot)) continue
      const info = await stat(abs)
      if (info.isDirectory()) {
        const names = (await readdir(abs, { withFileTypes: true }))
          .filter((e) => !SKIPPED_DIRS.has(e.name))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort((a, b) => a.localeCompare(b))
        const shown = names.slice(0, FOLDER_LISTING_LIMIT)
        parts.push(
          `- Folder \`${rel}\` (${abs}), ${names.length} entries: ${shown.join(', ') || '(empty)'}${
            names.length > shown.length ? ', …' : ''
          }`
        )
      } else if (info.isFile()) {
        const content = await readTextStart(abs, FILE_TEXT_LIMIT)
        if (!content) {
          parts.push(`- File \`${rel}\` (${abs}): binary, ${info.size} bytes; not shown.`)
        } else {
          parts.push(
            `- File \`${rel}\` (${abs})${content.clipped ? ', its beginning (read the file for the rest)' : ''}:\n\`\`\`\n${content.text}\n\`\`\``
          )
        }
      }
    } catch {
      parts.push(`- \`${rel}\`: not found in ${root}.`)
    }
  }
  if (parts.length === 0) return null
  let text = `[Mentioned] With this message the user points you at these (named with @ in the message):\n${parts.join('\n')}`
  if (text.length > NOTICE_LIMIT) text = `${text.slice(0, NOTICE_LIMIT)}\n… (cut here; read the files for the rest)`
  return text
}
