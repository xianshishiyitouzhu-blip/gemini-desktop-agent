import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildArtifactCommentMessage,
  cleanArtifactComments,
  formatArtifactComments,
  formatImageMarks,
  type AgentStreamEvent,
  type RawStreamChunk
} from '@shared/index'
import { createGeminiBridgeSuite } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'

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

describe('Comments as a message for the agent', () => {
  it('numbers the comments, with the passage each one is about', () => {
    const text = formatArtifactComments([
      { quote: 'Use localStorage\n  to save', text: 'Use IndexedDB instead' },
      { text: 'Add a step for tests\nand docs' },
      { quote: 'ignored', text: '   ' }
    ])
    expect(text).toBe(
      '1. On "Use localStorage to save":\n   Use IndexedDB instead\n2. On the whole document:\n   Add a step for tests\n   and docs'
    )
  })

  it('keeps only usable comments and trims long ones', () => {
    expect(cleanArtifactComments('nope')).toEqual([])
    expect(cleanArtifactComments([null, 3, { text: 5 }, { text: ' ok ', quote: '  ' }])).toEqual([{ text: 'ok' }])
    const [long] = cleanArtifactComments([{ text: 'x'.repeat(10_000), quote: 'q'.repeat(5_000) }])
    expect(long!.text).toHaveLength(4_000)
    expect(long!.quote).toHaveLength(2_000)
    // Quotes in the message are shortened further
    expect(formatArtifactComments([{ quote: 'q'.repeat(1_000), text: 't' }])).toContain(`"${'q'.repeat(400)}…"`)
  })

  it('asks for a revised plan, or for the comments to be carried out', () => {
    const artifact = { title: 'Todo plan', filePath: 'C:/a/implementation_plan.md' }
    const revise = buildArtifactCommentMessage(artifact, [{ text: 'fewer steps' }], 'revise')
    expect(revise.startsWith('[Plan Comments]')).toBe(true)
    expect(revise).toContain('ask for approval again (RequestFeedback=true)')
    expect(revise).toContain('Do not start the implementation yet')
    expect(revise).toContain('1. On the whole document:\n   fewer steps')
    const act = buildArtifactCommentMessage(artifact, [{ text: 'fix the typo' }], 'act')
    expect(act.startsWith('[Comments]')).toBe(true)
    expect(act).not.toContain('RequestFeedback')
  })

  it('writes the notes of a marked screenshot in order of their numbers', () => {
    const text = formatImageMarks(
      [
        { number: 2, kind: 'box', x: 0.1, y: 0.2, w: 0.3, h: 0.1, text: '划掉文字' },
        { number: 1, kind: 'pin', x: 0.5, y: 0.5, text: ' 按钮对齐 ' },
        { number: 3, kind: 'pin', x: 0.9, y: 0.9, text: '' }
      ],
      '颜色再浅一点'
    )
    expect(text.split('\n')).toEqual([
      '我在截图上做了标记，图上的编号对应下面的说明，请按这些意见修改：',
      '1. 按钮对齐',
      '2. 划掉文字',
      '3. （看这里）',
      '整体：颜色再浅一点'
    ])
  })
})

// =============================================================================================
// Sending comments on a plan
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

const finishedRuns = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running).length

describe('Comments on a plan in the agent loop', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  })

  it('hands the comments to the agent, keeps the plan waiting, then approves with them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gda-comments-'))
    tempDirs.push(root)
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const prompts: string[] = []
    const bridge = createGeminiBridgeSuite({ mockMode: true, persistence: { loadPolicy: () => FAST_POLICY } })
    bridge.transport.setMockTurnResponder(({ text }) => {
      prompts.push(text)
      return reply('Noted.')
    })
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

    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'plan' })
    const artifact = runtime.store.upsertArtifact({
      id: 'art_plan1',
      conversationId: conv.id,
      filePath: join(root, 'implementation_plan.md'),
      title: 'Todo page plan',
      summary: 'plan',
      userFacing: true,
      requestFeedback: true,
      content: '# Todo page plan\n\n1. Save with localStorage.\n',
      updatedAt: new Date().toISOString()
    })

    await expect(runtime.commentOnArtifact('art_missing', [{ text: 'x' }], 'revise')).rejects.toThrow('not found')
    await expect(runtime.commentOnArtifact(artifact.id, [{ text: '  ' }], 'revise')).rejects.toThrow('no comments')

    await runtime.commentOnArtifact(
      artifact.id,
      [{ quote: 'Save with localStorage.', text: 'Use IndexedDB' }, { text: 'Add a test step' }],
      'revise'
    )
    await waitFor(() => finishedRuns(events) >= 1, 'comment run end')
    const last = prompts[prompts.length - 1]!
    expect(last).toContain('[Plan Comments] The user reviewed "Todo page plan"')
    expect(last).toContain('1. On "Save with localStorage.":\n   Use IndexedDB')
    expect(last).toContain('2. On the whole document:\n   Add a test step')
    // The plan still waits: plan mode, not approved
    expect(runtime.store.getConversation(conv.id)!.mode).toBe('plan')
    expect(runtime.store.getArtifactById(artifact.id)!.approved).toBeFalsy()
    const userMessages = runtime.store.listMessages(conv.id).filter((m) => m.role === 'user')
    expect(userMessages[userMessages.length - 1]!.content.startsWith('[Plan Comments]')).toBe(true)

    // Approving with comments passes them along and leaves plan mode
    const feedback = `Comments on the plan:\n${formatArtifactComments([{ quote: 'step 1', text: 'keep it short' }])}`
    await runtime.approveArtifactPlan(artifact.id, feedback)
    await waitFor(() => finishedRuns(events) >= 2, 'approve run end')
    const approved = prompts[prompts.length - 1]!
    expect(approved).toContain('[Plan Approved]')
    expect(approved).toContain('1. On "step 1":\n   keep it short')
    expect(runtime.store.getConversation(conv.id)!.mode).toBe('normal')
    expect(runtime.store.getArtifactById(artifact.id)!.approved).toBe(true)
  }, 60_000)
})
