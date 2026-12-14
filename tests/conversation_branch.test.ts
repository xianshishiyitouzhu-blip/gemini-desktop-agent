import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

function setup(responder: MockTurnResponder, root = mkdtempSync(join(tmpdir(), 'gda-branch-'))) {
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

describe('A conversation in a branch of its own', () => {
  it('Git folder: works in a worktree, merges back on request, and goes away with the conversation', async () => {
    const prompts: string[] = []
    const { runtime, events, root } = setup(writingAgent(prompts))
    const ws = join(root, 'repo')
    mkdirSync(ws, { recursive: true })
    git(ws, 'init', '-q')
    writeFileSync(join(ws, 'README.md'), 'hello\n')
    git(ws, 'add', '-A')
    git(ws, 'commit', '-q', '-m', 'init')

    const conv = await runtime.createConversation({ workspacePath: ws, isolated: true })
    expect(conv.isolation?.baseWorkspacePath).toBe(resolve(ws))
    expect(conv.isolation?.branchName).toMatch(/^gda-chat\//)
    expect(resolve(conv.workspacePath)).not.toBe(resolve(ws))
    expect(existsSync(join(conv.workspacePath, 'README.md'))).toBe(true)
    expect(git(ws, 'branch', '--list', conv.isolation!.branchName!)).toContain(conv.isolation!.branchName!)

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write a note' })
    await waitFor(() => finishedRuns(events) >= 1, 'run')
    // The agent worked in the branch: the folder itself is untouched
    expect(existsSync(join(conv.workspacePath, 'notes-1.txt'))).toBe(true)
    expect(existsSync(join(ws, 'notes-1.txt'))).toBe(false)
    // The agent is told where it works (its prompt names the branch folder)
    expect(prompts[0]).toContain(conv.workspacePath)

    const preview = await runtime.previewConversationMerge(conv.id)
    expect(preview.changedFiles).toEqual([{ status: 'added', relativePath: 'notes-1.txt' }])
    expect(existsSync(join(ws, 'notes-1.txt'))).toBe(false)

    const merged = await runtime.mergeConversationBranch(conv.id)
    expect(merged.result.ok).toBe(true)
    expect(readFileSync(join(ws, 'notes-1.txt'), 'utf8')).toBe('from the branch')
    expect(merged.conversation.isolation?.mergedAt).toBeTruthy()

    // Everything in it is merged: deleting the conversation removes its folder and branch
    const branch = conv.isolation!.branchName!
    await runtime.deleteConversation(conv.id)
    expect(existsSync(conv.workspacePath)).toBe(false)
    expect(git(ws, 'branch', '--list', branch)).toBe('')
    expect(readFileSync(join(ws, 'notes-1.txt'), 'utf8')).toBe('from the branch')
  }, 60_000)

  it('folder without Git: works on a copy; throwing the branch away moves the conversation back to the folder', async () => {
    const prompts: string[] = []
    const { runtime, events, root } = setup(writingAgent(prompts))
    const ws = join(root, 'plain')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'a.txt'), 'a')

    const conv = await runtime.createConversation({ workspacePath: ws, isolated: true })
    expect(conv.isolation?.branchName).toBeUndefined()
    expect(readFileSync(join(conv.workspacePath, 'a.txt'), 'utf8')).toBe('a')

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write a note' })
    await waitFor(() => finishedRuns(events) >= 1, 'run')
    expect((await runtime.previewConversationMerge(conv.id)).changedFiles).toEqual([
      { status: 'added', relativePath: 'notes-1.txt' }
    ])

    const branchFolder = conv.workspacePath
    const back = await runtime.discardConversationBranch(conv.id)
    expect(back.isolation).toBeUndefined()
    expect(resolve(back.workspacePath)).toBe(resolve(ws))
    expect(existsSync(branchFolder)).toBe(false)
    expect(existsSync(join(ws, 'notes-1.txt'))).toBe(false)

    // The next run happens in the folder itself, and the agent is told so
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write another' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run')
    expect(prompts.at(-2)).toContain('[Branch Discarded]')
    expect(existsSync(join(ws, `notes-${prompts.length - 1}.txt`))).toBe(true)
  }, 60_000)

  it('keeps a branch with unmerged work when its conversation is deleted, and remembers branches across restarts', async () => {
    const prompts: string[] = []
    const first = setup(writingAgent(prompts))
    const ws = join(first.root, 'plain')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'a.txt'), 'a')
    await first.runtime.addMemory({ scope: 'workspace', workspacePath: ws, content: 'Prefer tabs for indentation in this project.' })

    const keep = await first.runtime.createConversation({ workspacePath: ws, isolated: true })
    await first.runtime.sendUserMessage({ conversationId: keep.id, text: 'write a note' })
    await waitFor(() => finishedRuns(first.events) >= 1, 'run')
    // The folder's memories reach the conversation working in its branch
    expect(prompts[0]).toContain('Prefer tabs for indentation in this project.')

    const gone = await first.runtime.createConversation({ workspacePath: ws, isolated: true })
    await first.dispose()

    const second = setup(writingAgent(prompts), first.root)
    const listed = await second.runtime.listConversations()
    expect(listed.find((c) => c.id === keep.id)?.isolation?.baseWorkspacePath).toBe(resolve(ws))
    // After a restart the copy still counts as part of the folder (trust, memories)
    expect(second.runtime.worktreeManager.findOriginWorkspace(keep.workspacePath)).toBe(resolve(ws))

    await second.runtime.deleteConversation(keep.id)
    expect(existsSync(join(keep.workspacePath, 'notes-1.txt'))).toBe(true)
    await second.runtime.deleteConversation(gone.id)
    expect(existsSync(gone.workspacePath)).toBe(false)
  }, 60_000)

  it('moves a conversation that has not started into a branch, and keeps a branch conversation in its folder', async () => {
    const prompts: string[] = []
    const { runtime, events, root } = setup(writingAgent(prompts))
    const ws = join(root, 'plain')
    mkdirSync(ws, { recursive: true })
    writeFileSync(join(ws, 'a.txt'), 'a')
    // The folder's own check command also counts in its branches
    await runtime.updateAutoCheckSettings({ customCommands: { [ws]: 'node check.js' } })

    const empty = await runtime.createConversation({ workspacePath: ws })
    const moved = await runtime.startConversationBranch(empty.id)
    expect(moved.isolation?.baseWorkspacePath).toBe(resolve(ws))
    expect(resolve(moved.workspacePath)).not.toBe(resolve(ws))
    expect(existsSync(join(moved.workspacePath, 'a.txt'))).toBe(true)
    expect(events.some((e) => e.type === 'conversation:updated' && e.conversation.id === empty.id && e.conversation.isolation)).toBe(true)
    // Asking again changes nothing
    expect((await runtime.startConversationBranch(empty.id)).workspacePath).toBe(moved.workspacePath)
    expect((await runtime.describeWorkspaceCheck(moved.workspacePath)).command).toBe('node check.js')

    // A branch conversation cannot simply switch folders
    await expect(runtime.updateConversationWorkspace(moved.id, root)).rejects.toThrow('独立分支')

    // A conversation that has started cannot move into a branch any more
    const started = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: started.id, text: 'write a note' })
    await waitFor(() => finishedRuns(events) >= 1, 'run')
    await expect(runtime.startConversationBranch(started.id)).rejects.toThrow('只有新对话')
  }, 60_000)

  it('refuses to open a branch of a folder that does not exist', async () => {
    const { runtime, root } = setup(() => reply('Done.'))
    await expect(runtime.createConversation({ workspacePath: join(root, 'missing'), isolated: true })).rejects.toThrow(
      '找不到这个文件夹'
    )
    expect(await runtime.listConversations()).toEqual([])
  }, 30_000)
})
