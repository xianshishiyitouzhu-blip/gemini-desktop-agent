import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_MEMORY_CHARS,
  checkMemoryContent,
  sameMemoryText,
  type AgentStreamEvent,
  type RawStreamChunk
} from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import { memoryWorkspaceKey } from '@main/db/sqliteStore'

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

describe('What may be remembered', () => {
  it('takes one short lesson, never a secret', () => {
    expect(checkMemoryContent('Use pnpm, not npm.')).toBeNull()
    expect(checkMemoryContent('   ')).toBe('The memory is empty.')
    expect(checkMemoryContent('x'.repeat(MAX_MEMORY_CHARS + 1))).toContain('too long')
    for (const secret of [
      'The API key is sk-' + 'x'.repeat(32),
      'deploy token ghp_' + 'x'.repeat(30),
      'password: hunter2hunter2',
      'AWS key AKIA' + 'X'.repeat(16)
    ]) {
      expect(checkMemoryContent(secret), secret).toContain('secrets')
    }
    // Talking about tokens is fine
    expect(checkMemoryContent('Read the API token from the TOKEN environment variable.')).toBeNull()
    expect(checkMemoryContent('   ', 'zh')).toBe('内容是空的。')
    expect(checkMemoryContent('password: hunter2hunter2', 'zh')).toContain('密钥')
  })

  it('treats the same lesson written differently as one', () => {
    expect(sameMemoryText('Use pnpm.', '  use   PNPM ')).toBe(true)
    expect(sameMemoryText('用 pnpm。', '用 pnpm')).toBe(true)
    expect(sameMemoryText('Use pnpm', 'Use npm')).toBe(false)
  })

  it('matches a project folder however its path is written', () => {
    const base = process.platform === 'win32' ? 'C:\\Work\\App' : '/work/app'
    const sep = process.platform === 'win32' ? '\\' : '/'
    expect(memoryWorkspaceKey(base + sep)).toBe(memoryWorkspaceKey(base))
    expect(memoryWorkspaceKey(`${base}/`)).toBe(memoryWorkspaceKey(base))
    if (process.platform === 'win32') expect(memoryWorkspaceKey('c:\\work\\app')).toBe(memoryWorkspaceKey(base))
  })
})

// =============================================================================================
// In the agent loop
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

const finishedRuns = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running).length

