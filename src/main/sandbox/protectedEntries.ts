import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { isPathInside } from '../runtime/executionPolicy'

/**
 * What the command sandbox does with protected entries (".git" at any depth, folders git takes for
 * a repository whatever their name, the app's own settings at the root) that carried the sandbox's
 * grant: they were made, or reached, while sandboxed commands could change them. The launcher's
 * "seal" takes the grant off; this module looks at what such a repository holds and turns off what
 * would start programs outside the sandbox once the user runs git there: hooks, settings beyond the
 * ones `git init` and `git clone` write, a rebase left in progress, and pointers to folders
 * sandboxed commands can still change. A repository holding only what `git init` or `git clone` put
 * there is left exactly as it is.
 */

/** One entry the launcher's "seal" took the grant off. */
export interface SealedEntry {
  /**
   * dir, file, link: a protected entry; repo: a folder git takes for a repository, not named .git
   * (a bare one); inner-link: a link inside a protected folder
   */
  kind: 'dir' | 'file' | 'link' | 'repo' | 'inner-link'
  path: string
}

export interface ProtectedEntryFinding {
  /** The protected entry */
  path: string
  /**
   * repository: a .git folder; bare-repository: a folder git takes for a repository, though it is
   * no .git (HEAD, objects and refs right inside it); git-pointer: a .git file or link; setting: the
   * app's own settings
   */
  what: 'repository' | 'bare-repository' | 'git-pointer' | 'setting'
  /** What would have started programs (or written files) outside the sandbox, and was turned off */
  turnedOff: string[]
  /** Where what was turned off is kept (inside the repository's .git) */
  keptIn?: string
  /** What could not be turned off */
  problems: string[]
}

/** Folder (inside each repository's .git) that keeps what was turned off, one subfolder per time */
export const DISABLED_FOLDER = 'disabled-by-sandbox'

export function parseSealOutput(stdout: string): SealedEntry[] {
  const entries: SealedEntry[] = []
  for (const line of stdout.split('\n')) {
    const match = /^sealed (dir|file|link|repo|inner-link) (.+)$/.exec(line.replace(/\r$/, ''))
    if (match) entries.push({ kind: match[1] as SealedEntry['kind'], path: match[2]! })
  }
  return entries
}

// ---- git config ------------------------------------------------------------------------------

export interface GitConfigEntry {
  /** Lowercase */
  section: string
  /** As written (null: none) */
  subsection: string | null
  /** Lowercase */
  key: string
  /** null: written without "=" (true) */
  value: string | null
}

export interface ParsedGitConfig {
  entries: GitConfigEntry[]
  /**
   * Lines that git's own writer never produces (an old-style "[section.sub]" header, a setting on a
   * header's line, a value continued on the next line) or that git would reject. Their settings are
   * not in `entries`.
   */
  unusual: number
}

/** C's isspace, which git uses */
const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\r' || c === '\v' || c === '\f' || c === '\n'
const isKeyChar = (c: string): boolean => /^[A-Za-z0-9-]$/.test(c)

/** A value after "=", the way git reads it; undefined where git fails or the value goes on */
function parseValue(text: string): string | undefined {
  let out = ''
  let quoted = false
  let spaces = 0
  for (let i = 0; i < text.length; i++) {
    let c = text[i]!
    if (isSpace(c) && !quoted) {
      if (out.length > 0) spaces += 1
      continue
    }
    if (!quoted && (c === '#' || c === ';')) break
    out += ' '.repeat(spaces)
    spaces = 0
    if (c === '\\') {
      i += 1
      // At the end of the line the value goes on with the next line
      if (i >= text.length) return undefined
      c = text[i]!
      if (c === 't') out += '\t'
      else if (c === 'b') out += '\b'
      else if (c === 'n') out += '\n'
      else if (c === '\\' || c === '"') out += c
      else return undefined
      continue
    }
    if (c === '"') {
      quoted = !quoted
      continue
    }
    out += c
  }
  return quoted ? undefined : out
}

