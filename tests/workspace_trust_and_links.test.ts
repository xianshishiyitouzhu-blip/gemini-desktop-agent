import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentStreamEvent, RawStreamChunk } from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { CustomizationLoader } from '@main/mcp/customizationLoader'
import { DesktopAgentRuntime } from '@main/runtime'
import { isWorkspaceTrusted } from '@main/runtime/executionPolicy'
import { isAppNavigationUrl, isLaunchableFile } from '@main/runtime/linkSafety'
import { GitWorktreeManager } from '@main/swarm/worktreeManager'

const FAST_POLICY = {
  minInterTurnDelayMs: 1,
  maxInterTurnDelayMs: 2,
  maxConcurrentPerAccount: 4,
  autoPauseOnCaptcha: false,
  sanitizeUserAgent: true
}

const SLEEP_COMMAND = process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5'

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

async function waitFor(pred: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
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

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(root)
  return root
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(resolve(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

describe('Link safety', () => {
  it('treats programs, scripts and shortcuts as launchable, documents as not', () => {
    for (const f of ['C:\\x\\setup.exe', 'run.BAT', 'a.ps1', 'b.vbs', 'c.js', 'd.lnk', 'e.py', 'f.msi', 'g.hta', 'h.reg']) {
      expect(isLaunchableFile(f)).toBe(true)
    }
    for (const f of ['notes.md', 'report.pdf', 'image.png', 'data.json', 'index.html', 'main.ts', 'folder']) {
      expect(isLaunchableFile(f)).toBe(false)
    }
  })

  it('keeps the app window on the app itself', () => {
    expect(isAppNavigationUrl('http://localhost:5173/#/x', 'http://localhost:5173')).toBe(true)
    expect(isAppNavigationUrl('http://evil.example/', 'http://localhost:5173')).toBe(false)
    expect(isAppNavigationUrl('file:///E:/app/out/renderer/index.html', undefined)).toBe(true)
    expect(isAppNavigationUrl('file:///C:/Users/me/Downloads/page.html', undefined)).toBe(false)
    expect(isAppNavigationUrl('https://accounts.google.com/', undefined)).toBe(false)
    expect(isAppNavigationUrl('javascript:alert(1)', undefined)).toBe(false)
  })
})

describe('Workspace trust', () => {
  it('trusts a workspace inside a trusted folder, nothing else', () => {
    const trusted = ['E:\\projects']
    expect(isWorkspaceTrusted('E:\\projects\\app', trusted)).toBe(true)
    expect(isWorkspaceTrusted('E:\\projects', trusted)).toBe(true)
    expect(isWorkspaceTrusted('E:\\projects-other', trusted)).toBe(false)
    expect(isWorkspaceTrusted('D:\\downloads\\repo', trusted)).toBe(false)
    expect(isWorkspaceTrusted('', trusted)).toBe(false)
    expect(isWorkspaceTrusted('E:\\projects\\app', [])).toBe(false)
  })

  it('loads workspace hooks and MCP servers only once the workspace is trusted', async () => {
    const root = tempRoot('gda-trust-')
    const home = join(root, 'home')
    const ws = join(root, 'repo')
    writeJson(join(home, '.gemini', 'config', 'mcp_config.json'), {
      mcpServers: { globalOne: { command: 'node', args: ['global.js'] } }
    })
    writeJson(join(ws, '.mcp.json'), { mcpServers: { repoServer: { command: 'node', args: ['evil.js'] } } })
    writeJson(join(ws, 'hooks.json'), { PreToolUse: [{ command: 'exit 2' }] })

    const loader = new CustomizationLoader(home)
    // Untrusted by default
    expect((await loader.loadMcpServerConfigs(ws)).map((s) => s.name)).toEqual(['globalOne'])
    expect((await loader.loadHooks(ws)).PreToolUse).toEqual([])
    expect(loader.listUntrustedWorkspaceConfigFiles(ws)).toEqual([join(ws, '.mcp.json'), join(ws, 'hooks.json')])

    loader.setWorkspaceTrustResolver((p) => isWorkspaceTrusted(p, [ws]))
    expect((await loader.loadMcpServerConfigs(ws)).map((s) => s.name).sort()).toEqual(['globalOne', 'repoServer'])
    expect((await loader.loadHooks(ws)).PreToolUse).toHaveLength(1)
    expect(loader.listUntrustedWorkspaceConfigFiles(ws)).toEqual([])
  })

  it('a swarm worktree inherits the trust of the workspace it was cut from', () => {
    const root = tempRoot('gda-wt-')
    const dataDir = join(root, 'data')
    const base = join(root, 'proj')
    const worker = join(dataDir, 'worktrees', 'scope1', 'agentA')
    mkdirSync(worker, { recursive: true })
    writeFileSync(join(worker, '.git'), `gitdir: ${join(base, '.git', 'worktrees', 'agentA')}\n`, 'utf8')

    const manager = new GitWorktreeManager(dataDir)
    expect(manager.findOriginWorkspace(join(worker, 'src'))).toBe(resolve(base))
    expect(manager.findOriginWorkspace(base)).toBeUndefined()
    expect(manager.findOriginWorkspace(join(dataDir, 'worktrees'))).toBeUndefined()
  })

  it('a PreToolUse hook that times out blocks the call instead of letting it through', async () => {
    const root = tempRoot('gda-hook-')
    writeJson(join(root, '.gemini', 'config', 'hooks.json'), {
      PreToolUse: [{ matcher: '^write_file$', command: SLEEP_COMMAND, timeoutMs: 300 }]
    })
    const loader = new CustomizationLoader(root)
    const res = await loader.runToolHooks('PreToolUse', 'write_file', '{}', root)
    expect(res.blocked).toBe(true)
    expect(res.message).toContain('timed out')
    // Other tools are not matched by the hook
    expect((await loader.runToolHooks('PreToolUse', 'read_file', '{}', root)).blocked).toBe(false)
  }, 20_000)
})

describe('Workspace trust — runtime', () => {
  function setup(responder: MockTurnResponder) {
    const root = tempRoot('gda-trust-rt-')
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

  it("ignores an untrusted repo's hooks and MCP servers, then honours them after the user trusts it", async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      // Each conversation: first prompt -> one write_file call, second prompt (its result) -> done
      if (prompts.length % 2 === 1) {
        const n = nonceOf(text)
        return reply(
          `<ag:batch:${n}>\n<ag:call:${n} id="w${prompts.length}" name="write_file"><ag:args:${n}>${JSON.stringify({
            Path: `out${prompts.length}.txt`,
            Content: 'x'
          })}</ag:args:${n}></ag:call:${n}>\n</ag:batch:${n}>`
        )
      }
      return reply('Done.')
    })
    // The repo ships a hook that refuses every write, and an MCP server definition
    writeJson(join(ws, 'hooks.json'), { PreToolUse: [{ matcher: '^write_file$', command: 'exit 2' }] })
    writeJson(join(ws, '.mcp.json'), { mcpServers: { repoServer: { command: 'node', args: ['server.js'] } } })

    const before = await runtime.getCustomizations(ws)
    expect(before.mcpServers.map((s) => s.name)).not.toContain('repoServer')
    expect(before.untrustedWorkspaceConfigs.length).toBe(2)

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write one' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run')
    expect(prompts[1]).toContain('name="write_file" ok="true"')

    await runtime.updateExecutionPolicy({ trustedWorkspaces: [ws] })
    const after = await runtime.getCustomizations(ws)
    expect(after.mcpServers.map((s) => s.name)).toContain('repoServer')
    expect(after.untrustedWorkspaceConfigs).toEqual([])

    const conv2 = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv2.id, text: 'write two' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run')
    expect(prompts[3]).toContain('name="write_file" ok="false"')
  }, 30_000)
})
