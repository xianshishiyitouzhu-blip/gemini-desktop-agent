import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  plainSummary,
  type AgentStreamEvent,
  type NotificationDraft,
  type NotificationSettings,
  type PendingApprovalRequest,
  type RawStreamChunk
} from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import { RunNotifier } from '@main/runtime/notifier'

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

describe('One-line summaries', () => {
  it('drops markdown, code and long tails', () => {
    expect(plainSummary('## Done\n\n- Fixed **the bug** in `app.ts`\n- See [docs](http://x)')).toBe(
      'Done Fixed the bug in app.ts See docs'
    )
    expect(plainSummary('```ts\nconst a = 1\n```\nAll good.')).toBe('All good.')
    expect(plainSummary('keep snake_case_names and 2 * 3 * 4')).toBe('keep snake_case_names and 2 * 3 * 4')
    expect(plainSummary('an *important* and _quiet_ note')).toBe('an important and quiet note')
    const long = plainSummary('word '.repeat(100), 20)
    expect(long).toHaveLength(20)
    expect(long.endsWith('…')).toBe(true)
  })
})

// =============================================================================================
// What deserves a notification
// =============================================================================================

function makeNotifier(initial: { focused?: boolean; settings?: NotificationSettings } = {}) {
  const shown: NotificationDraft[] = []
  let now = 1_000_000
  let focused = initial.focused ?? false
  let settings: NotificationSettings = initial.settings ?? { enabled: true, whenFocused: false }
  const notifier = new RunNotifier({
    conversationTitle: (id) => (id === 'c1' ? '修登录页' : null),
    getSettings: () => settings,
    isWindowFocused: () => focused,
    show: (draft) => shown.push(draft),
    now: () => now
  })
  return {
    notifier,
    shown,
    advance: (ms: number) => {
      now += ms
    },
    setFocused: (value: boolean) => {
      focused = value
    },
    setSettings: (value: NotificationSettings) => {
      settings = value
    }
  }
}

function approval(conversationId: string, over: Partial<PendingApprovalRequest> = {}): AgentStreamEvent {
  return {
    type: 'approval:requested',
    request: {
      requestId: `req-${Math.random().toString(36).slice(2, 8)}`,
      conversationId,
      agentName: 'primary',
      callId: 'c',
      toolName: 'run_command',
      kind: 'command',
      reason: 'runs a command',
      command: 'npm test',
      argsPreview: '{}',
      createdAt: new Date().toISOString(),
      ...over
    }
  }
}