/** "[section]" or "[section "sub"]" at the start of `text`, and what follows it on the line */
function parseHeader(
  text: string
): { section: string; subsection: string | null; oldStyle: boolean; rest: string } | undefined {
  let name = ''
  let i = 1
  for (; i < text.length; i++) {
    const c = text[i]!
    if (c === ']') {
      if (!name || name.startsWith('.') || name.endsWith('.')) return undefined
      const dot = name.indexOf('.')
      return dot < 0
        ? { section: name, subsection: null, oldStyle: false, rest: text.slice(i + 1) }
        : { section: name.slice(0, dot), subsection: name.slice(dot + 1), oldStyle: true, rest: text.slice(i + 1) }
    }
    if (isSpace(c)) break
    if (!isKeyChar(c) && c !== '.') return undefined
    name += c.toLowerCase()
  }
  if (i >= text.length || !name || name.includes('.')) return undefined
  while (i < text.length && isSpace(text[i]!)) i += 1
  if (text[i] !== '"') return undefined
  let subsection = ''
  for (i += 1; i < text.length; i++) {
    let c = text[i]!
    if (c === '"') break
    if (c === '\\') {
      i += 1
      if (i >= text.length) return undefined
      c = text[i]!
    }
    subsection += c
  }
  if (i >= text.length || text[i + 1] !== ']') return undefined
  return { section: name, subsection, oldStyle: false, rest: text.slice(i + 2) }
}

/**
 * Reads a git config file the way git does, as far as git's own writer goes; anything else is
 * counted as unusual rather than guessed at. A file with nothing unusual means to git exactly what
 * `entries` says.
 */
export function parseGitConfig(text: string): ParsedGitConfig {
  const entries: GitConfigEntry[] = []
  let unusual = 0
  let current: { section: string; subsection: string | null } | null = null
  for (const raw of text.replace(/^﻿/, '').split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.includes('\0')) {
      unusual += 1
      current = null
      continue
    }
    let rest = line.replace(/^[ \t\r\v\f]+/, '')
    if (rest === '' || rest[0] === '#' || rest[0] === ';') continue
    if (rest[0] === '[') {
      const header = parseHeader(rest)
      if (!header) {
        // git stops reading the file here; what follows belongs to no section we can name
        unusual += 1
        current = null
        continue
      }
      current = header.oldStyle ? null : { section: header.section, subsection: header.subsection }
      if (header.oldStyle) unusual += 1
      rest = header.rest.replace(/^[ \t\r\v\f]+/, '')
      if (rest === '' || rest[0] === '#' || rest[0] === ';') continue
      // git reads a setting (or another header) on the same line; its own writer never puts one there
      unusual += 1
      continue
    }
    const name = /^[A-Za-z][A-Za-z0-9-]*/.exec(rest)?.[0]
    if (!name) {
      unusual += 1
      continue
    }
    const after = rest.slice(name.length).replace(/^[ \t]+/, '')
    let value: string | null = null
    if (after !== '') {
      if (after[0] !== '=') {
        unusual += 1
        continue
      }
      const parsed = parseValue(after.slice(1))
      if (parsed === undefined) {
        unusual += 1
        continue
      }
      value = parsed
    }
    if (!current) {
      unusual += 1
      continue
    }
    entries.push({ ...current, key: name.toLowerCase(), value })
  }
  return { entries, unusual }
}

/** "section.subsection.key", as git names a setting */
export function settingName(entry: GitConfigEntry): string {
  return entry.subsection === null ? `${entry.section}.${entry.key}` : `${entry.section}.${entry.subsection}.${entry.key}`
}

/**
 * Settings `git init` and `git clone` write, and a few more that only change how git behaves, never
 * what program it starts or where it writes. Everything else (hooksPath, fsmonitor, sshCommand,
 * editor, pager, aliases, credential helpers, filters, includes, submodule update commands, upload
 * and receive programs, worktree, ...) is turned off.
 */
const SAFE_SETTINGS: Record<string, { plain?: string[]; named?: string[] }> = {
  core: {
    plain: [
      'repositoryformatversion',
      'filemode',
      'bare',
      'logallrefupdates',
      'symlinks',
      'ignorecase',
      'precomposeunicode',
      'autocrlf',
      'eol',
      'safecrlf',
      'longpaths',
      'quotepath',
      'checkstat',
      'trustctime',
      'untrackedcache',
      'sparsecheckout',
      'sparsecheckoutcone',
      'abbrev',
      'compression',
      'loosecompression',
      'bigfilethreshold',
      'fscache'
    ]
  },
  extensions: { plain: ['objectformat', 'refstorage', 'partialclone'] },
  remote: {
    named: ['url', 'pushurl', 'fetch', 'push', 'tagopt', 'mirror', 'promisor', 'partialclonefilter', 'prune', 'prunetags']
  },
  branch: { named: ['remote', 'pushremote', 'merge', 'rebase', 'description'] },
  submodule: {
    plain: ['active', 'recurse', 'fetchjobs'],
    named: ['url', 'active', 'branch', 'shallow', 'ignore', 'fetchrecursesubmodules']
  },
  user: { plain: ['name', 'email'] },
  init: { plain: ['defaultbranch'] },
  pull: { plain: ['rebase', 'ff'] },
  push: { plain: ['default', 'autosetupremote', 'followtags'] },
  fetch: { plain: ['prune', 'prunetags'] },
  merge: { plain: ['ff', 'conflictstyle'] },
  lfs: { plain: ['repositoryformatversion'], named: ['access', 'locksverify'] },
  gc: { plain: ['auto'] },
  i18n: { plain: ['commitencoding', 'logoutputencoding'] }
}

