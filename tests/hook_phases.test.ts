import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStreamEvent, ChatMessageRecord, RawStreamChunk } from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { CustomizationLoader } from '@main/mcp/customizationLoader'
import { DesktopAgentRuntime } from '@main/runtime'

const FAST_POLICY = {
  minInterTurnDelayMs: 1,
  maxInterTurnDelayMs: 2,
  maxConcurrentPerAccount: 4,
  autoPauseOnCaptcha: false,
  sanitizeUserAgent: true
}

const isWindows = process.platform === 'win32'
/** Reads the hook's JSON from stdin into $j (PowerShell) */
const READ_JSON = '$j = [Console]::In.ReadToEnd() | ConvertFrom-Json; '

function nonceOf(text: string): string {
  const m = /\[ATCP:([a-z0-9]{4,12})/.exec(text) ?? /Session Nonce:\s*([a-z0-9]{4,12})/.exec(text)
  if (!m?.[1]) throw new Error(`No ATCP nonce in prompt: ${text.slice(0, 200)}`)
  return m[1]
}

function reply(text: string): RawStreamChunk[] {
  return [
    { type: 'text_delta', delta: text },
    { type: 'turn_complete', finishReason: 'stop' }
  ]
}

function writeCall(nonce: string, id: string, path: string): string {
  return `<ag:batch:${nonce}>\n<ag:call:${nonce} id="${id}" name="write_file"><ag:args:${nonce}>${JSON.stringify({
    Path: path,
    Content: 'x'
  })}</ag:args:${nonce}></ag:call:${nonce}>\n</ag:batch:${nonce}>`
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

const systemNotices = (events: AgentStreamEvent[]): string[] =>
  events
    .filter((e): e is Extract<AgentStreamEvent, { type: 'message:created' }> => e.type === 'message:created')
    .map((e) => e.message as ChatMessageRecord)
    .filter((m) => m.role === 'system')
    .map((m) => m.content)

const tempDirs: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(root)
  return root
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(resolve(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

describe.skipIf(!isWindows)('Hooks — the loader', () => {
  it('runs model and stop hooks by agent name, passes on what they print, and guards when they fail', async () => {
    const root = tempRoot('gda-hookphase-')
    writeJson(join(root, '.gemini', 'config', 'hooks.json'), {
      BeforeModel: [
        { matcher: '^primary$', command: `${READ_JSON}Write-Output ('规则：第 ' + $j.turn + ' 轮')` },
        { matcher: '^worker', command: 'exit 2' }
      ],
      AfterModel: [{ command: 'Start-Sleep -Seconds 5', timeoutMs: 300 }],
      Stop: [{ command: 'Start-Sleep -Seconds 5', timeoutMs: 300 }],
      PostToolUse: [{ command: 'exit 2' }]
    })
    const loader = new CustomizationLoader(root)

    // Exit 0: what it printed comes back, Chinese intact; another agent's hook is not run
    const before = await loader.runHooks('BeforeModel', 'primary', JSON.stringify({ turn: 3 }), root)
    expect(before).toEqual({ blocked: false, output: ['规则：第 3 轮'] })
    const worker = await loader.runHooks('BeforeModel', 'worker-1', '{}', root)
    expect(worker.blocked).toBe(true)

    // A guard that cannot answer counts as no; a Stop hook that cannot answer lets the agent stop
    const after = await loader.runHooks('AfterModel', 'primary', '{}', root)
    expect(after.blocked).toBe(true)
    expect(after.message).toContain('timed out')
    expect((await loader.runHooks('Stop', 'primary', '{}', root)).blocked).toBe(false)
    // PostToolUse cannot say no
    expect((await loader.runToolHooks('PostToolUse', 'write_file', '{}', root)).blocked).toBe(false)
  }, 30_000)
})

describe.skipIf(!isWindows)('Hooks — in a run', () => {
  function setup(hooks: Record<string, unknown>, responder: MockTurnResponder) {
    const root = tempRoot('gda-hookrun-')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const home = join(root, 'home')
    writeJson(join(home, '.gemini', 'config', 'hooks.json'), hooks)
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
      customHomeDir: home,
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

  it('BeforeModel adds what it prints to the turn, and holds the turn back when it says no', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      {
        BeforeModel: [
          {
            command: `${READ_JSON}if (($j.userText -join ' ') -match 'secret') { Write-Output 'no secrets to the model'; exit 2 }; Write-Output 'Use tabs in this project.'`
          }
        ]
      },
      ({ text }) => {
        prompts.push(text)
        return reply('Done.')
      }
    )
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'hello' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('[Hook Context]')
    expect(prompts[0]).toContain('Use tabs in this project.')

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'the secret is 42' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run')
    // Nothing went to the model; the user is told why
    expect(prompts).toHaveLength(1)
    expect(systemNotices(events).some((n) => n.includes('BeforeModel') && n.includes('no secrets to the model'))).toBe(true)
  }, 60_000)

  it("AfterModel turns back a reply before its calls run and tells the model why; the next reply goes through", async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      {
        AfterModel: [
          {
            command: `${READ_JSON}if (@($j.toolCalls | Where-Object { $_.arguments.Path -like '*.secret' }).Count -gt 0) { Write-Output 'do not write .secret files'; exit 2 }`
          }
        ]
      },
      ({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (prompts.length === 1) return reply(writeCall(n, 'w1', 'keys.secret'))
        if (prompts.length === 2) return reply(writeCall(n, 'w2', 'notes.txt'))
        return reply('Done.')
      }
    )
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write files' })
    await waitFor(() => finishedRuns(events) >= 1, 'run')

    expect(existsSync(join(ws, 'keys.secret'))).toBe(false)
    expect(existsSync(join(ws, 'notes.txt'))).toBe(true)
    expect(prompts[1]).toContain('NOT EXECUTED — an AfterModel hook')
    expect(prompts[1]).toContain('do not write .secret files')
    expect(prompts[2]).toContain('name="write_file" ok="true"')
    expect(systemNotices(events).some((n) => n.includes('AfterModel'))).toBe(true)
  }, 60_000)

  it('Stop sends the agent back to work once, then lets it finish', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      {
        Stop: [{ command: `${READ_JSON}if (-not $j.stopHookActive) { Write-Output 'Also write README.md'; exit 2 }` }]
      },
      ({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (text.includes('Also write README.md')) return reply(writeCall(n, 'r1', 'README.md'))
        return reply('Done.')
      }
    )
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'do the task' })
    await waitFor(() => finishedRuns(events) >= 1, 'run')

    expect(existsSync(join(ws, 'README.md'))).toBe(true)
    expect(prompts[1]).toContain('[Hook] A Stop hook')
    // Asked once: after the README the hook let it stop
    expect(prompts).toHaveLength(3)
  }, 60_000)
})
