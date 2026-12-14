import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStreamEvent, RawStreamChunk } from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'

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
  for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

function setup(responder: MockTurnResponder) {
  const root = mkdtempSync(join(tmpdir(), 'gda-mention-'))
  tempDirs.push(root)
  const bridge = createGeminiBridgeSuite({ mockMode: true, persistence: { loadPolicy: () => FAST_POLICY } })
  bridge.transport.setMockTurnResponder(responder)
  const runtime = new DesktopAgentRuntime({
    dataDir: join(root, 'data'),
    defaultWorkspacePath: join(root, 'ws'),
    transport: bridge.transport,
    browserController: bridge.browserController,
    customHomeDir: join(root, 'home'),
    transportRetryDelayMs: 5
  })
  const events: AgentStreamEvent[] = []
  runtime.subscribeStreamEvents((e) => events.push(e))
  cleanups.push(async () => {
    await runtime.shutdown()
    bridge.dispose()
  })
  return { runtime, events, root }
}

describe('Search over past messages and @ mentions', () => {
  it('finds past messages by their text, newest first, with the text around the match', async () => {
    const { runtime, events } = setup(({ text }) =>
      reply(text.includes('pelican') ? 'The pelican plan is ready: 50% done_now.' : 'Nothing to see.')
    )
    const a = await runtime.createConversation({})
    await runtime.sendUserMessage({ conversationId: a.id, text: 'Draft the pelican migration plan' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run')
    const b = await runtime.createConversation({})
    await runtime.sendUserMessage({ conversationId: b.id, text: '天气怎么样' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run')

    const hits = await runtime.searchMessages('PELICAN')
    expect(hits.map((h) => [h.conversationId, h.role])).toEqual([
      [a.id, 'assistant'],
      [a.id, 'user']
    ])
    expect(hits[1]!.snippet).toBe('Draft the pelican migration plan')
    // % and _ are plain text, not wildcards
    expect((await runtime.searchMessages('50%')).length).toBe(1)
    expect((await runtime.searchMessages('done_now')).length).toBe(1)
    expect(await runtime.searchMessages('d%e')).toEqual([])
    expect((await runtime.searchMessages('天气'))[0]?.conversationId).toBe(b.id)
    expect(await runtime.searchMessages('   ')).toEqual([])
  }, 60_000)

  it('offers files and folders of the workspace for @, without node_modules or .git', async () => {
    const { runtime, root } = setup(() => reply('ok'))
    const ws = join(root, 'proj')
    mkdirSync(join(ws, 'src', 'util'), { recursive: true })
    mkdirSync(join(ws, 'node_modules', 'helper-lib'), { recursive: true })
    mkdirSync(join(ws, '.git'), { recursive: true })
    writeFileSync(join(ws, 'src', 'util', 'helper.ts'), 'export {}')
    writeFileSync(join(ws, 'src', 'app.ts'), 'export {}')
    writeFileSync(join(ws, 'README.md'), '# hi')
    writeFileSync(join(ws, 'node_modules', 'helper-lib', 'helper.js'), '')

    expect(await runtime.listMentionCandidates(ws, 'help')).toEqual([{ kind: 'file', path: 'src/util/helper.ts' }])
    expect(await runtime.listMentionCandidates(ws, 'src')).toEqual([
      { kind: 'folder', path: 'src' },
      { kind: 'folder', path: 'src/util' },
      { kind: 'file', path: 'src/app.ts' },
      { kind: 'file', path: 'src/util/helper.ts' }
    ])
    // Nothing typed yet: the top of the folder
    expect((await runtime.listMentionCandidates(ws, '')).map((c) => c.path).sort()).toEqual(['README.md', 'src'])
    expect(await runtime.listMentionCandidates(join(root, 'missing'), 'a')).toEqual([])
  }, 30_000)

  it('gives the agent what the user named with @: a file, a folder, an earlier conversation; nothing outside the folder', async () => {
    const prompts: string[] = []
    const { runtime, events, root } = setup(({ text }) => {
      prompts.push(text)
      return reply('Noted.')
    })
    const ws = join(root, 'ws')
    mkdirSync(join(ws, 'src'), { recursive: true })
    writeFileSync(join(ws, 'src', 'config.json'), '{ "port": 8123 }')
    writeFileSync(join(ws, 'src', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1]))
    writeFileSync(join(root, 'secret.txt'), 'outside the folder')

    const earlier = await runtime.createConversation({ workspacePath: ws, title: 'Port discussion' })
    await runtime.sendUserMessage({ conversationId: earlier.id, text: 'We agreed to move the API to port 8123.' })
    await waitFor(() => finishedRuns(events) >= 1, 'earlier run')

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({
      conversationId: conv.id,
      text: 'Check @config.json against @Port discussion',
      mentions: [
        { kind: 'file', path: 'src/config.json', label: 'config.json' },
        { kind: 'file', path: 'src/logo.png', label: 'logo.png' },
        { kind: 'folder', path: 'src', label: 'src' },
        { kind: 'conversation', conversationId: earlier.id, label: 'Port discussion' },
        { kind: 'file', path: '../secret.txt', label: 'secret.txt' },
        { kind: 'file', path: join(root, 'secret.txt'), label: 'secret.txt' }
      ]
    })
    await waitFor(() => finishedRuns(events) >= 2, 'run with mentions')
    const prompt = prompts.at(-1)!
    expect(prompt).toContain('[Mentioned]')
    expect(prompt).toContain('{ "port": 8123 }')
    expect(prompt).toContain('`src/logo.png`')
    expect(prompt).toContain('binary')
    expect(prompt).toMatch(/Folder `src`.*config\.json, logo\.png/)
    expect(prompt).toContain('Earlier conversation "Port discussion"')
    expect(prompt).toContain('We agreed to move the API to port 8123.')
    expect(prompt).not.toContain('outside the folder')
    // The message itself is stored as typed
    const detail = await runtime.getConversationDetail(conv.id)
    expect(detail.messages.find((m) => m.role === 'user')?.content).toBe('Check @config.json against @Port discussion')
  }, 60_000)
})
