import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import iconv from 'iconv-lite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileSnapshotRecord } from '@shared/index'
import { SqliteStore } from '@main/db/sqliteStore'
import { SnapshotManager } from '@main/tools/snapshotManager'
import type { TextFileEncoding } from '@main/tools/textEncoding'

const tempDirs: string[] = []
const stores: SqliteStore[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

/** 15 numbered lines: far enough apart that edits at line 3 and line 13 do not touch */
const ORIGINAL = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n') + '\n'
const withLine = (text: string, line: number, value: string, eol = '\n'): string => {
  const lines = text.split(eol)
  lines[line - 1] = value
  return lines.join(eol)
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'gda-undo-'))
  tempDirs.push(root)
  const store = new SqliteStore(':memory:')
  stores.push(store)
  store.createConversation({ id: 'c1', title: 'undo', workspacePath: root, model: 'pro' })
  const recorded: FileSnapshotRecord[] = []
  const manager = new SnapshotManager(store, join(root, 'data'), (s) => recorded.push(s))
  let turn = 0
  /** A write by the agent: recorded as a snapshot, like write_file / edit_file do */
  const agentWrite = (filePath: string, content: string, encoding?: TextFileEncoding) => {
    turn++
    return manager.recordAndWriteTextFile({
      conversationId: 'c1',
      turnIndex: turn,
      toolCallId: `call${turn}`,
      filePath,
      nextContent: content,
      encoding
    })
  }
  const read = (filePath: string) => readFileSync(filePath, 'utf8')
  return { root, manager, agentWrite, recorded, read }
}

