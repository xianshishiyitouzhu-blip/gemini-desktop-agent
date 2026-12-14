import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStreamEvent, RawStreamChunk } from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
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

const runEnds = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running && e.outcome).length

const count = (text: string, part: string): number => text.split(part).length - 1

describe('Switching modes in an ongoing conversation', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  })

  function setup(responder: MockTurnResponder) {
    const root = mkdtempSync(join(tmpdir(), 'gda-mode-'))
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

  it('gates edits in plan mode and lifts the gate in fast mode, telling the agent each time', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (text.includes('edit the app') && !text.includes('name="write_file"')) {
        return reply(callBatch(n, `w${prompts.length}`, 'write_file', { Path: 'app.txt', Content: 'v1' }))
      }
      return reply('OK.')
    })
    await runtime.updateExecutionPolicy({ approvalMode: 'full' })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'hello' })
    await waitFor(() => runEnds(events) >= 1, 'first run')
    expect(prompts[0]).not.toContain('[Mode Changed]')

    // Plan: the agent hears about it, and project files stay untouched
    const switched = await runtime.setConversationMode(conv.id, 'plan')
    expect(switched.mode).toBe('plan')
    expect(events.some((e) => e.type === 'conversation:updated' && e.conversation.mode === 'plan')).toBe(true)
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'edit the app' })
    await waitFor(() => runEnds(events) >= 2, 'plan run')
    const planPrompt = prompts[1]!
    expect(planPrompt).toContain('[Mode Changed] The user switched this conversation to plan mode')
    expect(planPrompt).toContain('# Active Mode: /plan')
    expect(prompts[2]).toContain('Plan mode: project files cannot be changed')
    expect(existsSync(join(ws, 'app.txt'))).toBe(false)

    // Fast again: told once, and the edit goes through
    await runtime.setConversationMode(conv.id, 'normal')
    const before = prompts.length
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'edit the app' })
    await waitFor(() => runEnds(events) >= 3, 'fast run')
    expect(prompts[before]).toContain('[Mode Changed] The user switched this conversation to normal mode')
    expect(readFileSync(join(ws, 'app.txt'), 'utf8')).toBe('v1')
    // The notice is not repeated on later turns
    expect(prompts.slice(before + 1).some((p) => p.includes('[Mode Changed]'))).toBe(false)
    expect((await runtime.listConversations()).find((c) => c.id === conv.id)?.mode).toBe('normal')
  })

  it('does not repeat the plan rules when the user also types /plan', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply('OK.')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'hello' })
    await waitFor(() => runEnds(events) >= 1, 'first run')

    await runtime.setConversationMode(conv.id, 'plan')
    await runtime.sendUserMessage({ conversationId: conv.id, text: '/plan draft the migration' })
    await waitFor(() => runEnds(events) >= 2, 'plan run')
    expect(count(prompts[1]!, '# Active Mode: /plan')).toBe(1)
    expect(prompts[1]).not.toContain('[Mode Changed]')
    expect(prompts[1]).toContain('draft the migration')
  })

  it('starts a new chat in the chosen mode without a change notice', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply('OK.')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.setConversationMode(conv.id, 'plan')
    // Switching to the mode it already has changes nothing
    await runtime.setConversationMode(conv.id, 'plan')
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'plan the work' })
    await waitFor(() => runEnds(events) >= 1, 'first run')
    expect(prompts[0]).toContain('# Active Mode: /plan')
    expect(prompts[0]).not.toContain('[Mode Changed]')
    await expect(runtime.setConversationMode('missing', 'plan')).rejects.toThrow('does not exist')
  })
})
