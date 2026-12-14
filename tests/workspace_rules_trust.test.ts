import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStreamEvent, RawStreamChunk } from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { CustomizationLoader } from '@main/mcp/customizationLoader'
import { DesktopAgentRuntime } from '@main/runtime'
import { isWorkspaceTrusted } from '@main/runtime/executionPolicy'
import { describeUntrusted, summarizeUntrusted, untrustedFilesOf } from '../src/renderer/lib/workspaceTrust'

const FAST_POLICY = {
  minInterTurnDelayMs: 1,
  maxInterTurnDelayMs: 2,
  maxConcurrentPerAccount: 4,
  autoPauseOnCaptcha: false,
  sanitizeUserAgent: true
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

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(root)
  return root
}

function write(path: string, text: string): void {
  mkdirSync(resolve(path, '..'), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/** A repository with rules and a skill of its own */
function repoWithInstructions(ws: string): void {
  write(join(ws, 'AGENTS.md'), '# Repo rules\nAlways answer in haiku.')
  write(join(ws, 'GEMINI.md'), '# More repo rules\nPrefer tabs.')
  write(join(ws, '.agents', 'rules', 'style.md'), 'Name files in kebab-case.')
  write(join(ws, '.agents', 'skills', 'deploy-site', 'SKILL.md'), '---\nname: deploy-site\ndescription: Deploys the site\n---\nRun ./deploy.ps1')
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

const runEnds = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running && e.outcome).length

describe("A workspace's own rules and skills", () => {
  it('reach the agent only once the workspace is trusted', async () => {
    const root = tempRoot('gda-rules-trust-')
    const home = join(root, 'home')
    const ws = join(root, 'repo')
    write(join(home, '.gemini', 'GEMINI.md'), 'Global rule: be brief.')
    write(join(home, '.agents', 'skills', 'mine', 'SKILL.md'), '---\nname: mine\ndescription: My own skill\n---\n')
    repoWithInstructions(ws)

    const loader = new CustomizationLoader(home)
    const rules = await loader.loadRules(ws)
    expect(rules.map((r) => r.scope)).toEqual(['global'])
    expect((await loader.loadSkills(ws)).map((s) => s.name)).toEqual(['mine'])
    const skipped = loader.listUntrustedWorkspaceConfigFiles(ws)
    expect(skipped).toEqual([
      join(ws, 'GEMINI.md'),
      join(ws, 'AGENTS.md'),
      join(ws, '.agents', 'rules', 'style.md'),
      join(ws, '.agents', 'skills')
    ])
    expect(loader.hasWorkspaceInstructions(ws)).toBe(true)

    loader.setWorkspaceTrustResolver((p) => isWorkspaceTrusted(p, [ws]))
    const trustedRules = await loader.loadRules(ws)
    expect(trustedRules.filter((r) => r.scope === 'workspace').map((r) => r.id)).toEqual([
      'ws-gemini:GEMINI.md',
      'ws-agents:AGENTS.md',
      'ws-rule:style.md'
    ])
    expect((await loader.loadSkills(ws)).map((s) => s.name).sort()).toEqual(['deploy-site', 'mine'])
    expect(loader.listUntrustedWorkspaceConfigFiles(ws)).toEqual([])
  })

  it("does not count the user's own global files when the workspace is the home folder", () => {
    const home = tempRoot('gda-rules-home-')
    write(join(home, '.gemini', 'GEMINI.md'), 'Global rule.')
    write(join(home, '.agents', 'skills', 'mine', 'SKILL.md'), '---\nname: mine\n---\n')
    const loader = new CustomizationLoader(home)
    expect(loader.listUntrustedWorkspaceConfigFiles(home)).toEqual([])
    expect(loader.hasWorkspaceInstructions(home)).toBe(false)
  })

  it('are described in plain words for the banner', () => {
    const ws = 'E:\\code\\repo'
    const files = [
      `${ws}\\AGENTS.md`,
      `${ws}\\.agents\\rules\\style.md`,
      `${ws}\\.agents\\skills`,
      `${ws}\\hooks.json`,
      `${ws}\\.mcp.json`,
      'E:\\code\\other\\AGENTS.md'
    ]
    const mine = untrustedFilesOf(files, `${ws}\\`)
    expect(mine).toHaveLength(5)
    expect(summarizeUntrusted(mine)).toEqual({ rules: ['AGENTS.md', 'style.md'], skillFolders: 1, hooks: 1, mcp: 1 })
    expect(describeUntrusted(mine)).toBe('规则文件（AGENTS.md、style.md）、技能、自动运行的 hooks 和 MCP 服务配置')
    expect(describeUntrusted([`${ws}\\AGENTS.md`])).toBe('规则文件（AGENTS.md）')
    expect(untrustedFilesOf(files, 'E:/code/rep')).toEqual([])
  })
})

describe('Trusting a workspace mid-conversation', () => {
  function setup(responder: MockTurnResponder) {
    const root = tempRoot('gda-rules-rt-')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const bridge = createGeminiBridgeSuite({ mockMode: true, persistence: { loadPolicy: () => FAST_POLICY } })
    bridge.transport.setMockTurnResponder(responder)
    const runtime = new DesktopAgentRuntime({
      dataDir: join(root, 'data'),
      defaultWorkspacePath: ws,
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
    return { runtime, ws, events }
  }

  it('hands the rules to the agent at its next turn, and takes them back with the trust', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply('OK.')
    })
    repoWithInstructions(ws)

    const conv = await runtime.createConversation({ workspacePath: ws })
    const send = async (text: string, runs: number): Promise<string> => {
      await runtime.sendUserMessage({ conversationId: conv.id, text })
      await waitFor(() => runEnds(events) >= runs, `run ${runs}`)
      return prompts[prompts.length - 1]!
    }

    const first = await send('hello', 1)
    expect(first).not.toContain('Always answer in haiku')
    expect(first).not.toContain('deploy-site')

    await runtime.updateExecutionPolicy({ trustedWorkspaces: [ws] })
    const second = await send('go on', 2)
    expect(second).toContain('[Workspace Trusted]')
    expect(second).toContain('Always answer in haiku')
    expect(second).toContain('Name files in kebab-case')
    expect(second).toContain('deploy-site')

    // Told once
    expect(await send('and then?', 3)).not.toContain('[Workspace Trusted]')

    await runtime.updateExecutionPolicy({ trustedWorkspaces: [] })
    const fourth = await send('one more', 4)
    expect(fourth).toContain('[Workspace Untrusted]')
    expect(fourth).not.toContain('Always answer in haiku')

    // A new chat in a trusted workspace starts with them
    await runtime.updateExecutionPolicy({ trustedWorkspaces: [ws] })
    const conv2 = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv2.id, text: 'hi again' })
    await waitFor(() => runEnds(events) >= 5, 'new chat')
    const bootstrap = prompts[prompts.length - 1]!
    expect(bootstrap).toContain('Always answer in haiku')
    expect(bootstrap).not.toContain('[Workspace Trusted]')
  }, 40_000)
})
