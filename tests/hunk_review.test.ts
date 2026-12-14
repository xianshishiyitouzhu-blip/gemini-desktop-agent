import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  hunkUndoToolCallId,
  isUndoSnapshot,
  parseHunkUndo,
  undoneHunksOf,
  type AgentStreamEvent,
  type RawStreamChunk
} from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import { sharedFileMutex } from '@main/tools/asyncFileMutex'

const tempDirs: string[] = []

const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

describe('Undo records of single hunks', () => {
  it('names the hunk it undid', () => {
    const id = hunkUndoToolCallId('snap_abc#1', 3)
    expect(parseHunkUndo(id)).toEqual({ snapshotId: 'snap_abc#1', hunkIndex: 3 })
    expect(parseHunkUndo('undo:snap_abc')).toBeNull()
    expect(parseHunkUndo('undo-hunk:snap_abc#x')).toBeNull()
    expect(isUndoSnapshot({ toolCallId: id })).toBe(true)
    expect(isUndoSnapshot({ toolCallId: 'call_1' })).toBe(false)
  })

  it('tells which hunks are undone right now', () => {
    const snaps = [
      { id: 's1', toolCallId: 'call_1' },
      { id: 'u1', toolCallId: hunkUndoToolCallId('s1', 0) },
      { id: 'u2', toolCallId: hunkUndoToolCallId('s1', 2) },
      // The user brought hunk 2 back by undoing its undo
      { id: 'u3', toolCallId: 'undo:u2' }
    ]
    const state = undoneHunksOf('s1', snaps)
    expect(state.all).toBe(false)
    expect([...state.hunks]).toEqual([0])
    expect(undoneHunksOf('s1', [...snaps, { id: 'w', toolCallId: 'undo:s1' }]).all).toBe(true)
  })
})

// =============================================================================================
// Against real files
// =============================================================================================

const FAST_POLICY = {
  minInterTurnDelayMs: 1,
  maxInterTurnDelayMs: 2,
  maxConcurrentPerAccount: 4,
  autoPauseOnCaptcha: false,
  sanitizeUserAgent: true
}

function reply(text: string): RawStreamChunk[] {
  return [
    { type: 'text_delta', delta: text },
    { type: 'turn_complete', finishReason: 'stop' }
  ]
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const runEnds = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running && e.outcome).length

/** Lines "line 1" … "line n" */
function numbered(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `line ${i + 1}`)
}