/**
 * submodule: the git folder of a submodule (under .git/modules), whose config names the submodule's
 * work tree (core.worktree). That stays while it is inside the workspace: git checks files out there.
 */
export function isSafeSetting(entry: GitConfigEntry, submodule?: { gitDir: string; workspace: string }): boolean {
  if (entry.section === 'core' && entry.subsection === null && entry.key === 'worktree') {
    return !!submodule && !!entry.value && staysInside(resolve(submodule.gitDir, entry.value), submodule.workspace)
  }
  const allowed = SAFE_SETTINGS[entry.section]
  const keys = entry.subsection === null ? allowed?.plain : allowed?.named
  return keys?.includes(entry.key) ?? false
}

/** Whether a path is inside the workspace, also once links on the way are followed */
function staysInside(target: string, workspace: string): boolean {
  if (!isPathInside(target, workspace)) return false
  let realWorkspace = workspace
  try {
    realWorkspace = realpathSync.native(workspace)
  } catch {
    // compared as given
  }
  try {
    return isPathInside(realpathSync.native(target), realWorkspace)
  } catch {
    // Not there (yet)
    return true
  }
}

const SIMPLE_VALUE = /^[A-Za-z0-9_.,:/@+*=~-]+$/

/** A config file holding these settings, as git's own writer would put them */
export function writeGitConfig(entries: GitConfigEntry[]): string {
  const groups: Array<{ section: string; subsection: string | null; lines: string[] }> = []
  for (const entry of entries) {
    let group = groups.find((g) => g.section === entry.section && g.subsection === entry.subsection)
    if (!group) {
      group = { section: entry.section, subsection: entry.subsection, lines: [] }
      groups.push(group)
    }
    if (entry.value === null) {
      group.lines.push(`\t${entry.key}`)
      continue
    }
    const value = SIMPLE_VALUE.test(entry.value)
      ? entry.value
      : `"${entry.value
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\n/g, '\\n')
          .replace(/\t/g, '\\t')
          .replace(/\x08/g, '\\b')}"`
    group.lines.push(`\t${entry.key} = ${value}`)
  }
  return groups
    .map((g) => {
      const header =
        g.subsection === null ? `[${g.section}]` : `[${g.section} "${g.subsection.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`
      return `${header}\n${g.lines.join('\n')}\n`
    })
    .join('')
}

// ---- looking at what a seal found ----------------------------------------------------------------

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

const isRealDir = (path: string): boolean => lstatOrNull(path)?.isDirectory() === true
const isRealFile = (path: string): boolean => lstatOrNull(path)?.isFile() === true

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Removes a link (junction or symbolic link) itself, never what it leads to */
function removeLink(path: string): void {
  try {
    unlinkSync(path)
  } catch (err) {
    if (!lstatOrNull(path)) return
    try {
      rmdirSync(path)
    } catch {
      throw err
    }
  }
}

function stampNow(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '')
}

/** Moves things out of git's way, into one folder inside the repository's .git */
class Quarantine {
  private folder: string | undefined
  constructor(
    private readonly gitDir: string,
    private readonly now: Date
  ) {}

  get keptIn(): string | undefined {
    return this.folder
  }

  move(source: string, relativeName: string): void {
    if (!this.folder) {
      const base = join(this.gitDir, DISABLED_FOLDER, stampNow(this.now))
      let folder = base
      for (let n = 2; existsSync(folder); n++) folder = `${base}-${n}`
      this.folder = folder
    }
    const target = join(this.folder, ...relativeName.split('/'))
    mkdirSync(dirname(target), { recursive: true })
    renameSync(source, target)
  }
}

