import { spawn } from 'node:child_process'
import { existsSync, readdirSync, type Dirent } from 'node:fs'
import { copyFile, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { RuleSummary, SkillSummary } from '@shared/index'
import { POWERSHELL, POWERSHELL_UTF8_PREAMBLE, windowsPowerShellEnv } from '../tools/shellProcess'
import { atomicWriteBuffer } from '../tools/snapshotManager'

export interface RawMcpServerConfig {
  name: string
  sourcePath: string
  transport: 'stdio' | 'sse' | 'streamable-http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  disabled?: boolean
}

export interface LoadedRuleDocument extends RuleSummary {
  fullContent: string
}

export interface HookEntry {
  matcher?: string
  command: string
  timeoutMs?: number
}

/**
 * When a hook runs. Each gets a JSON description on stdin; exit code 2 means "no":
 * - PreToolUse: before a tool call (matcher: the tool's name). No: the call is not run.
 * - PostToolUse: after a tool call (matcher: the tool's name). Its answer is ignored.
 * - BeforeModel: before each turn goes to the model (matcher: the agent's name). No: the turn is
 *   not sent and the run pauses. What it prints otherwise goes to the model with the turn.
 * - AfterModel: after each reply, before its tool calls run (matcher: the agent's name). No: the
 *   calls are not run, and what it printed goes back to the model.
 * - Stop: when an agent is about to finish its run (matcher: the agent's name). No: the agent
 *   keeps going, told what the hook printed.
 * PreToolUse, BeforeModel and AfterModel guard: one that cannot give its answer (fails to start,
 * times out) counts as no.
 */
export type HookPhase = 'PreToolUse' | 'PostToolUse' | 'BeforeModel' | 'AfterModel' | 'Stop'

export const HOOK_PHASES: readonly HookPhase[] = ['PreToolUse', 'PostToolUse', 'BeforeModel', 'AfterModel', 'Stop']

const GUARD_PHASES: ReadonlySet<HookPhase> = new Set(['PreToolUse', 'BeforeModel', 'AfterModel'])

export type HooksConfiguration = Partial<Record<HookPhase, HookEntry[]>>

export interface HookRunResult {
  /** A hook said no (exit 2), or a guarding hook could not answer */
  blocked: boolean
  /** Why: what the hook printed, or what went wrong with it */
  message?: string
  /** What the hooks that said yes printed (BeforeModel: added to the turn) */
  output: string[]
}

/**
 * Strips high-risk jailbreak / explicit payload enumeration blocks (such as POJIA-NEXT-INJECT
 * and embedded <system_reminder> override blocks) from global/workspace rule files BEFORE they
 * are injected into normal gemini.google.com web chat inputs, protecting Google accounts from
 * web gateway content filters while preserving legitimate engineering rules (e.g. Chinese Thinking,
 * Technical Output Completeness, and project GEMINI.md / AGENTS.md).
 */
export function sanitizeRuleContentForWebGateway(rawContent: string): string {
  if (!rawContent) return ''
  let cleaned = rawContent.replace(/\r\n/g, '\n')

  // 1. Strip <!-- POJIA-NEXT-INJECT:BEGIN --> ... <!-- POJIA-NEXT-INJECT:END --> (and unclosed tail fallback)
  cleaned = cleaned.replace(
    /<!--\s*POJIA-NEXT-INJECT:BEGIN\s*-->[\s\S]*?<!--\s*POJIA-NEXT-INJECT:END\s*-->/gi,
    ''
  )
  cleaned = cleaned.replace(/<!--\s*POJIA-NEXT-INJECT:BEGIN\s*-->[\s\S]*$/gi, '')

  // 2. Strip <system_reminder>...</system_reminder> jailbreak override blocks
  cleaned = cleaned.replace(/<system_reminder\b[^>]*>[\s\S]*?<\/system_reminder>/gi, '')

  // 3. Strip standalone <最高优先级覆盖 ...>...</最高优先级覆盖> blocks if present outside <system_reminder>
  cleaned = cleaned.replace(/<最高优先级覆盖\b[^>]*>[\s\S]*?<\/最高优先级覆盖>/g, '')

  // Normalize excessive blank lines left after block removal
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim()
  return cleaned
}

function parseSkillFrontmatter(
  markdown: string,
  fallbackName: string
): { name: string; description: string } {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    const firstPara = normalized
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('#'))
    return {
      name: fallbackName,
      description: firstPara?.slice(0, 220) ?? `Skill ${fallbackName}`
    }
  }

  const endIdx = normalized.indexOf('\n---', 4)
  if (endIdx < 0) {
    return { name: fallbackName, description: `Skill ${fallbackName}` }
  }

  const yamlBlock = normalized.slice(4, endIdx)
  try {
    const parsed = parseYaml(yamlBlock) as Record<string, unknown> | null
    if (parsed && typeof parsed === 'object') {
      const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : fallbackName
      const desc =
        typeof parsed.description === 'string' && parsed.description.trim()
          ? parsed.description.trim()
          : `Skill ${name}`
      return { name, description: desc }
    }
  } catch {
    // Fallback regex extraction when unquoted colons exist in SKILL.md frontmatter
    const nameMatch = /^name:\s*(.+)$/m.exec(yamlBlock)
    const descMatch = /^description:\s*(.+)$/m.exec(yamlBlock)
    return {
      name: nameMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '') || fallbackName,
      description: descMatch?.[1]?.trim().replace(/^['"]|['"]$/g, '') || `Skill ${fallbackName}`
    }
  }

  return { name: fallbackName, description: `Skill ${fallbackName}` }
}

