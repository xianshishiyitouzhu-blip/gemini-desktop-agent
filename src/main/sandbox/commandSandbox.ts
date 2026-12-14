import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, parse as parsePath, resolve } from 'node:path'
import type { ExecutionPolicySettings, SandboxCleanupResult, SandboxStatus } from '@shared/index'
import { coveredByPrefixes, isPathInside } from '../runtime/executionPolicy'
import { LAUNCHER_SOURCE } from './launcherSource'
import { commandTools } from './runtimeTools'
import {
  describeSealFindings,
  listSealedEntries,
  parseSealOutput,
  reviewSealedEntries,
  reviewWorkspaceRoot,
  workspaceIsRepository,
  type ProtectedEntryFinding
} from './protectedEntries'

/**
 * One AppContainer identity per real workspace. A matching package SID on the workspace,
 * temporary directory and artifacts grants writes without lowering the integrity of users'
 * directories. The helper verifies the suspended child's token, capabilities and job before
 * resuming it. Only staged runtime files receive a separate read-only capability. No network
 * capability. User-approved outside commands remain separate and are never a silent fallback.
 *
 * Git metadata is read-only. Entries created after a grant are checked before and after
 * each command. The seal also reviews hooks and settings a command may have planted in new
 * repositories (protectedEntries.ts). Existing grants from the old launcher remain revocable.
 */

/**
 * Entries right inside a workspace that sandboxed commands may not change (".git" also deeper down):
 * git's hooks and settings, and this app's own hook / MCP / settings files, all of which start
 * programs outside the sandbox.
 */
export const PROTECTED_WORKSPACE_ENTRIES = ['.git', '.gemini', '.agents', 'hooks.json', '.mcp.json']

/** How to start one command inside the sandbox (spawnShellCommand). */
export interface SandboxLaunch {
  launcherPath: string
  /** Read-only copy of the installed Node CLI, when needed by an automatic check. */
  nodeExe?: string
  /** The workspace's sandbox SID: only folders granted to it can be changed. */
  sid: string
  /** Temp and package-cache folders the sandbox may write, merged into the command's environment. */
  env: Record<string, string>
  /** Where command lines too long for the launcher's own command line are handed over. */
  spoolDir: string
  /** The workspace's real path: what the seal after the command looks through (sealAfterRun). */
  workspace: string
}

export type SandboxPreparation =
  | {
      ok: true
      launch: SandboxLaunch
      /** The seal before the command: protected entries that appeared since the last one. */
      seal: SealReport
    }
  | {
      ok: false
      reason: string
      /** The seal before the command, when that is what failed: what it found all the same. */
      seal?: SealReport
    }

/**
 * One seal of a workspace: protected entries that carried the sandbox's grant lose it (see the
 * launcher's "seal"), before and after each command.
 */
export interface SealReport {
  /** false: a protected entry kept the grant (commands then do not start in the sandbox). */
  ok: boolean
  /** The workspace's real path, which the paths of the findings start with. */
  workspace: string
  /** Protected entries that had the grant and lost it, and what was turned off in them. */
  findings: ProtectedEntryFinding[]
  /** Why the seal failed. */
  error?: string
}

/**
 * What to tell the agent (English) and the user (Chinese) about a seal; null when there is nothing
 * to tell. when: the seal before a command, or after it.
 */
export function describeSeal(report: SealReport | null, when: 'before' | 'after'): { agent: string; user: string } | null {
  if (!report) return null
  const found = describeSealFindings(report.findings, report.workspace, when)
  if (report.ok) return found
  const error = report.error ?? 'unknown error'
  const failed = {
    agent: `[Sandbox] ${when === 'after' ? 'After this command' : 'Before this command'}, the sandbox could not take write access to protected entries (.git, the app's settings) away from sandboxed commands (${error}). Commands do not run in the sandbox until that works; the user is asked before running them without it.`,
    user: `沙箱：${when === 'after' ? '命令运行后' : '命令运行前'}，没能收回 .git 这类受保护位置的写权限（${error}）。在这之前，命令不会在沙箱里运行，会先问你。`
  }
  return found ? { agent: `${found.agent}\n${failed.agent}`, user: `${found.user}\n${failed.user}` } : failed
}

interface GrantRecord {
  path: string
  sid: string
  grantedAt: string
  /**
   * The launcher went through the whole folder, protected entries included. A grant cut short or
   * failed (say on a .git that kept the sandbox's permission) still leaves the folder's own entry,
   * which is all the launcher's `check` looks at. Missing on records of older versions.
   */
  complete?: boolean
}

