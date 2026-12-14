import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, type Dirent } from 'node:fs'
import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WorkspaceIsolationMode } from '@shared/index'
import { findProgramOnPath } from '../tools/shellProcess'
import { atomicWriteBuffer } from '../tools/snapshotManager'

const SKIP_COPY_NAMES = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  '.gda-worktrees',
  '.gda-baseline.json'
])

const BASELINE_MANIFEST_FILE = '.gda-baseline.json'

/**
 * `git diff` arguments for the list of changed files (see parseGitNameStatus): paths written as they
 * are (-z), and a rename listed as the old path deleted plus the new one added (--no-renames), so
 * merging it back also removes the old file. A merge into a workspace with uncommitted work then
 * applies the renames it finds as such (see findCaseRenames and renamesInBranch).
 */
const NAME_STATUS_ARGS = ['--name-status', '-z', '--no-renames']

export interface WorktreeChangedFile {
  status: 'added' | 'modified' | 'deleted'
  relativePath: string
}

export interface WorktreeMergeResult {
  ok: boolean
  strategy: 'git-merge' | 'git-file-sync' | 'dir-sync' | 'noop'
  dryRun: boolean
  changedFiles: WorktreeChangedFile[]
  conflicts: string[]
  diffSummary: string
  message: string
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * A folder that never holds hooks (inside the app's data). The app's own git commands run no hooks
 * and no fsmonitor, and use no bare repository that git would only find by looking (a folder with
 * HEAD, objects and refs straight in it, which a command can make of the workspace itself): the
 * repository's settings may come from the agent's commands, and these run outside the command sandbox.
 */
let noHooksPath = join(tmpdir(), 'gda-no-git-hooks')
let gitProgram: string | null | undefined

/** Runs git and keeps its output as bytes: file contents must arrive exactly as stored. `input` goes to its stdin. */
function runGitRaw(
  cwd: string,
  args: string[],
  input?: Buffer
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  // The full path: by name, Node would start a git.exe from the project folder first
  if (gitProgram === undefined) gitProgram = findProgramOnPath('git')
  const program = gitProgram
  if (!program) return Promise.resolve({ code: -1, stdout: Buffer.alloc(0), stderr: 'git was not found on PATH' })
  // git takes safe.bareRepository only from here or the user's own settings, never from a repository
  const guards = ['-c', `core.hooksPath=${noHooksPath}`, '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit']
  return new Promise((res) => {
    const child = spawn(program, [...guards, ...args], {
      cwd,
      windowsHide: true
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (d: Buffer) => {
      stdout.push(d)
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr.push(d)
    })
    child.on('error', (err) => {
      res({ code: -1, stdout: Buffer.alloc(0), stderr: err.message })
    })
    child.on('close', (code) => {
      res({ code: code ?? -1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8').trim() })
    })
    // git may be done before it has read all of it
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

/** Runs git for its text output (file lists, messages), trimmed. */
async function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await runGitRaw(cwd, args)
  return { code: result.code, stdout: result.stdout.toString('utf8').trim(), stderr: result.stderr }
}

/** Runs one git command over many paths, a batch at a time: a command line has a length limit on Windows. */
async function runGitOnPaths(cwd: string, args: string[], paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; ) {
    const batch: string[] = []
    let length = 0
    while (i < paths.length && (batch.length === 0 || length + paths[i]!.length < 16_000)) {
      length += paths[i]!.length + 3
      batch.push(paths[i++]!)
    }
    await runGit(cwd, [...args, '--', ...batch])
  }
}

const CRLF = Buffer.from('\r\n')

// A binary file's LF/CRLF bytes are data, never checkout formatting. Check the
// whole blob: a NUL may occur beyond the prefix considered by git merge-file.
function binaryContent(bytes: Buffer): boolean {
  return bytes.includes(0) || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)
}

/**
 * Whether the main workspace still has a file as git stored it (`stored`): the same bytes, or the
 * same with the CRLF line endings a Windows checkout gives them. Any other difference, even one
 * space or blank line, is the user's edit, and a merge must not drop it.
 */
function unchangedSince(stored: Buffer, current: Buffer): boolean {
  return current.equals(stored) || current.equals(withLineEndingsOf(stored, current))
}

/**
 * `ancestor` with Windows line endings when `ours` has them and it has none. Git keeps LF in the
 * repository but checks text files out with CRLF on Windows (core.autocrlf): merged against the
 * stored version as it is, every line would count as changed on both sides.
 */
function withLineEndingsOf(ancestor: Buffer, ours: Buffer): Buffer {
  if (!ours.includes(CRLF) || ancestor.includes(0x0d)) return ancestor
  if (binaryContent(ancestor) || binaryContent(ours)) return ancestor
  const parts: Buffer[] = []
  let start = 0
  for (let i = ancestor.indexOf(0x0a); i !== -1; i = ancestor.indexOf(0x0a, i + 1)) {
    parts.push(ancestor.subarray(start, i), CRLF)
    start = i + 1
  }
  parts.push(ancestor.subarray(start))
  return Buffer.concat(parts)
}

/** A file's old and new path (for a rename that changes nothing but letter case: docs.txt -> Docs.txt). */
interface Rename {
  from: string
  to: string
}

/** Names as a file system that ignores letter case compares them (close enough to find candidates). */
function foldCase(path: string): string {
  return path.toLowerCase()
}

/** Whether two spellings of a path name one file: where case is ignored (Windows, macOS), docs.txt and Docs.txt do. */
async function sameFileOnDisk(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([stat(a, { bigint: true }), stat(b, { bigint: true })])
    if (sa.ino !== 0n || sb.ino !== 0n) return sa.dev === sb.dev && sa.ino === sb.ino
    // No file ids (some network drives): the real path, spelled as on disk, decides
    const [ra, rb] = await Promise.all([realpath(a), realpath(b)])
    return ra === rb
  } catch {
    return false
  }
}

/**
 * The renames among `files` (each listed as the old path deleted plus the new one added) that only
 * change letter case, where the main workspace's file system takes both spellings for one file.
 * Applied as a deletion and an addition, the deletion would remove the file the addition just wrote.
 */
async function findCaseRenames(baseAbs: string, files: WorktreeChangedFile[]): Promise<Rename[]> {
  const deleted = new Map<string, string>()
  for (const file of files) {
    if (file.status === 'deleted') deleted.set(foldCase(file.relativePath), file.relativePath)
  }
  const renames: Rename[] = []
  for (const file of files) {
    if (file.status !== 'added') continue
    const key = foldCase(file.relativePath)
    const from = deleted.get(key)
    if (!from || from === file.relativePath) continue
    if (!(await sameFileOnDisk(join(baseAbs, from), join(baseAbs, file.relativePath)))) continue
    deleted.delete(key)
    renames.push({ from, to: file.relativePath })
  }
  return renames
}

/**
 * The renames git finds in `range` (-M, as `git merge` would, so also a file renamed and edited):
 * those of `files` (listed as the old path deleted plus the new one added) that are one file moved.
 */
async function renamesInBranch(cwd: string, range: string, files: WorktreeChangedFile[]): Promise<Rename[]> {
  const diff = await runGitRaw(cwd, ['diff', '--name-status', '-z', '-M', range])
  if (diff.code !== 0) return []
  const deleted = new Set(files.filter((file) => file.status === 'deleted').map((file) => file.relativePath))
  const added = new Set(files.filter((file) => file.status === 'added').map((file) => file.relativePath))
  const fields = diff.stdout.toString('utf8').split('\0')
  const renames: Rename[] = []
  for (let i = 0; i < fields.length; ) {
    const code = (fields[i++] ?? '').trim().toUpperCase()
    if (!code) continue
    if (!code.startsWith('R') && !code.startsWith('C')) {
      i += 1
      continue
    }
    const from = (fields[i++] ?? '').replace(/\\/g, '/')
    const to = (fields[i++] ?? '').replace(/\\/g, '/')
    if (code.startsWith('R') && deleted.has(from) && added.has(to)) renames.push({ from, to })
  }
  return renames
}

const EMPTY_HASH = sha256Buffer(Buffer.alloc(0))

/**
 * Without git: the files a worker moved without changing them. A file it removed turns up, with the
 * same content, under a new path. Where several removed files have that content, the one whose name
 * differs only in letter case; empty files are not matched at all.
 */
function exactRenames(baseline: Map<string, string>, worker: Map<string, string>): Rename[] {
  const removed = new Map<string, string[]>()
  for (const [rel, hash] of baseline) {
    if (!worker.has(rel) && hash !== EMPTY_HASH) removed.set(hash, [...(removed.get(hash) ?? []), rel])
  }
  const taken = new Set<string>()
  const renames: Rename[] = []
  for (const [rel, hash] of worker) {
    if (baseline.has(rel)) continue
    const sources = (removed.get(hash) ?? []).filter((path) => !taken.has(path))
    const from = sources.length === 1 ? sources[0] : sources.find((path) => foldCase(path) === foldCase(rel))
    if (!from) continue
    taken.add(from)
    renames.push({ from, to: rel })
  }
  return renames
}

/**
 * A text file's lines in short, to tell how alike two files are (see similarity): how many
 * different lines it has, and the smallest SKETCH_SIZE of their hashes, in order. Lines count without
 * the white space around them (so line endings don't matter either), and blank ones not at all.
 */
interface LineSketch {
  lines: number
  hashes: number[]
}

/** A sketch as the baseline manifest keeps it: its number of lines, and its hashes as 8 hex digits each. */
type StoredSketch = [number, string]

/** The baseline manifest of a worker's folder copy (see allocateWorkspace). Before version 2 it was `hashes` alone. */
interface BaselineManifest {
  version: 2
  hashes: Record<string, string>
  lines: Record<string, StoredSketch>
}

const SKETCH_SIZE = 128
/** Larger files, like binary ones, get no sketch: they are not looked for among files renamed and changed. */
const SKETCH_MAX_BYTES = 2 * 1024 * 1024
/** As git does by default: at least half of the larger file's lines are in the other one too. */
const RENAME_MIN_SCORE = 0.5
/** Past this many pairs of removed and added files, files renamed and changed are not looked for (git has a limit too). */
const MAX_RENAME_PAIRS = 250_000

/** FNV-1a over the line's UTF-16 code units, as an unsigned 32-bit number */
function lineHash(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

function lineSketch(buf: Buffer): LineSketch | undefined {
  // As git does: a NUL byte near the start makes a file binary
  if (buf.length === 0 || buf.length > SKETCH_MAX_BYTES || buf.subarray(0, 8000).includes(0)) return undefined
  const seen = new Set<number>()
  for (const line of buf.toString('utf8').split('\n')) {
    const text = line.trim()
    if (text) seen.add(lineHash(text))
  }
  if (seen.size === 0) return undefined
  return { lines: seen.size, hashes: [...seen].sort((a, b) => a - b).slice(0, SKETCH_SIZE) }
}

function storeSketch(sketch: LineSketch): StoredSketch {
  return [sketch.lines, sketch.hashes.map((hash) => hash.toString(16).padStart(8, '0')).join('')]
}

function loadSketch(stored: unknown): LineSketch | undefined {
  if (!Array.isArray(stored) || typeof stored[0] !== 'number' || typeof stored[1] !== 'string') return undefined
  const [lines, text] = stored as StoredSketch
  if (!text || text.length % 8 !== 0 || !/^[0-9a-f]+$/.test(text)) return undefined
  const hashes: number[] = []
  for (let i = 0; i < text.length; i += 8) hashes.push(parseInt(text.slice(i, i + 8), 16))
  return lines >= hashes.length ? { lines, hashes } : undefined
}

/**
 * How alike two files are, from their sketches: how many lines they have in common, and what share
 * of the larger file's lines that is. Exact while both sketches hold all of a file's lines, an
 * estimate above that.
 */
function similarity(a: LineSketch, b: LineSketch): { common: number; score: number } {
  const complete = a.hashes.length === a.lines && b.hashes.length === b.lines
  // The smallest hashes of both files together. Of those, a file has exactly the ones in its own
  // sketch: a smaller hash of its own would have pushed a larger one out of it
  const limit = complete ? Infinity : SKETCH_SIZE
  let i = 0
  let j = 0
  let taken = 0
  let shared = 0
  while (taken < limit && (i < a.hashes.length || j < b.hashes.length)) {
    const x = i < a.hashes.length ? a.hashes[i]! : Infinity
    const y = j < b.hashes.length ? b.hashes[j]! : Infinity
    if (x === y) {
      shared += 1
      i += 1
      j += 1
    } else if (x < y) {
      i += 1
    } else {
      j += 1
    }
    taken += 1
  }
  let common = shared
  if (!complete) {
    // Shared share of all their different lines, turned into a number of lines
    const jaccard = taken === 0 ? 0 : shared / taken
    common = (jaccard * (a.lines + b.lines)) / (1 + jaccard)
  }
  return { common, score: common / Math.max(a.lines, b.lines) }
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const fileNameOf = (rel: string): string => rel.slice(rel.lastIndexOf('/') + 1)

/**
 * Without git: the files a worker renamed and changed too. A file it removed and one it added are
 * taken for one file when they are alike enough (see similarity): best matches first, the same file
 * name breaking ties. Files already matched (`settled`), two spellings of one name, files without a
 * sketch, and everything when there are too many pairs to compare, are left out.
 */
async function editedRenames(
  baseline: Map<string, string>,
  sketches: Map<string, LineSketch>,
  worker: Map<string, string>,
  workerRoot: string,
  settled: Set<string>
): Promise<Rename[]> {
  const removed = [...baseline.keys()].filter((rel) => !worker.has(rel) && !settled.has(rel) && sketches.has(rel))
  const added = [...worker.keys()].filter((rel) => !baseline.has(rel) && !settled.has(rel))
  if (removed.length === 0 || added.length === 0 || removed.length * added.length > MAX_RENAME_PAIRS) return []

  const addedSketches: [string, LineSketch][] = []
  for (const rel of added) {
    try {
      const path = join(workerRoot, rel)
      if ((await stat(path)).size > SKETCH_MAX_BYTES) continue
      const sketch = lineSketch(await readFile(path))
      if (sketch) addedSketches.push([rel, sketch])
    } catch {
      // unreadable: not taken for a renamed file
    }
  }

  const pairs: { from: string; to: string; score: number; sameName: boolean }[] = []
  for (const from of removed) {
    const a = sketches.get(from)!
    for (const [to, b] of addedSketches) {
      if (foldCase(from) === foldCase(to)) continue
      const { common, score } = similarity(a, b)
      // Small files: at least three lines in common, or all of them
      if (score < RENAME_MIN_SCORE || common < Math.min(3, Math.max(a.lines, b.lines)) - 1e-9) continue
      pairs.push({ from, to, score, sameName: foldCase(fileNameOf(from)) === foldCase(fileNameOf(to)) })
    }
  }
  pairs.sort(
    (x, y) =>
      y.score - x.score ||
      Number(y.sameName) - Number(x.sameName) ||
      compareText(x.from, y.from) ||
      compareText(x.to, y.to)
  )
  const taken = new Set<string>()
  const renames: Rename[] = []
  for (const { from, to } of pairs) {
    if (taken.has(from) || taken.has(to)) continue
    taken.add(from).add(to)
    renames.push({ from, to })
  }
  return renames
}

/**
 * Where a worker's rename lands in the main workspace: whether it still has the old file, and
 * whether it has a file of its own under the new name (a new spelling of the old name, where case
 * is ignored, is the old file itself).
 */
async function renameEnds(baseAbs: string, { from, to }: Rename): Promise<{ hasFrom: boolean; hasTo: boolean }> {
  const fromAbs = join(baseAbs, from)
  const toAbs = join(baseAbs, to)
  const hasFrom = existsSync(fromAbs)
  const hasTo = existsSync(toAbs) && !(hasFrom && (await sameFileOnDisk(fromAbs, toAbs)))
  return { hasFrom, hasTo }
}

/** Moves a file of the main workspace to its new path (see renameEnds: nothing may be there yet). */
async function moveInWorkspace(baseAbs: string, { from, to }: Rename): Promise<void> {
  const fromAbs = join(baseAbs, from)
  const toAbs = join(baseAbs, to)
  // Both spellings name one file where case is ignored: only the spelling changes, its folders' too
  if (await sameFileOnDisk(fromAbs, toAbs)) return respellOnDisk(baseAbs, to)
  await mkdir(dirname(toAbs), { recursive: true })
  await rename(fromAbs, toAbs)
}

/**
 * Those of `paths` (relative to `root`, with /) that the disk spells otherwise in letter case only,
 * folder by folder, with that spelling. Paths not on disk are left out.
 */
async function spellingsOnDisk(root: string, paths: string[]): Promise<Rename[]> {
  type Folder = { exact: Set<string>; byFold: Map<string, string> } | null
  const folders = new Map<string, Promise<Folder>>()
  const listFolder = (rel: string): Promise<Folder> => {
    let pending = folders.get(rel)
    if (!pending) {
      pending = readdir(join(root, rel)).then(
        (names) => ({ exact: new Set(names), byFold: new Map(names.map((name) => [foldCase(name), name] as const)) }),
        () => null
      )
      folders.set(rel, pending)
    }
    return pending
  }
  const renames: Rename[] = []
  for (const path of paths) {
    // The path as it is spelled on disk, folder by folder
    let actual = ''
    for (const part of path.split('/')) {
      const folder = await listFolder(actual)
      const name = folder?.exact.has(part) ? part : folder?.byFold.get(foldCase(part))
      if (!name) {
        actual = ''
        break
      }
      actual = actual ? `${actual}/${name}` : name
    }
    if (actual && actual !== path) renames.push({ from: path, to: actual })
  }
  return renames
}

/**
 * Tracked files of a worktree that were renamed on disk to another spelling only (docs.txt ->
 * Docs.txt, or their folder). Where case is ignored git does not see such a rename
 * (core.ignorecase): neither `git diff` nor `git add -A` would include it.
 */
async function caseRenamesOnDisk(worktree: string): Promise<Rename[]> {
  const listed = await runGitRaw(worktree, ['ls-files', '-z'])
  if (listed.code !== 0) return []
  return spellingsOnDisk(worktree, listed.stdout.toString('utf8').split('\0').filter(Boolean))
}

/** Gives a file or folder another spelling of its name, through a temporary name (a direct rename may change nothing). */
async function renameSpelling(fromAbs: string, toAbs: string): Promise<void> {
  const temp = `${fromAbs}.gda-rename-${randomUUID().slice(0, 8)}`
  await rename(fromAbs, temp)
  try {
    await mkdir(dirname(toAbs), { recursive: true })
    await rename(temp, toAbs)
  } catch (err) {
    await rename(temp, fromAbs).catch(() => {})
    throw err
  }
}

/**
 * Gives the folders on the way to `rel`, and the file itself, the spelling `rel` has, where the disk
 * spells a name otherwise in letter case only. Renaming a file to another case leaves its folder's
 * name: a worker's folder Docs renamed to docs would stay Docs here while git records docs.
 */
async function respellOnDisk(root: string, rel: string): Promise<void> {
  let parent = root
  for (const want of rel.split('/')) {
    const names = await readdir(parent)
    if (!names.includes(want)) {
      const have = names.find((name) => foldCase(name) === foldCase(want))
      if (have === undefined) return
      await renameSpelling(join(parent, have), join(parent, want))
    }
    parent = join(parent, want)
  }
}

/**
 * After `renames` were made on disk (see respellOnDisk): the index entries of the renamed files, and
 * of everything else in a folder they renamed, take the spelling the disk now has. Where case is
 * ignored git does not notice such a rename by itself. What is staged for a file stays staged.
 * Returns git's complaint if it refused.
 */
async function recordSpellings(worktree: string, renames: Rename[]): Promise<string | undefined> {
  if (renames.length === 0) return undefined
  const files = new Set<string>()
  const folders = new Set<string>()
  for (const { from, to } of renames) {
    files.add(from)
    const a = from.split('/')
    const b = to.split('/')
    for (let i = 0; i < b.length - 1; i += 1) {
      if (a[i] !== b[i]) folders.add(foldCase(b.slice(0, i + 1).join('/')))
    }
  }
  const inRenamedFolder = (path: string): boolean => {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      if (folders.has(foldCase(parts.slice(0, i).join('/')))) return true
    }
    return false
  }

  const listed = await runGitRaw(worktree, ['ls-files', '-s', '-z'])
  if (listed.code !== 0) return listed.stderr || 'git ls-files failed'
  // "<mode> <object> <stage>\t<path>", once per stage of a path
  const entries = new Map<string, string[]>()
  for (const record of listed.stdout.toString('utf8').split('\0')) {
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const path = record.slice(tab + 1)
    if (!files.has(path) && !inRenamedFolder(path)) continue
    entries.set(path, [...(entries.get(path) ?? []), record.slice(0, tab)])
  }
  // Each entry under its old spelling removed (mode 0), then put back as it was under the new one
  const records: string[] = []
  for (const { from, to } of await spellingsOnDisk(worktree, [...entries.keys()])) {
    const stages = entries.get(from)!
    const object = stages[0]!.split(' ')[1] ?? ''
    records.push(`0 ${'0'.repeat(object.length)}\t${from}`, ...stages.map((info) => `${info}\t${to}`))
  }
  if (records.length === 0) return undefined
  const updated = await runGitRaw(worktree, ['update-index', '-z', '--index-info'], Buffer.from(`${records.join('\0')}\0`))
  return updated.code === 0 ? undefined : updated.stderr || 'git update-index failed'
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** What the main workspace's copy of a file should become (see planContent). */
type ContentPlan = { kind: 'keep' } | { kind: 'write'; data: Buffer } | { kind: 'conflict'; reason?: string }

/** Each file's hash by its path (relative, with /), and, given `sketches`, each text file's sketch there. */
async function scanDirectoryHashes(rootDir: string, sketches?: Map<string, LineSketch>): Promise<Map<string, string>> {
  const map = new Map<string, string>()

  async function walk(currDir: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(currDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (SKIP_COPY_NAMES.has(ent.name)) continue
      const fullPath = join(currDir, ent.name)
      if (ent.isDirectory()) {
        await walk(fullPath)
      } else if (ent.isFile()) {
        try {
          const buf = await readFile(fullPath)
          const rel = relative(rootDir, fullPath).replace(/\\/g, '/')
          map.set(rel, sha256Buffer(buf))
          const sketch = sketches ? lineSketch(buf) : undefined
          if (sketch) sketches!.set(rel, sketch)
        } catch {
          // ignore unreadable file
        }
      }
    }
  }

  if (existsSync(rootDir)) {
    await walk(rootDir)
  }
  return map
}

async function copyWorkspaceFiltered(srcDir: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true })
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const ent of entries) {
    if (SKIP_COPY_NAMES.has(ent.name)) continue
    const srcPath = join(srcDir, ent.name)
    const dstPath = join(destDir, ent.name)
    await cp(srcPath, dstPath, {
      recursive: true,
      force: true,
      filter: (source) => {
        const parts = source.split(/[/\\]/)
        return !parts.some((p) => SKIP_COPY_NAMES.has(p))
      }
    })
  }
}

/**
 * Records a copy's file hashes so a merge without Git can tell additions, edits and deletions
 * apart, and each text file's lines in short: a file the worker renames and changes too is found by
 * them. Not fatal when it cannot be written.
 */
async function writeBaselineManifest(dir: string): Promise<void> {
  try {
    const sketches = new Map<string, LineSketch>()
    const baselineHashes = await scanDirectoryHashes(dir, sketches)
    const manifest: BaselineManifest = {
      version: 2,
      hashes: Object.fromEntries(baselineHashes.entries()),
      lines: Object.fromEntries([...sketches].map(([rel, sketch]) => [rel, storeSketch(sketch)]))
    }
    await writeFile(join(dir, BASELINE_MANIFEST_FILE), JSON.stringify(manifest), 'utf8')
  } catch {
    // non-fatal if manifest cannot be written
  }
}

export class GitWorktreeManager {
  private readonly worktreesRoot: string
  /** Isolated worker folder -> the workspace it was cut from (this session's allocations). */
  private readonly originByWorkspace = new Map<string, string>()

  constructor(dataDir: string) {
    this.worktreesRoot = join(resolve(dataDir), 'worktrees')
    noHooksPath = join(resolve(dataDir), 'no-git-hooks')
  }

  /**
   * The workspace an isolated worker folder was created from, so the worker inherits that
   * workspace's trust. Falls back to the `.git` link of a Git worktree after a restart.
   */
  public findOriginWorkspace(workspacePath: string): string | undefined {
    const abs = resolve(workspacePath)
    const root = resolve(this.worktreesRoot)
    const rel = relative(root, abs)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
    const segments = rel.split(/[\\/]/).filter(Boolean)
    if (segments.length < 2) return undefined
    const workerDir = join(root, segments[0]!, segments[1]!)
    const known = this.originByWorkspace.get(workerDir.toLowerCase())
    if (known) return known
    try {
      // A Git worktree's `.git` is a file: "gitdir: <base>/.git/worktrees/<name>"
      const gitFile = readFileSync(join(workerDir, '.git'), 'utf8')
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(gitFile)
      if (!m?.[1]) return undefined
      const gitDir = resolve(workerDir, m[1])
      const marker = `${sep}.git${sep}worktrees${sep}`
      const idx = gitDir.toLowerCase().lastIndexOf(marker.toLowerCase())
      return idx > 0 ? gitDir.slice(0, idx) : undefined
    } catch {
      return undefined
    }
  }

  /** Records where an isolated folder came from (after a restart, from what the app stored) */
  public rememberOrigin(workspacePath: string, baseWorkspacePath: string): void {
    this.originByWorkspace.set(resolve(workspacePath).toLowerCase(), resolve(baseWorkspacePath))
  }

  /** Deletes a branch this app made for an isolated folder (never one it did not make) */
  public async deleteOwnBranch(baseWorkspacePath: string, branchName: string): Promise<boolean> {
    if (!/^(swarm|gda-chat)\//.test(branchName)) return false
    const res = await runGit(resolve(baseWorkspacePath), ['branch', '-D', '--', branchName])
    return res.code === 0
  }

  public async allocateWorkspace(opts: {
    baseWorkspacePath: string
    scopeId: string
    agentName: string
    mode: WorkspaceIsolationMode
    /** The Git branch to make (default swarm/<scope>/<agent>) */
    branchName?: string
  }): Promise<{ effectiveWorkspacePath: string; branchName?: string }> {
    const baseAbs = resolve(opts.baseWorkspacePath)
    if (opts.mode === 'inherit') {
      return { effectiveWorkspacePath: baseAbs }
    }

    const safeScope = opts.scopeId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12)
    const safeAgent = opts.agentName.replace(/[^a-zA-Z0-9_-]/g, '_')
    const targetDir = join(this.worktreesRoot, safeScope, safeAgent)

    if (existsSync(targetDir)) {
      await rm(targetDir, { recursive: true, force: true })
    }
    await mkdir(join(this.worktreesRoot, safeScope), { recursive: true })

    // Check if baseWorkspacePath is a valid Git repo with at least one commit
    const insideRepo = await runGit(baseAbs, ['rev-parse', '--is-inside-work-tree'])
    const hasHead =
      insideRepo.code === 0 ? await runGit(baseAbs, ['rev-parse', '--verify', 'HEAD']) : { code: -1 }

    if (insideRepo.code === 0 && hasHead.code === 0) {
      const branchName = opts.branchName ?? `swarm/${safeScope}/${safeAgent}`
      const wtRes = await runGit(baseAbs, ['worktree', 'add', '-B', branchName, targetDir, 'HEAD'])
      if (wtRes.code === 0) {
        this.originByWorkspace.set(resolve(targetDir).toLowerCase(), baseAbs)
        return {
          effectiveWorkspacePath: targetDir,
          branchName
        }
      }
    }

    // Graceful directory copy isolation fallback for non-Git or uninitialized folders
    if (existsSync(baseAbs)) {
      await copyWorkspaceFiltered(baseAbs, targetDir)
    } else {
      await mkdir(targetDir, { recursive: true })
    }

    await writeBaselineManifest(targetDir)

    this.originByWorkspace.set(resolve(targetDir).toLowerCase(), baseAbs)
    return {
      effectiveWorkspacePath: targetDir
    }
  }

  /**
   * Inspects (`dryRun=true`) or safely merges (`dryRun=false`) changes from an isolated
   * `share` or `branch` worker workspace back into `baseWorkspacePath`.
   * Supports both Git worktrees (committed + uncommitted changes, clean `git merge` or dirty-tree
   * 3-way `git merge-file` sync) and non-Git directory copies (baseline SHA256 3-way diff sync).
   */
  public async mergeWorkspaceToBase(opts: {
    baseWorkspacePath: string
    effectiveWorkspacePath: string
    branchName?: string
    workerName: string
    dryRun?: boolean
  }): Promise<WorktreeMergeResult> {
    const baseAbs = resolve(opts.baseWorkspacePath)
    const effAbs = resolve(opts.effectiveWorkspacePath)
    const dryRun = Boolean(opts.dryRun)

    if (
      (process.platform === 'win32' ? baseAbs.toLowerCase() : baseAbs) ===
      (process.platform === 'win32' ? effAbs.toLowerCase() : effAbs)
    ) {
      return {
        ok: true,
        strategy: 'noop',
        dryRun,
        changedFiles: [],
        conflicts: [],
        diffSummary: '',
        message: `Worker "${opts.workerName}" uses workspace="inherit"; its edits are already in ${baseAbs}.`
      }
    }

    if (!existsSync(effAbs)) {
      return {
        ok: false,
        strategy: 'noop',
        dryRun,
        changedFiles: [],
        conflicts: [],
        diffSummary: '',
        message: `Isolated workspace directory no longer exists: ${effAbs} (always merge BEFORE calling kill).`
      }
    }

    // Check if both baseAbs and effAbs are active Git worktrees
    const baseGit = await runGit(baseAbs, ['rev-parse', '--is-inside-work-tree'])
    const effGit = await runGit(effAbs, ['rev-parse', '--is-inside-work-tree'])

    if (baseGit.code === 0 && effGit.code === 0 && opts.branchName) {
      return this.mergeGitWorktree({
        baseAbs,
        effAbs,
        branchName: opts.branchName,
        workerName: opts.workerName,
        dryRun
      })
    }

    return this.mergeDirectoryCopy({
      baseAbs,
      effAbs,
      workerName: opts.workerName,
      dryRun
    })
  }

  private async mergeGitWorktree(opts: {
    baseAbs: string
    effAbs: string
    branchName: string
    workerName: string
    dryRun: boolean
  }): Promise<WorktreeMergeResult> {
    const mbRes = await runGit(opts.baseAbs, ['merge-base', 'HEAD', opts.branchName])
    const mergeBase = mbRes.code === 0 && mbRes.stdout ? mbRes.stdout.split(/\s+/)[0]! : 'HEAD'

    if (opts.dryRun) {
      const trackedDiff = await runGit(opts.effAbs, ['diff', ...NAME_STATUS_ARGS, mergeBase])
      const untrackedRes = await runGit(opts.effAbs, ['ls-files', '--others', '--exclude-standard', '-z'])
      const statRes = await runGit(opts.effAbs, ['diff', '--stat', mergeBase])

      const changedFiles = this.parseGitNameStatus(trackedDiff.stdout)
      for (const name of untrackedRes.stdout.split('\0')) {
        const rel = name.replace(/\\/g, '/')
        if (rel && !SKIP_COPY_NAMES.has(rel.split('/')[0]!)) {
          changedFiles.push({ status: 'added', relativePath: rel })
        }
      }
      // Renames git does not see by itself (the merge commits them, see below)
      for (const { from, to } of await caseRenamesOnDisk(opts.effAbs)) {
        const listed = changedFiles.findIndex((file) => file.relativePath === from)
        if (listed >= 0) changedFiles.splice(listed, 1)
        changedFiles.push({ status: 'deleted', relativePath: from }, { status: 'added', relativePath: to })
      }

      return {
        ok: true,
        strategy: 'git-merge',
        dryRun: true,
        changedFiles,
        conflicts: [],
        diffSummary: statRes.stdout || '(no tracked diff stat)',
        message:
          changedFiles.length === 0
            ? `Preview: Worker "${opts.workerName}" has 0 changed files relative to ${mergeBase.slice(0, 8)}.`
            : `Preview: Worker "${opts.workerName}" has ${changedFiles.length} changed file(s) ready to merge into ${opts.baseAbs}.`
      }
    }

    // Auto-stage and commit any uncommitted edits inside the isolated worker worktree branch.
    // A rename that only changes letter case is invisible to git where case is ignored: the old
    // spelling leaves the index first, so that `git add -A` records the new one.
    const caseRenamed = await caseRenamesOnDisk(opts.effAbs)
    if (caseRenamed.length > 0) {
      await runGitOnPaths(opts.effAbs, ['rm', '--cached', '-q', '-f'], caseRenamed.map((r) => r.from))
    }
    const effStatus = await runGit(opts.effAbs, ['status', '--porcelain'])
    if (effStatus.stdout.length > 0) {
      await runGit(opts.effAbs, ['add', '-A'])
      await runGit(opts.effAbs, [
        '-c',
        'user.name=GDA Swarm',
        '-c',
        'user.email=swarm@gda.local',
        'commit',
        '-m',
        `chore(swarm): snapshot worktree changes from ${opts.workerName}`
      ])
    }

    const branchDiff = await runGit(opts.baseAbs, ['diff', ...NAME_STATUS_ARGS, `${mergeBase}..${opts.branchName}`])
    const changedFiles = this.parseGitNameStatus(branchDiff.stdout)
    const statRes = await runGit(opts.baseAbs, [
      'diff',
      '--stat',
      `${mergeBase}..${opts.branchName}`
    ])

    if (changedFiles.length === 0) {
      return {
        ok: true,
        strategy: 'noop',
        dryRun: false,
        changedFiles: [],
        conflicts: [],
        diffSummary: '',
        message: `Worker "${opts.workerName}" produced no file changes to merge.`
      }
    }

    // Fast/clean path: if main workspace has a clean working tree, run native `git merge`
    const baseStatus = await runGit(opts.baseAbs, ['status', '--porcelain'])
    if (baseStatus.stdout.length === 0) {
      const mergeRes = await runGit(opts.baseAbs, [
        '-c',
        'user.name=GDA Swarm',
        '-c',
        'user.email=swarm@gda.local',
        'merge',
        '--no-edit',
        opts.branchName
      ])
      if (mergeRes.code === 0) {
        // git records a folder renamed only in letter case, but the folder keeps its old name on disk
        // while something git does not track (an ignored file) is still in it
        const oldSpellings: string[] = []
        for (const { from, to } of await findCaseRenames(opts.baseAbs, changedFiles)) {
          try {
            await respellOnDisk(opts.baseAbs, to)
          } catch (err) {
            oldSpellings.push(`${to} (merged, but on disk still spelled as ${from}: ${errorText(err)})`)
          }
        }
        return {
          ok: oldSpellings.length === 0,
          strategy: 'git-merge',
          dryRun: false,
          changedFiles,
          conflicts: oldSpellings,
          diffSummary: statRes.stdout,
          message:
            oldSpellings.length === 0
              ? `Merged branch "${opts.branchName}" (${changedFiles.length} file(s)) cleanly into ${opts.baseAbs} via git merge.`
              : `Merged branch "${opts.branchName}" into ${opts.baseAbs} via git merge, but could not rename on disk: ${oldSpellings.join(', ')}.`
        }
      }

      // Conflict encountered -> abort cleanly so main workspace never has half-broken conflict markers
      const conflictListRes = await runGit(opts.baseAbs, ['diff', '--name-only', '--diff-filter=U', '-z'])
      const conflicts = conflictListRes.stdout.split('\0').filter(Boolean)
      await runGit(opts.baseAbs, ['merge', '--abort'])
      return {
        ok: false,
        strategy: 'git-merge',
        dryRun: false,
        changedFiles,
        conflicts,
        diffSummary: statRes.stdout,
        message: `Git merge aborted due to conflict(s) in: ${conflicts.join(', ') || mergeRes.stderr}. Inspect worker files in ${opts.effAbs} and resolve manually.`
      }
    }

    // Dirty main working tree path (e.g. concurrent multi-worker landing):
    // Apply each changed file safely using 3-way `git merge-file` when main also modified the file!
    const conflicts: string[] = []
    const applied: WorktreeChangedFile[] = []

    // A rename that only changes letter case names one file here: applied in one step (see findCaseRenames)
    const caseRenames = await findCaseRenames(opts.baseAbs, changedFiles)
    for (const { from, to } of caseRenames) {
      try {
        const plan = await this.planContent(
          opts.baseAbs,
          mergeBase,
          from,
          await readFile(join(opts.baseAbs, from)),
          await readFile(join(opts.effAbs, to))
        )
        if (plan.kind === 'conflict') {
          conflicts.push(`${to} (renamed from ${from} by worker, modified in both workspaces)`)
          continue
        }
        await respellOnDisk(opts.baseAbs, to)
        if (plan.kind === 'write') await atomicWriteBuffer(join(opts.baseAbs, to), plan.data)
        applied.push({ status: 'deleted', relativePath: from }, { status: 'added', relativePath: to })
      } catch (err) {
        conflicts.push(`${to} (could not rename ${from}: ${errorText(err)})`)
      }
    }
    // git would not notice the new spellings by itself here: its index is told what the disk has now
    const unrecorded = await recordSpellings(opts.baseAbs, caseRenames)
    if (unrecorded) {
      const names = caseRenames.map((r) => r.to)
      const shown = names.length > 5 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', ')
      conflicts.push(`${shown} (renamed on disk, but git still lists the old spelling: ${unrecorded})`)
    }
    const renamedPaths = new Set(caseRenames.flatMap((r) => [r.from, r.to]))

    // Other renames, as git finds them: the main workspace's copy moves to the new name, its own edits
    // merged with the worker's. As a deletion plus an addition, a file the main workspace had deleted
    // came back under the new name, and its edits there stayed behind in the old file
    for (const move of await renamesInBranch(opts.baseAbs, `${mergeBase}..${opts.branchName}`, changedFiles)) {
      const { from, to } = move
      if (renamedPaths.has(from) || renamedPaths.has(to)) continue
      renamedPaths.add(from).add(to)
      const { hasFrom, hasTo } = await renameEnds(opts.baseAbs, move)
      if (hasFrom && hasTo) {
        conflicts.push(`${to} (renamed from ${from} by worker, but the main workspace has its own ${to})`)
        continue
      }
      if (!hasFrom && !hasTo) {
        conflicts.push(`${to} (renamed from ${from} by worker, deleted in main workspace)`)
        continue
      }
      try {
        // Only the new name there: the main workspace made the same rename itself
        const ours = await readFile(join(opts.baseAbs, hasFrom ? from : to))
        const plan = await this.planContent(opts.baseAbs, mergeBase, from, ours, await readFile(join(opts.effAbs, to)))
        if (plan.kind === 'conflict') {
          conflicts.push(`${to} (renamed from ${from} by worker, modified in both workspaces)`)
          continue
        }
        if (hasFrom) await moveInWorkspace(opts.baseAbs, move)
        if (plan.kind === 'write') await atomicWriteBuffer(join(opts.baseAbs, to), plan.data)
        applied.push({ status: 'deleted', relativePath: from }, { status: 'added', relativePath: to })
      } catch (err) {
        conflicts.push(`${to} (could not rename ${from}: ${errorText(err)})`)
      }
    }

    for (const item of changedFiles) {
      if (renamedPaths.has(item.relativePath)) continue
      const baseFile = join(opts.baseAbs, item.relativePath)
      const workerFile = join(opts.effAbs, item.relativePath)

      if (item.status === 'deleted') {
        if (existsSync(baseFile)) {
          // Verify base file wasn't independently modified away from mergeBase
          const ancestor = await runGitRaw(opts.baseAbs, ['cat-file', '-p', `${mergeBase}:${item.relativePath}`])
          if (ancestor.code !== 0 || !unchangedSince(ancestor.stdout, await readFile(baseFile))) {
            conflicts.push(`${item.relativePath} (deleted by worker, modified in main workspace)`)
            continue
          }
          await rm(baseFile, { force: true })
        }
        applied.push(item)
        continue
      }

      if (!existsSync(workerFile)) continue
      const workerBuf = await readFile(workerFile)

      if (!existsSync(baseFile)) {
        await atomicWriteBuffer(baseFile, workerBuf)
        applied.push(item)
        continue
      }

      const plan = await this.planContent(opts.baseAbs, mergeBase, item.relativePath, await readFile(baseFile), workerBuf)
      if (plan.kind === 'conflict') {
        conflicts.push(plan.reason ? `${item.relativePath} (${plan.reason})` : item.relativePath)
        continue
      }
      if (plan.kind === 'write') await atomicWriteBuffer(baseFile, plan.data)
      applied.push(item)
    }

    const ok = conflicts.length === 0
    return {
      ok,
      strategy: 'git-file-sync',
      dryRun: false,
      changedFiles: applied,
      conflicts,
      diffSummary: statRes.stdout,
      message: ok
        ? `Synchronized ${applied.length} changed file(s) from worker "${opts.workerName}" into dirty main workspace ${opts.baseAbs}.`
        : `Synchronized ${applied.length} non-conflicting file(s), but skipped ${conflicts.length} conflicting file(s): ${conflicts.join(', ')}. Inspect ${opts.effAbs} to resolve.`
    }
  }

  /**
   * What the main workspace's copy of a file (`ours`) should become given the worker's (`theirs`):
   * the worker's version where the main workspace left the file as it was at `mergeBase` (stored
   * there as `ancestorPath`), else both versions merged line by line with `git merge-file`.
   */
  private async planContent(
    baseAbs: string,
    mergeBase: string,
    ancestorPath: string,
    ours: Buffer,
    theirs: Buffer
  ): Promise<ContentPlan> {
    if (ours.equals(theirs)) return { kind: 'keep' }
    const ancestor = await runGitRaw(baseAbs, ['cat-file', '-p', `${mergeBase}:${ancestorPath}`])
    // Not there at mergeBase: both workspaces created the file, with different content
    if (ancestor.code !== 0) return { kind: 'conflict', reason: 'independently created in both workspaces' }
    if (unchangedSince(ancestor.stdout, ours)) return { kind: 'write', data: theirs }
    if (theirs.equals(ancestor.stdout)) return { kind: 'keep' }
    if (binaryContent(ancestor.stdout) || binaryContent(ours) || binaryContent(theirs)) {
      return { kind: 'conflict', reason: 'binary or non-UTF-8 data modified in both workspaces' }
    }

    // Both changed the file: a 3-way merge
    const tempDir = join(tmpdir(), `gda-3way-${randomUUID().slice(0, 8)}`)
    await mkdir(tempDir, { recursive: true })
    try {
      const ancPath = join(tempDir, 'ancestor')
      const oursPath = join(tempDir, 'ours')
      const theirsPath = join(tempDir, 'theirs')
      await writeFile(ancPath, withLineEndingsOf(ancestor.stdout, ours))
      await writeFile(oursPath, ours)
      await writeFile(theirsPath, theirs)
      const merged = await runGitRaw(baseAbs, ['merge-file', '-p', oursPath, ancPath, theirsPath])
      return merged.code === 0 ? { kind: 'write', data: merged.stdout } : { kind: 'conflict' }
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /**
   * Reads `git diff` with NAME_STATUS_ARGS: a status, then its path (two for a rename or copy), each
   * ended by NUL. With -z git writes paths as they are; otherwise it quotes non-ASCII ones
   * ("\350\257\264...") and those never matched a file. A rename, should git still report one, is
   * the old path deleted and the new one added.
   */
  private parseGitNameStatus(stdout: string): WorktreeChangedFile[] {
    const out: WorktreeChangedFile[] = []
    const add = (status: WorktreeChangedFile['status'], path: string | undefined): void => {
      const rel = (path ?? '').replace(/\\/g, '/')
      if (rel && !SKIP_COPY_NAMES.has(rel.split('/')[0]!)) out.push({ status, relativePath: rel })
    }
    const fields = stdout.split('\0')
    for (let i = 0; i < fields.length; ) {
      const code = (fields[i++] ?? '').trim().toUpperCase()
      if (!code) continue
      if (code.startsWith('R') || code.startsWith('C')) {
        const from = fields[i++]
        const to = fields[i++]
        if (code.startsWith('R')) add('deleted', from)
        add('added', to)
      } else if (code.startsWith('A')) add('added', fields[i++])
      else if (code.startsWith('D')) add('deleted', fields[i++])
      else add('modified', fields[i++])
    }
    return out
  }

  private async mergeDirectoryCopy(opts: {
    baseAbs: string
    effAbs: string
    workerName: string
    dryRun: boolean
  }): Promise<WorktreeMergeResult> {
    const workerHashes = await scanDirectoryHashes(opts.effAbs)
    const baseHashes = await scanDirectoryHashes(opts.baseAbs)

    let baselineHashes: Map<string, string> | null = null
    const baselineSketches = new Map<string, LineSketch>()
    const manifestPath = join(opts.effAbs, BASELINE_MANIFEST_FILE)
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
        if (parsed.version === 2 && parsed.hashes !== null && typeof parsed.hashes === 'object') {
          const manifest = parsed as unknown as BaselineManifest
          baselineHashes = new Map(Object.entries(manifest.hashes))
          for (const [rel, stored] of Object.entries(manifest.lines ?? {})) {
            const sketch = loadSketch(stored)
            if (sketch) baselineSketches.set(rel, sketch)
          }
        } else {
          // Written before version 2: the hashes alone
          baselineHashes = new Map(Object.entries(parsed as Record<string, string>))
        }
      } catch {
        baselineHashes = null
      }
    }

    const changedFiles: WorktreeChangedFile[] = []
    const conflicts: string[] = []
    const unlist = (...paths: string[]): void => {
      for (const path of paths) {
        const listed = changedFiles.findIndex((c) => c.relativePath === path)
        if (listed >= 0) changedFiles.splice(listed, 1)
      }
    }
    const moves: Rename[] = []
    const movedPaths = new Set<string>()
    /** Files the main workspace renamed as the worker did, that take the worker's version (see below) */
    const rewrites: string[] = []

    if (baselineHashes) {
      // Files the worker moved without changing them: the main workspace's copy moves (below), with
      // any edits of its own. As a deletion plus an addition, a file the main workspace had deleted
      // came back under the new name, and its edits there stayed behind in the old file
      for (const move of exactRenames(baselineHashes, workerHashes)) {
        movedPaths.add(move.from).add(move.to)
        const { hasFrom, hasTo } = await renameEnds(opts.baseAbs, move)
        if (hasFrom && hasTo) {
          conflicts.push(`${move.to} (renamed from ${move.from} by worker, but the main workspace has its own ${move.to})`)
        } else if (hasFrom) {
          moves.push(move)
          changedFiles.push({ status: 'deleted', relativePath: move.from }, { status: 'added', relativePath: move.to })
        } else if (!hasTo) {
          conflicts.push(`${move.to} (renamed from ${move.from} by worker, deleted in main workspace)`)
        }
        // Only the new name there: the main workspace made the same rename itself
      }

      // Files the worker renamed and changed too (see editedRenames). As a deletion plus an addition,
      // a file the main workspace had deleted came back under the new name, and one it had changed
      // was reported as deleted by the worker, next to its new copy. The baseline keeps no contents,
      // so changes of the main workspace's own can't be merged with the worker's: they make a conflict
      for (const move of await editedRenames(baselineHashes, baselineSketches, workerHashes, opts.effAbs, movedPaths)) {
        const { from, to } = move
        const { hasFrom, hasTo } = await renameEnds(opts.baseAbs, move)
        const ours = baseHashes.get(hasFrom ? from : to)
        const found = baselineHashes.get(from)
        // The old file as the worker found it, nothing under the new name: a deletion plus an addition does it
        if (hasFrom && !hasTo && ours === found) continue
        movedPaths.add(from).add(to)
        if (hasFrom && hasTo) {
          conflicts.push(`${to} (renamed from ${from} and changed by worker, but the main workspace has its own ${to})`)
        } else if (hasFrom) {
          conflicts.push(`${to} (renamed from ${from} and changed by worker, ${from} changed in main workspace too)`)
        } else if (!hasTo) {
          conflicts.push(`${to} (renamed from ${from} by worker, deleted in main workspace)`)
        } else if (ours === found) {
          // The main workspace made the same rename and changed nothing: the worker's version goes there
          rewrites.push(to)
          changedFiles.push({ status: 'modified', relativePath: to })
        } else if (ours !== workerHashes.get(to)) {
          conflicts.push(`${to} (renamed from ${from} and changed by worker, renamed and changed in main workspace too)`)
        }
        // Else the main workspace has the worker's version under the new name already
      }

      // Exact 3-way comparison using baseline manifest
      for (const [rel, wHash] of workerHashes.entries()) {
        if (movedPaths.has(rel)) continue
        const bLineHash = baselineHashes.get(rel)
        const currBaseHash = baseHashes.get(rel)

        if (bLineHash === undefined) {
          // Added by worker
          if (currBaseHash !== undefined && currBaseHash !== wHash) {
            conflicts.push(`${rel} (added by both worker and main workspace with different content)`)
          } else if (currBaseHash !== wHash) {
            changedFiles.push({ status: 'added', relativePath: rel })
          }
        } else if (wHash !== bLineHash) {
          // Modified by worker
          if (currBaseHash !== undefined && currBaseHash !== bLineHash && currBaseHash !== wHash) {
            conflicts.push(`${rel} (modified in both worker and main workspace)`)
          } else if (currBaseHash !== wHash) {
            changedFiles.push({ status: 'modified', relativePath: rel })
          }
        }
      }

      for (const [rel, bLineHash] of baselineHashes.entries()) {
        if (movedPaths.has(rel)) continue
        if (!workerHashes.has(rel) && baseHashes.has(rel)) {
          const currBaseHash = baseHashes.get(rel)!
          if (currBaseHash !== bLineHash) {
            conflicts.push(`${rel} (deleted by worker, modified in main workspace)`)
          } else {
            changedFiles.push({ status: 'deleted', relativePath: rel })
          }
        }
      }
    } else {
      // Fallback 2-way comparison (additions + modifications from worker)
      for (const [rel, wHash] of workerHashes.entries()) {
        const currBaseHash = baseHashes.get(rel)
        if (currBaseHash === undefined) {
          changedFiles.push({ status: 'added', relativePath: rel })
        } else if (currBaseHash !== wHash) {
          changedFiles.push({ status: 'modified', relativePath: rel })
        }
      }
    }

    // Where case is ignored, an added file may be one the main workspace holds under another spelling
    // of its name: with that spelling's deletion it is a rename that only changes case (applied in one
    // step below); alone, the main workspace has the file itself, and it is left alone
    const caseRenames = await findCaseRenames(
      opts.baseAbs,
      changedFiles.filter((c) => !movedPaths.has(c.relativePath))
    )
    const renamedPaths = new Set(caseRenames.flatMap((r) => [r.from, r.to]))
    const baseByFold = new Map<string, string>()
    for (const rel of baseHashes.keys()) baseByFold.set(foldCase(rel), rel)
    for (let i = changedFiles.length - 1; i >= 0; i -= 1) {
      const change = changedFiles[i]!
      if (change.status !== 'added' || renamedPaths.has(change.relativePath) || movedPaths.has(change.relativePath)) continue
      const other = baseByFold.get(foldCase(change.relativePath))
      if (!other || other === change.relativePath) continue
      if (!(await sameFileOnDisk(join(opts.baseAbs, other), join(opts.baseAbs, change.relativePath)))) continue
      conflicts.push(`${change.relativePath} (the main workspace has this file as ${other})`)
      changedFiles.splice(i, 1)
    }

    if (opts.dryRun || (changedFiles.length === 0 && conflicts.length === 0)) {
      return {
        ok: conflicts.length === 0,
        strategy: changedFiles.length === 0 && conflicts.length === 0 ? 'noop' : 'dir-sync',
        dryRun: opts.dryRun,
        changedFiles,
        conflicts,
        diffSummary: changedFiles.map((c) => `${c.status.toUpperCase()}: ${c.relativePath}`).join('\n'),
        message: opts.dryRun
          ? `Preview (non-Git sync): ${changedFiles.length} file(s) changed, ${conflicts.length} conflict(s).`
          : `No changes detected in worker "${opts.workerName}" workspace.`
      }
    }

    for (const move of moves) {
      try {
        await moveInWorkspace(opts.baseAbs, move)
      } catch (err) {
        conflicts.push(`${move.to} (could not rename ${move.from}: ${errorText(err)})`)
        unlist(move.from, move.to)
      }
    }

    for (const rel of rewrites) {
      try {
        await atomicWriteBuffer(join(opts.baseAbs, rel), await readFile(join(opts.effAbs, rel)))
      } catch (err) {
        conflicts.push(`${rel} (could not write the worker's version: ${errorText(err)})`)
        unlist(rel)
      }
    }

    for (const { from, to } of caseRenames) {
      // The main workspace's copy is as the worker found it (else its deletion is a conflict): the
      // worker's version takes its place, under the new spelling (its folders' too)
      try {
        await respellOnDisk(opts.baseAbs, to)
        await atomicWriteBuffer(join(opts.baseAbs, to), await readFile(join(opts.effAbs, to)))
      } catch (err) {
        conflicts.push(`${to} (could not rename ${from}: ${errorText(err)})`)
        unlist(from, to)
      }
    }

    for (const change of changedFiles) {
      if (renamedPaths.has(change.relativePath) || movedPaths.has(change.relativePath)) continue
      const dst = join(opts.baseAbs, change.relativePath)
      const src = join(opts.effAbs, change.relativePath)
      if (change.status === 'deleted') {
        if (existsSync(dst)) await rm(dst, { force: true })
      } else if (existsSync(src)) {
        await mkdir(dirname(dst), { recursive: true })
        const data = await readFile(src)
        await atomicWriteBuffer(dst, data)
      }
    }

    // Everything came across: what the worker has now is the start of its next merge
    if (conflicts.length === 0) await writeBaselineManifest(opts.effAbs)

    return {
      ok: conflicts.length === 0,
      strategy: 'dir-sync',
      dryRun: false,
      changedFiles,
      conflicts,
      diffSummary: changedFiles.map((c) => `${c.status.toUpperCase()}: ${c.relativePath}`).join('\n'),
      message:
        conflicts.length === 0
          ? `Synchronized ${changedFiles.length} file(s) from worker "${opts.workerName}" into ${opts.baseAbs}.`
          : `Synchronized ${changedFiles.length} non-conflicting file(s), skipped ${conflicts.length} conflict(s): ${conflicts.join(', ')}.`
    }
  }

  public async cleanupWorkspace(opts: {
    baseWorkspacePath: string
    effectiveWorkspacePath: string
    mode: WorkspaceIsolationMode
  }): Promise<void> {
    if (opts.mode === 'inherit') return
    const baseAbs = resolve(opts.baseWorkspacePath)
    const effAbs = resolve(opts.effectiveWorkspacePath)
    if (baseAbs.toLowerCase() === effAbs.toLowerCase()) return

    if (existsSync(baseAbs)) {
      await runGit(baseAbs, ['worktree', 'remove', '--force', effAbs])
      await runGit(baseAbs, ['worktree', 'prune'])
    }

    if (existsSync(effAbs)) {
      try {
        await rm(effAbs, { recursive: true, force: true })
      } catch {
        // ignore locked file cleanup failure on Windows
      }
    }
  }
}