export interface ReviewContext {
  /** The workspace's real path: every .git in it is sealed by the time this runs */
  workspace: string
  /** Other folders sandboxed commands of this workspace may change (its temp folder, artifacts) */
  writableRoots: string[]
  now?: Date
}

/**
 * Whether git sent to `target` (by a .git file, a .git link or a commondir) finds a git folder that
 * sandboxed commands cannot change: one inside a ".git" folder of the workspace (all of them are
 * sealed), or inside a ".git" folder somewhere the sandbox cannot write at all.
 */
function leadsSomewhereSealed(target: string, ctx: ReviewContext): boolean {
  let real: string
  try {
    real = realpathSync.native(target)
  } catch {
    // Not there (yet): a sandboxed command could still make it
    return false
  }
  const insideGitFolder = real.split(/[\\/]+/).some((part) => part.toLowerCase() === '.git')
  if (!insideGitFolder) return false
  if (isPathInside(real, ctx.workspace)) return true
  return !ctx.writableRoots.some((root) => isPathInside(real, root))
}

/** Git folders of submodules under <gitDir>/modules (their names may hold slashes) */
function submoduleGitDirs(modulesDir: string, found: string[] = [], depth = 0): string[] {
  if (depth > 12 || found.length > 200 || !isRealDir(modulesDir)) return found
  let names: string[]
  try {
    names = readdirSync(modulesDir)
  } catch {
    return found
  }
  for (const name of names) {
    const dir = join(modulesDir, name)
    if (!isRealDir(dir)) continue
    if (isRealFile(join(dir, 'HEAD')) || isRealFile(join(dir, 'config'))) {
      found.push(dir)
      submoduleGitDirs(join(dir, 'modules'), found, depth + 1)
    } else {
      submoduleGitDirs(dir, found, depth + 1)
    }
  }
  return found
}

/** Larger config files are not read: they are put aside whole */
const MAX_CONFIG_BYTES = 4 * 1024 * 1024
/** A .git file this large is no pointer git can use */
const MAX_GIT_FILE_BYTES = 64 * 1024

/**
 * Whether git may take the folder for a repository of its own, whatever its name (the launcher's
 * LooksLikeRepository): a HEAD file, and a commondir file or entries named objects and refs (git
 * for Windows only checks that they are there, not that they are folders).
 */
export function looksLikeRepository(dir: string): boolean {
  const head = lstatOrNull(join(dir, 'HEAD'))
  if (!head || (head.isDirectory() && !head.isSymbolicLink())) return false
  const commondir = lstatOrNull(join(dir, 'commondir'))
  if (commondir && (commondir.isSymbolicLink() || !commondir.isDirectory())) return true
  return !!lstatOrNull(join(dir, 'objects')) && !!lstatOrNull(join(dir, 'refs'))
}

/** Whether git accepts this HEAD file (its validate_headref): "ref: refs/...", or an object id */
function isValidHead(path: string): boolean {
  const stat = lstatOrNull(path)
  if (!stat) return false
  try {
    if (stat.isSymbolicLink()) return readlinkSync(path).replace(/\\/g, '/').startsWith('refs/')
    if (!stat.isFile()) return false
    const fd = openSync(path, 'r')
    const buffer = Buffer.alloc(255)
    let length: number
    try {
      length = readSync(fd, buffer, 0, buffer.length, 0)
    } finally {
      closeSync(fd)
    }
    const text = buffer.subarray(0, length).toString('latin1')
    return /^ref:\s*refs\//.test(text) || /^(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{40})/.test(text)
  } catch {
    return false
  }
}

/**
 * Whether git, run in this folder or below it, stops at its ".git" before it looks at the folder
 * itself: a .git file (git follows it, or stops with an error), or a .git folder git accepts.
 * Missing, a link, or a folder git would not accept: git goes on to look at the folder itself.
 */
function gitFolderComesFirst(dir: string): boolean {
  const git = join(dir, '.git')
  const stat = lstatOrNull(git)
  if (!stat || stat.isSymbolicLink()) return false
  if (stat.isFile()) return true
  if (!stat.isDirectory() || lstatOrNull(join(git, 'commondir'))) return false
  return isValidHead(join(git, 'HEAD')) && !!lstatOrNull(join(git, 'objects')) && !!lstatOrNull(join(git, 'refs'))
}

/**
 * Whether git takes the workspace folder itself for a repository: it looks like one, and no .git
 * right inside it comes first. Its settings and hooks would then be used by git run anywhere in the
 * workspace, and the workspace keeps the sandbox's grant: sandboxed commands could change them.
 */