interface ProcessResult {
  code: number | null
  stdout: string
  stderr: string
}

function folderKey(folder: string): string {
  return resolve(folder).replace(/[\\/]+$/, '').toLowerCase()
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** A workspace copy can help with the project volume, not with a failure in the private cache. */
export function describeGrantFailure(workspace: string, err: unknown): string {
  const detail = errorText(err)
  if (detail.startsWith(`cannot change the permissions of ${workspace}: `) || detail.startsWith(`cannot give ${workspace} the Low integrity label `)) {
    return 'Windows 拒绝为这个工作区设置专用沙箱权限。普通文件读写不依赖这个标记。若要在副本中运行命令，可先拒绝本次请求，新建 Agent 任务，在发送前打开「独立分支」，完成后再预览合并。'
  }
  return `没能给文件夹设置沙箱权限：${detail}`
}

/** A workspace's seals and sandboxed commands, by its SID and real path */
function sealKey(sid: string, workspace: string): string {
  return `${sid}|${folderKey(workspace)}`
}

/**
 * The launcher's <since> for a seal (see its Relabel): what was made or changed after this time
 * gets its integrity label looked at. A FILETIME (UTC), two seconds before the last check (file
 * times and the clock need not agree to the millisecond); "0" for everything (not checked yet).
 */
export function labelCutoff(checkedAt: number | undefined): string {
  if (checkedAt === undefined) return '0'
  return (BigInt(Math.max(0, Math.floor(checkedAt) - 2000)) * 10_000n + 116_444_736_000_000_000n).toString()
}

/**
 * The folder a path really is: junctions, symbolic links and substituted drives resolved (Windows
 * reports the final path of the opened folder). Undefined when that cannot be found out.
 */
function realFolder(path: string): string | undefined {
  try {
    return realpathSync.native(path)
  } catch {
    return undefined
  }
}

/** No redirect in an app-managed cache/artifact path (including its ancestors).
 * A workspace choice may resolve to a junction; implicit grants must never do that. */
function ensurePlainFolder(path: string): boolean {
  try {
    const dir = resolve(path)
    if (!existsSync(dir)) {
      const parent = dirname(dir)
      if (parent === dir || !ensurePlainFolder(parent)) return false
      try { mkdirSync(dir) } catch { if (!existsSync(dir)) return false }
    }
    const actual = realFolder(dir)
    return !!actual && folderKey(actual) === folderKey(dir) && lstatSync(dir).isDirectory()
  } catch {
    return false
  }
}

export function sandboxProfileFor(folder: string): string {
  return 'gda.cmd.' + createHash('sha256').update(folderKey(folder)).digest('hex').slice(0, 32)
}

/** Windows verifies this against DeriveAppContainerSidFromAppContainerName before use. */
export function sandboxSidFor(folder: string): string {
  const digest = createHash('sha256').update(sandboxProfileFor(folder), 'utf16le').digest()
  return 'S-1-15-2-' + Array.from({ length: 7 }, (_, i) => digest.readUInt32LE(i * 4)).join('-')
}

/**
 * Why a folder cannot become a sandbox workspace: granting it would let commands change far more
 * than one project (a whole drive, the user's profile, system folders, this app's own data).
 */
export function sandboxRefusal(
  folder: string,
  places: { homeDir: string; dataDir: string; env?: NodeJS.ProcessEnv }
): string | undefined {
  const env = places.env ?? process.env
  const target = resolve(folder)
  if (/^[\\/]{2}/.test(folder.trim())) return '网络位置上的文件夹不能放进沙箱。'
  if (folderKey(target) === folderKey(parsePath(target).root)) return '整个磁盘不能作为沙箱的工作区。'
  const pick = (values: Array<string | undefined>): string[] =>
    values.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => resolve(p))
  if (isPathInside(target, join(places.dataDir, 'sandbox'))) return '命令工具缓存不能作为沙箱工作区。'
  const systemDirs = pick([env.SystemRoot ?? env.WINDIR, env.ProgramFiles, env['ProgramFiles(x86)']])
  if (systemDirs.some((dir) => isPathInside(target, dir))) return '系统文件夹不能放进沙箱。'
  const broad = pick([
    places.homeDir,
    places.dataDir,
    env.USERPROFILE,
    env.APPDATA,
    env.LOCALAPPDATA,
    env.ProgramData,
    ...systemDirs
  ])
  if (broad.some((dir) => isPathInside(dir, target))) {
    return '这个文件夹范围太大（包含了你的用户文件夹、系统文件夹或本应用自己的数据），不能放进沙箱。'
  }
  return undefined
}