describe('Undoing one hunk of a change', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  })

  function setup(responder: MockTurnResponder = () => reply('OK.')) {
    const root = mkdtempSync(join(tmpdir(), 'gda-hunk-'))
    tempDirs.push(root)
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const bridge = createGeminiBridgeSuite({ mockMode: true, persistence: { loadPolicy: () => FAST_POLICY } })
    bridge.transport.setMockTurnResponder(responder)
    const runtime = new DesktopAgentRuntime({
      dataDir: join(root, 'data'),
      defaultWorkspacePath: ws,
      transport: bridge.transport,
      browserController: bridge.browserController,
      customHomeDir: root,
      transportRetryDelayMs: 5
    })
    const events: AgentStreamEvent[] = []
    runtime.subscribeStreamEvents((e) => events.push(e))
    cleanups.push(async () => {
      await runtime.shutdown()
      bridge.dispose()
    })
    return { runtime, ws, events }
  }

  /** Writes `before`, then records the agent changing it to `after` */
  async function agentEdit(
    runtime: DesktopAgentRuntime,
    conversationId: string,
    file: string,
    before: string | Buffer,
    after: string,
    encoding?: 'utf8' | 'utf8-bom'
  ) {
    writeFileSync(file, before)
    return runtime.snapshotManager.recordAndWriteTextFile({
      conversationId,
      turnIndex: 1,
      toolCallId: 'call_edit',
      filePath: file,
      nextContent: after,
      encoding
    })
  }

  it('takes out just that hunk, keeps the others and later edits, and knows when it is done', async () => {
    const { runtime, ws } = setup()
    const conv = await runtime.createConversation({ workspacePath: ws })
    const file = join(ws, 'app.txt')
    const before = numbered(30)
    const after = before.slice()
    after[2] = 'line 3 CHANGED'
    after[24] = 'line 25 CHANGED'
    const snap = await agentEdit(runtime, conv.id, file, `${before.join('\n')}\n`, `${after.join('\n')}\n`)
    expect(snap.unifiedDiff.match(/^@@/gm)).toHaveLength(2)

    const second = await runtime.revertSnapshotHunk(snap.id, 1)
    expect(second.status).toBe('reverted')
    let text = readFileSync(file, 'utf8')
    expect(text).toContain('line 3 CHANGED')
    expect(text).toContain('line 25\n')
    expect(text).not.toContain('line 25 CHANGED')
    const record = runtime.store.listSnapshots(conv.id).find((s) => s.id === second.undoSnapshotId)
    expect(record?.toolCallId).toBe(hunkUndoToolCallId(snap.id, 1))

    // Again: nothing left to undo there
    expect((await runtime.revertSnapshotHunk(snap.id, 1)).status).toBe('already-reverted')

    // The user edits elsewhere; the first hunk still comes out cleanly
    writeFileSync(file, text.replace('line 12\n', 'line 12 by the user\n'))
    expect((await runtime.revertSnapshotHunk(snap.id, 0)).status).toBe('reverted')
    text = readFileSync(file, 'utf8')
    expect(text).toBe(`${before.join('\n')}\n`.replace('line 12\n', 'line 12 by the user\n'))

    // The undo of a hunk can itself be undone, which brings the hunk back
    expect((await runtime.rollbackToSnapshot(second.undoSnapshotId!)).status).toBe('reverted')
    expect(readFileSync(file, 'utf8')).toContain('line 25 CHANGED')
    expect([...undoneHunksOf(snap.id, runtime.store.listSnapshots(conv.id)).hunks]).toEqual([0])
  })

  it('refuses when the hunk was edited again, and for whole-file changes', async () => {
    const { runtime, ws } = setup()
    const conv = await runtime.createConversation({ workspacePath: ws })
    const file = join(ws, 'conf.txt')
    const before = numbered(12)
    const after = before.slice()
    after[4] = 'line 5 by the agent'
    const snap = await agentEdit(runtime, conv.id, file, `${before.join('\n')}\n`, `${after.join('\n')}\n`)
    writeFileSync(file, readFileSync(file, 'utf8').replace('line 5 by the agent', 'line 5 by the user'))
    const res = await runtime.revertSnapshotHunk(snap.id, 0)
    expect(res).toMatchObject({ status: 'conflict', conflict: 'modified' })
    expect(readFileSync(file, 'utf8')).toContain('line 5 by the user')

    rmSync(file)
    expect((await runtime.revertSnapshotHunk(snap.id, 0)).conflict).toBe('deleted')

    const created = await runtime.snapshotManager.recordAndWriteTextFile({
      conversationId: conv.id,
      turnIndex: 1,
      toolCallId: 'call_new',
      filePath: join(ws, 'new.txt'),
      nextContent: 'fresh\n'
    })
    await expect(runtime.revertSnapshotHunk(created.id, 0)).rejects.toThrow('整个撤销')
    await expect(runtime.revertSnapshotHunk(snap.id, 5)).rejects.toThrow('第 6 块')
  })

  it('undoes the rest of a change after some of its hunks, also at the end of a file without a newline', async () => {
    const { runtime, ws } = setup()
    const conv = await runtime.createConversation({ workspacePath: ws })
    const file = join(ws, 'tail.txt')
    const before = numbered(40)
    const after = before.slice()
    after[0] = 'line 1 CHANGED'
    after.splice(20, 0, 'inserted A', 'inserted B')
    after[after.length - 1] = 'last line CHANGED'
    const snap = await agentEdit(runtime, conv.id, file, before.join('\n'), after.join('\n'))
    expect(snap.unifiedDiff.match(/^@@/gm)).toHaveLength(3)

    expect((await runtime.revertSnapshotHunk(snap.id, 2)).status).toBe('reverted')
    expect(readFileSync(file, 'utf8')).toBe(after.slice(0, -1).concat('line 40').join('\n'))
    expect((await runtime.revertSnapshotHunk(snap.id, 1)).status).toBe('reverted')

    // Undoing the whole change now takes out what is left: the first hunk
    const whole = await runtime.rollbackToSnapshot(snap.id)
    expect(whole.status).toBe('reverted')
    expect(whole.keptLaterEdits).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(before.join('\n'))
    expect(undoneHunksOf(snap.id, runtime.store.listSnapshots(conv.id)).all).toBe(true)
    expect((await runtime.revertSnapshotHunk(snap.id, 0)).status).toBe('already-reverted')
  })

  it('undoes two hunks at the same time without losing either, and waits for edit_file on that file', async () => {
    const { runtime, ws } = setup()
    const conv = await runtime.createConversation({ workspacePath: ws })
    const file = join(ws, 'both.txt')
    const before = `${numbered(30).join('\n')}\n`
    const lines = numbered(30)
    lines[2] = 'line 3 CHANGED'
    lines[24] = 'line 25 CHANGED'
    const after = `${lines.join('\n')}\n`
    const snap = await agentEdit(runtime, conv.id, file, before, after)

    // Two undos of different hunks of one change, started together
    const results = await Promise.all([runtime.revertSnapshotHunk(snap.id, 0), runtime.revertSnapshotHunk(snap.id, 1)])
    expect(results.map((r) => r.status)).toEqual(['reverted', 'reverted'])
    expect(readFileSync(file, 'utf8')).toBe(before)

    // Their records follow one another and end where the file is now
    const undos = results.map((r) => runtime.store.getSnapshot(r.undoSnapshotId!)!)
    const last = undos.find((u) => u.afterSha256 === sha256(readFileSync(file)))
    const first = undos.find((u) => u !== last)
    expect(last).toBeDefined()
    expect(first?.beforeSha256).toBe(snap.afterSha256)
    expect(last?.beforeSha256).toBe(first?.afterSha256)
    expect([...undoneHunksOf(snap.id, runtime.store.listSnapshots(conv.id)).hunks].sort()).toEqual([0, 1])

    // edit_file writes under this lock: an undo of one hunk or of the whole change waits for it
    const again = await runtime.snapshotManager.recordAndWriteTextFile({
      conversationId: conv.id,
      turnIndex: 2,
      toolCallId: 'call_edit_again',
      filePath: file,
      nextContent: after
    })
    let finishEdit!: () => void
    const editing = sharedFileMutex.withLock(file, () => new Promise<void>((r) => (finishEdit = r)))
    const hunkUndo = runtime.revertSnapshotHunk(again.id, 0)
    const wholeUndo = runtime.rollbackToSnapshot(again.id)
    await new Promise((r) => setTimeout(r, 150))
    expect(readFileSync(file, 'utf8')).toBe(after)
    finishEdit()
    await editing
    expect((await hunkUndo).status).toBe('reverted')
    expect((await wholeUndo).status).toBe('reverted')
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('keeps Windows line endings and a UTF-8 BOM', async () => {
    const { runtime, ws } = setup()
    const conv = await runtime.createConversation({ workspacePath: ws })
    const file = join(ws, 'win.txt')
    const before = numbered(20)
    const after = before.slice()
    after[1] = '第二行（改过）'
    after[17] = 'line 18 changed'
    const bom = Buffer.from([0xef, 0xbb, 0xbf])
    const snap = await agentEdit(
      runtime,
      conv.id,
      file,
      Buffer.concat([bom, Buffer.from(`${before.join('\r\n')}\r\n`, 'utf8')]),
      `${after.join('\r\n')}\r\n`,
      'utf8-bom'
    )
    expect((await runtime.revertSnapshotHunk(snap.id, 0)).status).toBe('reverted')
    const bytes = readFileSync(file)
    expect(bytes.subarray(0, 3).equals(bom)).toBe(true)
    const text = bytes.subarray(3).toString('utf8')
    expect(text).toBe(`${before.map((l, i) => (i === 17 ? 'line 18 changed' : l)).join('\r\n')}\r\n`)
  })

  it('tells the agent what the user undid, at its next turn', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply('OK.')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'hello' })
    await waitFor(() => runEnds(events) >= 1, 'first run')

    const file = join(ws, 'src', 'app.txt')
    mkdirSync(join(ws, 'src'))
    const before = numbered(30)
    const after = before.slice()
    after[2] = 'changed 3'
    after[24] = 'changed 25'
    const snap = await agentEdit(runtime, conv.id, file, `${before.join('\n')}\n`, `${after.join('\n')}\n`)
    await runtime.revertSnapshotHunk(snap.id, 1)
    await runtime.rollbackToSnapshot(snap.id)

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'go on' })
    await waitFor(() => runEnds(events) >= 2, 'second run')
    expect(prompts[1]).toContain('[User Reverted] The user undid one part (hunk 2) of your change to "src/app.txt"')
    expect(prompts[1]).toContain('[User Reverted] The user undid your change to "src/app.txt"')
    expect(readFileSync(file, 'utf8')).toBe(`${before.join('\n')}\n`)
    // Told once
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'and then?' })
    await waitFor(() => runEnds(events) >= 3, 'third run')
    expect(prompts[2]).not.toContain('[User Reverted]')
  })
})