export function workspaceIsRepository(workspace: string): boolean {
  return looksLikeRepository(workspace) && !gitFolderComesFirst(workspace)
}

/**
 * Names right inside a repository folder through which git may start programs or read settings:
 * a link at or below one of them is removed from a bare repository's folder (one in a .git folder
 * always is: git never makes links there). Other links may belong to the user's own files.
 */
const GIT_STATE_NAMES = new Set([
  'hooks',
  'config',
  'config.worktree',
  'commondir',
  'modules',
  'worktrees',
  'rebase-merge',
  'rebase-apply',
  'sequencer'
])

function reviewGitFolder(
  gitDir: string,
  innerLinks: string[],
  ctx: ReviewContext,
  what: 'repository' | 'bare-repository' = 'repository'
): ProtectedEntryFinding {
  const finding: ProtectedEntryFinding = { path: gitDir, what, turnedOff: [], problems: [] }
  const quarantine = new Quarantine(gitDir, ctx.now ?? new Date())
  const inside = (path: string): string => relative(gitDir, path).split(/[\\/]+/).join('/')
  const attempt = (label: string, action: () => void): void => {
    try {
      action()
      finding.turnedOff.push(label)
    } catch (err) {
      finding.problems.push(`${label}: ${errorText(err)}`)
    }
  }
  const look = (label: string, action: () => void): void => {
    try {
      action()
    } catch (err) {
      finding.problems.push(`${label}: ${errorText(err)}`)
    }
  }

  // git never makes links inside .git; one leads to files sandboxed commands may still change
  for (const link of innerLinks) attempt(`link ${inside(link)}`, () => removeLink(link))

  const reviewOne = (dir: string, inSubmodule: boolean): void => {
    const prefix = dir === gitDir ? '' : `${inside(dir)}/`
    // Hooks: every file but git's *.sample ones runs (on Windows also with .exe and the like)
    const hooks = join(dir, 'hooks')
    look(`${prefix}hooks`, () => {
      if (!isRealDir(hooks)) return
      for (const entry of readdirSync(hooks, { withFileTypes: true })) {
        if (entry.isDirectory() || entry.name.toLowerCase().endsWith('.sample')) continue
        attempt(`${prefix}hooks/${entry.name}`, () => quarantine.move(join(hooks, entry.name), `${prefix}hooks/${entry.name}`))
      }
    })
    // Settings: only the ones git init and git clone write stay
    const config = join(dir, 'config')
    look(`${prefix}config`, () => {
      const stat = lstatOrNull(config)
      if (!stat) return
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
        attempt(`${prefix}config (not checked: ${stat.isFile() ? 'too large' : 'not a plain file'})`, () => {
          quarantine.move(config, `${prefix}config`)
          writeFileSync(config, '', 'utf8')
        })
        return
      }
      const parsed = parseGitConfig(readFileSync(config, 'utf8'))
      const submodule = inSubmodule ? { gitDir: dir, workspace: ctx.workspace } : undefined
      const dropped = parsed.entries.filter((entry) => !isSafeSetting(entry, submodule))
      if (dropped.length === 0 && parsed.unusual === 0) return
      const names = Array.from(new Set(dropped.map(settingName)))
      if (parsed.unusual > 0) names.push(`${parsed.unusual} line(s) git itself never writes`)
      attempt(`${prefix}config (${names.join(', ')})`, () => {
        quarantine.move(config, `${prefix}config`)
        writeFileSync(config, writeGitConfig(parsed.entries.filter((entry) => isSafeSetting(entry, submodule))), 'utf8')
      })
    })
    // commondir sends git to another folder for its settings and hooks; git init and clone never write one here
    const commondir = join(dir, 'commondir')
    if (lstatOrNull(commondir)) attempt(`${prefix}commondir`, () => quarantine.move(commondir, `${prefix}commondir`))
    // A rebase or cherry-pick left in progress: its to-do list may hold "exec" lines, which run on --continue
    for (const name of ['rebase-merge', 'rebase-apply', 'sequencer']) {
      const state = join(dir, name)
      if (lstatOrNull(state)) attempt(`${prefix}${name}`, () => quarantine.move(state, `${prefix}${name}`))
    }
    // Linked worktrees: theirs must lead back here
    const worktrees = join(dir, 'worktrees')
    look(`${prefix}worktrees`, () => {
      if (!isRealDir(worktrees)) return
      for (const name of readdirSync(worktrees)) {
        const worktree = join(worktrees, name)
        const pointer = join(worktree, 'commondir')
        if (!isRealDir(worktree) || !lstatOrNull(pointer)) continue
        let same = false
        try {
          const target = resolve(worktree, readFileSync(pointer, 'utf8').trim())
          same = realpathSync.native(target).toLowerCase() === realpathSync.native(dir).toLowerCase()
        } catch {
          same = false
        }
        if (!same) attempt(`${prefix}worktrees/${name}`, () => quarantine.move(worktree, `${prefix}worktrees/${name}`))
      }
    })
  }

  reviewOne(gitDir, false)
  look('modules', () => {
    for (const submodule of submoduleGitDirs(join(gitDir, 'modules'))) reviewOne(submodule, true)
  })
  if (finding.turnedOff.length > 0) finding.keptIn = quarantine.keptIn
  return finding
}