export type SandboxBlock = 'spawn' | 'write'

// AppContainer cannot use the host's general-purpose named pipes.
const SPAWN_BLOCK_RE = /\bspawn(?:Sync)?\b[^\n]{0,300}\bEPERM\b|\bEPERM\b[^\n]{0,120}\bspawn\b/i
// Git's Unix tools (sh, ssh, perl: the MSYS2 runtime) cannot set up their shared memory in the
// sandbox (at Low integrity, the folder of named objects they need: NTSTATUS 0xC0000022); git clone
// from a folder or over ssh needs them. PowerShell may have wrapped the line
const MSYS_BLOCK_RE = /\*\*\* fatal error - [\s\S]{0,300}?(?:\bWin32 error 5\b|\b0xC0000022\b)/i
const WRITE_BLOCK_RE =
  /\bEPERM\b|\bEACCES\b|access is denied|access to the path\b[^\n]{0,400}\bis denied|拒绝访问|访问被拒绝|UnauthorizedAccess|PermissionError|permission denied|\(os error 5\)/i
// PowerShell keeps going after a refused write and may still exit 0
const POWERSHELL_BLOCK_RE = /UnauthorizedAccessException|PermissionDenied|拒绝访问|访问被拒绝|access to the path\b[^\n]{0,400}\bis denied/i

/** Whether a sandboxed command's output looks like the sandbox stopped it, and how. */
export function detectSandboxBlock(output: string, exitCode: number | null): SandboxBlock | null {
  if (exitCode === 0) return POWERSHELL_BLOCK_RE.test(output) ? 'write' : null
  if (/GDA_PIPE_UNAVAILABLE/.test(output) || SPAWN_BLOCK_RE.test(output) || MSYS_BLOCK_RE.test(output)) return 'spawn'
  return WRITE_BLOCK_RE.test(output) ? 'write' : null
}