describe('Undoing one file change', () => {
  it('restores an untouched file exactly, and the undo can itself be undone', async () => {
    const { root, manager, agentWrite, recorded, read } = setup()
    const file = join(root, 'a.txt')
    writeFileSync(file, ORIGINAL)
    const agentVersion = withLine(ORIGINAL, 3, 'line 3 (agent)')
    const snap = await agentWrite(file, agentVersion)

    const res = await manager.rollbackToSnapshot(snap.id)
    expect(res).toMatchObject({ status: 'reverted', keptLaterEdits: false, restoredFiles: [file] })
    expect(read(file)).toBe(ORIGINAL)

    const undo = recorded.find((s) => s.id === res.undoSnapshotId)!
    expect(undo.toolCallId).toBe(`undo:${snap.id}`)
    expect(undo.unifiedDiff).toContain('-line 3 (agent)')

    await manager.rollbackToSnapshot(undo.id)
    expect(read(file)).toBe(agentVersion)
  })

  it("keeps the user's later edits and takes out only the agent's change", async () => {
    const { root, manager, agentWrite, read } = setup()
    const file = join(root, 'a.txt')
    writeFileSync(file, ORIGINAL)
    const snap = await agentWrite(file, withLine(ORIGINAL, 3, 'line 3 (agent)'))
    writeFileSync(file, withLine(read(file), 13, 'line 13 (user)'))

    const res = await manager.rollbackToSnapshot(snap.id)
    expect(res).toMatchObject({ status: 'reverted', keptLaterEdits: true })
    expect(read(file)).toBe(withLine(ORIGINAL, 13, 'line 13 (user)'))
  })

  it('a later agent edit elsewhere in the file survives undoing an earlier one', async () => {
    const { root, manager, agentWrite, read } = setup()
    const file = join(root, 'a.txt')
    writeFileSync(file, ORIGINAL)
    const first = await agentWrite(file, withLine(ORIGINAL, 3, 'line 3 (first)'))
    await agentWrite(file, withLine(read(file), 13, 'line 13 (second)'))

    await manager.rollbackToSnapshot(first.id)
    expect(read(file)).toBe(withLine(ORIGINAL, 13, 'line 13 (second)'))
  })

  it('leaves other files alone', async () => {
    const { root, manager, agentWrite, read } = setup()
    const a = join(root, 'a.txt')
    const b = join(root, 'b.txt')
    writeFileSync(a, ORIGINAL)
    writeFileSync(b, ORIGINAL)
    const snapA = await agentWrite(a, withLine(ORIGINAL, 3, 'A (agent)'))
    await agentWrite(b, withLine(ORIGINAL, 3, 'B (agent)'))

    await manager.rollbackToSnapshot(snapA.id)
    expect(read(a)).toBe(ORIGINAL)
    expect(read(b)).toBe(withLine(ORIGINAL, 3, 'B (agent)'))
  })

  it('asks before overwriting edits that overlap the change, and a forced undo can be undone', async () => {
    const { root, manager, agentWrite, recorded, read } = setup()
    const file = join(root, 'a.txt')
    writeFileSync(file, ORIGINAL)
    const snap = await agentWrite(file, withLine(ORIGINAL, 3, 'line 3 (agent)'))
    const userVersion = withLine(read(file), 3, 'line 3 (agent, then user)')
    writeFileSync(file, userVersion)
    const recordedBefore = recorded.length

    const res = await manager.rollbackToSnapshot(snap.id)
    expect(res).toMatchObject({ status: 'conflict', conflict: 'modified', forceDeletesFile: false, restoredFiles: [] })
    expect(read(file)).toBe(userVersion)
    expect(recorded.length).toBe(recordedBefore)

    const forced = await manager.rollbackToSnapshot(snap.id, { force: true })
    expect(forced.status).toBe('reverted')
    expect(read(file)).toBe(ORIGINAL)

    // The user's overwritten version is not lost
    await manager.rollbackToSnapshot(forced.undoSnapshotId!)
    expect(read(file)).toBe(userVersion)
  })

  it('undoing a file the agent created deletes it, but asks first if it was edited since', async () => {
    const { root, manager, agentWrite, read } = setup()
    const untouched = join(root, 'new1.txt')
    const created = await agentWrite(untouched, 'hello\n')
    expect((await manager.rollbackToSnapshot(created.id)).status).toBe('reverted')
    expect(existsSync(untouched)).toBe(false)

    const edited = join(root, 'new2.txt')
    const snap = await agentWrite(edited, 'hello\n')
    writeFileSync(edited, 'hello\nmine\n')
    const res = await manager.rollbackToSnapshot(snap.id)
    expect(res).toMatchObject({ status: 'conflict', conflict: 'modified', forceDeletesFile: true })
    expect(read(edited)).toBe('hello\nmine\n')

    const forced = await manager.rollbackToSnapshot(snap.id, { force: true })
    expect(existsSync(edited)).toBe(false)
    await manager.rollbackToSnapshot(forced.undoSnapshotId!)
    expect(read(edited)).toBe('hello\nmine\n')
  })

  it('reports a file deleted after the change, and leaves an already-undone change alone', async () => {
    const { root, manager, agentWrite, recorded } = setup()
    const file = join(root, 'a.txt')
    writeFileSync(file, ORIGINAL)
    const snap = await agentWrite(file, withLine(ORIGINAL, 3, 'line 3 (agent)'))

    rmSync(file)
    expect(await manager.rollbackToSnapshot(snap.id)).toMatchObject({ status: 'conflict', conflict: 'deleted' })
    expect(existsSync(file)).toBe(false)

    // The user put the original back by hand: nothing left to undo
    writeFileSync(file, ORIGINAL)
    const recordedBefore = recorded.length
    expect((await manager.rollbackToSnapshot(snap.id)).status).toBe('already-reverted')
    expect(recorded.length).toBe(recordedBefore)
  })

  it("keeps a GBK file's encoding and CRLF line ends when merging", async () => {
    const { root, manager, agentWrite } = setup()
    const file = join(root, 'gbk.ini')
    const original = Array.from({ length: 15 }, (_, i) => `配置项 ${i + 1} = 中文注释`).join('\r\n') + '\r\n'
    writeFileSync(file, iconv.encode(original, 'gb18030'))
    const snap = await agentWrite(file, withLine(original, 3, '配置项 3 = 智能体修改', '\r\n'), 'gb18030')
    const userBytes = iconv.encode(
      withLine(iconv.decode(readFileSync(file), 'gb18030'), 13, '配置项 13 = 用户修改', '\r\n'),
      'gb18030'
    )
    writeFileSync(file, userBytes)

    const res = await manager.rollbackToSnapshot(snap.id)
    expect(res).toMatchObject({ status: 'reverted', keptLaterEdits: true })
    const expected = withLine(original, 13, '配置项 13 = 用户修改', '\r\n')
    expect(readFileSync(file).equals(iconv.encode(expected, 'gb18030'))).toBe(true)
  })
})