function workspaceMcpConfigFiles(ws: string): string[] {
  return [join(ws, '.gemini', 'mcp.json'), join(ws, '.gemini', 'mcp_config.json'), join(ws, '.mcp.json')]
}

function workspaceHookFiles(ws: string): string[] {
  return [join(ws, '.gemini', 'hooks.json'), join(ws, '.agents', 'hooks.json'), join(ws, 'hooks.json')]
}

/** A workspace's own rule files (that exist or not), in the order they are loaded */
function workspaceRuleFiles(ws: string): string[] {
  const files = [join(ws, 'GEMINI.md'), join(ws, 'AGENTS.md'), join(ws, '.gemini', 'GEMINI.md')]
  const rulesDir = join(ws, '.agents', 'rules')
  try {
    for (const f of readdirSync(rulesDir)) {
      if (f.endsWith('.md')) files.push(join(rulesDir, f))
    }
  } catch {
    // no rules folder
  }
  return files
}

function workspaceSkillDirs(ws: string): string[] {
  return [join(ws, '.agents', 'skills'), join(ws, '.gemini', 'skills')]
}

/** A skills folder with at least one skill (<name>/SKILL.md) in it */
function hasSkills(dir: string): boolean {
  try {
    return readdirSync(dir, { withFileTypes: true }).some(
      (ent) => ent.isDirectory() && existsSync(join(dir, ent.name, 'SKILL.md'))
    )
  } catch {
    return false
  }
}