/** One argument quoted the way libuv (so Node's spawn) does on Windows. */
export function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (!/[ \t"]/.test(arg)) return arg
  if (!/["\\]/.test(arg)) return `"${arg}"`
  let reversed = ''
  let quoteHit = true
  for (let i = arg.length; i > 0; i -= 1) {
    const ch = arg[i - 1]!
    reversed += ch
    if (quoteHit && ch === '\\') reversed += '\\'
    else if (ch === '"') {
      quoteHit = true
      reversed += '\\'
    } else quoteHit = false
  }
  return `"${Array.from(reversed).reverse().join('')}"`
}

/** Base64 keeps the launcher's own command line short; very long commands go through a file. */
const MAX_INLINE_COMMAND_CHARS = 24_000

/** The launcher's last argument for a command line (see the launcher's "run"). */
export function encodeCommandLine(args: string[], spoolDir: string): string {
  const commandLine = args.map(quoteWindowsArg).join(' ')
  const encoded = Buffer.from(commandLine, 'utf16le').toString('base64')
  if (encoded.length <= MAX_INLINE_COMMAND_CHARS) return encoded
  mkdirSync(spoolDir, { recursive: true })
  const file = join(spoolDir, `cmd_${randomUUID()}.txt`)
  writeFileSync(file, commandLine, 'utf8')
  return `@${file}`
}

// Read the version of the staged Node binary, not Electron's embedded Node.
// On 22.8–23.5 the CLI accepts the isolation flag but NODE_OPTIONS rejects it,
// including for ordinary commands unrelated to the test runner.
export function nodeTestIsolation(version: string): 'env' | 'cli' | 'unsupported' {
  const match = /^v(\d+)\.(\d+)(?:\.\d+)?$/.exec(version)
  if (!match) return 'unsupported'
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major > 23 || (major === 23 && minor >= 6)) return 'env'
  return major === 23 || (major === 22 && minor >= 8) ? 'cli' : 'unsupported'
}

function findCsc(env: NodeJS.ProcessEnv = process.env): string | null {
  const windows = env.SystemRoot ?? env.WINDIR ?? 'C:\\Windows'
  for (const framework of ['Framework64', 'Framework']) {
    const csc = join(windows, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe')
    if (existsSync(csc)) return csc
  }
  return null
}

function runProcess(
  file: string,
  args: string[],
  opts: { signal?: AbortSignal; timeoutMs?: number; onLine?: (line: string) => void } = {}
): Promise<ProcessResult> {
  return new Promise((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let partial = ''
    let settled = false
    const child = spawn(file, args, { windowsHide: true })
    const stop = (): void => {
      child.kill()
    }
    const timer = opts.timeoutMs ? setTimeout(stop, opts.timeoutMs) : undefined
    if (opts.signal?.aborted) stop()
    else opts.signal?.addEventListener('abort', stop, { once: true })
    const finish = (result: ProcessResult): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      opts.signal?.removeEventListener('abort', stop)
      resolvePromise(result)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      stdout += text
      if (!opts.onLine) return
      partial += text
      const lines = partial.split(/\r?\n/)
      partial = lines.pop() ?? ''
      for (const line of lines) opts.onLine(line)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', (err) => finish({ code: null, stdout, stderr: `${stderr}${err.message}` }))
    child.on('close', (code) => finish({ code, stdout, stderr }))
  })
}

function launcherFailure(result: ProcessResult): string {
  const text = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[gda-sandbox\]\s*/, '').trim())
    .filter(Boolean)
    .join(' ')
  return text.slice(0, 400) || `退出码 ${result.code ?? '未知'}`
}

/** Compiles the launcher once per version of its source; returns the program's path. */
export async function buildLauncher(binDir: string): Promise<string> {
  const version = createHash('sha256').update(LAUNCHER_SOURCE).digest('hex').slice(0, 12)
  const exe = join(binDir, `gda-sandbox-${version}.exe`)
  if (existsSync(exe)) return exe
  const csc = findCsc()
  if (!csc) throw new Error('找不到 Windows 自带的 C# 编译器（.NET Framework 4 的 csc.exe）')
  mkdirSync(binDir, { recursive: true })
  const source = join(binDir, `gda-sandbox-${version}.cs`)
  const temp = join(binDir, `gda-sandbox-${version}-${randomUUID().slice(0, 8)}.exe`)
  writeFileSync(source, LAUNCHER_SOURCE, 'utf8')
  const result = await runProcess(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${temp}`, source], {
    timeoutMs: 120_000
  })
  if (result.code !== 0 || !existsSync(temp)) {
    rmSync(temp, { force: true })
    throw new Error(`沙箱程序编译失败：${launcherFailure(result)}`)
  }
  try {
    renameSync(temp, exe)
  } catch (err) {
    // Another window of the app built the same version at the same time
    rmSync(temp, { force: true })
    if (!existsSync(exe)) throw err
  }
  return exe
}

export class CommandSandbox {
  private readonly root: string
  private launcherPromise: Promise<string> | null = null
  private readonly profiles = new Map<string, Promise<void>>()
  private readonly toolVersions = new Map<string, Promise<string>>()
  /** Folders granted (or being granted) during this run of the app, by SID and folder. */
  private readonly grants = new Map<string, Promise<void>>()
  /** The last seal of each workspace: seals of one workspace run one after another. */
  private readonly seals = new Map<string, Promise<SealReport>>()
  /** Per workspace: launches handed out whose seal after the command (sealAfterRun) has not started. */
  private readonly running = new Map<string, Set<SandboxLaunch>>()
  /**
   * Per workspace (sealKey), when the last seal that went through (or the grant) started: the next
   * seal looks at the labels of what was made or changed since. Not there yet in this run of the
   * app: the first seal looks at all of it.
   */
  private readonly labelsCheckedAt = new Map<string, number>()

  constructor(
    private readonly opts: {
      dataDir: string
      homeDir: () => string
      settings: () => ExecutionPolicySettings
      platform?: NodeJS.Platform
    }
  ) {
    this.root = join(resolve(opts.dataDir), 'sandbox')
  }

  public get supported(): boolean {
    return (this.opts.platform ?? process.platform) === 'win32'
  }

  /** The user's setting is on and this system has the sandbox. */
  public isActive(): boolean {
    return this.supported && this.opts.settings().sandboxCommands
  }

  /** Commands the user chose to always run outside the sandbox (every chained part must match). */
  public isBypassed(commandLine: string): boolean {
    return coveredByPrefixes(commandLine, this.opts.settings().sandboxBypassCommands, false)
  }

  /**
   * Makes sure a command for this workspace can run in the sandbox: the launcher is built and the
   * workspace (plus the extra folders, e.g. the artifact folder) carry the workspace's grant.
   */
  public async prepare(
    workspaceRoot: string,
    extraFolders: string[] = [],
    hooks: { commandLine?: string; signal?: AbortSignal; onProgress?: (text: string) => void } = {}
  ): Promise<SandboxPreparation> {
    if (!this.supported) return { ok: false, reason: '命令沙箱目前只支持 Windows。' }
    const places = { homeDir: this.opts.homeDir(), dataDir: this.opts.dataDir }
    const given = resolve(workspaceRoot)
    const givenRefusal = sandboxRefusal(given, places)
    if (givenRefusal) return { ok: false, reason: givenRefusal }
    if (!existsSync(given)) return { ok: false, reason: `工作区文件夹不存在：${given}` }
    // Checked, and then granted, as the folder it really is: a junction or link on the way must not
    // take the grant somewhere the check never looked (the launcher refuses such a path itself, too)
    const workspace = realFolder(given)
    if (!workspace) return { ok: false, reason: `没能确认工作区文件夹的实际位置：${given}` }
    const refusal = sandboxRefusal(workspace, places)
    if (refusal) {
      return { ok: false, reason: folderKey(workspace) === folderKey(given) ? refusal : `${refusal}（「${given}」实际是「${workspace}」）` }
    }

    if (!ensurePlainFolder(join(this.root, 'bin'))) return { ok: false, reason: '沙箱程序目录无效或经由重定向。' }
    let launcherPath: string
    try {
      launcherPath = await this.launcher()
    } catch (err) {
      return { ok: false, reason: `沙箱程序没能准备好：${errorText(err)}` }
    }

    const sid = sandboxSidFor(workspace)
    const own = join(this.root, 'ws', createHash('sha256').update(folderKey(workspace)).digest('hex').slice(0, 16))
    const tmp = join(own, 'tmp')
    const cache = join(own, 'cache')
    const spoolDir = join(this.root, 'spool')
    const home = join(own, 'home')
    for (const dir of [own, tmp, cache, home, spoolDir, join(this.root, 'runtimes')]) {
      if (!ensurePlainFolder(dir)) return { ok: false, reason: '沙箱临时目录不可用，或经由链接重定向。' }
    }
    const folders = [workspace, own]
    for (const extra of extraFolders) {
      const dir = resolve(extra)
      if (sandboxRefusal(dir, places) || !ensurePlainFolder(dir)) continue
      if (folders.some((folder) => isPathInside(dir, folder))) continue
      folders.push(dir)
    }
    try {
      for (const folder of folders) {
        if (hooks.signal?.aborted) return { ok: false, reason: '已停止' }
        await this.ensureGrant(launcherPath, sid, folder, hooks)
      }
    } catch (err) {
      return { ok: false, reason: describeGrantFailure(workspace, err) }
    }

    let tools: Awaited<ReturnType<typeof commandTools>>
    let nodeOptions = ''
    let testIsolation: ReturnType<typeof nodeTestIsolation> = 'unsupported'
    try {
      await this.ensureProfile(launcherPath, sid, workspace)
      tools = await commandTools(this.root, hooks.commandLine, async (emptyDir) => {
        hooks.onProgress?.('首次准备沙箱内的只读命令工具…')
        const stage = await runProcess(launcherPath, ['tools', emptyDir], { signal: hooks.signal, timeoutMs: 30_000 })
        if (stage.code !== 0) throw new Error(launcherFailure(stage))
      })
      if (tools.nodeExe && tools.nodeFlags) {
        nodeOptions = tools.nodeFlags
        // Node's test runner defaults to a separate process per file using IPC. Recent
        // Node versions can run all tests in the same *sandboxed* Node process.
        testIsolation = nodeTestIsolation(await this.installedNodeVersion(launcherPath, tools.nodeExe))
        if (testIsolation === 'env') nodeOptions += ' --test-isolation=none'
      }
    } catch (err) {
      return { ok: false, reason: 'Windows AppContainer 未准备好：' + errorText(err) }
    }
    if (hooks.signal?.aborted) return { ok: false, reason: '已停止' }

    // Protected entries made since the last seal (by the user, or by a sandboxed command still
    // running) inherited the grant: they lose it first, or the command does not run in the sandbox
    const sealed = await this.seal(launcherPath, sid, workspace, true)
    if (hooks.signal?.aborted) return { ok: false, reason: '已停止', seal: sealed }
    if (!sealed.ok) {
      return {
        ok: false,
        reason: `没能收回项目里 .git 这类受保护位置的沙箱权限，沙箱里的命令仍能改它们（${sealed.error ?? '原因不明'}）。`,
        seal: sealed
      }
    }

    const launch: SandboxLaunch = {
      launcherPath,
      sid,
      spoolDir,
      workspace,
      nodeExe: tools.nodeExe,
      env: {
        Path: tools.path,
        HOME: home,
        XDG_CONFIG_HOME: join(home, 'config'),
        XDG_CACHE_HOME: cache,
        GIT_DEFAULT_REF_FORMAT: 'reftable',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_CONFIG_GLOBAL: join(home, 'user.gitconfig'),
        GIT_CEILING_DIRECTORIES: dirname(workspace),
        ...(nodeOptions ? { NODE_OPTIONS: nodeOptions, NODE_COMPILE_CACHE: join(cache, 'node-cache') } : {}),
        ...(testIsolation === 'cli' ? { GDA_TEST_ISOLATION_CLI: '1' } : {}),
        ...(tools.pythonHome ? { PYTHONHOME: tools.pythonHome, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' } : {}),
        npm_config_update_notifier: 'false',
        npm_config_userconfig: join(home, 'user.npmrc'),
        npm_config_prefix: join(home, 'npm'),
        PNPM_HOME: join(home, 'pnpm'),
        TEMP: tmp,
        TMP: tmp,
        npm_config_cache: join(cache, 'npm'),
        YARN_CACHE_FOLDER: join(cache, 'yarn'),
        PIP_CACHE_DIR: join(cache, 'pip'),
        GOCACHE: join(cache, 'go-build'),
        GDA_SANDBOX: '1'
      }
    }
    const key = sealKey(sid, workspace)
    this.running.set(key, (this.running.get(key) ?? new Set()).add(launch))
    return { ok: true, launch, seal: sealed }
  }

  /**
   * After a sandboxed command (or check) ended, killed or not: protected entries it made inherited
   * the grant, and lose it right away, at any depth. In each new ".git", what would start programs
   * outside the sandbox when the user runs git there is turned off.
   */
  public sealAfterRun(launch: SandboxLaunch): Promise<SealReport> {
    const key = sealKey(launch.sid, launch.workspace)
    const running = this.running.get(key)
    running?.delete(launch)
    if (running?.size === 0) this.running.delete(key)
    return this.seal(launch.launcherPath, launch.sid, launch.workspace, true)
  }

  /**
   * Around a command that runs outside the sandbox (the user approved it, or always runs such
   * commands outside) in a workspace that has the grant.
   *
   * Before it: a sandboxed program may still be running (a background task, or one a command left
   * running) and may have made protected entries since the last seal. They are sealed and looked at
   * as after a sandboxed command, so git run outside does not start what such a program put there.
   *
   * After it: what the command made inherited the grant too, and loses it, but stays as it is: the
   * user let that command run outside, so whatever it set up is theirs. Unless a sandboxed command
   * of the workspace was still running meanwhile: then it is looked at as well.
   *
   * Null when the sandbox is off or the workspace has no grant.
   */
  public async sealAroundOutsideRun(workspaceRoot: string, when: 'before' | 'after'): Promise<SealReport | null> {
    if (!this.isActive()) return null
    const workspace = realFolder(resolve(workspaceRoot))
    if (!workspace) return null
    const sid = sandboxSidFor(workspace)
    if (!this.readGrants().some((g) => g.sid === sid && folderKey(g.path) === folderKey(workspace))) return null
    let launcherPath: string
    try {
      launcherPath = await this.launcher()
    } catch (err) {
      return { ok: false, workspace, findings: [], error: `沙箱程序没能准备好：${errorText(err)}` }
    }
    const review = when === 'before' || this.running.has(sealKey(sid, workspace))
    return this.seal(launcherPath, sid, workspace, review)
  }

  public status(): SandboxStatus {
    return {
      supported: this.supported,
      grantedFolders: this.readGrants()
        .map((grant) => grant.path)
        .filter((path) => !isPathInside(path, this.opts.dataDir))
    }
  }

  /** Release only the profiles used by this session. Cached workspace permissions
   * remain revocable; next launch recreates the same verified package identity. */
  public async releaseProfiles(): Promise<void> {
    if (!this.profiles.size) return
    const launcher = await this.launcher()
    const grants = this.readGrants()
    const entries = [...this.profiles.entries()]
    this.profiles.clear()
    for (const [sid, ready] of entries) {
      const workspace = grants.find(g => g.sid === sid && sandboxSidFor(g.path) === sid)
      if (!workspace) continue
      await ready.catch(() => undefined)
      await runProcess(launcher, ['drop', sid, sandboxProfileFor(workspace.path)], { timeoutMs: 8_000 })
    }
  }

  /** Takes the sandbox's permissions off every folder it was given. */
  public async cleanup(): Promise<SandboxCleanupResult> {
    const grants = this.readGrants()
    const visible = (path: string): boolean => !isPathInside(path, this.opts.dataDir)
    if (grants.length === 0) return { cleaned: 0, failed: [] }
    let launcherPath: string
    try {
      launcherPath = await this.launcher()
    } catch {
      return { cleaned: 0, failed: grants.map((g) => g.path).filter(visible) }
    }
    const remaining: GrantRecord[] = []
    let cleaned = 0
    for (const grant of grants) {
      if (!existsSync(grant.path)) continue
      const result = await runProcess(launcherPath, ['revoke', grant.sid, grant.path])
      if (result.code === 0) {
        if (visible(grant.path)) cleaned += 1
      } else {
        // Partly taken back: using the folder again needs a full grant, not just its own entry
        remaining.push({ ...grant, complete: false })
      }
    }
    for (const grant of grants) {
      // A failed artifact-folder revocation must not orphan a profile merely
      // because the workspace record drops out of the list on the next cleanup.
      if (grant.sid !== sandboxSidFor(grant.path)) continue
      const result = await runProcess(launcherPath, ['drop', grant.sid, sandboxProfileFor(grant.path)], { timeoutMs: 30_000 })
      if (result.code !== 0 && !remaining.some(g => g.sid === grant.sid && folderKey(g.path) === folderKey(grant.path))) {
        remaining.push({ ...grant, complete: false })
        if (visible(grant.path) && cleaned > 0) cleaned--
      }
    }
    this.writeGrants(remaining)
    this.grants.clear()
    this.profiles.clear()
    this.toolVersions.clear()
    if (remaining.length === 0) {
      for (const name of ['ws', 'runtimes']) {
        const path = join(this.root, name)
        if (existsSync(path) && ensurePlainFolder(path)) rmSync(path, { recursive: true, force: true })
      }
    }
    return { cleaned, failed: remaining.map((g) => g.path).filter(visible) }
  }

  private launcher(): Promise<string> {
    if (!this.launcherPromise) {
      const pending = buildLauncher(join(this.root, 'bin'))
      this.launcherPromise = pending
      pending.catch(() => {
        if (this.launcherPromise === pending) this.launcherPromise = null
      })
    }
    return this.launcherPromise
  }

  private ensureProfile(launcherPath: string, sid: string, workspace: string): Promise<void> {
    const cached = this.profiles.get(sid)
    if (cached) return cached
    const pending = runProcess(launcherPath, ['profile', sid, sandboxProfileFor(workspace)], { timeoutMs: 30_000 }).then((result) => {
      if (result.code !== 0) throw new Error(launcherFailure(result))
    })
    this.profiles.set(sid, pending)
    pending.catch(() => this.profiles.delete(sid))
    return pending
  }

  private installedNodeVersion(launcherPath: string, node: string): Promise<string> {
    const cached = this.toolVersions.get(node)
    if (cached) return cached
    const version = runProcess(launcherPath, ['version', node], { timeoutMs: 8_000 }).then((result) => result.stdout.trim())
    this.toolVersions.set(node, version)
    return version
  }

  private ensureGrant(
    launcherPath: string,
    sid: string,
    folder: string,
    hooks: { signal?: AbortSignal; onProgress?: (text: string) => void }
  ): Promise<void> {
    const key = `${sid}|${folderKey(folder)}`
    let pending = this.grants.get(key)
    if (!pending) {
      pending = this.grant(launcherPath, sid, folder, hooks)
      this.grants.set(key, pending)
      pending.catch(() => this.grants.delete(key))
    }
    return pending
  }

  private async grant(
    launcherPath: string,
    sid: string,
    folder: string,
    hooks: { signal?: AbortSignal; onProgress?: (text: string) => void }
  ): Promise<void> {
    const record = this.readGrants().find((g) => g.sid === sid && folderKey(g.path) === folderKey(folder))
    // Only a grant that ran to the end counts: the folder's own entry is there after a failed one too
    if (record?.complete === true && (await runProcess(launcherPath, ['check', sid, folder])).code === 0) return

    // A folder git takes for a repository itself keeps the grant, so sandboxed commands could change
    // its settings; unless a .git right inside comes first for git, it is not sandboxed at all
    if (workspaceIsRepository(folder)) {
      throw new Error(`「${folder}」本身是一个 git 仓库（HEAD、objects、refs 直接放在里面），沙箱管不住它的设置，所以不在这里用沙箱。`)
    }
    // Recorded first: a grant cut short still leaves entries that the cleanup must find
    this.recordGrant({ path: resolve(folder), sid, grantedAt: new Date().toISOString(), complete: false })
    if (!isPathInside(folder, this.opts.dataDir)) {
      hooks.onProgress?.(
        record
          ? `正在重新检查并设置「${folder}」的沙箱权限（文件多时要等一会儿）…`
          : `第一次在「${folder}」里使用命令沙箱，正在给这个文件夹设置权限（只需要一次，文件多时要等一会儿）…`
      )
    }
    const startedAt = Date.now()
    const result = await runProcess(launcherPath, ['grant', sid, folder, PROTECTED_WORKSPACE_ENTRIES.join('|')], {
      signal: hooks.signal,
      onLine: (line) => {
        const match = /^progress (\d+)/.exec(line)
        if (match) hooks.onProgress?.(`已处理 ${match[1]} 个文件…`)
      }
    })
    if (hooks.signal?.aborted) throw new Error('已停止')
    if (result.code !== 0) throw new Error(launcherFailure(result))
    this.recordGrant({ path: resolve(folder), sid, grantedAt: new Date().toISOString(), complete: true })
    // Only newly inherited outputs need a seal from now on.
    this.labelsCheckedAt.set(sealKey(sid, folder), startedAt)
  }

  /** One seal of the workspace at a time: a later one waits for (and then repeats) the one running. */
  private seal(launcherPath: string, sid: string, workspace: string, review: boolean): Promise<SealReport> {
    const key = sealKey(sid, workspace)
    const previous = this.seals.get(key)
    const run = (): Promise<SealReport> => this.sealNow(launcherPath, sid, workspace, review)
    const next = (previous ?? Promise.resolve()).then(run, run)
    this.seals.set(key, next)
    void next.finally(() => {
      if (this.seals.get(key) === next) this.seals.delete(key)
    })
    return next
  }

  /** review: turn off what would start programs in each new ".git" (see protectedEntries.ts) */
  private async sealNow(launcherPath: string, sid: string, workspace: string, review: boolean): Promise<SealReport> {
    const key = sealKey(sid, workspace)
    const startedAt = Date.now()
    const since = labelCutoff(this.labelsCheckedAt.get(key))
    const result = await runProcess(launcherPath, ['seal', sid, workspace, PROTECTED_WORKSPACE_ENTRIES.join('|'), since])
    if (result.code === 0) this.labelsCheckedAt.set(key, startedAt)
    const sealed = parseSealOutput(result.stdout)
    let findings: ProtectedEntryFinding[]
    try {
      // Sealed first, looked at after: sandboxed commands can no longer change what is read here
      findings = review
        ? reviewSealedEntries(sealed, {
            workspace,
            writableRoots: this.readGrants()
              .filter((g) => g.sid === sid && folderKey(g.path) !== folderKey(workspace))
              .map((g) => g.path)
          })
        : listSealedEntries(sealed)
      // The workspace itself cannot be sealed: made into a repository, its HEAD is moved away
      const root = review ? reviewWorkspaceRoot(workspace) : null
      if (root) findings.unshift(root)
    } catch (err) {
      return { ok: false, workspace, findings: listSealedEntries(sealed), error: `检查受保护位置时出错：${errorText(err)}` }
    }
    if (result.code !== 0) return { ok: false, workspace, findings, error: launcherFailure(result) }
    // That is all that protects it: while git still takes it for a repository, the seal failed
    if (review && workspaceIsRepository(workspace)) {
      return { ok: false, workspace, findings, error: '项目文件夹本身还是一个 git 仓库（HEAD 没能挪走），沙箱里的命令能改它的设置' }
    }
    return { ok: true, workspace, findings }
  }

  private grantsFile(): string {
    return join(this.root, 'grants.json')
  }

  private readGrants(): GrantRecord[] {
    try {
      const parsed = JSON.parse(readFileSync(this.grantsFile(), 'utf8')) as { grants?: unknown }
      if (!Array.isArray(parsed.grants)) return []
      return parsed.grants.filter(
        (g): g is GrantRecord =>
          Boolean(g) && typeof g.path === 'string' && typeof g.sid === 'string' && typeof g.grantedAt === 'string' &&
          /^S-1-(?:15-2(?:-\d{1,10}){7}|9(?:-\d{1,10}){4})$/.test(g.sid)
      )
    } catch {
      return []
    }
  }

  private writeGrants(grants: GrantRecord[]): void {
    mkdirSync(this.root, { recursive: true })
    const file = this.grantsFile()
    const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(temp, JSON.stringify({ version: 1, grants }, null, 2), 'utf8')
    renameSync(temp, file)
  }

  private recordGrant(record: GrantRecord): void {
    const grants = this.readGrants().filter(
      (g) => !(g.sid === record.sid && folderKey(g.path) === folderKey(record.path))
    )
    grants.push(record)
    this.writeGrants(grants)
  }
}