describe('System notifications', () => {
  it('tells how a run ended, but not when the user stopped it', () => {
    const { notifier, shown } = makeNotifier()
    notifier.handle({ type: 'run:status', conversationId: 'c1', running: true })
    notifier.handle({ type: 'run:status', conversationId: 'c1', running: false })
    expect(shown).toEqual([])

    notifier.handle({
      type: 'run:status',
      conversationId: 'c1',
      running: false,
      outcome: 'finished',
      summary: '## 改好了\n登录页的 **按钮** 能点了。'
    })
    expect(shown.at(-1)).toEqual({
      kind: 'finished',
      conversationId: 'c1',
      title: '做完了 · 修登录页',
      body: '改好了 登录页的 按钮 能点了。'
    })

    notifier.handle({ type: 'run:status', conversationId: 'c1', running: false, outcome: 'failed', error: 'Gemini 没有回应' })
    expect(shown.at(-1)).toMatchObject({ kind: 'failed', title: '出错了 · 修登录页', body: 'Gemini 没有回应' })

    notifier.handle({ type: 'run:status', conversationId: 'x', running: false, outcome: 'paused', summary: '到了上限。' })
    expect(shown.at(-1)).toMatchObject({ kind: 'paused', title: '停下来了 · 对话', body: '到了上限。' })

    notifier.handle({ type: 'run:status', conversationId: 'c1', running: false, outcome: 'stopped' })
    expect(shown).toHaveLength(3)

    // A finished run without words still says where to look
    notifier.handle({ type: 'run:status', conversationId: 'c1', running: false, outcome: 'finished' })
    expect(shown.at(-1)?.body).toBe('点这里查看结果。')
  })

  it('stays quiet while the window is in front, unless asked, and when turned off', () => {
    const { notifier, shown, setFocused, setSettings } = makeNotifier({ focused: true })
    const done: AgentStreamEvent = { type: 'run:status', conversationId: 'c1', running: false, outcome: 'finished' }
    expect(notifier.handle(done)).toBeNull()
    setSettings({ enabled: true, whenFocused: true })
    expect(notifier.handle(done)).not.toBeNull()
    setFocused(false)
    setSettings({ enabled: false, whenFocused: true })
    expect(notifier.handle(done)).toBeNull()
    expect(shown).toHaveLength(1)
  })

  it('asks for approvals and answers once per burst', () => {
    const { notifier, shown, advance } = makeNotifier()
    notifier.handle(approval('c1'))
    expect(shown.at(-1)).toEqual({
      kind: 'approval',
      conversationId: 'c1',
      title: '等你批准 · 修登录页',
      body: '运行命令：npm test'
    })
    // More approvals right after: one notification is enough
    advance(5_000)
    notifier.handle(approval('c1', { command: undefined, filePath: 'C:\\app\\src\\login.ts', kind: 'write' }))
    notifier.handle({
      type: 'question:requested',
      request: { requestId: 'q1', conversationId: 'c1', callId: 'c', questions: [], createdAt: '' }
    })
    expect(shown).toHaveLength(1)
    // Another conversation is not held back
    notifier.handle(approval('c2', { command: undefined, filePath: 'C:\\app\\src\\login.ts', kind: 'write' }))
    expect(shown.at(-1)).toMatchObject({ conversationId: 'c2', body: '修改文件：login.ts' })

    advance(21_000)
    notifier.handle({
      type: 'question:requested',
      request: {
        requestId: 'q2',
        conversationId: 'c1',
        callId: 'c',
        questions: [{ question: '用哪个数据库？', options: ['SQLite', 'Postgres'] }],
        createdAt: ''
      }
    })
    expect(shown.at(-1)).toMatchObject({ kind: 'question', title: 'Agent 在问你 · 修登录页', body: '用哪个数据库？' })

    // The run ending starts over: the next approval is news again
    notifier.handle({ type: 'run:status', conversationId: 'c1', running: false, outcome: 'finished' })
    notifier.handle(approval('c1'))
    expect(shown.at(-1)).toMatchObject({ kind: 'approval', conversationId: 'c1' })
  })
})

// =============================================================================================
// From the agent loop
// =============================================================================================

const FAST_POLICY = {
  minInterTurnDelayMs: 1,
  maxInterTurnDelayMs: 2,
  maxConcurrentPerAccount: 4,
  autoPauseOnCaptcha: false,
  sanitizeUserAgent: true
}

