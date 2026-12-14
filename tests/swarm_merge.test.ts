import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GitWorktreeManager, type WorktreeChangedFile } from '@main/swarm/worktreeManager'
import { findProgramOnPath } from '@main/tools/shellProcess'

const gitProgram = findProgramOnPath('git')
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync(gitProgram!, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    encoding: 'utf8'
  })
}

/** Sorted by path, the same in every locale */
const byPath = (files: WorktreeChangedFile[]): WorktreeChangedFile[] =>
  [...files].sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))

/**
 * A repository with one commit and a swarm worker on its own branch, cut from it. `withGit: false`
 * makes the workspace an ordinary folder, which the worker gets a copy of.
 */
async function setup(withGit = true, initialBinary?: Buffer) {
  const root = mkdtempSync(join(tmpdir(), 'gda-merge-'))
  tempDirs.push(root)
  const base = join(root, 'proj')
  mkdirSync(base)
  writeFileSync(join(base, '说明.txt'), '旧说明\n')
  writeFileSync(join(base, 'old.txt'), '要改名的文件\n')
  writeFileSync(join(base, 'main.txt'), 'main v1\n')
  if (initialBinary) writeFileSync(join(base, 'sample.bin'), initialBinary)
  if (withGit) {
    git(base, 'init', '-q')
    git(base, 'config', 'core.autocrlf', 'false')
    git(base, 'add', '-A')
    git(base, 'commit', '-q', '-m', 'init')
  }

  const manager = new GitWorktreeManager(join(root, 'data'))
  const worker = await manager.allocateWorkspace({
    baseWorkspacePath: base,
    scopeId: 'scope1',
    agentName: 'worker',
    mode: 'branch'
  })
  expect(Boolean(worker.branchName)).toBe(withGit)
  // The worker edits a file with a Chinese name and renames another
  writeFileSync(join(worker.effectiveWorkspacePath, '说明.txt'), '新说明\n')
  renameSync(join(worker.effectiveWorkspacePath, 'old.txt'), join(worker.effectiveWorkspacePath, 'new.txt'))
  const mergeOpts = {
    baseWorkspacePath: base,
    effectiveWorkspacePath: worker.effectiveWorkspacePath,
    branchName: worker.branchName,
    workerName: 'worker'
  }
  return { base, manager, mergeOpts }
}

const EXPECTED_CHANGES: WorktreeChangedFile[] = [
  { status: 'added', relativePath: 'new.txt' },
  { status: 'deleted', relativePath: 'old.txt' },
  { status: 'modified', relativePath: '说明.txt' }
]

/** A repository with notes.txt (five lines, in `eol` as checked out) and a swarm worker cut from it */
async function setupNotes(eol: '\n' | '\r\n') {
  const root = mkdtempSync(join(tmpdir(), 'gda-merge-3way-'))
  tempDirs.push(root)
  const base = join(root, 'proj')
  mkdirSync(base)
  git(base, 'init', '-q')
  // CRLF: as git checks text files out on Windows, while the repository keeps LF
  git(base, 'config', 'core.autocrlf', eol === '\r\n' ? 'true' : 'false')
  const lines = (...items: string[]): string => items.map((item) => item + eol).join('')
  writeFileSync(join(base, 'notes.txt'), lines('one', 'two', 'three', 'four', 'five'))
  git(base, 'add', '-A')
  git(base, 'commit', '-q', '-m', 'init')

  const manager = new GitWorktreeManager(join(root, 'data'))
  const worker = await manager.allocateWorkspace({
    baseWorkspacePath: base,
    scopeId: 'scope1',
    agentName: 'worker',
    mode: 'branch'
  })
  const workerFile = join(worker.effectiveWorkspacePath, 'notes.txt')
  expect(readFileSync(workerFile, 'utf8')).toBe(lines('one', 'two', 'three', 'four', 'five'))
  const mergeOpts = {
    baseWorkspacePath: base,
    effectiveWorkspacePath: worker.effectiveWorkspacePath,
    branchName: worker.branchName,
    workerName: 'worker'
  }
  return { base, workerFile, lines, manager, mergeOpts }
}