/** A .git file: "gitdir: <folder>" sends git there */
function reviewGitFile(file: string, ctx: ReviewContext): ProtectedEntryFinding {
  const finding: ProtectedEntryFinding = { path: file, what: 'git-pointer', turnedOff: [], problems: [] }
  let text: string
  try {
    if ((lstatOrNull(file)?.size ?? 0) > MAX_GIT_FILE_BYTES) return finding
    text = readFileSync(file, 'utf8')
  } catch (err) {
    finding.problems.push(errorText(err))
    return finding
  }
  // Anything else is not a git file to git: it stops there
  if (!text.startsWith('gitdir: ')) return finding
  const target = text.slice('gitdir: '.length).replace(/[\r\n]+$/, '')
  if (leadsSomewhereSealed(isAbsolute(target) ? target : resolve(dirname(file), target), ctx)) return finding
  const label = `pointer to ${target}`
  try {
    // Rewritten in place: the file keeps its sealed permissions; git now stops at it
    writeFileSync(
      file,
      `# Turned off by the command sandbox of Gemini Desktop Agent: it sent git to a folder sandboxed commands can still change.\n# It read: ${text.trim()}\n`,
      'utf8'
    )
    finding.turnedOff.push(label)
  } catch (err) {
    finding.problems.push(`${label}: ${errorText(err)}`)
  }
  return finding
}

/** A .git that is a link (junction or symbolic link) */
function reviewGitLink(link: string, ctx: ReviewContext): ProtectedEntryFinding {
  const finding: ProtectedEntryFinding = { path: link, what: 'git-pointer', turnedOff: [], problems: [] }
  if (leadsSomewhereSealed(link, ctx)) return finding
  let target = '?'
  try {
    target = realpathSync.native(link)
  } catch {
    // broken link
  }
  try {
    removeLink(link)
    finding.turnedOff.push(`link to ${target}`)
  } catch (err) {
    finding.problems.push(`link to ${target}: ${errorText(err)}`)
  }
  return finding
}

/**
 * Looks at what a seal found and turns off, in each ".git", what would start programs outside the
 * sandbox. Runs after the seal, when sandboxed commands can no longer change these entries.
 */
export function reviewSealedEntries(sealed: SealedEntry[], ctx: ReviewContext): ProtectedEntryFinding[] {
  const findings: ProtectedEntryFinding[] = []
  const tops = sealed.filter((entry) => entry.kind !== 'inner-link')
  for (const entry of tops) {
    const isGit = basename(entry.path).toLowerCase() === '.git'
    try {
      if (entry.kind === 'repo') {
        const innerLinks = sealed
          .filter(
            (inner) =>
              inner.kind === 'inner-link' &&
              isPathInside(inner.path, entry.path) &&
              GIT_STATE_NAMES.has(relative(entry.path, inner.path).split(/[\\/]+/)[0]!.toLowerCase())
          )
          .map((inner) => inner.path)
        findings.push(reviewGitFolder(entry.path, innerLinks, ctx, 'bare-repository'))
      } else if (!isGit) {
        findings.push({ path: entry.path, what: 'setting', turnedOff: [], problems: [] })
      } else if (entry.kind === 'dir') {
        const innerLinks = sealed
          .filter((inner) => inner.kind === 'inner-link' && isPathInside(inner.path, entry.path))
          .map((inner) => inner.path)
        findings.push(reviewGitFolder(entry.path, innerLinks, ctx))
      } else if (entry.kind === 'file') {
        findings.push(reviewGitFile(entry.path, ctx))
      } else {
        findings.push(reviewGitLink(entry.path, ctx))
      }
    } catch (err) {
      findings.push({
        path: entry.path,
        what: entry.kind === 'repo' ? 'bare-repository' : isGit ? 'repository' : 'setting',
        turnedOff: [],
        problems: [errorText(err)]
      })
    }
  }
  return findings
}