describe('Memory in the agent loop', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  })

  function setup(responder: MockTurnResponder) {
    const root = mkdtempSync(join(tmpdir(), 'gda-memory-'))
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
    return { runtime, ws, events, root }
  }

  it('starts new chats with the lessons, saves new ones, and tells a running chat about changes', async () => {
    const prompts: string[] = []
    const script: Array<(n: string) => RawStreamChunk[]> = [
      (n) => reply(`Saving that.\n${callBatch(n, 'r1', 'remember', { Content: 'Tests run with pnpm vitest run.' })}`),
      () => reply('Noted for next time.'),
      // Same lesson again, a secret, and a global preference
      (n) => reply(`${callBatch(n, 'r2', 'remember', { Content: 'tests run with pnpm vitest run' })}`),
      (n) => reply(`${callBatch(n, 'r3', 'remember', { Content: 'Deploy key: sk-' + 'x'.repeat(32) })}`),
      (n) => reply(`${callBatch(n, 'r4', 'remember', { Content: 'The user wants short answers.', Scope: 'global' })}`),
      () => reply('Done.')
    ]
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const step = script[prompts.length - 1] ?? (() => reply('OK.'))
      return step(nonceOf(text))
    })

    await runtime.addMemory({ scope: 'workspace', workspacePath: ws, content: 'Use pnpm, not npm.' })
    // Adding the same lesson again keeps one
    await runtime.addMemory({ scope: 'workspace', workspacePath: `${ws}/`, content: 'use pnpm, not npm' })
    expect(await runtime.listMemories()).toHaveLength(1)

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'remember how tests run' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')

    // The first prompt carries the remembered lessons
    expect(prompts[0]).toContain('# Remembered Lessons')
    expect(prompts[0]).toMatch(/## This project\n- \[mem_[0-9a-f]{8}\] \(from the user\) Use pnpm, not npm\./)
    // The agent's own note is saved, and its next turn is not told about its own change
    const saved = (await runtime.listMemories()).find((m) => m.content === 'Tests run with pnpm vitest run.')
    expect(saved).toMatchObject({ scope: 'workspace', source: 'agent' })
    expect(prompts[1]).toContain(`Remembered for this project as [${saved!.id}]`)
    expect(prompts[1]).not.toContain('[Memory Updated]')

    // The user changes the memories between messages: the chat hears about it
    await runtime.addMemory({ scope: 'global', content: 'Reply in simple Chinese.' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'more' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(prompts[2]).toContain('[Memory Updated]')
    expect(prompts[2]).toContain('## All projects\n- [')
    expect(prompts[2]).toContain('(from the user) Reply in simple Chinese.')
    expect(prompts[3]).toContain('Already remembered as')
    expect(prompts[4]).toContain('Not saved: The memory looks like it contains a password, key or token')
    expect(prompts[5]).toContain('Remembered for all projects')
    const all = await runtime.listMemories()
    expect(all.map((m) => [m.scope, m.content])).toEqual([
      ['workspace', 'Use pnpm, not npm.'],
      ['workspace', 'Tests run with pnpm vitest run.'],
      ['global', 'Reply in simple Chinese.'],
      ['global', 'The user wants short answers.']
    ])
    expect(events.some((e) => e.type === 'memory:changed')).toBe(true)
  }, 60_000)

  it('forgets on request, and follows the switches', async () => {
    const prompts: string[] = []
    let forgetId = ''
    let triedToRemember = false
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) return reply(callBatch(n, 'f1', 'forget_memory', { Id: forgetId }))
      if (text.includes('try to remember') && !triedToRemember) {
        triedToRemember = true
        return reply(callBatch(n, 'r1', 'remember', { Content: 'Build with make.' }))
      }
      return reply('OK.')
    })
    const entry = await runtime.addMemory({ scope: 'workspace', workspacePath: ws, content: 'Old build: make all' })
    forgetId = entry.id
    await expect(runtime.addMemory({ scope: 'workspace', workspacePath: ws, content: 'token = abcdef123456' })).rejects.toThrow(
      '密钥'
    )

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'drop the old note' })
    await waitFor(() => finishedRuns(events) >= 1, 'forget run end')
    expect(prompts[1]).toContain(`Forgot [${entry.id}]: Old build: make all`)
    expect(await runtime.listMemories()).toEqual([])

    // Saving turned off: the tool refuses and the prompt says so
    await runtime.updateMemorySettings({ agentCanRemember: false })
    await runtime.addMemory({ scope: 'workspace', workspacePath: ws, content: 'Keep this one.' })
    const conv2 = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv2.id, text: 'try to remember' })
    await waitFor(() => finishedRuns(events) >= 2, 'refused run end')
    const bootstrap = prompts.find((p) => p.includes('try to remember'))!
    expect(bootstrap).toContain('The user turned off saving new memories.')
    expect(prompts[prompts.length - 1]).toContain('The user turned off saving memories')
    expect((await runtime.listMemories()).map((m) => m.content)).toEqual(['Keep this one.'])

    // Not used in prompts: a new chat starts without them
    await runtime.updateMemorySettings({ useInPrompt: false })
    const conv3 = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv3.id, text: 'hello' })
    await waitFor(() => finishedRuns(events) >= 3, 'third run end')
    const third = prompts.filter((p) => p.includes('hello')).pop()!
    expect(third).not.toContain('# Remembered Lessons')
    expect(third).not.toContain('Keep this one.')
  }, 60_000)
})