describe.skipIf(!gitProgram)('Swarm: merging a worker back', () => {
  for (const action of ['modify', 'delete'] as const) {
    it(`preserves a local binary LF → CRLF byte edit when the worker wants to ${action} the file`, async () => {
      const { base, manager, mergeOpts } = await setup(true, Buffer.from([0, 65, 10, 66]))
      const local = Buffer.from([0, 65, 13, 10, 66])
      const workerFile = join(mergeOpts.effectiveWorkspacePath, 'sample.bin')
      writeFileSync(join(base, 'sample.bin'), local)
      if (action === 'delete') rmSync(workerFile)
      else writeFileSync(workerFile, Buffer.from([0, 88, 10, 66]))

      const result = await manager.mergeWorkspaceToBase(mergeOpts)
      expect(result.ok).toBe(false)
      expect(result.conflicts.some((f) => f.startsWith('sample.bin'))).toBe(true)
      expect(readFileSync(join(base, 'sample.bin'))).toEqual(local)
    }, 60_000)
  }

  it("brings over a Chinese file name and a rename, and leaves the main workspace's own uncommitted work alone", async () => {
    const { base, manager, mergeOpts } = await setup()
    // Uncommitted work in the main workspace: a changed file and a new one
    writeFileSync(join(base, 'main.txt'), 'main v2, not committed\n')
    writeFileSync(join(base, 'draft.txt'), 'draft\n')

    const preview = await manager.mergeWorkspaceToBase({ ...mergeOpts, dryRun: true })
    expect(byPath(preview.changedFiles)).toEqual(EXPECTED_CHANGES)

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(EXPECTED_CHANGES)
    expect(readFileSync(join(base, '说明.txt'), 'utf8')).toBe('新说明\n')
    expect(existsSync(join(base, 'old.txt'))).toBe(false)
    expect(readFileSync(join(base, 'new.txt'), 'utf8')).toBe('要改名的文件\n')
    expect(readFileSync(join(base, 'main.txt'), 'utf8')).toBe('main v2, not committed\n')
    expect(readFileSync(join(base, 'draft.txt'), 'utf8')).toBe('draft\n')
  }, 60_000)

  it('reports the same files when the main workspace is clean and git merges them', async () => {
    const { base, manager, mergeOpts } = await setup()
    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-merge' })
    expect(byPath(result.changedFiles)).toEqual(EXPECTED_CHANGES)
    expect(readFileSync(join(base, '说明.txt'), 'utf8')).toBe('新说明\n')
    expect(existsSync(join(base, 'old.txt'))).toBe(false)
    expect(existsSync(join(base, 'new.txt'))).toBe(true)
  }, 60_000)

  for (const eol of ['\n', '\r\n'] as const) {
    it(`merges the worker's and the main workspace's edits of one file line by line (${eol === '\n' ? 'LF' : 'CRLF'})`, async () => {
      const { base, workerFile, lines, manager, mergeOpts } = await setupNotes(eol)
      writeFileSync(workerFile, lines('one', 'two', 'three', 'four', 'five (worker)'))
      writeFileSync(join(base, 'notes.txt'), lines('one (main)', 'two', 'three', 'four', 'five'))

      const result = await manager.mergeWorkspaceToBase(mergeOpts)
      expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
      expect(readFileSync(join(base, 'notes.txt'), 'utf8')).toBe(lines('one (main)', 'two', 'three', 'four', 'five (worker)'))
    }, 60_000)
  }

  for (const eol of ['\n', '\r\n'] as const) {
    it(`keeps the main workspace's edit of nothing but white space when the worker edits that file too (${eol === '\n' ? 'LF' : 'CRLF'})`, async () => {
      const { base, workerFile, lines, manager, mergeOpts } = await setupNotes(eol)
      writeFileSync(workerFile, lines('one', 'two', 'three (worker)', 'four', 'five'))
      // The first line indented, a blank line at the end
      writeFileSync(join(base, 'notes.txt'), lines('  one', 'two', 'three', 'four', 'five', ''))

      const result = await manager.mergeWorkspaceToBase(mergeOpts)
      expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
      expect(readFileSync(join(base, 'notes.txt'), 'utf8')).toBe(lines('  one', 'two', 'three (worker)', 'four', 'five', ''))
    }, 60_000)
  }

  it("carries the main workspace's edit of a file, white space only, over to the worker's new name for it", async () => {
    const { base, manager, mergeOpts } = await setup()
    writeFileSync(join(base, 'old.txt'), '  要改名的文件\n\n')

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(EXPECTED_CHANGES)
    expect(existsSync(join(base, 'old.txt'))).toBe(false)
    expect(readFileSync(join(base, 'new.txt'), 'utf8')).toBe('  要改名的文件\n\n')
    expect(readFileSync(join(base, '说明.txt'), 'utf8')).toBe('新说明\n')
  }, 60_000)

  it("merges the main workspace's edit of a file with the worker's rename and edit of it", async () => {
    const { base, workerFile, lines, manager, mergeOpts } = await setupNotes('\n')
    renameSync(workerFile, join(dirname(workerFile), 'renamed.txt'))
    writeFileSync(join(dirname(workerFile), 'renamed.txt'), lines('one', 'two', 'three', 'four', 'five (worker)'))
    writeFileSync(join(base, 'notes.txt'), lines('one (main)', 'two', 'three', 'four', 'five'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
    expect(namesIn(base)).toEqual(['.git', 'renamed.txt'])
    expect(readFileSync(join(base, 'renamed.txt'), 'utf8')).toBe(lines('one (main)', 'two', 'three', 'four', 'five (worker)'))
  }, 60_000)

  it('does not bring back, under its new name, a file the worker renamed and the main workspace deleted', async () => {
    const { base, manager, mergeOpts } = await setup()
    rmSync(join(base, 'old.txt'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: false, strategy: 'git-file-sync' })
    expect(result.conflicts).toEqual(['new.txt (renamed from old.txt by worker, deleted in main workspace)'])
    expect(result.changedFiles).toEqual([{ status: 'modified', relativePath: '说明.txt' }])
    expect(namesIn(base)).toEqual(['.git', 'main.txt', '说明.txt'])
    expect(readFileSync(join(base, '说明.txt'), 'utf8')).toBe('新说明\n')
  }, 60_000)

  it('keeps the main workspace version of a rename it made itself too', async () => {
    const { base, manager, mergeOpts } = await setup()
    renameSync(join(base, 'old.txt'), join(base, 'new.txt'))
    writeFileSync(join(base, 'new.txt'), '要改名的文件，主工作区也改了\n')

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
    expect(namesIn(base)).toEqual(['.git', 'main.txt', 'new.txt', '说明.txt'])
    expect(readFileSync(join(base, 'new.txt'), 'utf8')).toBe('要改名的文件，主工作区也改了\n')
  }, 60_000)

  it('does not rename a file onto one the main workspace has of its own under the new name', async () => {
    const { base, manager, mergeOpts } = await setup()
    writeFileSync(join(base, 'new.txt'), '主工作区自己的文件\n')

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: false, strategy: 'git-file-sync' })
    expect(result.conflicts).toEqual(['new.txt (renamed from old.txt by worker, but the main workspace has its own new.txt)'])
    expect(readFileSync(join(base, 'old.txt'), 'utf8')).toBe('要改名的文件\n')
    expect(readFileSync(join(base, 'new.txt'), 'utf8')).toBe('主工作区自己的文件\n')
  }, 60_000)
})