/**
 * The workspace folder itself made into a repository git finds (HEAD, objects and refs right in it).
 * It keeps the sandbox's grant, so it cannot be sealed like the folders below it. Unless a .git right
 * inside it comes first for git, its HEAD (and commondir) are moved away, into the workspace's own
 * disabled-by-sandbox folder, so git no longer takes the folder for a repository. Null when the
 * workspace is no such folder.
 */
export function reviewWorkspaceRoot(workspace: string, now = new Date()): ProtectedEntryFinding | null {
  if (!workspaceIsRepository(workspace)) return null
  const finding: ProtectedEntryFinding = { path: workspace, what: 'bare-repository', turnedOff: [], problems: [] }
  const quarantine = new Quarantine(workspace, now)
  for (const name of ['HEAD', 'commondir']) {
    const path = join(workspace, name)
    if (!lstatOrNull(path)) continue
    try {
      quarantine.move(path, name)
      finding.turnedOff.push(name)
    } catch (err) {
      finding.problems.push(`${name}: ${errorText(err)}`)
    }
  }
  if (finding.turnedOff.length > 0) finding.keptIn = quarantine.keptIn
  return finding
}

/**
 * What a seal found, left as it is: after a command the user let run outside the sandbox, whatever
 * it set up in a new ".git" is the user's to keep.
 */
export function listSealedEntries(sealed: SealedEntry[]): ProtectedEntryFinding[] {
  return sealed
    .filter((entry) => entry.kind !== 'inner-link')
    .map((entry): ProtectedEntryFinding => {
      const isGit = basename(entry.path).toLowerCase() === '.git'
      const what =
        entry.kind === 'repo' ? 'bare-repository' : !isGit ? 'setting' : entry.kind === 'dir' ? 'repository' : 'git-pointer'
      return { path: entry.path, what, turnedOff: [], problems: [] }
    })
}

// ---- telling the agent and the user --------------------------------------------------------------

/** Where an entry is, for messages: the repository's folder for a .git, relative to the workspace */
function placeOf(finding: ProtectedEntryFinding, workspace: string, separator: string): string {
  const target = finding.what === 'setting' || finding.what === 'bare-repository' ? finding.path : dirname(finding.path)
  const rel = relative(workspace, target)
  return rel === '' ? '' : rel.split(/[\\/]+/).join(separator)
}