function nonceOf(text: string): string {
  const m = /\[ATCP:([a-z0-9]{4,12})/.exec(text) ?? /Session Nonce:\s*([a-z0-9]{4,12})/.exec(text)
  if (!m?.[1]) throw new Error(`No ATCP nonce in prompt: ${text.slice(0, 200)}`)
  return m[1]
}

function callBatch(nonce: string, id: string, name: string, args: Record<string, unknown>): string {
  return `<ag:batch:${nonce}>\n<ag:call:${nonce} id="${id}" name="${name}"><ag:args:${nonce}>${JSON.stringify(args)}</ag:args:${nonce}></ag:call:${nonce}>\n</ag:batch:${nonce}>`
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

const endings = (events: AgentStreamEvent[]) =>
  events.flatMap((e) => (e.type === 'run:status' && e.outcome ? [e] : []))

describe('Run endings and the task overview', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  })

  function setup(responder: MockTurnResponder) {
    const root = mkdtempSync(join(tmpdir(), 'gda-notify-'))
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

  it('says once, at the very end, that a run finished and with what reply', async () => {
    const { runtime, ws, events } = setup(({ text }) => {
      if (text.includes('look first')) return reply(callBatch(nonceOf(text), 'l1', 'list_dir', { DirectoryPath: '.' }))
      return reply('All **done**: the page works now.')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'look first, then finish' })
    await waitFor(() => endings(events).length >= 1, 'run end')

    const end = endings(events)
    expect(end).toHaveLength(1)
    expect(end[0]).toMatchObject({ conversationId: conv.id, running: false, outcome: 'finished' })
    expect(end[0]!.summary).toContain('All **done**: the page works now.')
    expect(events.some((e) => e.type === 'run:status' && e.running && e.outcome)).toBe(false)
    expect((await runtime.getActivityOverview()).running).toEqual([])
  })

  it('lists approvals and questions of every conversation while they wait', async () => {
    let asked = false
    const { runtime, ws, events } = setup(({ text }) => {
      const n = nonceOf(text)
      if (text.includes('write the plan') && !text.includes('ok="true"')) {
        return reply(callBatch(n, 'w1', 'write_file', { Path: 'plan.txt', Content: 'plan' }))
      }
      if (text.includes('pick a database') && !asked) {
        asked = true
        return reply(
          callBatch(n, 'q1', 'ask_question', {
            questions: [{ question: 'Which database?', options: ['SQLite', 'Postgres'] }]
          })
        )
      }
      return reply('Done.')
    })
    await runtime.updateExecutionPolicy({ approvalMode: 'strict' })
    const writer = await runtime.createConversation({ workspacePath: ws, title: 'writer' })
    const asker = await runtime.createConversation({ workspacePath: ws, title: 'asker' })
    const before = Date.now()
    await runtime.sendUserMessage({ conversationId: writer.id, text: 'write the plan' })
    await runtime.sendUserMessage({ conversationId: asker.id, text: 'pick a database' })
    await waitFor(
      () =>
        events.some((e) => e.type === 'approval:requested') && events.some((e) => e.type === 'question:requested'),
      'approval and question'
    )

    const waiting = await runtime.getActivityOverview()
    expect(waiting.running.map((r) => r.conversationId).sort()).toEqual([writer.id, asker.id].sort())
    for (const run of waiting.running) expect(run.startedAt).toBeGreaterThanOrEqual(before - 5)
    expect(waiting.approvals).toHaveLength(1)
    expect(waiting.approvals[0]).toMatchObject({ conversationId: writer.id, toolName: 'write_file' })
    expect(waiting.questions).toHaveLength(1)
    expect(waiting.questions[0]).toMatchObject({ conversationId: asker.id })
    expect(waiting.questions[0]!.questions[0]!.question).toBe('Which database?')

    // Stopping is not news; answering lets the other one finish
    await runtime.abortConversation(writer.id)
    await runtime.answerQuestion(waiting.questions[0]!.requestId, { 'Which database?': 'SQLite' })
    await waitFor(() => endings(events).length >= 2, 'both runs over')
    const byConv = new Map(endings(events).map((e) => [e.conversationId, e.outcome]))
    expect(byConv.get(writer.id)).toBe('stopped')
    expect(byConv.get(asker.id)).toBe('finished')

    const after = await runtime.getActivityOverview()
    expect(after).toMatchObject({ running: [], approvals: [], questions: [] })
  })

  it('remembers the notification switches', async () => {
    const { runtime } = setup(() => reply('OK.'))
    expect(await runtime.getNotificationSettings()).toEqual({ enabled: true, whenFocused: false })
    expect(await runtime.updateNotificationSettings({ whenFocused: true })).toEqual({ enabled: true, whenFocused: true })
    expect(await runtime.updateNotificationSettings({ enabled: false })).toEqual({ enabled: false, whenFocused: true })
    expect(runtime.store.getNotificationSettings()).toEqual({ enabled: false, whenFocused: true })
  })
})