describe('Swarm: merging a worker back into a workspace without git', () => {
  it('does not bring back, under its new name, a file the worker renamed and the main workspace deleted', async () => {
    const { base, manager, mergeOpts } = await setup(false)
    rmSync(join(base, 'old.txt'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: false, strategy: 'dir-sync' })
    expect(result.conflicts).toEqual(['new.txt (renamed from old.txt by worker, deleted in main workspace)'])
    expect(result.changedFiles).toEqual([{ status: 'modified', relativePath: '说明.txt' }])
    expect(namesIn(base)).toEqual(['main.txt', '说明.txt'])
    expect(readFileSync(join(base, '说明.txt'), 'utf8')).toBe('新说明\n')
  }, 60_000)

  it("carries the main workspace's edit of a file over to the worker's new name for it", async () => {
    const { base, manager, mergeOpts } = await setup(false)
    writeFileSync(join(base, 'old.txt'), '要改名的文件，主工作区改了\n')

    const preview = await manager.mergeWorkspaceToBase({ ...mergeOpts, dryRun: true })
    expect(byPath(preview.changedFiles)).toEqual(EXPECTED_CHANGES)

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(EXPECTED_CHANGES)
    expect(namesIn(base)).toEqual(['main.txt', 'new.txt', '说明.txt'])
    expect(readFileSync(join(base, 'new.txt'), 'utf8')).toBe('要改名的文件，主工作区改了\n')
    expect(readFileSync(join(base, '说明.txt'), 'utf8')).toBe('新说明\n')
  }, 60_000)
})

