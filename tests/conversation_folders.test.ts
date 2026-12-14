import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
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

function writeCall(nonce: string, path: string, content: string): string {
  return `<ag:batch:${nonce}>\n<ag:call:${nonce} id="w1" name="write_file"><ag:args:${nonce}>${JSON.stringify({
    Path: path,
    Content: content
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8'
  }).trim()
}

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

function setup(responder: MockTurnResponder, root = mkdtempSync(join(tmpdir(), 'gda-folders-'))) {
  if (!tempDirs.includes(root)) tempDirs.push(root)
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
  const dispose = async (): Promise<void> => {
    await runtime.shutdown()
    bridge.dispose()
  }
  cleanups.push(dispose)
  return { runtime, events, root, dispose }
}

/** The agent writes one file per run: notes-<n>.txt */
function writingAgent(prompts: string[]): MockTurnResponder {
  return ({ text }) => {
    prompts.push(text)
    if (text.includes('name="write_file"')) return reply('Done.')
    return reply(writeCall(nonceOf(text), `notes-${prompts.length}.txt`, 'from the branch'))
  }
}


function writeTo(path: string): MockTurnResponder {
  return ({ text }) => {
    if (text.includes('name="write_file"') || text.includes('[Tool Result')) return reply('Done.')
    return reply(writeCall(nonceOf(text), path, 'written'))
  }
}

describe('More folders per conversation, and conversations without a folder', () => {
  it('lets the agent work in the folders the user added, tells it about changes, and keeps the list clean', async () => {
    const prompts: string[] = []
    const root = mkdtempSync(join(tmpdir(), 'gda-folders-'))
    const other = join(root, 'other')
    mkdirSync(other, { recursive: true })
    const target = join(other, 'from-agent.txt')
    const { runtime, events } = setup(({ text }) => {
      prompts.push(text)
      return writeTo(target)({ text } as never)
    }, root)
    const ws = join(root, 'main')
    mkdirSync(join(ws, 'inner'), { recursive: true })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await expect(runtime.setConversationFolders(conv.id, [join(root, 'missing')])).rejects.toThrow('找不到这个文件夹')
    // Its own folder, a folder inside it and repeats are left out
    const updated = await runtime.setConversationFolders(conv.id, [other, ws, join(ws, 'inner'), `${other}${sep}`])
    expect(updated.extraFolders).toEqual([resolve(other)])
    expect(events.some((e) => e.type === 'conversation:updated' && e.conversation.extraFolders?.length === 1)).toBe(true)
    // The same list again changes nothing
    expect((await runtime.setConversationFolders(conv.id, [other])).extraFolders).toEqual([resolve(other)])

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write into the other folder' })
    await waitFor(() => finishedRuns(events) >= 1, 'run')
    // Written without asking (auto mode), like in the workspace
    expect(readFileSync(target, 'utf8')).toBe('written')
    expect(prompts[0]).toContain('Also Working In')
    expect(prompts[0]).toContain(resolve(other))

    // Removing them: the agent hears it at its next turn; the list is gone after a restart too
    await runtime.setConversationFolders(conv.id, [])
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'thanks' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run')
    expect(prompts.some((p) => p.includes('[Folders Updated] The user removed the extra folders'))).toBe(true)
    expect((await runtime.listConversations()).find((c) => c.id === conv.id)?.extraFolders).toBeUndefined()
  }, 60_000)

  it('gives a conversation without a folder a scratch folder of its own, gone with the conversation', async () => {
    const prompts: string[] = []
    const { runtime, events, root } = setup(({ text }) => {
      prompts.push(text)
      return reply('Done.')
    })
    const conv = await runtime.createConversation({ scratch: true })
    expect(conv.scratch).toBe(true)
    expect(resolve(conv.workspacePath).startsWith(resolve(join(root, 'data')))).toBe(true)
    expect(existsSync(conv.workspacePath)).toBe(true)

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'hello' })
    await waitFor(() => finishedRuns(events) >= 1, 'run')
    expect(prompts[0]).toContain('a scratch folder of this conversation')

    // Picking a folder later makes it an ordinary conversation
    const other = await runtime.createConversation({ scratch: true })
    const ws = join(root, 'picked')
    mkdirSync(ws, { recursive: true })
    const moved = await runtime.updateConversationWorkspace(other.id, ws)
    expect(moved.scratch).toBeUndefined()
    expect(resolve(moved.workspacePath)).toBe(resolve(ws))

    const folder = conv.workspacePath
    await runtime.deleteConversation(conv.id)
    expect(existsSync(folder)).toBe(false)
    await runtime.deleteConversation(other.id)
    expect(existsSync(ws)).toBe(true)
  }, 60_000)
})