function listOf(items: string[], max = 6): string {
  return items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} … (${items.length} in all)`
}

/**
 * What to tell the agent (English) and the user (Chinese) about entries a seal found; null when it
 * found none. when: found by the seal before a command (made since the last one) or after it.
 */
export function describeSealFindings(
  findings: ProtectedEntryFinding[],
  workspace: string,
  when: 'before' | 'after'
): { agent: string; user: string } | null {
  if (findings.length === 0) return null
  const agentLines: string[] = []
  const userLines: string[] = []
  let turnedOffAny = false
  for (const finding of findings) {
    const place = placeOf(finding, workspace, '/')
    const userPlace = placeOf(finding, workspace, '\\')
    const keptIn = finding.keptIn ? relative(workspace, finding.keptIn) : undefined
    if (finding.turnedOff.length > 0) turnedOffAny = true
    if (finding.what === 'repository') {
      const name = place ? `${place}/.git` : '.git (the workspace root)'
      agentLines.push(
        `- ${name}: a git repository.` +
          (finding.turnedOff.length > 0
            ? ` Turned off what would have started programs (or written files) outside the sandbox when git runs there: ${listOf(finding.turnedOff)} (kept in ${keptIn?.split(/[\\/]+/).join('/') ?? 'its .git folder'}).`
            : '')
      )
      const repo = userPlace ? `git 仓库「${userPlace}」` : '项目根目录的 git 仓库'
      userLines.push(
        finding.turnedOff.length > 0
          ? `${repo}里有会让 git 在沙箱外运行程序或写文件的东西（${listOf(finding.turnedOff)}），已经停用，原样放在「${keptIn ?? '.git'}」里。`
          : `出现了${userPlace ? ' ' : ''}${repo}，沙箱已收回对它的写权限：之后在沙箱里提交等改动仓库的操作，会先问你。`
      )
    } else if (finding.what === 'bare-repository' && !place) {
      // The workspace folder itself: it keeps the grant, its HEAD was moved away instead
      const kept = keptIn ?? 'disabled-by-sandbox'
      agentLines.push(
        '- The workspace folder itself: git took it for a repository of its own (HEAD, objects and refs right inside it), and would have used its settings and hooks.' +
          (finding.turnedOff.length > 0
            ? ` Moved ${listOf(finding.turnedOff)} away (kept in ${kept.split(/[\\/]+/).join('/')}), so git no longer does.`
            : '')
      )
      userLines.push(
        finding.turnedOff.length > 0
          ? `项目文件夹本身被做成了 git 仓库（HEAD、objects、refs 直接放在里面），已把 ${listOf(finding.turnedOff)} 挪到「${kept}」，git 不再把它当成仓库。`
          : '项目文件夹本身被做成了 git 仓库（HEAD、objects、refs 直接放在里面）。'
      )
    } else if (finding.what === 'bare-repository') {
      agentLines.push(
        `- ${place}: a folder git takes for a repository of its own (HEAD, objects and refs right inside it); git run in it or below it would use its settings and hooks. Sandboxed commands can no longer change anything in it.` +
          (finding.turnedOff.length > 0
            ? ` Turned off what would have started programs (or written files) outside the sandbox when git runs there: ${listOf(finding.turnedOff)} (kept in ${keptIn?.split(/[\\/]+/).join('/') ?? 'that folder'}).`
            : '')
      )
      const folder = `文件夹「${userPlace}」被做成了 git 仓库（HEAD、objects、refs 直接放在里面），沙箱已收回对整个文件夹的写权限`
      userLines.push(
        finding.turnedOff.length > 0
          ? `${folder}；里面会让 git 在沙箱外运行程序或写文件的东西（${listOf(finding.turnedOff)}）已经停用，原样放在「${keptIn ?? userPlace}」里。`
          : `${folder}：之后在沙箱里改它，会先问你。`
      )
    } else if (finding.what === 'git-pointer') {
      const name = place ? `${place}/.git` : '.git'
      agentLines.push(
        `- ${name}: points git to another folder.` +
          (finding.turnedOff.length > 0 ? ` That folder can still be changed by sandboxed commands, so it was turned off (${listOf(finding.turnedOff)}).` : '')
      )
      userLines.push(
        finding.turnedOff.length > 0
          ? `「${userPlace ? `${userPlace}\\` : ''}.git」把 git 指向了沙箱还能改的地方，已经停用。`
          : `出现了「${userPlace ? `${userPlace}\\` : ''}.git」，沙箱已收回对它的写权限。`
      )
    } else {
      agentLines.push(`- ${place}: one of this app's own settings (hooks, MCP servers or rules).`)
      userLines.push(`出现了本应用的设置「${userPlace}」，沙箱已收回对它的写权限。`)
    }
    for (const problem of finding.problems) {
      agentLines.push(`  Could not turn off: ${problem}`)
      userLines.push(`没能停用：${problem}`)
    }
  }
  const agentHead =
    when === 'after'
      ? '[Sandbox] These protected entries appeared in the workspace while this command ran (made by it, or by something running at the same time). They inherited write access for sandboxed commands; the sandbox took it away, so commands in the sandbox can no longer change them:'
      : '[Sandbox] Before this command started, the sandbox found protected entries that appeared since its last check (made by an earlier sandboxed command still running, or by the user) and took their write access for sandboxed commands away:'
  const agentTail = [
    ...(findings.some((finding) => finding.what !== 'setting')
      ? [
          'Git commands that change these repositories (commit, checkout, pull, ...) are blocked in the sandbox from now on; run them with RunOutsideSandbox: true (the user is asked).'
        ]
      : []),
    ...(turnedOffAny
      ? [
          'Never set up git hooks, git settings that start programs, pointers to other folders, or repositories without a .git folder (git init --bare) from inside the sandbox. If the user wants them, do that step with RunOutsideSandbox: true.'
        ]
      : [])
  ]
  const userHead = when === 'after' ? '沙箱：命令运行后，' : '沙箱：上次检查之后，'
  return {
    agent: [agentHead, ...agentLines, ...agentTail].join('\n'),
    user: userLines.map((line, i) => (i === 0 ? `${userHead}${line}` : line)).join('\n')
  }
}