const STORY = Array.from({ length: 10 }, (_, i) => `第 ${i + 1} 行\n`).join('')
const STORY_BY_WORKER = STORY.replace('第 5 行', '第 5 行，worker 改了')

/**
 * A workspace without git with story.txt (`original`: ten lines), and a swarm worker cut from it
 * that renames it to chapter.txt and changes it (to `changed`: one line).
 */
async function setupEditedRename(original = STORY, changed = STORY_BY_WORKER) {
  const root = mkdtempSync(join(tmpdir(), 'gda-merge-edited-'))
  tempDirs.push(root)
  const base = join(root, 'proj')
  mkdirSync(base)
  writeFileSync(join(base, 'story.txt'), original)
  writeFileSync(join(base, 'main.txt'), 'main v1\n')

  const manager = new GitWorktreeManager(join(root, 'data'))
  const worker = await manager.allocateWorkspace({
    baseWorkspacePath: base,
    scopeId: 'scope1',
    agentName: 'worker',
    mode: 'branch'
  })
  expect(worker.branchName).toBeUndefined()
  const ws = worker.effectiveWorkspacePath
  rmSync(join(ws, 'story.txt'))
  writeFileSync(join(ws, 'chapter.txt'), changed)
  const mergeOpts = {
    baseWorkspacePath: base,
    effectiveWorkspacePath: ws,
    branchName: worker.branchName,
    workerName: 'worker'
  }
  return { base, ws, manager, mergeOpts }
}

