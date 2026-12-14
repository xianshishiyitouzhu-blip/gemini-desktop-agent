import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStreamEvent, ChatMessageRecord } from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import { buildToolResultsDigest } from '@main/runtime/contextCompactor'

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

function toolCall(nonce: string, id: string, name: string, argsJson: string): string {
  return `<ag:call:${nonce} id="${id}" name="${name}"><ag:args:${nonce}>${argsJson}</ag:args:${nonce}></ag:call:${nonce}>`
}

function batch(nonce: string, ...calls: string[]): string {
  return `<ag:batch:${nonce}>\n${calls.join('\n')}\n</ag:batch:${nonce}>`
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const finishedRuns = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running).length

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn().catch(() => {})
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

function setup(responder: MockTurnResponder) {
  const root = mkdtempSync(join(tmpdir(), 'gda-sidecompact-'))
  tempDirs.push(root)
  const ws = join(root, 'ws')
  mkdirSync(ws, { recursive: true })
  const bridge = createGeminiBridgeSuite({
    mockMode: true,
    persistence: { loadPolicy: () => FAST_POLICY }
  })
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

describe('Checkpoints', () => {
  it('digests the latest tool calls with their outcome and output', () => {
    const msg = (calls: ChatMessageRecord['toolCalls']): ChatMessageRecord => ({
      id: Math.random().toString(36),
      conversationId: 'c',
      agentName: 'primary',
      role: 'assistant',
      content: '',
      toolCalls: calls,
      turnIndex: 0,
      createdAt: new Date().toISOString()
    })
    const digest = buildToolResultsDigest([
      msg([
        {
          callId: 'a',
          name: 'run_command',
          argsJson: '{"CommandLine":"npm test"}',
          status: 'error',
          outputPreview: '3 failing\n  parser.spec.ts',
          startedAt: ''
        }
      ]),
      msg([{ callId: 'b', name: 'read_file', argsJson: '{"Path":"src/a.ts"}', status: 'done', outputPreview: 'export const a = 1', startedAt: '' }])
    ])
    expect(digest).toContain('- run_command({"CommandLine":"npm test"}) -> FAILED: 3 failing parser.spec.ts')
    expect(digest).toContain('- read_file({"Path":"src/a.ts"}) -> ok: export const a = 1')
    expect(digest.indexOf('run_command')).toBeLessThan(digest.indexOf('read_file'))
  })
})

describe('Worker / subagent auto-compaction', () => {
  it('moves a long-running subagent to a fresh chat that still knows its own assignment', async () => {
    const PADDING = 'x'.repeat(150_000)
    const subPrompts: string[] = []
    const primaryPrompts: string[] = []
    const { runtime, ws, events } = setup(({ ownerAgentId, text }) => {
      const n = nonceOf(text)
      if (ownerAgentId.startsWith('subagent:')) {
        subPrompts.push(text)
        if (subPrompts.length <= 3) {
          // Each turn sends ~150 KB back, so three turns pass the 420 KB chat budget
          return [
            {
              type: 'text_delta',
              delta: `${PADDING}\n${batch(n, toolCall(n, `s${subPrompts.length}`, 'update_focus', JSON.stringify({ focus: `step ${subPrompts.length}` })))}`
            },
            { type: 'turn_complete', finishReason: 'stop' }
          ]
        }
        return [
          { type: 'text_delta', delta: 'Parser module finished.' },
          { type: 'turn_complete', finishReason: 'stop' }
        ]
      }
      primaryPrompts.push(text)
      if (primaryPrompts.length === 1) {
        return [
          {
            type: 'text_delta',
            delta: batch(n, toolCall(n, 'p1', 'invoke_subagent', JSON.stringify({ name: 'self', prompt: 'Build the parser module for config files.' })))
          },
          { type: 'turn_complete', finishReason: 'stop' }
        ]
      }
      return [
        { type: 'text_delta', delta: 'Primary done.' },
        { type: 'turn_complete', finishReason: 'stop' }
      ]
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Refactor the whole app.' })
    await waitFor(() => finishedRuns(events) >= 1 && primaryPrompts.length >= 2, 'primary run end', 30_000)

    expect(subPrompts).toHaveLength(4)
    const firstNonce = nonceOf(subPrompts[0]!)
    const fresh = subPrompts[3]!
    // A new chat: new nonce, bootstrap with the checkpoint
    expect(nonceOf(fresh)).not.toBe(firstNonce)
    expect(fresh).toContain('Compacted Session Handover Checkpoint (subagent')
    // Its own assignment, not the user's request to the lead
    expect(fresh).toContain('## Your Assignment\nBuild the parser module for config files.')
    // What it already did, including the result of the batch sent right before the reset
    expect(fresh).toContain('update_focus({ "focus": "step 1" }) -> ok')
    expect(fresh).toContain('Tool Results Carried Over')
    expect(fresh).toContain('id="s3" name="update_focus" ok="true"')
    expect(primaryPrompts[1]).toContain('Parser module finished.')
  }, 40_000)
})