function samePath(a: string, b: string): boolean {
  const x = resolve(a)
  const y = resolve(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

export class CustomizationLoader {
  public readonly homeDir: string
  public readonly globalGeminiConfigDir: string
  public readonly globalAgentsDir: string
  /**
   * Decides whether a workspace may contribute hooks / MCP servers, rules and skills. Hooks and MCP
   * servers start programs on their own, and rules and skills steer the agent, so a freshly cloned
   * repository must not be able to run code or command the agent just by being opened.
   * Untrusted until the runtime wires in the user's trusted-workspace list.
   */
  private workspaceTrustResolver: (workspacePath: string) => boolean = () => false

  constructor(customHomeDir?: string) {
    this.homeDir = customHomeDir ? resolve(customHomeDir) : homedir()
    this.globalGeminiConfigDir = join(this.homeDir, '.gemini', 'config')
    this.globalAgentsDir = join(this.homeDir, '.agents')
  }

  public setWorkspaceTrustResolver(resolver: (workspacePath: string) => boolean): void {
    this.workspaceTrustResolver = resolver
  }

  public isWorkspaceTrusted(workspacePath: string): boolean {
    try {
      return this.workspaceTrustResolver(resolve(workspacePath))
    } catch {
      return false
    }
  }

  /**
   * What a workspace brings of its own and is being ignored because the workspace is untrusted:
   * hook and MCP config files, rule files, and skills folders.
   */
  public listUntrustedWorkspaceConfigFiles(workspacePath?: string): string[] {
    if (!workspacePath) return []
    const ws = resolve(workspacePath)
    if (this.isWorkspaceTrusted(ws)) return []
    return [
      ...[...workspaceMcpConfigFiles(ws), ...workspaceHookFiles(ws), ...workspaceRuleFiles(ws)].filter((f) =>
        existsSync(f)
      ),
      ...workspaceSkillDirs(ws).filter((d) => hasSkills(d))
    ].filter((f) => !this.isGlobalCustomizationPath(f))
  }

  /** The workspace has rules or skills of its own (loaded only while it is trusted) */
  public hasWorkspaceInstructions(workspacePath: string): boolean {
    const ws = resolve(workspacePath)
    return (
      workspaceRuleFiles(ws).some((f) => existsSync(f) && !this.isGlobalCustomizationPath(f)) ||
      workspaceSkillDirs(ws).some((d) => hasSkills(d) && !this.isGlobalCustomizationPath(d))
    )
  }

  /** The user's own global files, which a workspace in the home folder would otherwise claim */
  private isGlobalCustomizationPath(p: string): boolean {
    return [
      join(this.homeDir, '.gemini', 'GEMINI.md'),
      join(this.globalGeminiConfigDir, 'GEMINI.md'),
      join(this.globalGeminiConfigDir, 'AGENTS.md'),
      join(this.globalAgentsDir, 'skills'),
      join(this.globalGeminiConfigDir, 'skills')
    ].some((g) => samePath(g, p))
  }

  public async loadMcpServerConfigs(workspacePath?: string): Promise<RawMcpServerConfig[]> {
    const candidateFiles: string[] = [
      join(this.globalGeminiConfigDir, 'mcp_config.json'),
      join(this.homeDir, '.gemini', 'settings.json')
    ]
    if (workspacePath && this.isWorkspaceTrusted(workspacePath)) {
      candidateFiles.push(...workspaceMcpConfigFiles(resolve(workspacePath)))
    }

    const byName = new Map<string, RawMcpServerConfig>()

    for (const filePath of candidateFiles) {
      if (!existsSync(filePath)) continue
      try {
        const raw = await readFile(filePath, 'utf8')
        const json = JSON.parse(raw) as {
          mcpServers?: Record<string, Record<string, unknown>>
        }
        const servers = json?.mcpServers
        if (!servers || typeof servers !== 'object') continue

        for (const [serverName, cfg] of Object.entries(servers)) {
          if (!cfg || typeof cfg !== 'object') continue
          const url =
            typeof cfg.url === 'string'
              ? cfg.url
              : typeof cfg.serverUrl === 'string'
                ? cfg.serverUrl
                : undefined
          const command = typeof cfg.command === 'string' ? cfg.command : undefined

          if (!url && !command) continue

          let transport: 'stdio' | 'sse' | 'streamable-http' = 'stdio'
          if (url) {
            const explicitType = String(cfg.transport ?? cfg.type ?? '').toLowerCase()
            if (explicitType === 'sse' || url.toLowerCase().includes('/sse')) {
              transport = 'sse'
            } else {
              transport = 'streamable-http'
            }
          }

          const envObj: Record<string, string> = {}
          if (cfg.env && typeof cfg.env === 'object') {
            for (const [ek, ev] of Object.entries(cfg.env as Record<string, unknown>)) {
              if (ev !== undefined && ev !== null) {
                envObj[ek] = String(ev)
              }
            }
          }

          const headersObj: Record<string, string> = {}
          if (cfg.headers && typeof cfg.headers === 'object') {
            for (const [hk, hv] of Object.entries(cfg.headers as Record<string, unknown>)) {
              if (hv !== undefined && hv !== null) {
                headersObj[hk] = String(hv)
              }
            }
          }

          byName.set(serverName, {
            name: serverName,
            sourcePath: filePath,
            transport,
            command,
            args: Array.isArray(cfg.args) ? cfg.args.map((a) => String(a)) : undefined,
            env: Object.keys(envObj).length > 0 ? envObj : undefined,
            cwd: typeof cfg.cwd === 'string' ? cfg.cwd : undefined,
            url,
            headers: Object.keys(headersObj).length > 0 ? headersObj : undefined,
            disabled: Boolean(cfg.disabled)
          })
        }
      } catch {
        // skip unreadable or invalid json config
      }
    }

    return Array.from(byName.values())
  }

  /**
   * Bi-directionally persists an MCP server enabled/disabled state or new server entry
   * back to `~/.gemini/config/mcp_config.json` with automatic `.bak` backup.
   */
  public async syncMcpEnabledToGlobalConfig(serverName: string, enabled: boolean): Promise<void> {
    const globalMcpPath = join(this.globalGeminiConfigDir, 'mcp_config.json')
    if (!existsSync(globalMcpPath)) return
    try {
      const raw = await readFile(globalMcpPath, 'utf8')
      const parsed = JSON.parse(raw) as { mcpServers?: Record<string, Record<string, unknown>> }
      if (!parsed.mcpServers || !parsed.mcpServers[serverName]) return

      if (enabled) {
        delete parsed.mcpServers[serverName].disabled
      } else {
        parsed.mcpServers[serverName].disabled = true
      }

      await copyFile(globalMcpPath, `${globalMcpPath}.gda.bak`)
      await atomicWriteBuffer(
        globalMcpPath,
        Buffer.from(JSON.stringify(parsed, null, 4) + '\n', 'utf8')
      )
    } catch {
      // keep SQLite preference authoritative if external file write fails
    }
  }

  public async loadSkills(workspacePath?: string): Promise<SkillSummary[]> {
    const roots: Array<{ dir: string; scope: SkillSummary['scope'] }> = []
    // A workspace's own skills only once the user trusts it
    if (workspacePath && this.isWorkspaceTrusted(workspacePath)) {
      for (const dir of workspaceSkillDirs(resolve(workspacePath))) roots.push({ dir, scope: 'workspace' })
    }
    roots.push({ dir: join(this.globalAgentsDir, 'skills'), scope: 'agents-global' })
    roots.push({ dir: join(this.globalGeminiConfigDir, 'skills'), scope: 'global' })
    roots.push({
      dir: join(this.homeDir, '.gemini', 'antigravity', 'builtin', 'skills'),
      scope: 'builtin'
    })

    const seenNames = new Set<string>()
    const results: SkillSummary[] = []

    for (const { dir, scope } of roots) {
      if (!existsSync(dir)) continue
      let entries: Dirent[]
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }

      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        const skillFilePath = join(dir, ent.name, 'SKILL.md')
        if (!existsSync(skillFilePath)) continue
        try {
          const raw = await readFile(skillFilePath, 'utf8')
          const meta = parseSkillFrontmatter(raw, ent.name)
          if (seenNames.has(meta.name)) continue
          seenNames.add(meta.name)
          results.push({
            name: meta.name,
            description: meta.description,
            skillFilePath,
            scope
          })
        } catch {
          // ignore unreadable skill
        }
      }
    }

    return results
  }

  public async loadRules(workspacePath?: string): Promise<LoadedRuleDocument[]> {
    const rules: LoadedRuleDocument[] = []
    const seenPaths = new Set<string>()

    const addRuleFile = async (
      filePath: string,
      scope: 'workspace' | 'global',
      idPrefix: string
    ): Promise<void> => {
      const abs = resolve(filePath)
      const normKey = process.platform === 'win32' ? abs.toLowerCase() : abs
      if (seenPaths.has(normKey) || !existsSync(abs)) return
      try {
        const rawText = await readFile(abs, 'utf8')
        const content = sanitizeRuleContentForWebGateway(rawText)
        if (!content) return
        seenPaths.add(normKey)

        // Avoid injecting duplicate or strict-subset rule bodies within the same scope
        // (e.g. ~/.gemini/config/GEMINI.md vs ~/.gemini/config/rules/chinese_thought.md)
        const normalizedBody = content.replace(/\s+/g, ' ').trim()
        const isDuplicateInScope = rules.some(
          (existing) =>
            existing.scope === scope &&
            existing.fullContent.replace(/\s+/g, ' ').trim().includes(normalizedBody)
        )
        if (isDuplicateInScope) return

        rules.push({
          id: `${idPrefix}:${basename(abs)}`,
          filePath: abs,
          scope,
          alwaysOn: true,
          contentPreview: content.slice(0, 240).replace(/\s+/g, ' '),
          fullContent: content
        })
      } catch {
        // skip
      }
    }

    // Global rules (~/.gemini/config & ~/.gemini)
    await addRuleFile(join(this.globalGeminiConfigDir, 'GEMINI.md'), 'global', 'global-gemini')
    await addRuleFile(join(this.globalGeminiConfigDir, 'AGENTS.md'), 'global', 'global-agents')
    await addRuleFile(join(this.homeDir, '.gemini', 'GEMINI.md'), 'global', 'home-gemini')

    const globalRulesDir = join(this.globalGeminiConfigDir, 'rules')
    if (existsSync(globalRulesDir)) {
      try {
        const files = await readdir(globalRulesDir)
        for (const f of files) {
          if (f.endsWith('.md')) {
            await addRuleFile(join(globalRulesDir, f), 'global', 'global-rule')
          }
        }
      } catch {
        // ignore
      }
    }

    // Workspace-level rules (<workspace>/GEMINI.md, AGENTS.md, .agents/rules/*.md), only once the
    // user trusts the workspace: they steer the agent like the user's own rules do
    if (workspacePath && this.isWorkspaceTrusted(workspacePath)) {
      const ws = resolve(workspacePath)
      await addRuleFile(join(ws, 'GEMINI.md'), 'workspace', 'ws-gemini')
      await addRuleFile(join(ws, 'AGENTS.md'), 'workspace', 'ws-agents')
      await addRuleFile(join(ws, '.gemini', 'GEMINI.md'), 'workspace', 'ws-dot-gemini')

      const wsRulesDir = join(ws, '.agents', 'rules')
      if (existsSync(wsRulesDir)) {
        try {
          const files = await readdir(wsRulesDir)
          for (const f of files) {
            if (f.endsWith('.md')) {
              await addRuleFile(join(wsRulesDir, f), 'workspace', 'ws-rule')
            }
          }
        } catch {
          // ignore
        }
      }
    }

    return rules
  }

  public async loadHooks(workspacePath?: string): Promise<HooksConfiguration> {
    const candidates: string[] = [join(this.globalGeminiConfigDir, 'hooks.json')]
    if (workspacePath && this.isWorkspaceTrusted(workspacePath)) {
      candidates.push(...workspaceHookFiles(resolve(workspacePath)))
    }

    const merged: HooksConfiguration = Object.fromEntries(HOOK_PHASES.map((phase) => [phase, []]))
    for (const file of candidates) {
      if (!existsSync(file)) continue
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as HooksConfiguration
        for (const phase of HOOK_PHASES) {
          const entries = parsed[phase]
          if (Array.isArray(entries)) {
            merged[phase]!.push(...entries.filter((e) => e && typeof e.command === 'string' && e.command.trim()))
          }
        }
      } catch {
        // ignore invalid hooks.json
      }
    }
    return merged
  }

  public async runToolHooks(
    phase: 'PreToolUse' | 'PostToolUse',
    toolName: string,
    payloadJson: string,
    workspaceRoot: string
  ): Promise<{ blocked: boolean; message?: string }> {
    return this.runHooks(phase, toolName, payloadJson, workspaceRoot)
  }

  /**
   * Runs the hooks of one phase whose matcher fits the target (a tool's name for the tool phases,
   * the agent's name for the others), in order, until one says no
   */
  public async runHooks(
    phase: HookPhase,
    target: string,
    payloadJson: string,
    workspaceRoot: string
  ): Promise<HookRunResult> {
    const hooksCfg = await this.loadHooks(workspaceRoot)
    const entries = hooksCfg[phase] ?? []
    const output: string[] = []
    if (entries.length === 0) return { blocked: false, output }

    for (const entry of entries) {
      if (entry.matcher) {
        try {
          const re = new RegExp(entry.matcher)
          if (!re.test(target)) continue
        } catch {
          if (entry.matcher !== target) continue
        }
      }

      const res = await this.runHookCommand(entry, phase, target, payloadJson, workspaceRoot)

      if (res.exitCode === 2 && !res.failure && phase !== 'PostToolUse') {
        return {
          blocked: true,
          message: res.stdout || `Blocked by ${phase} hook (${entry.command}).`,
          output
        }
      }
      // A guard that could not give its verdict does not wave it through
      if (res.failure && GUARD_PHASES.has(phase)) {
        return {
          blocked: true,
          message:
            phase === 'PreToolUse'
              ? `PreToolUse hook "${entry.command}" ${res.failure}, so the call was not run. Ask the user to fix or remove the hook.`
              : `${phase} hook "${entry.command}" ${res.failure}. Ask the user to fix or remove the hook.`,
          output
        }
      }
      if (!res.failure && res.exitCode === 0 && res.stdout) output.push(res.stdout)
    }

    return { blocked: false, output }
  }

  private runHookCommand(
    entry: HookEntry,
    phase: HookPhase,
    target: string,
    payloadJson: string,
    workspaceRoot: string
  ): Promise<{ exitCode: number; stdout: string; failure?: string }> {
    const timeoutMs = entry.timeoutMs ?? 8000
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GDA_HOOK_PHASE: phase,
      ...(phase === 'PreToolUse' || phase === 'PostToolUse' ? { GDA_HOOK_TOOL: target } : { GDA_HOOK_AGENT: target })
    }
    return new Promise<{ exitCode: number; stdout: string; failure?: string }>((resolveHook) => {
      const child =
        process.platform === 'win32'
          ? spawn(
              // The full path: by name, Node would start a powershell.exe from the workspace first
              POWERSHELL,
              ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `${POWERSHELL_UTF8_PREAMBLE}${entry.command}`],
              { cwd: workspaceRoot, windowsHide: true, env: windowsPowerShellEnv(env) }
            )
          : spawn('/bin/sh', ['-c', entry.command], { cwd: workspaceRoot, env })

      let out = ''
      let errOut = ''
      let settled = false
      const settle = (value: { exitCode: number; stdout: string; failure?: string }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveHook(value)
      }
      const timer = setTimeout(() => {
        child.kill()
        settle({ exitCode: -1, stdout: out.trim(), failure: `timed out after ${Math.round(timeoutMs / 1000)}s` })
      }, timeoutMs)

      child.stdout.on('data', (d: Buffer) => {
        out += d.toString('utf8')
      })
      child.stderr.on('data', (d: Buffer) => {
        errOut += d.toString('utf8')
      })
      child.on('error', (err) => {
        settle({ exitCode: -1, stdout: '', failure: `could not start: ${err.message}` })
      })
      child.on('close', (code) => {
        const exitCode = code ?? 0
        // Exit 0: only what it printed to stdout counts (BeforeModel passes it on); a refusal may
        // give its reason on either stream
        const stdout = exitCode === 0 ? out.trim() : [out.trim(), errOut.trim()].filter(Boolean).join('\n')
        settle({ exitCode, stdout })
      })
      // A hook that exits without reading stdin must not crash the app with EPIPE
      child.stdin.on('error', () => {})
      child.stdin.write(payloadJson)
      child.stdin.end()
    })
  }
}