describe('Swarm: a file the worker renamed and changed, in a workspace without git', () => {
  it('moves it, as a deletion plus an addition, when the main workspace left the file alone', async () => {
    const { base, manager, mergeOpts } = await setupEditedRename()

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual([
      { status: 'added', relativePath: 'chapter.txt' },
      { status: 'deleted', relativePath: 'story.txt' }
    ])
    expect(namesIn(base)).toEqual(['chapter.txt', 'main.txt'])
    expect(readFileSync(join(base, 'chapter.txt'), 'utf8')).toBe(STORY_BY_WORKER)
  }, 60_000)

  it('does not bring it back under its new name when the main workspace deleted it', async () => {
    const { base, manager, mergeOpts } = await setupEditedRename()
    rmSync(join(base, 'story.txt'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: false, strategy: 'dir-sync' })
    expect(result.conflicts).toEqual(['chapter.txt (renamed from story.txt by worker, deleted in main workspace)'])
    expect(result.changedFiles).toEqual([])
    expect(namesIn(base)).toEqual(['main.txt'])
  }, 60_000)

  it('leaves both files alone when the main workspace changed the file too', async () => {
    const { base, manager, mergeOpts } = await setupEditedRename()
    const ours = STORY.replace('第 9 行', '第 9 行，主工作区改了')
    writeFileSync(join(base, 'story.txt'), ours)

    const preview = await manager.mergeWorkspaceToBase({ ...mergeOpts, dryRun: true })
    expect(preview.conflicts).toEqual([
      'chapter.txt (renamed from story.txt and changed by worker, story.txt changed in main workspace too)'
    ])
    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result.ok).toBe(false)
    expect(result.conflicts).toEqual(preview.conflicts)
    expect(result.changedFiles).toEqual([])
    expect(namesIn(base)).toEqual(['main.txt', 'story.txt'])
    expect(readFileSync(join(base, 'story.txt'), 'utf8')).toBe(ours)
  }, 60_000)

  it("brings the worker's change over when the main workspace made the same rename", async () => {
    const { base, manager, mergeOpts } = await setupEditedRename()
    renameSync(join(base, 'story.txt'), join(base, 'chapter.txt'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(result.changedFiles).toEqual([{ status: 'modified', relativePath: 'chapter.txt' }])
    expect(namesIn(base)).toEqual(['chapter.txt', 'main.txt'])
    expect(readFileSync(join(base, 'chapter.txt'), 'utf8')).toBe(STORY_BY_WORKER)
  }, 60_000)

  it('finds a long file too, where it compares a sample of the lines', async () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line ${i}\n`)
    const changed = lines.map((line, i) => (i >= 100 && i < 150 ? `changed ${i}\n` : line))
    const { base, manager, mergeOpts } = await setupEditedRename(lines.join(''), changed.join(''))
    rmSync(join(base, 'story.txt'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result.conflicts).toEqual(['chapter.txt (renamed from story.txt by worker, deleted in main workspace)'])
    expect(namesIn(base)).toEqual(['main.txt'])
  }, 60_000)

  it('does not take a new file for the renamed one when they have little in common', async () => {
    const { base, ws, manager, mergeOpts } = await setupEditedRename()
    const other = ['第 1 行', '第 2 行', ...Array.from({ length: 8 }, (_, i) => `另一篇 ${i}`)]
    writeFileSync(join(ws, 'chapter.txt'), other.map((line) => `${line}\n`).join(''))
    rmSync(join(base, 'story.txt'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(result.changedFiles).toEqual([{ status: 'added', relativePath: 'chapter.txt' }])
    expect(namesIn(base)).toEqual(['chapter.txt', 'main.txt'])
  }, 60_000)

  it('still merges with a baseline written before it kept lines (hashes alone)', async () => {
    const { base, ws, manager, mergeOpts } = await setupEditedRename()
    const manifestPath = join(ws, '.gda-baseline.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version: number; hashes: Record<string, string> }
    expect(manifest.version).toBe(2)
    writeFileSync(manifestPath, JSON.stringify(manifest.hashes, null, 2))
    writeFileSync(join(base, 'main.txt'), 'main v2\n')

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual([
      { status: 'added', relativePath: 'chapter.txt' },
      { status: 'deleted', relativePath: 'story.txt' }
    ])
    expect(readFileSync(join(base, 'main.txt'), 'utf8')).toBe('main v2\n')
  }, 60_000)
})

describe.skipIf(!gitProgram)('Swarm: a workspace made into a bare repository', () => {
  it('copies the folder instead of using the repository, whose settings a command may have written', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gda-merge-bare-'))
    tempDirs.push(root)
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'a.txt'), 'a\n')
    git(source, 'init', '-q')
    git(source, 'add', '-A')
    git(source, 'commit', '-q', '-m', 'init')
    // HEAD, objects and refs straight in the workspace folder, and no .git: looking for a
    // repository, git takes the folder itself for one, config and all
    const base = join(root, 'proj')
    git(root, 'clone', '-q', '--bare', source, base)

    const manager = new GitWorktreeManager(join(root, 'data'))
    const worker = await manager.allocateWorkspace({
      baseWorkspacePath: base,
      scopeId: 'scope1',
      agentName: 'worker',
      mode: 'branch'
    })
    expect(worker.branchName).toBeUndefined()
    expect(existsSync(join(base, 'worktrees'))).toBe(false)
  }, 60_000)
})

/** Whether the temp folder's file system takes "probe.txt" and "PROBE.TXT" for one file (Windows, macOS) */
function tempIgnoresCase(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'gda-case-'))
  try {
    writeFileSync(join(dir, 'probe.txt'), '')
    return existsSync(join(dir, 'PROBE.TXT'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const DOCS = 'line 1\nline 2\nline 3\nline 4\nline 5\n'
const CASE_RENAME: WorktreeChangedFile[] = [
  { status: 'added', relativePath: 'Docs.txt' },
  { status: 'deleted', relativePath: 'docs.txt' }
]
const namesIn = (dir: string): string[] => readdirSync(dir).sort()
const tracked = (dir: string): string[] => git(dir, 'ls-files').split('\n').filter(Boolean)

/**
 * A workspace with docs.txt, and a swarm worker cut from it that renames it to Docs.txt: with
 * `git mv`, or on disk only (git does not notice that where case is ignored). `withGit: false`
 * makes the workspace an ordinary folder, which the worker gets a copy of.
 */
async function setupCaseRename(how: 'git mv' | 'on disk', withGit = true) {
  const root = mkdtempSync(join(tmpdir(), 'gda-merge-case-'))
  tempDirs.push(root)
  const base = join(root, 'proj')
  mkdirSync(base)
  writeFileSync(join(base, 'docs.txt'), DOCS)
  writeFileSync(join(base, 'main.txt'), 'main v1\n')
  if (withGit) {
    git(base, 'init', '-q')
    git(base, 'config', 'core.autocrlf', 'false')
    git(base, 'add', '-A')
    git(base, 'commit', '-q', '-m', 'init')
  }

  const manager = new GitWorktreeManager(join(root, 'data'))
  const worker = await manager.allocateWorkspace({
    baseWorkspacePath: base,
    scopeId: 'scope1',
    agentName: 'worker',
    mode: 'branch'
  })
  expect(Boolean(worker.branchName)).toBe(withGit)
  const ws = worker.effectiveWorkspacePath
  if (how === 'git mv') git(ws, 'mv', 'docs.txt', 'Docs.txt')
  else renameSync(join(ws, 'docs.txt'), join(ws, 'Docs.txt'))
  expect(readdirSync(ws)).toContain('Docs.txt')
  const mergeOpts = {
    baseWorkspacePath: base,
    effectiveWorkspacePath: ws,
    branchName: worker.branchName,
    workerName: 'worker'
  }
  return { base, ws, manager, mergeOpts }
}

describe.skipIf(!gitProgram || !tempIgnoresCase())('Swarm: a rename that only changes letter case', () => {
  for (const how of ['git mv', 'on disk'] as const) {
    it(`keeps the file when the main workspace has uncommitted work (renamed ${how})`, async () => {
      const { base, manager, mergeOpts } = await setupCaseRename(how)
      writeFileSync(join(base, 'main.txt'), 'main v2, not committed\n')

      const preview = await manager.mergeWorkspaceToBase({ ...mergeOpts, dryRun: true })
      expect(byPath(preview.changedFiles)).toEqual(CASE_RENAME)

      const result = await manager.mergeWorkspaceToBase(mergeOpts)
      expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
      expect(byPath(result.changedFiles)).toEqual(CASE_RENAME)
      expect(namesIn(base)).toEqual(['.git', 'Docs.txt', 'main.txt'])
      expect(readFileSync(join(base, 'Docs.txt'), 'utf8')).toBe(DOCS)
      expect(readFileSync(join(base, 'main.txt'), 'utf8')).toBe('main v2, not committed\n')
      // git itself would not notice the new spelling here: the merge tells it
      expect(tracked(base)).toEqual(['Docs.txt', 'main.txt'])
    }, 60_000)
  }

  it("merges the worker's edit with the main workspace's own uncommitted edit of that file", async () => {
    const { base, ws, manager, mergeOpts } = await setupCaseRename('on disk')
    writeFileSync(join(ws, 'Docs.txt'), DOCS.replace('line 5', 'line 5 (worker)'))
    writeFileSync(join(base, 'docs.txt'), DOCS.replace('line 1', 'line 1 (main)'))

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
    expect(namesIn(base)).toEqual(['.git', 'Docs.txt', 'main.txt'])
    expect(readFileSync(join(base, 'Docs.txt'), 'utf8')).toBe(
      DOCS.replace('line 1', 'line 1 (main)').replace('line 5', 'line 5 (worker)')
    )
  }, 60_000)

  it("keeps the main workspace's edit of nothing but white space when the worker only renamed the file", async () => {
    const { base, manager, mergeOpts } = await setupCaseRename('on disk')
    const edited = `  ${DOCS}\n`
    writeFileSync(join(base, 'docs.txt'), edited)

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
    expect(namesIn(base)).toEqual(['.git', 'Docs.txt', 'main.txt'])
    expect(readFileSync(join(base, 'Docs.txt'), 'utf8')).toBe(edited)
  }, 60_000)

  it('lets git merge it when the main workspace is clean', async () => {
    const { base, manager, mergeOpts } = await setupCaseRename('on disk')
    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-merge', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(CASE_RENAME)
    expect(namesIn(base)).toEqual(['.git', 'Docs.txt', 'main.txt'])
    expect(readFileSync(join(base, 'Docs.txt'), 'utf8')).toBe(DOCS)
    expect(tracked(base)).toEqual(['Docs.txt', 'main.txt'])
  }, 60_000)

  it('keeps the file in a workspace without git', async () => {
    const { base, manager, mergeOpts } = await setupCaseRename('on disk', false)
    const preview = await manager.mergeWorkspaceToBase({ ...mergeOpts, dryRun: true })
    expect(byPath(preview.changedFiles)).toEqual(CASE_RENAME)

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(CASE_RENAME)
    expect(namesIn(base)).toEqual(['Docs.txt', 'main.txt'])
    expect(readFileSync(join(base, 'Docs.txt'), 'utf8')).toBe(DOCS)
  }, 60_000)

  it("keeps the main workspace's edit under the new name in a workspace without git", async () => {
    const { base, manager, mergeOpts } = await setupCaseRename('on disk', false)
    writeFileSync(join(base, 'docs.txt'), 'main edit\n')

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(CASE_RENAME)
    expect(namesIn(base)).toEqual(['Docs.txt', 'main.txt'])
    expect(readFileSync(join(base, 'Docs.txt'), 'utf8')).toBe('main edit\n')
  }, 60_000)

  it('leaves the file alone in a workspace without git when the worker changed it too and the main workspace did', async () => {
    const { base, ws, manager, mergeOpts } = await setupCaseRename('on disk', false)
    writeFileSync(join(ws, 'Docs.txt'), 'worker edit\n')
    writeFileSync(join(base, 'docs.txt'), 'main edit\n')

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result.ok).toBe(false)
    expect(result.conflicts.join('\n')).toContain('docs.txt')
    expect(result.conflicts.join('\n')).toContain('Docs.txt')
    expect(result.changedFiles).toEqual([])
    expect(namesIn(base)).toEqual(['docs.txt', 'main.txt'])
    expect(readFileSync(join(base, 'docs.txt'), 'utf8')).toBe('main edit\n')
  }, 60_000)

  for (const withGit of [true, false]) {
    it(`does not bring back a file the main workspace deleted (${withGit ? 'git' : 'no git'})`, async () => {
      const { base, manager, mergeOpts } = await setupCaseRename('on disk', withGit)
      rmSync(join(base, 'docs.txt'))
      writeFileSync(join(base, 'main.txt'), 'main v2, not committed\n')

      const result = await manager.mergeWorkspaceToBase(mergeOpts)
      expect(result).toMatchObject({ ok: false, strategy: withGit ? 'git-file-sync' : 'dir-sync' })
      expect(result.conflicts).toEqual(['Docs.txt (renamed from docs.txt by worker, deleted in main workspace)'])
      expect(namesIn(base)).toEqual(withGit ? ['.git', 'main.txt'] : ['main.txt'])
    }, 60_000)
  }
})

/** Renames on disk through a temporary name: where case is ignored, a direct rename may change nothing */
function renameCase(from: string, to: string): void {
  renameSync(from, `${from}-tmp`)
  renameSync(`${from}-tmp`, to)
}

/**
 * A workspace with the folder Docs (a.txt, b.txt and Sub/c.txt), and a swarm worker cut from it that
 * renames Docs to docs and Sub to sub, on disk (`git mv` cannot rename a folder to another case on
 * Windows). `withGit: false` makes the workspace an ordinary folder, which the worker gets a copy of.
 */
async function setupFolderRename(withGit = true) {
  const root = mkdtempSync(join(tmpdir(), 'gda-merge-folder-'))
  tempDirs.push(root)
  const base = join(root, 'proj')
  mkdirSync(join(base, 'Docs', 'Sub'), { recursive: true })
  writeFileSync(join(base, 'Docs', 'a.txt'), DOCS)
  writeFileSync(join(base, 'Docs', 'b.txt'), 'b\n')
  writeFileSync(join(base, 'Docs', 'Sub', 'c.txt'), 'c\n')
  writeFileSync(join(base, 'main.txt'), 'main v1\n')
  writeFileSync(join(base, '.gitignore'), '*.log\n')
  if (withGit) {
    git(base, 'init', '-q')
    git(base, 'config', 'core.autocrlf', 'false')
    git(base, 'add', '-A')
    git(base, 'commit', '-q', '-m', 'init')
  }

  const manager = new GitWorktreeManager(join(root, 'data'))
  const worker = await manager.allocateWorkspace({
    baseWorkspacePath: base,
    scopeId: 'scope1',
    agentName: 'worker',
    mode: 'branch'
  })
  const ws = worker.effectiveWorkspacePath
  renameCase(join(ws, 'Docs'), join(ws, 'docs'))
  renameCase(join(ws, 'docs', 'Sub'), join(ws, 'docs', 'sub'))
  expect(namesIn(ws)).toContain('docs')
  expect(namesIn(join(ws, 'docs'))).toContain('sub')
  const mergeOpts = {
    baseWorkspacePath: base,
    effectiveWorkspacePath: ws,
    branchName: worker.branchName,
    workerName: 'worker'
  }
  return { base, ws, manager, mergeOpts }
}

const FOLDER_RENAME: WorktreeChangedFile[] = byPath([
  { status: 'deleted', relativePath: 'Docs/a.txt' },
  { status: 'deleted', relativePath: 'Docs/b.txt' },
  { status: 'deleted', relativePath: 'Docs/Sub/c.txt' },
  { status: 'added', relativePath: 'docs/a.txt' },
  { status: 'added', relativePath: 'docs/b.txt' },
  { status: 'added', relativePath: 'docs/sub/c.txt' }
])

describe.skipIf(!gitProgram || !tempIgnoresCase())('Swarm: a folder renamed only in letter case', () => {
  it('renames the folder itself, and git files everything in it under the new name (uncommitted work in the main workspace)', async () => {
    const { base, manager, mergeOpts } = await setupFolderRename()
    // Committed in the main workspace after the worker started: the worker never saw it
    writeFileSync(join(base, 'Docs', 'mine.txt'), 'mine\n')
    git(base, 'add', '-A')
    git(base, 'commit', '-q', '-m', 'mine')
    // Not committed: an edit, and a file git does not track
    writeFileSync(join(base, 'main.txt'), 'main v2, not committed\n')
    writeFileSync(join(base, 'Docs', 'draft.txt'), 'draft\n')

    const preview = await manager.mergeWorkspaceToBase({ ...mergeOpts, dryRun: true })
    expect(byPath(preview.changedFiles)).toEqual(FOLDER_RENAME)

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-file-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(FOLDER_RENAME)
    expect(namesIn(base)).toEqual(['.git', '.gitignore', 'docs', 'main.txt'])
    expect(namesIn(join(base, 'docs'))).toEqual(['a.txt', 'b.txt', 'draft.txt', 'mine.txt', 'sub'])
    expect(namesIn(join(base, 'docs', 'sub'))).toEqual(['c.txt'])
    expect(readFileSync(join(base, 'docs', 'a.txt'), 'utf8')).toBe(DOCS)
    expect(readFileSync(join(base, 'docs', 'draft.txt'), 'utf8')).toBe('draft\n')
    expect(readFileSync(join(base, 'main.txt'), 'utf8')).toBe('main v2, not committed\n')
    expect(tracked(base)).toEqual(['.gitignore', 'docs/a.txt', 'docs/b.txt', 'docs/mine.txt', 'docs/sub/c.txt', 'main.txt'])
    // git sees the renames (staged), the uncommitted edit and the new file, nothing missing
    expect(git(base, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([
      ' M main.txt',
      '?? docs/draft.txt',
      'R  Docs/Sub/c.txt -> docs/sub/c.txt',
      'R  Docs/a.txt -> docs/a.txt',
      'R  Docs/b.txt -> docs/b.txt',
      'R  Docs/mine.txt -> docs/mine.txt'
    ])
  }, 60_000)

  it('renames the folder on disk too when git merges it and an ignored file kept the folder', async () => {
    const { base, manager, mergeOpts } = await setupFolderRename()
    // Ignored, so the main workspace still counts as clean
    writeFileSync(join(base, 'Docs', 'build.log'), 'log\n')

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'git-merge', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(FOLDER_RENAME)
    expect(namesIn(base)).toEqual(['.git', '.gitignore', 'docs', 'main.txt'])
    expect(namesIn(join(base, 'docs'))).toEqual(['a.txt', 'b.txt', 'build.log', 'sub'])
    expect(tracked(base)).toEqual(['.gitignore', 'docs/a.txt', 'docs/b.txt', 'docs/sub/c.txt', 'main.txt'])
    expect(git(base, 'status', '--porcelain')).toBe('')
  }, 60_000)

  it('renames the folder in a workspace without git', async () => {
    const { base, manager, mergeOpts } = await setupFolderRename(false)

    const result = await manager.mergeWorkspaceToBase(mergeOpts)
    expect(result).toMatchObject({ ok: true, strategy: 'dir-sync', conflicts: [] })
    expect(byPath(result.changedFiles)).toEqual(FOLDER_RENAME)
    expect(namesIn(base)).toEqual(['.gitignore', 'docs', 'main.txt'])
    expect(namesIn(join(base, 'docs'))).toEqual(['a.txt', 'b.txt', 'sub'])
    expect(readFileSync(join(base, 'docs', 'sub', 'c.txt'), 'utf8')).toBe('c\n')
  }, 60_000)
})
