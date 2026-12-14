import { spawnSync } from 'node:child_process'
import { sandboxPythonInstall } from '@main/sandbox/runtimeTools'
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse as parsePath, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  DEFAULT_EXECUTION_POLICY,
  type AgentStreamEvent,
  type ApprovalDecision,
  type ExecutionPolicySettings,
  type PendingApprovalRequest,
  type RawStreamChunk,
  type ToolApprovalAsk,
  type ToolExecutionContext
} from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import {
  deriveCommandPrefix,
  evaluateToolCall,
  isPathInside,
  listProtectedPaths,
  type PolicyEvaluationContext
} from '@main/runtime/executionPolicy'
import {
  buildLauncher,
  CommandSandbox,
  describeGrantFailure,
  detectSandboxBlock,
  encodeCommandLine,
  nodeTestIsolation,
  quoteWindowsArg,
  sandboxRefusal,
  sandboxProfileFor,
  sandboxSidFor,
  type SandboxLaunch
} from '@main/sandbox/commandSandbox'
import {
  describeSealFindings,
  isSafeSetting,
  parseGitConfig,
  parseSealOutput,
  reviewSealedEntries,
  reviewWorkspaceRoot,
  settingName,
  workspaceIsRepository,
  writeGitConfig,
  type GitConfigEntry
} from '@main/sandbox/protectedEntries'
import { planChecksForChanges, runCheckPlan } from '@main/tools/codeChecks'
import { commandEnvironment, findProgramOnPath, spawnShellCommand, windowsPowerShellEnv, withSandboxEnv } from '@main/tools/shellProcess'
import { TerminalTaskManager } from '@main/tools/terminalTaskEngine'

const isWindows = process.platform === 'win32'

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

function toolCall(nonce: string, id: string, name: string, args: Record<string, unknown>): string {
  return `<ag:call:${nonce} id="${id}" name="${name}"><ag:args:${nonce}>${JSON.stringify(args)}</ag:args:${nonce}></ag:call:${nonce}>`
}

function batch(nonce: string, ...calls: string[]): string {
  return `<ag:batch:${nonce}>\n${calls.join('\n')}\n</ag:batch:${nonce}>`
}

function reply(text: string): RawStreamChunk[] {
  return [
    { type: 'text_delta', delta: text },
    { type: 'turn_complete', finishReason: 'stop' }
  ]
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const finishedRuns = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running).length

const approvalRequests = (events: AgentStreamEvent[]): PendingApprovalRequest[] =>
  events.flatMap((e) => (e.type === 'approval:requested' ? [e.request] : []))

/** PowerShell single-quoted string literal */
const psQuote = (text: string): string => `'${text.replace(/'/g, "''")}'`
const pause = (ms: number): Promise<void> => new Promise((resolvePause) => setTimeout(resolvePause, ms))
/** A PowerShell line that starts `script` in a hidden window of its own and does not wait for it */
const startDetached = (script: string): string =>
  `Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile', '-NonInteractive', '-EncodedCommand', '${Buffer.from(script, 'utf16le').toString('base64')}' -WindowStyle Hidden`

function runIn(
  launch: SandboxLaunch | undefined,
  cwd: string,
  command: string,
  stdin?: string
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolvePromise) => {
    const child = spawnShellCommand(command, cwd, {}, launch)
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
    })
    child.stdin.end(stdin ?? '')
    child.on('error', (err) => resolvePromise({ code: -1, out: `${out}${err.message}` }))
    child.on('close', (code) => resolvePromise({ code, out }))
  })
}

describe('Command sandbox — helpers', () => {
  it('chooses a test isolation flag accepted by the staged Node rather than the desktop runtime', () => {
    for (const v of ['', 'unknown', 'v20.19', 'v22.7', 'v22.8beta']) expect(nodeTestIsolation(v)).toBe('unsupported')
    for (const v of ['v22.8', 'v22.23.5', 'v23.0', 'v23.5']) expect(nodeTestIsolation(v)).toBe('cli')
    for (const v of ['v23.6', 'v24.0', 'v24.23.0', 'v26.1']) expect(nodeTestIsolation(v)).toBe('env')
  })

  it('suggests a branch only when Windows refused the label on the workspace itself', () => {
    const folder = 'E:/test workspace'
    const failed = (path: string) => new Error(`cannot give ${path} the Low integrity label sandboxed commands need to write there (that takes the right to change its owner), not granted`)
    expect(describeGrantFailure(folder, failed(folder))).toContain('独立分支')
    expect(describeGrantFailure(folder, failed(folder))).toContain('普通文件读写')
    expect(describeGrantFailure(folder, failed(folder + '/cache'))).not.toContain('独立分支')
    expect(describeGrantFailure(folder, 'other error')).toContain('other error')
  })

  it('gives each workspace its own SID, whatever the spelling of the path', () => {
    const sid = sandboxSidFor('C:\\proj\\app')
    expect(sid).toMatch(/^S-1-15-2(?:-\d+){7}$/)
    expect(sandboxProfileFor('C:\\proj\\app')).toMatch(/^gda\.cmd\.[0-9a-f]{32}$/)
    if (isWindows) {
      expect(sandboxSidFor('c:\\PROJ\\app\\')).toBe(sid)
      expect(sandboxSidFor('C:/proj/app')).toBe(sid)
    }
    expect(sandboxSidFor('C:\\proj\\other')).not.toBe(sid)
  })

  it.skipIf(!isWindows)('uses PowerShell 5.1 modules in a pwsh 7 parent without editing the parent environment', () => {
    const from = { PSMODULEPATH: 'C:\\Program Files\\PowerShell\\7\\Modules;C:\\local-modules;.\\bad', PRIVATE_TEST: 'set' }
    const child = windowsPowerShellEnv(from)
    expect(child.PSModulePath?.split(';')[0]).toMatch(/WindowsPowerShell\\v1\.0\\Modules$/)
    expect(child.PSModulePath).not.toContain('\\7\\Modules')
    expect(child.PSModulePath).not.toContain('bad')
    expect(child.PSModulePath).toContain('C:\\local-modules')
    expect(child.PSMODULEPATH).toBeUndefined()
    expect(child.PRIVATE_TEST).toBe('set')
    expect(from.PSMODULEPATH).toContain('\\7\\Modules')
  })

  it('does not inherit a host token, Node startup options or the user module path', () => {
    const env = commandEnvironment({ USERPROFILE: 'profile', SystemRoot: 'C:\\Windows',
      PATH: 'personal', NODE_OPTIONS: 'personal', GDA_TEST_API_KEY: 'private', PSModulePath: 'personal' },
    { env: { GDA_SANDBOX: '1', Path: 'system' } })
    expect(env).not.toHaveProperty('GDA_TEST_API_KEY')
    expect(env).not.toHaveProperty('NODE_OPTIONS')
    expect(env.PSModulePath).not.toContain('personal')
    expect(env.Path).toBe('system')
    expect(env.GDA_SANDBOX).toBe('1')
  })

  it.skipIf(!isWindows)('refuses folders that are far too broad to sandbox', () => {
    const places = {
      homeDir: 'C:\\Users\\me',
      dataDir: 'C:\\Users\\me\\AppData\\Roaming\\gda',
      env: {
        SystemRoot: 'C:\\Windows',
        ProgramFiles: 'C:\\Program Files',
        'ProgramFiles(x86)': 'C:\\Program Files (x86)',
        USERPROFILE: 'C:\\Users\\me',
        APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
        ProgramData: 'C:\\ProgramData'
      } as NodeJS.ProcessEnv
    }
    expect(sandboxRefusal('D:\\', places)).toContain('整个磁盘')
    expect(sandboxRefusal('\\\\server\\share\\proj', places)).toContain('网络')
    expect(sandboxRefusal('C:\\Windows\\Temp\\x', places)).toContain('系统')
    expect(sandboxRefusal('C:\\Program Files\\tool', places)).toContain('系统')
    expect(sandboxRefusal('C:\\Users', places)).toContain('范围太大')
    expect(sandboxRefusal('C:\\Users\\me', places)).toContain('范围太大')
    expect(sandboxRefusal('C:\\Users\\me\\AppData', places)).toContain('范围太大')
    expect(sandboxRefusal('C:\\Users\\me\\code\\app', places)).toBeUndefined()
    expect(sandboxRefusal(join(places.dataDir, 'sandbox', 'runtimes'), places)).toContain('工具缓存')
    expect(sandboxRefusal('E:\\项目文件夹\\app', places)).toBeUndefined()
  })

  it('tells a sandbox block apart from an ordinary failure', () => {
    expect(detectSandboxBlock('Error: spawn EPERM\n    at ChildProcess.spawn', 1)).toBe('spawn')
    // Git's sh.exe (the MSYS2 runtime), e.g. for git clone from a folder or over ssh
    expect(
      detectSandboxBlock(
        '      0 [main] sh (53408) C:\\Program Files\\Git\\usr\\bin\\sh.exe: *** fatal error - CreateFileMapping S-1-5-21-1-2-3-1001.1, Win32 error 5.  Terminating.\nfatal: Could not read from remote repository.',
        128
      )
    ).toBe('spawn')
    // ...at Low integrity, where it cannot make its folder of named objects (a line PowerShell wrapped)
    expect(
      detectSandboxBlock(
        '      0 [main] sh (73196) C:\\Program Files\\Git\\usr\\bin\\sh.exe: *** fatal error - NtCreateDirectoryObject(\\BaseNamedObje\ncts\\msys-2.0S5-1888ae32e00d56aa): 0xC0000022\nfatal: Could not read from remote repository.',
        128
      )
    ).toBe('spawn')
    expect(detectSandboxBlock("Set-Content : Access to the path 'C:\\x.txt' is denied.", 1)).toBe('write')
    expect(detectSandboxBlock('Set-Content : 对路径“C:\\x.txt”的访问被拒绝。', 1)).toBe('write')
    expect(detectSandboxBlock('error: could not write (os error 5)', 101)).toBe('write')
    // PowerShell carries on after a refused write, so a block can come with exit code 0
    expect(detectSandboxBlock('FullyQualifiedErrorId : System.UnauthorizedAccessException', 0)).toBe('write')
    expect(detectSandboxBlock('tests passed, EPERM handling covered', 0)).toBeNull()
    expect(detectSandboxBlock('TypeError: x is not a function', 1)).toBeNull()
  })

  it("puts the sandbox's temp and cache folders in place of the user's, however those are spelled", () => {
    const env = withSandboxEnv(
      { NPM_CONFIG_CACHE: 'E:\\mine', Temp: 'C:\\t', Path: 'C:\\bin' },
      { npm_config_cache: 'S:\\npm', TEMP: 'S:\\tmp' }
    )
    expect(env).toEqual({ Path: 'C:\\bin', npm_config_cache: 'S:\\npm', TEMP: 'S:\\tmp' })
  })

  it('quotes arguments the way Node does on Windows', () => {
    expect(quoteWindowsArg('')).toBe('""')
    expect(quoteWindowsArg('plain')).toBe('plain')
    expect(quoteWindowsArg('two words')).toBe('"two words"')
    expect(quoteWindowsArg('say "hi"')).toBe('"say \\"hi\\""')
    expect(quoteWindowsArg('C:\\dir with space\\')).toBe('"C:\\dir with space\\\\"')
    expect(quoteWindowsArg('C:\\no_space\\')).toBe('C:\\no_space\\')
  })

  it.skipIf(!isWindows)('finds programs on PATH, never in the working folder or through relative PATH entries', () => {
    const project = mkdtempSync(join(tmpdir(), 'gda-path-project-'))
    const bin = mkdtempSync(join(tmpdir(), 'gda-path-bin-'))
    try {
      writeFileSync(join(project, 'gda-probe-tool.exe'), 'planted')
      writeFileSync(join(bin, 'gda-probe-tool.exe'), 'real')
      // Relative entries ("." included) would resolve against the working folder: skipped
      const env = { Path: ['.', 'sub', `"${bin}"`].join(';') } as NodeJS.ProcessEnv
      expect(findProgramOnPath('gda-probe-tool', env)).toBe(join(bin, 'gda-probe-tool.exe'))
      expect(findProgramOnPath('gda-missing-tool', env)).toBeNull()
      expect(findProgramOnPath('gda-probe-tool', { Path: project } as NodeJS.ProcessEnv)).toBe(join(project, 'gda-probe-tool.exe'))
    } finally {
      rmSync(project, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
    }
  })

  it('hands long command lines over through a file', () => {
    const spool = mkdtempSync(join(tmpdir(), 'gda-spool-'))
    try {
      const short = encodeCommandLine(['powershell.exe', '-Command', 'Write-Output "你好"'], spool)
      expect(Buffer.from(short, 'base64').toString('utf16le')).toBe('powershell.exe -Command "Write-Output \\"你好\\""')
      expect(readdirSync(spool)).toHaveLength(0)

      const long = encodeCommandLine(['powershell.exe', '-Command', `Write-Output '${'a'.repeat(20_000)}'`], spool)
      expect(long.startsWith('@')).toBe(true)
      expect(readFileSync(long.slice(1), 'utf8')).toContain('a'.repeat(20_000))
    } finally {
      rmSync(spool, { recursive: true, force: true })
    }
  })
})

describe('Command sandbox — protected entries', () => {
  it('reads git settings the way git does, and counts what git itself never writes', () => {
    const parsed = parseGitConfig(
      '\uFEFF[core]\r\n\trepositoryformatversion = 0\r\n\tbare = false ; comment\n# note\n[remote "origin"]\n\turl = https://x/y.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[core]\n\tfsmonitor = "C:\\\\tools\\\\evil.exe"\n\tsparseCheckout\n'
    )
    expect(parsed.unusual).toBe(0)
    expect(parsed.entries.map(settingName)).toEqual([
      'core.repositoryformatversion',
      'core.bare',
      'remote.origin.url',
      'remote.origin.fetch',
      'core.fsmonitor',
      'core.sparsecheckout'
    ])
    expect(parsed.entries.map((e) => e.value)).toEqual(['0', 'false', 'https://x/y.git', '+refs/heads/*:refs/remotes/origin/*', 'C:\\tools\\evil.exe', null])
    // Section and key names do not care about case; subsections do
    expect(settingName(parseGitConfig('[Remote "Origin"]\n\tURL = x\n').entries[0]!)).toBe('remote.Origin.url')
    // Old-style headers, a setting on a header's line, a value going on to the next line, a broken
    // header (git stops reading there), a setting before any section: not read, counted
    for (const text of [
      '[core.sub]\n\tx = 1\n',
      '[core] hooksPath = x\n',
      '[core]\n\thooksPath = a\\\nb\n',
      '[core\n\tfsmonitor = x\n',
      'fsmonitor = x\n',
      '[core]\n\thooksPath = "unclosed\n',
      '[core]\n\tbad key = 1\n'
    ]) {
      const odd = parseGitConfig(text)
      expect(odd.unusual, text).toBeGreaterThan(0)
      expect(odd.entries.some((e) => ['hookspath', 'fsmonitor', 'x'].includes(e.key)), text).toBe(false)
    }
  })

  it('keeps only settings that start no program, written back the way git writes them', () => {
    const { entries } = parseGitConfig(
      '[core]\n\trepositoryformatversion = 0\n\thooksPath = .h\n\tsshCommand = evil\n\teditor = evil\n[remote "o"]\n\turl = https://x\n[alias]\n\tst = !evil\n[filter "lfs"]\n\tclean = evil\n[include]\n\tpath = ../x\n[submodule "s"]\n\turl = ../s\n\tupdate = !evil\n[credential]\n\thelper = evil\n'
    )
    const safe = entries.filter((e) => isSafeSetting(e))
    expect(safe.map(settingName)).toEqual(['core.repositoryformatversion', 'remote.o.url', 'submodule.s.url'])
    // A submodule's own git folder names its work tree, which must stay inside the workspace
    const proj = join(tmpdir(), 'gda-no-such-project')
    const submodule = { gitDir: join(proj, '.git', 'modules', 'lib'), workspace: proj }
    const worktree: GitConfigEntry = { section: 'core', subsection: null, key: 'worktree', value: '../../../lib' }
    expect(isSafeSetting(worktree, submodule)).toBe(true)
    expect(isSafeSetting({ ...worktree, value: '../../../../elsewhere' }, submodule)).toBe(false)
    expect(isSafeSetting({ ...worktree, value: join(tmpdir(), 'Startup') }, submodule)).toBe(false)
    expect(isSafeSetting({ ...worktree, value: '' }, submodule)).toBe(false)
    expect(isSafeSetting(worktree)).toBe(false)

    expect(parseGitConfig(writeGitConfig(safe))).toEqual({ entries: safe, unusual: 0 })
    const awkward: GitConfigEntry[] = [
      { section: 'remote', subsection: 'my "o"\\x', key: 'url', value: 'C:\\path with space\\"q" #;\tend' },
      { section: 'core', subsection: null, key: 'bare', value: null }
    ]
    expect(parseGitConfig(writeGitConfig(awkward))).toEqual({ entries: awkward, unusual: 0 })
  })

  it('turns off what would start programs outside the sandbox in a .git that sandboxed commands could change', () => {
    const ws = mkdtempSync(join(tmpdir(), 'gda-review-'))
    // Another folder sandboxed commands may change (like the conversation's artifact folder)
    const writable = mkdtempSync(join(tmpdir(), 'gda-review-writable-'))
    try {
      const git = join(ws, 'sub', '.git')
      mkdirSync(join(git, 'hooks'), { recursive: true })
      writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(git, 'hooks', 'pre-commit.sample'), 'sample')
      writeFileSync(join(git, 'hooks', 'post-checkout'), 'evil')
      writeFileSync(join(git, 'config'), '[core]\n\tbare = false\n\tfsmonitor = evil\n')
      writeFileSync(join(git, 'commondir'), '../../elsewhere/.git')
      mkdirSync(join(git, 'rebase-merge'))
      writeFileSync(join(git, 'rebase-merge', 'git-rebase-todo'), 'exec evil\n')
      // A submodule's git folder, and a linked worktree that leads back to this one
      mkdirSync(join(git, 'modules', 'lib', 'hooks'), { recursive: true })
      writeFileSync(join(git, 'modules', 'lib', 'config'), '[core]\n\tworktree = ../../../lib\n\tsshCommand = evil\n')
      writeFileSync(join(git, 'modules', 'lib', 'hooks', 'pre-push'), 'evil')
      // One whose work tree (where git checks files out) is outside the workspace
      mkdirSync(join(git, 'modules', 'zz'), { recursive: true })
      writeFileSync(join(git, 'modules', 'zz', 'config'), `[core]\n\tworktree = ${writable.replace(/\\/g, '/')}\n`)
      mkdirSync(join(git, 'worktrees', 'w1'), { recursive: true })
      writeFileSync(join(git, 'worktrees', 'w1', 'commondir'), '../..')
      mkdirSync(join(ws, 'w1'), { recursive: true })
      writeFileSync(join(ws, 'w1', '.git'), `gitdir: ${join(git, 'worktrees', 'w1')}\n`)
      // Only what git init writes
      const plain = join(ws, 'plain', '.git')
      mkdirSync(join(plain, 'hooks'), { recursive: true })
      writeFileSync(join(plain, 'config'), '[core]\n\trepositoryformatversion = 0\n')
      writeFileSync(join(plain, 'hooks', 'update.sample'), 'sample')
      // A .git file sending git where sandboxed commands can still write
      mkdirSync(join(writable, '.git'), { recursive: true })
      mkdirSync(join(ws, 'wt'), { recursive: true })
      writeFileSync(join(ws, 'wt', '.git'), `gitdir: ${join(writable, '.git')}\n`)
      writeFileSync(join(ws, '.mcp.json'), '{}')

      const findings = reviewSealedEntries(
        [
          { kind: 'dir', path: git },
          { kind: 'dir', path: plain },
          { kind: 'file', path: join(ws, 'wt', '.git') },
          { kind: 'file', path: join(ws, 'w1', '.git') },
          { kind: 'file', path: join(ws, '.mcp.json') }
        ],
        { workspace: ws, writableRoots: [writable], now: new Date('2026-12-09T10:00:00Z') }
      )
      const kept = join(git, 'disabled-by-sandbox', '20261209T100000')
      expect(findings[0]).toEqual({
        path: git,
        what: 'repository',
        turnedOff: [
          'hooks/post-checkout',
          'config (core.fsmonitor)',
          'commondir',
          'rebase-merge',
          'modules/lib/hooks/pre-push',
          'modules/lib/config (core.sshcommand)',
          'modules/zz/config (core.worktree)'
        ],
        keptIn: kept,
        problems: []
      })
      expect(readFileSync(join(kept, 'hooks', 'post-checkout'), 'utf8')).toBe('evil')
      expect(readFileSync(join(kept, 'config'), 'utf8')).toContain('fsmonitor')
      expect(existsSync(join(git, 'hooks', 'post-checkout'))).toBe(false)
      expect(existsSync(join(git, 'hooks', 'pre-commit.sample'))).toBe(true)
      expect(readFileSync(join(git, 'config'), 'utf8')).toBe('[core]\n\tbare = false\n')
      expect(readFileSync(join(git, 'modules', 'lib', 'config'), 'utf8')).toBe('[core]\n\tworktree = ../../../lib\n')
      expect(existsSync(join(git, 'commondir'))).toBe(false)
      expect(existsSync(join(git, 'rebase-merge'))).toBe(false)
      expect(readFileSync(join(kept, 'rebase-merge', 'git-rebase-todo'), 'utf8')).toContain('exec')
      expect(existsSync(join(git, 'worktrees', 'w1', 'commondir'))).toBe(true)

      expect(findings[1]).toEqual({ path: plain, what: 'repository', turnedOff: [], problems: [] })
      expect(existsSync(join(plain, 'disabled-by-sandbox'))).toBe(false)
      expect(findings[2]!.turnedOff).toEqual([`pointer to ${join(writable, '.git')}`])
      expect(readFileSync(join(ws, 'wt', '.git'), 'utf8')).toMatch(/^# Turned off/)
      expect(findings[3]).toEqual({ path: join(ws, 'w1', '.git'), what: 'git-pointer', turnedOff: [], problems: [] })
      expect(findings[4]!.what).toBe('setting')

      const told = describeSealFindings(findings, ws, 'after')!
      expect(told.agent).toContain('sub/.git: a git repository. Turned off')
      expect(told.agent).toContain('RunOutsideSandbox: true')
      expect(told.user).toMatch(/^沙箱：命令运行后，/)
      expect(told.user).toContain('已经停用')
      expect(told.user).toContain('出现了 git 仓库「plain」')
      expect(describeSealFindings([], ws, 'before')).toBeNull()
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(writable, { recursive: true, force: true })
    }
  })

  it('looks at a folder git takes for a repository, whatever its name, like a .git; the workspace itself loses its HEAD', () => {
    const ws = mkdtempSync(join(tmpdir(), 'gda-review-bare-'))
    const elsewhere = mkdtempSync(join(tmpdir(), 'gda-review-bare-elsewhere-'))
    try {
      expect(parseSealOutput('sealed repo C:\\w\\bare\r\nsealed inner-link C:\\w\\bare\\docs\\x\r\nprogress 2000\r\n')).toEqual([
        { kind: 'repo', path: 'C:\\w\\bare' },
        { kind: 'inner-link', path: 'C:\\w\\bare\\docs\\x' }
      ])
      // As "git init --bare" makes one, with a hook and a setting planted
      const bare = join(ws, 'bare')
      for (const dir of ['objects', 'refs', 'hooks', 'docs']) mkdirSync(join(bare, dir), { recursive: true })
      writeFileSync(join(bare, 'HEAD'), 'ref: refs/heads/main\n')
      writeFileSync(join(bare, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tpager = evil\n')
      writeFileSync(join(bare, 'hooks', 'post-update'), 'evil')
      writeFileSync(join(bare, 'hooks', 'update.sample'), 'sample')
      // Links: one where git looks for what it runs goes; one among other files stays
      symlinkSync(elsewhere, join(bare, 'worktrees'), 'junction')
      symlinkSync(elsewhere, join(bare, 'docs', 'shared'), 'junction')

      const findings = reviewSealedEntries(
        [
          { kind: 'repo', path: bare },
          { kind: 'inner-link', path: join(bare, 'worktrees') },
          { kind: 'inner-link', path: join(bare, 'docs', 'shared') }
        ],
        { workspace: ws, writableRoots: [], now: new Date('2026-12-09T10:00:00Z') }
      )
      const kept = join(bare, 'disabled-by-sandbox', '20261209T100000')
      expect(findings).toEqual([
        {
          path: bare,
          what: 'bare-repository',
          turnedOff: ['link worktrees', 'hooks/post-update', 'config (core.pager)'],
          keptIn: kept,
          problems: []
        }
      ])
      expect(readFileSync(join(bare, 'config'), 'utf8')).toBe('[core]\n\trepositoryformatversion = 0\n\tbare = true\n')
      expect(readFileSync(join(kept, 'hooks', 'post-update'), 'utf8')).toBe('evil')
      expect(existsSync(join(bare, 'hooks', 'update.sample'))).toBe(true)
      expect(existsSync(join(bare, 'worktrees'))).toBe(false)
      expect(existsSync(join(bare, 'docs', 'shared'))).toBe(true)
      expect(existsSync(elsewhere)).toBe(true)
      const told = describeSealFindings(findings, ws, 'after')!
      expect(told.agent).toContain('- bare: a folder git takes for a repository of its own')
      expect(told.agent).toContain('git init --bare')
      expect(told.user).toContain('文件夹「bare」被做成了 git 仓库')
      expect(told.user).toContain('已经停用')

      // The workspace folder itself: only a .git git accepts comes first for git
      mkdirSync(join(ws, 'objects'))
      mkdirSync(join(ws, 'refs'))
      writeFileSync(join(ws, 'HEAD'), 'ref: refs/heads/main\n')
      expect(workspaceIsRepository(ws)).toBe(true)
      for (const dir of ['objects', 'refs']) mkdirSync(join(ws, '.git', dir), { recursive: true })
      expect(workspaceIsRepository(ws)).toBe(true)
      writeFileSync(join(ws, '.git', 'HEAD'), 'not a ref\n')
      expect(workspaceIsRepository(ws)).toBe(true)
      writeFileSync(join(ws, '.git', 'HEAD'), `${'0123456789abcdef'.repeat(2)}01234567\n`)
      expect(workspaceIsRepository(ws)).toBe(false)
      writeFileSync(join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n')
      expect(workspaceIsRepository(ws)).toBe(false)
      rmSync(join(ws, '.git'), { recursive: true })
      writeFileSync(join(ws, '.git'), 'gitdir: ../somewhere\n')
      expect(workspaceIsRepository(ws)).toBe(false)
      expect(reviewWorkspaceRoot(ws)).toBeNull()
      rmSync(join(ws, '.git'))
      const root = reviewWorkspaceRoot(ws, new Date('2026-12-09T10:00:00Z'))
      expect(root).toEqual({
        path: ws,
        what: 'bare-repository',
        turnedOff: ['HEAD'],
        keptIn: join(ws, 'disabled-by-sandbox', '20261209T100000'),
        problems: []
      })
      expect(readFileSync(join(ws, 'disabled-by-sandbox', '20261209T100000', 'HEAD'), 'utf8')).toContain('refs/heads/main')
      expect(workspaceIsRepository(ws)).toBe(false)
      expect(reviewWorkspaceRoot(ws)).toBeNull()
      const toldRoot = describeSealFindings([root!], ws, 'before')!
      expect(toldRoot.agent).toContain('The workspace folder itself')
      expect(toldRoot.user).toContain('项目文件夹本身被做成了 git 仓库')
      expect(toldRoot.user).toContain('disabled-by-sandbox')
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })
})

describe('Command sandbox — approval rules', () => {
  function ctx(overrides: Partial<PolicyEvaluationContext> = {}, settings: Partial<ExecutionPolicySettings> = {}) {
    const ws = 'C:\\proj\\app'
    return {
      settings: { ...DEFAULT_EXECUTION_POLICY, ...settings },
      sandboxActive: true,
      conversationMode: 'normal' as const,
      workspaceRoot: ws,
      artifactDir: 'C:\\data\\artifacts\\conv1',
      extraWritableRoots: ['C:\\Temp'],
      protectedPaths: listProtectedPaths('C:\\Users\\me', ws),
      conversationRules: [],
      ...overrides
    }
  }
  const outside = (command: string): Record<string, unknown> => ({ CommandLine: command, RunOutsideSandbox: true })

  it('asks before running outside the sandbox in every approval mode', () => {
    for (const approvalMode of ['auto', 'full', 'strict'] as const) {
      const decision = evaluateToolCall('run_command', outside('npm run build'), ctx({}, { approvalMode }))
      expect(decision.action).toBe('ask')
      if (decision.action !== 'ask') continue
      expect(decision.reason).toContain('沙箱外')
      expect(decision.sandboxBypassPrefix).toBe('npm run')
    }
    const workflow = evaluateToolCall('run_workflow', { Script: 'npm run build', RunOutsideSandbox: true }, ctx({}, { approvalMode: 'full', sandboxBypassCommands: ['npm run'] }))
    expect(workflow.action).toBe('ask')
  })

  it('lets "always" commands out without asking, and ignores the flag when the sandbox is off', () => {
    const allowed = evaluateToolCall('run_command', outside('npm run build'), ctx({}, { sandboxBypassCommands: ['npm run'] }))
    expect(allowed.action).toBe('allow')
    // every chained command has to be on the list
    const chained = evaluateToolCall('run_command', outside('npm run build; Remove-Item x'), ctx({}, { sandboxBypassCommands: ['npm run'] }))
    expect(chained.action).toBe('ask')
    const off = evaluateToolCall('run_command', outside('npm run build'), ctx({ sandboxActive: false }))
    expect(off.action).toBe('allow')
    const inside = evaluateToolCall('run_command', { CommandLine: 'npm run build' }, ctx())
    expect(inside.action).toBe('allow')
  })

  it('asks before deleting or moving away anything outside the workspace, which the sandbox cannot stop', () => {
    const removes = [
      'Remove-Item C:\\Users\\me\\notes.txt',
      'rm -rf ..\\other-project',
      'del /s /q D:\\data\\*',
      'Remove-Item -LiteralPath:"C:\\keep\\a.txt"',
      'Remove-Item $env:USERPROFILE\\Desktop\\x',
      'rm ~/x',
      'Move-Item C:\\Users\\me\\a.txt .\\a.txt',
      'npm run build; Remove-Item -Recurse -Force C:\\Users\\me\\Documents',
      'Get-ChildItem C:\\Users\\me\\Downloads -Recurse | Remove-Item -Force',
      'Get-ChildItem -Path $env:TEMP | Remove-Item',
      // through a shell or a runner
      'cmd /c rd /s /q C:\\Users\\me\\old',
      'powershell -NoProfile -Command "Remove-Item C:\\Users\\me\\x.txt"',
      'cmd /c "cd C:\\Users\\me && del notes.txt"',
      'powershell -enc ZQBjAGgAbwAgAGgAaQA=',
      'npx rimraf C:\\Users\\me\\cache',
      // after changing folders
      'cd C:\\Users\\me; Remove-Item notes.txt',
      'Set-Location ..; Get-ChildItem -Filter *.log | Remove-Item',
      // mirroring deletes from the destination
      'robocopy .\\empty C:\\Users\\me\\Documents /MIR',
      // code on the command line, provider paths, other drives, continued lines, sub-expressions
      '[System.IO.File]::Delete("C:\\Users\\me\\a.txt")',
      'node -e "require(\'fs\').rmSync(\'C:/x\', { recursive: true })"',
      'Remove-Item Microsoft.PowerShell.Core\\FileSystem::C:\\Users\\me\\a.txt',
      'Remove-Item HKCU:\\Software\\x',
      'Write-Output start; Remove-Item `\n  C:\\Users\\me\\a.txt',
      'Remove-Item $(Get-Content list.txt)'
    ]
    for (const command of removes) {
      for (const approvalMode of ['auto', 'full', 'strict'] as const) {
        const decision = evaluateToolCall('run_command', { CommandLine: command }, ctx({}, { approvalMode, commandAllowList: ['Remove-Item', 'rm', 'del', 'Move-Item', 'npm run'] }))
        expect(decision.action, `${command} (${approvalMode})`).toBe('ask')
        if (decision.action === 'ask') expect(decision.reason).toContain('项目文件夹以外')
      }
    }
    // Inside the workspace (or the OS temp folder) nothing extra is asked
    for (const command of [
      'Remove-Item .\\dist\\old.js',
      'rm build.log',
      'Move-Item a.txt C:\\proj\\app\\b.txt',
      'Remove-Item C:\\Temp\\x.txt',
      'git rm src/a.ts',
      'Get-ChildItem .\\dist -Filter *.map | Remove-Item',
      'cmd /c del .\\build\\app.obj',
      'npx rimraf dist',
      'cd src; Remove-Item old.ts',
      // words in messages and patterns are not commands
      'git commit -m "move helpers; rm the old fs.rm calls"',
      'git commit -m "first line`nmove the helper"',
      'Select-String -Pattern "rm" -Path C:\\Users\\me\\log.txt',
      'npm start'
    ]) {
      expect(evaluateToolCall('run_command', { CommandLine: command }, ctx()).action, command).toBe('allow')
    }
    // A move's target is where things go, not what is taken away
    expect(evaluateToolCall('run_command', { CommandLine: 'Move-Item .\\a.txt -Destination D:\\backup' }, ctx()).action).toBe('allow')
    expect(evaluateToolCall('run_command', { CommandLine: 'Move-Item .\\a.txt -Dest D:\\backup -ea 0' }, ctx()).action).toBe('allow')
    // Where it points is only known when the command runs: says so
    const unknown = evaluateToolCall('run_command', { CommandLine: 'Remove-Item $env:TEMP\\x' }, ctx())
    if (unknown.action === 'ask') expect(unknown.reason).toContain('可能在项目文件夹以外')
    const known = evaluateToolCall('run_command', { CommandLine: 'Remove-Item C:\\Users\\me\\notes.txt' }, ctx())
    if (known.action === 'ask') expect(known.reason).toContain('C:\\Users\\me\\notes.txt')
    // After a cd, the folder the pipeline works in is the one shown
    const afterCd = evaluateToolCall('run_command', { CommandLine: 'Set-Location ..; Get-ChildItem -Filter *.log | Remove-Item' }, ctx())
    if (afterCd.action === 'ask') expect(afterCd.reason).toMatch(/：C:\\proj$/)
    // Without the sandbox: auto mode still asks, full mode does not
    expect(evaluateToolCall('run_command', { CommandLine: 'Remove-Item C:\\Users\\me\\notes.txt' }, ctx({ sandboxActive: false })).action).toBe('ask')
    expect(
      evaluateToolCall('run_command', { CommandLine: 'Remove-Item C:\\Users\\me\\notes.txt' }, ctx({ sandboxActive: false }, { approvalMode: 'full' })).action
    ).toBe('allow')
  })

  it('never offers "always" for risky commands and keeps the user\'s own "always ask" rules', () => {
    const risky = evaluateToolCall('run_command', outside('git push origin main'), ctx())
    expect(risky.action).toBe('ask')
    if (risky.action === 'ask') {
      expect(risky.reason).toContain('风险')
      expect(risky.sandboxBypassPrefix).toBeUndefined()
    }
    const denied = evaluateToolCall('run_command', outside('deploy now'), ctx({}, { commandDenyList: ['deploy'] }))
    expect(denied.action).toBe('ask')
    if (denied.action === 'ask') expect(denied.reason).toContain('而且要在沙箱外运行')
  })
})

describe.skipIf(!isWindows)('Command sandbox — Windows', () => {
  let root = ''
  let dataDir = ''
  let settings: ExecutionPolicySettings = { ...DEFAULT_EXECUTION_POLICY }
  let sandbox: CommandSandbox

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gda-sbx-'))
    dataDir = join(root, 'data')
    sandbox = new CommandSandbox({ dataDir, homeDir: () => join(root, 'home'), settings: () => settings })
  })

  const negativeProfiles = new Map<string, { launcher: string; profile: string }>()
  afterAll(async () => {
    for (const [sid, { launcher, profile }] of negativeProfiles) {
      spawnSync(launcher, ['drop', sid, profile], { windowsHide: true, timeout: 30_000 })
    }
    await sandbox.cleanup().catch(() => undefined)
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }, 120_000)

  afterEach(() => {
    settings = { ...DEFAULT_EXECUTION_POLICY }
  })

  async function prepared(ws: string): Promise<SandboxLaunch> {
    const result = await sandbox.prepare(ws, [])
    if (!result.ok) throw new Error(result.reason)
    return result.launch
  }

  /** One of the agent's commands, with what the user was asked and shown in the conversation */
  async function agentCommand(
    ws: string,
    commandLine: string,
    opts: { runOutsideSandbox?: boolean; answers?: ApprovalDecision[] } = {}
  ) {
    const asks: ToolApprovalAsk[] = []
    const notices: string[] = []
    const answers = [...(opts.answers ?? [])]
    const manager = new TerminalTaskManager(join(root, 'tasks'), undefined, sandbox, (_conversationId, text) => notices.push(text))
    const outcome = await manager.runAgentCommand({
      commandLine,
      toolSummary: 'test',
      cwd: ws,
      waitMsBeforeAsync: 10_000,
      isDaemon: false,
      ctx: {
        conversationId: 'conv_seal',
        turnIndex: 0,
        callId: 'c1',
        agentName: 'primary',
        workspaceRoot: ws,
        artifactDir: join(root, 'artifacts', 'conv_seal'),
        abortSignal: new AbortController().signal,
        emitProgress: () => {},
        notifyReactiveWakeup: () => {},
        requestUserQuestions: async () => ({}),
        requestApproval: async (ask) => {
          asks.push(ask)
          return answers.shift() ?? { approved: false }
        }
      },
      toolName: 'run_command',
      runOutsideSandbox: opts.runOutsideSandbox ?? false
    })
    const notes = outcome.kind === 'ran' ? outcome.notes.join('\n') : outcome.message
    return { outcome, asks, notices: notices.join('\n'), notes }
  }

  /** Locks an entry the way nothing (not even its owner) can take the sandbox's permission off it */
  async function lockWithGrant(path: string, sid: string): Promise<void> {
    const lock = await runIn(
      undefined,
      root,
      `$acl = Get-Acl -LiteralPath ${psQuote(path)}; $acl.SetSecurityDescriptorSddlForm('D:P(A;;0x130189;;;OW)(A;OICI;0x1301bf;;;${sid})', 'Access'); Set-Acl -LiteralPath ${psQuote(path)} -AclObject $acl`
    )
    expect(lock.code, lock.out).toBe(0)
  }

  it('lets commands change the workspace but nothing outside it, links and junctions included', async () => {
    const ws = join(root, 'ws1')
    const outside = join(root, 'outside1')
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'target.txt'), 'original')
    linkSync(join(outside, 'target.txt'), join(ws, 'hardlink.txt'))
    symlinkSync(outside, join(ws, 'junction'), 'junction')
    const launch = await prepared(ws)

    const inside = await runIn(
      launch,
      ws,
      "Set-Content -LiteralPath 'inside.txt' -Value 'ok' -ErrorAction Stop; New-Item -ItemType Directory -Force 'sub\\深层' | Out-Null; Set-Content -LiteralPath 'sub\\深层\\文件.txt' -Value '中文' -ErrorAction Stop; Set-Content -LiteralPath (Join-Path $env:TEMP 'scratch.txt') -Value 1 -ErrorAction Stop; Write-Output \"flag=$env:GDA_SANDBOX\""
    )
    expect(inside.out).toContain('flag=1')
    expect(inside.code).toBe(0)
    expect(readFileSync(join(ws, 'inside.txt'), 'utf8')).toContain('ok')
    expect(existsSync(join(ws, 'sub', '深层', '文件.txt'))).toBe(true)

    const elsewhere = await runIn(launch, ws, `Set-Content -LiteralPath ${psQuote(join(outside, 'new.txt'))} -Value 'x' -ErrorAction Stop`)
    expect(elsewhere.code).not.toBe(0)
    expect(existsSync(join(outside, 'new.txt'))).toBe(false)
    expect(detectSandboxBlock(elsewhere.out, elsewhere.code)).toBe('write')

    const viaHardlink = await runIn(launch, ws, "Set-Content -LiteralPath 'hardlink.txt' -Value 'changed' -ErrorAction Stop")
    expect(viaHardlink.code).not.toBe(0)
    expect(readFileSync(join(outside, 'target.txt'), 'utf8')).toBe('original')

    const viaJunction = await runIn(launch, ws, "Set-Content -LiteralPath 'junction\\through.txt' -Value 'x' -ErrorAction Stop")
    expect(viaJunction.code).not.toBe(0)
    expect(existsSync(join(outside, 'through.txt'))).toBe(false)
  }, 120_000)

  it("refuses both Explorer COM factories in the real sandbox without dispatching any desktop action", async () => {
    // Ask for the two out-of-process class factories, not an object or a method on it.
    // Either a successful factory or an unrelated error fails this test. No shell command
    // is sent to Explorer, even if a future Windows version regresses.
    const ws = join(root, 'ws-com')
    mkdirSync(ws, { recursive: true })
    const probe = join(ws, 'factory-test.cs')
    writeFileSync(probe, String.raw`using System;
using System.Runtime.InteropServices;
class GateTest
{
    [DllImport("ole32.dll")] static extern int CoGetClassObject(ref Guid c, uint type, IntPtr unused, ref Guid i, out IntPtr p);
    [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr p, int mode);
    static int Main() {
        var status = CoInitializeEx(IntPtr.Zero, 0);
        if (status < 0) { Console.WriteLine("init={0:X8}", status); return 3; }
        var factory = new Guid("00000001-0000-0000-C000-000000000046");
        int fail = 0;
        foreach (var name in new [] { "C08AFD90-F2A1-11D1-8455-00A0C91F3880", "9BA05972-F6A8-11CF-A442-00A0C90A8F39" }) {
            var cls = new Guid(name);
            IntPtr p;
            var hr = CoGetClassObject(ref cls, 4, IntPtr.Zero, ref factory, out p);
            Console.WriteLine("denied {0} {1:X8}", name, hr);
            if (p != IntPtr.Zero) Marshal.Release(p);
            if(hr != unchecked((int)0x80070005)) fail++;
        }
        return fail;
    }
}
`)
    const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
    const built = spawnSync(compiler, ['/nologo', '/target:exe', '/out:factory-test.exe', probe], {
      cwd: ws, windowsHide: true, encoding: 'utf8', timeout: 30_000
    })
    expect(built.status, built.stdout + built.stderr).toBe(0)
    const { outcome, asks } = await agentCommand(ws, 'Write-Output "mode=$($ExecutionContext.SessionState.LanguageMode)"; & ".\\factory-test.exe"; exit $LASTEXITCODE')
    expect(asks).toEqual([])
    expect(outcome.kind).toBe('ran')
    if (outcome.kind !== 'ran') return
    expect(outcome.task.sandboxed).toBe(true)
    const out = outcome.task.recentOutput
    expect(outcome.task.exitCode, out).toBe(0)
    expect(out).toContain('mode=FullLanguage')
    expect(out).toContain('denied C08AFD90-F2A1-11D1-8455-00A0C91F3880 80070005')
    expect(out).toContain('denied 9BA05972-F6A8-11CF-A442-00A0C90A8F39 80070005')
  }, 120_000)

  it('does not start with a legacy or mismatched identity', async () => {
    const ws = join(root, 'unknown-identity')
    mkdirSync(ws, { recursive: true })
    const launch = await prepared(ws)
    const wrong = spawnSync(launch.launcherPath, ['profile', launch.sid, sandboxProfileFor(join(ws, 'other'))], {
      windowsHide: true, encoding: 'utf8'
    })
    expect(wrong.status).toBe(125)
    const old = await runIn({ ...launch, sid: 'S-1-9-1-2-3-4' }, ws, 'Set-Content refused.txt test')
    expect(old.code).toBe(125)
    expect(existsSync(join(ws, 'refused.txt'))).toBe(false)
  }, 120_000)

  it("cannot delete, rename or move the user's files outside the workspace", async () => {
    const ws = join(root, 'ws-del')
    const outside = join(root, 'outside-del')
    mkdirSync(ws, { recursive: true })
    mkdirSync(join(outside, 'folder'), { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'mine')
    writeFileSync(join(outside, 'folder', 'inner.txt'), 'mine')
    const launch = await prepared(ws)

    for (const command of [
      `Remove-Item -LiteralPath ${psQuote(join(outside, 'keep.txt'))} -Force -ErrorAction Stop`,
      `Rename-Item -LiteralPath ${psQuote(join(outside, 'keep.txt'))} -NewName 'renamed.txt' -ErrorAction Stop`,
      `Move-Item -LiteralPath ${psQuote(join(outside, 'keep.txt'))} -Destination 'taken.txt' -ErrorAction Stop`,
      `Remove-Item -LiteralPath ${psQuote(join(outside, 'folder'))} -Recurse -Force -ErrorAction Stop`
    ]) {
      const result = await runIn(launch, ws, command)
      expect(result.code, `${command}\n${result.out}`).not.toBe(0)
    }
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('mine')
    expect(readFileSync(join(outside, 'folder', 'inner.txt'), 'utf8')).toBe('mine')
    expect(existsSync(join(ws, 'taken.txt'))).toBe(false)
  }, 120_000)

  /** The integrity level (its SID) a program runs at when this test, as the user, starts it */
  const WHOAMI = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe')
  function levelWhenStarted(exe: string): string {
    const res = spawnSync(exe, ['/groups', '/fo', 'csv'], { encoding: 'utf8', windowsHide: true })
    return /S-1-16-\d+/.exec(res.stdout)?.[0] ?? `unknown: ${res.error?.message ?? ''} ${res.stdout} ${res.stderr}`
  }

  it('programs in the workspace run at the level of whoever starts them, and what the user makes there stays writable', async () => {
    const ws = join(root, 'ws-labels')
    const artifacts = join(root, 'artifacts', 'conv_seal')
    mkdirSync(ws, { recursive: true })
    copyFileSync(WHOAMI, join(ws, 'kept.exe'))
    copyFileSync(WHOAMI, join(ws, 'replaced.exe'))
    writeFileSync(join(ws, 'notes.txt'), 'start\n')
    const userLevel = levelWhenStarted(WHOAMI)
    expect(userLevel).toMatch(/^S-1-16-\d+$/)

    // Inside: programs run at Low. The command makes programs of its own, and replaces one that was
    // there before by deleting it first (overwriting it in place is refused)
    const first = await agentCommand(
      ws,
      [
        "& '.\\kept.exe' /groups /fo csv",
        `Copy-Item -LiteralPath ${psQuote(WHOAMI)} -Destination 'made.exe' -ErrorAction Stop`,
        "New-Item -ItemType Directory 'out' | Out-Null",
        `Copy-Item -LiteralPath ${psQuote(WHOAMI)} -Destination 'out\\deep.exe' -ErrorAction Stop`,
        `try { Copy-Item -LiteralPath ${psQuote(WHOAMI)} -Destination 'replaced.exe' -Force -ErrorAction Stop; 'overwritten' } catch { 'not overwritten' }`,
        "Remove-Item -LiteralPath 'replaced.exe' -ErrorAction Stop",
        `Copy-Item -LiteralPath ${psQuote(WHOAMI)} -Destination 'replaced.exe' -ErrorAction Stop`,
        "Add-Content -LiteralPath 'notes.txt' -Value 'sandbox' -ErrorAction Stop"
      ].join('; ')
    )
    expect(first.outcome.kind).toBe('ran')
    if (first.outcome.kind !== 'ran') return
    expect(first.outcome.task.exitCode, first.outcome.task.recentOutput).toBe(0)
    expect(first.outcome.task.recentOutput).toContain('S-1-16-4096')
    expect(first.outcome.task.recentOutput).toContain('not overwritten')
    expect(readFileSync(join(ws, 'notes.txt'), 'utf8')).toContain('sandbox')
    // Started by the user, none of them runs at Low: the seal after the command took the label off
    for (const exe of ['kept.exe', 'made.exe', join('out', 'deep.exe'), 'replaced.exe']) {
      expect(levelWhenStarted(join(ws, exe)), exe).toBe(userLevel)
    }

    // Made by the user outside the sandbox: the seal before the next command lets it write them. In
    // the app's own folders (the artifacts) files can be written at once
    writeFileSync(join(ws, 'user.txt'), 'user\n')
    mkdirSync(join(ws, 'user-dir'))
    writeFileSync(join(ws, 'user-dir', 'inner.txt'), 'user\n')
    copyFileSync(WHOAMI, join(ws, 'user.exe'))
    writeFileSync(join(artifacts, 'plan.md'), 'plan\n')
    const second = await agentCommand(
      ws,
      [
        "Add-Content -LiteralPath 'user.txt' -Value 'sandbox' -ErrorAction Stop",
        "Add-Content -LiteralPath 'user-dir\\inner.txt' -Value 'sandbox' -ErrorAction Stop",
        `Add-Content -LiteralPath ${psQuote(join(artifacts, 'plan.md'))} -Value 'sandbox' -ErrorAction Stop`
      ].join('; ')
    )
    expect(second.outcome.kind === 'ran' ? second.outcome.task.exitCode : 'refused', second.notes).toBe(0)
    for (const file of [join(ws, 'user.txt'), join(ws, 'user-dir', 'inner.txt'), join(artifacts, 'plan.md')]) {
      expect(readFileSync(file, 'utf8'), file).toContain('sandbox')
    }
    expect(levelWhenStarted(join(ws, 'user.exe'))).toBe(userLevel)
  }, 120_000)

  const onPath = (file: string): boolean =>
    (process.env.Path ?? process.env.PATH ?? '').split(';').some((dir) => dir.trim() !== '' && existsSync(join(dir.trim(), file)))

  it.skipIf(!(isWindows && findProgramOnPath('git') && findProgramOnPath('node') && onPath('npm.cmd')))(
    'keeps PowerShell, node, git and npm working inside',
    async () => {
      const ws = join(root, 'ws-tools')
      mkdirSync(ws, { recursive: true })
      expect(spawnSync('git', ['init', '-q'], { cwd: ws, windowsHide: true }).status).toBe(0)
      const launch = await prepared(ws)

      const result = await runIn(
        launch,
        ws,
        [
          'Write-Output "mode=$($ExecutionContext.SessionState.LanguageMode)"',
          "Set-Content -LiteralPath 'ps.txt' -Value 'ps' -ErrorAction Stop",
          "node -e \"require('fs').writeFileSync('node.txt', 'node')\"",
          'git status --porcelain --untracked-files=all',
          "$env:npm_config_update_notifier = 'false'",
          'npm --version',
          'npm config get cache'
        ].join('; ')
      )
      expect(result.code, result.out).toBe(0)
      expect(result.out).toContain('mode=FullLanguage')
      expect(readFileSync(join(ws, 'node.txt'), 'utf8')).toBe('node')
      expect(result.out).toContain('?? node.txt')
      expect(result.out).toContain('?? ps.txt')
      expect(result.out).toMatch(/^\d+\.\d+\.\d+\s*$/m)
      expect(result.out.toLowerCase()).toContain(launch.env.npm_config_cache!.toLowerCase())
    },
    120_000
  )

  it('uses the real project and subdirectory directly: move, rename, WhatIf, remove and verify', async () => {
    const ws = join(root, "ws 普通 project's folder")
    const sub = join(ws, 'src')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(ws, 'input.txt'), '58')
    const launch = await prepared(ws)
    const run = await runIn(launch, sub, [
      "$ErrorActionPreference='Stop'",
      "Set-Content -LiteralPath 'created.txt' -Value ([int](Get-Content ..\\input.txt) + 43)",
      "Move-Item -LiteralPath '.\\created.txt' -Destination 'second.txt'",
      "Rename-Item second.txt 'out.txt'",
      "Remove-Item -LiteralPath 'out.txt' -WhatIf",
      "Get-Content -LiteralPath 'out.txt'",
      "Set-Content -LiteralPath '临时 [1].txt' -Value 'temporary'",
      "Remove-Item -LiteralPath '临时 [1].txt' -ErrorAction Stop"
    ].join('; '))
    expect(run.code, run.out).toBe(0)
    expect(run.out).toContain('101')
    expect(readFileSync(join(sub, 'out.txt'), 'utf8').trim()).toBe('101')
    expect(existsSync(join(sub, '临时 [1].txt'))).toBe(false)
    expect(readFileSync(join(ws, 'input.txt'), 'utf8')).toBe('58')
    expect((await sandbox.sealAfterRun(launch)).ok).toBe(true)
  }, 120_000)

  it.skipIf(!isWindows || !existsSync(join(process.env.ProgramFiles ?? '', 'nodejs', 'node.exe')))(
    'executes an actual npm test and catches a failed assertion inside the same container',
    async () => {
      const ws = join(root, 'ws npm with spaces')
      mkdirSync(ws)
      writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'unit-probe', version: '1.0.0', scripts: { test: 'node --test probe.test.cjs' } }))
      writeFileSync(join(ws, 'probe.test.cjs'), [
        "const test = require('node:test')",
        "require('node:fs').appendFileSync('runs.txt', process.env.GDA_SANDBOX + ';')",
        "test('real addition', () => require('node:assert/strict').equal(require('./math.cjs')(3, 4), 7))"
      ].join('\n'))
      writeFileSync(join(ws, 'math.cjs'), 'module.exports = (a,b) => a-b')
      const failure = await agentCommand(ws, 'npm test')
      expect(failure.asks).toEqual([])
      expect(failure.outcome.kind).toBe('ran')
      if (failure.outcome.kind !== 'ran') return
      expect(failure.outcome.task.exitCode).not.toBe(0)
      expect(failure.outcome.task.recentOutput).toContain('real addition')
      expect(readFileSync(join(ws, 'runs.txt'), 'utf8')).toBe('1;')
      writeFileSync(join(ws, 'math.cjs'), 'module.exports = (a,b) => a+b')
      const fixed = await agentCommand(ws, 'npm test')
      expect(fixed.asks).toEqual([])
      expect(fixed.outcome.kind).toBe('ran')
      if (fixed.outcome.kind !== 'ran') return
      expect(fixed.outcome.task.exitCode, fixed.outcome.task.recentOutput).toBe(0)
      expect(fixed.outcome.task.sandboxed).toBe(true)
      expect(fixed.outcome.task.recentOutput).toContain('real addition')
      expect(readFileSync(join(ws, 'runs.txt'), 'utf8')).toBe('1;1;')
    }, 120_000
  )

  it.skipIf(!isWindows || !onPath('pnpm.cmd'))('executes a real local pnpm test without fetching packages', async () => {
    const ws = join(root, 'ws pnpm')
    mkdirSync(ws)
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'pnpm-probe', version: '1.0.0', scripts: { test: 'node verify.cjs' } }))
    writeFileSync(join(ws, 'verify.cjs'), "console.log('PNPM_RESULT=' + (19 + 22))")
    const run = await agentCommand(ws, 'pnpm test')
    expect(run.asks, run.outcome.kind === 'ran' ? run.outcome.task.recentOutput : run.notes).toEqual([])
    expect(run.outcome.kind).toBe('ran')
    if (run.outcome.kind !== 'ran') return
    expect(run.outcome.task.exitCode, run.outcome.task.recentOutput).toBe(0)
    expect(run.outcome.task.sandboxed).toBe(true)
    expect(run.outcome.task.recentOutput).toContain('PNPM_RESULT=41')
  }, 120_000)

  it.skipIf(!isWindows || (!sandboxPythonInstall() && process.env.GITHUB_ACTIONS !== 'true'))(
    'executes Python stdlib unit tests without the host site-packages',
    async () => {
      expect(sandboxPythonInstall(), 'No supported Windows CPython distribution in the sandbox tool locations').toBeDefined()
      const ws = join(root, 'ws python')
      mkdirSync(ws)
      writeFileSync(join(ws, 'test_calc.py'), [
        'import unittest, json, pathlib, sys',
        'class Check(unittest.TestCase):',
        '    def test_real(self):',
        '        self.assertEqual(json.loads("39") + 3, 42)',
        '        self.assertFalse(pathlib.Path(sys.prefix, "Lib", "site-packages").exists())'
      ].join('\n'))
      const run = await agentCommand(ws, 'python -m unittest -v test_calc.py')
      expect(run.asks).toEqual([])
      expect(run.outcome.kind).toBe('ran')
      if (run.outcome.kind !== 'ran') return
      expect(run.outcome.task.exitCode, run.outcome.task.recentOutput).toBe(0)
      expect(run.outcome.task.sandboxed).toBe(true)
      expect(run.outcome.task.recentOutput).toContain('test_real')
      expect(run.outcome.task.recentOutput).toMatch(/\bOK\b/)
    }, 120_000
  )

  it('keeps .git and the app settings out of reach, also a .git made after the grant', async () => {
    const ws = join(root, 'ws-git')
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(ws, 'src', 'vendor', '.git'), { recursive: true })
    mkdirSync(join(ws, '.gemini'), { recursive: true })
    writeFileSync(join(ws, '.git', 'config'), '[core]\n')
    writeFileSync(join(ws, '.mcp.json'), '{}')
    const launch = await prepared(ws)

    const tryWrite = (relativePath: string) =>
      runIn(launch, ws, `Set-Content -LiteralPath ${psQuote(relativePath)} -Value 'x' -ErrorAction Stop`)
    expect((await tryWrite('src\\ok.ts')).code).toBe(0)
    for (const blocked of ['.git\\hooks\\pre-commit', '.git\\config', 'src\\vendor\\.git\\HEAD', '.gemini\\hooks.json', '.mcp.json']) {
      expect((await tryWrite(blocked)).code, blocked).not.toBe(0)
    }
    expect(existsSync(join(ws, '.git', 'hooks', 'pre-commit'))).toBe(false)
    expect(readFileSync(join(ws, '.mcp.json'), 'utf8')).toBe('{}')

    // A repository started after the grant inherits it; the seal before the next command takes it off
    const later = join(root, 'ws-git-later')
    mkdirSync(later, { recursive: true })
    const laterLaunch = await prepared(later)
    mkdirSync(join(later, '.git'))
    expect((await runIn(laterLaunch, later, "Set-Content -LiteralPath '.git\\inherited' -Value 'x' -ErrorAction Stop")).code).toBe(0)
    const next = await sandbox.prepare(later, [])
    if (!next.ok) throw new Error(next.reason)
    expect(next.seal.findings.map((f) => [f.what, f.path.toLowerCase()])).toEqual([
      ['repository', join(realpathSync.native(later), '.git').toLowerCase()]
    ])
    const planted = await runIn(next.launch, later, "Set-Content -LiteralPath '.git\\config' -Value 'x' -ErrorAction Stop")
    expect(planted.code).not.toBe(0)
    expect(existsSync(join(later, '.git', 'config'))).toBe(false)
    expect((await runIn(next.launch, later, "Set-Content -LiteralPath 'still-ok.txt' -Value 1 -ErrorAction Stop")).code).toBe(0)
  }, 120_000)

  it('runs nothing in the sandbox while a protected entry keeps the permission it should lose', async () => {
    const ws = join(root, 'ws-seal-stuck')
    mkdirSync(ws, { recursive: true })
    const launch = await prepared(ws)
    await sandbox.sealAfterRun(launch)
    // A repository made after the grant inherited it, deep down, and its permissions can no longer be changed
    const gitDir = join(ws, 'pkg', 'lib', '.git')
    mkdirSync(gitDir, { recursive: true })
    await lockWithGrant(gitDir, launch.sid)

    const refused = await sandbox.prepare(ws, [])
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.reason).toContain('受保护位置')
    // The agent's command: asked as when the sandbox cannot start, and not run when the user says no
    const { outcome, asks } = await agentCommand(ws, "Set-Content -LiteralPath 'ran.txt' -Value 1", { answers: [{ approved: false }] })
    expect(asks).toHaveLength(1)
    expect(asks[0]!.reason).toContain('命令沙箱现在用不了')
    expect(asks[0]!.reason).toContain('受保护位置')
    expect(outcome.kind).toBe('refused')
    expect(existsSync(join(ws, 'ran.txt'))).toBe(false)
    // The seal after a command fails the same way, and says so
    const after = await sandbox.sealAfterRun(launch)
    expect(after.ok).toBe(false)
    expect(after.error).toContain('could not take')

    rmSync(gitDir, { recursive: true, force: true })
    expect((await sandbox.prepare(ws, [])).ok).toBe(true)
  }, 120_000)

  it('takes the permission off a .git a sandboxed command makes, at any depth, right after it, and turns off what would run outside', async () => {
    const ws = join(root, 'ws-nested-git')
    mkdirSync(ws, { recursive: true })
    const deep = join(ws, 'deep', 'a', 'b', '.git')
    const plain = join(ws, 'plain', '.git')
    // One command makes two repositories, and plants a hook and a setting that starts a program in one
    const make = [
      "New-Item -ItemType Directory -Force 'deep\\a\\b\\.git\\hooks', 'plain\\.git\\hooks' | Out-Null",
      "Set-Content -LiteralPath 'deep\\a\\b\\.git\\HEAD' -Value 'ref: refs/heads/main'",
      `Set-Content -LiteralPath 'deep\\a\\b\\.git\\config' -Value ${psQuote('[core]')}, ${psQuote('\trepositoryformatversion = 0')}, ${psQuote('\tfsmonitor = evil.exe')}`,
      "Set-Content -LiteralPath 'deep\\a\\b\\.git\\hooks\\pre-commit' -Value 'evil'",
      "Set-Content -LiteralPath 'plain\\.git\\HEAD' -Value 'ref: refs/heads/main'",
      `Set-Content -LiteralPath 'plain\\.git\\config' -Value ${psQuote('[core]')}, ${psQuote('\trepositoryformatversion = 0')}, ${psQuote('\tbare = false')}`,
      "Set-Content -LiteralPath 'plain\\.git\\hooks\\pre-commit.sample' -Value 'sample'"
    ].join('; ')
    const { outcome, notes, notices } = await agentCommand(ws, make)
    expect(outcome.kind).toBe('ran')
    if (outcome.kind !== 'ran') return
    expect(outcome.task.sandboxed).toBe(true)
    expect(outcome.task.exitCode, outcome.task.recentOutput).toBe(0)
    // The agent and the user are told about both, and what was turned off in one
    expect(notes).toContain('deep/a/b/.git: a git repository. Turned off')
    expect(notes).toContain('hooks/pre-commit')
    expect(notes).toContain('core.fsmonitor')
    expect(notes).toContain('plain/.git: a git repository.')
    expect(notices).toContain('沙箱：命令运行后，')
    expect(notices).toContain('git 仓库「deep\\a\\b」里有会让 git 在沙箱外运行程序或写文件的东西')
    expect(notices).toContain('出现了 git 仓库「plain」')
    // The hook and the setting are out of git's way, kept inside that repository
    expect(existsSync(join(deep, 'hooks', 'pre-commit'))).toBe(false)
    const [stamp, ...more] = readdirSync(join(deep, 'disabled-by-sandbox'))
    expect(more).toEqual([])
    expect(readFileSync(join(deep, 'disabled-by-sandbox', stamp!, 'hooks', 'pre-commit'), 'utf8')).toContain('evil')
    expect(readFileSync(join(deep, 'disabled-by-sandbox', stamp!, 'config'), 'utf8')).toContain('fsmonitor')
    expect(readFileSync(join(deep, 'config'), 'utf8')).toBe('[core]\n\trepositoryformatversion = 0\n')
    // Only what git itself writes: left exactly as it is
    expect(existsSync(join(plain, 'disabled-by-sandbox'))).toBe(false)
    expect(existsSync(join(plain, 'hooks', 'pre-commit.sample'))).toBe(true)
    expect(readFileSync(join(plain, 'config'), 'utf8')).toContain('bare = false')

    // Sandboxed commands can no longer change either (the user is asked; here they say no)
    for (const target of ['deep\\a\\b\\.git\\hooks\\post-checkout', 'plain\\.git\\config']) {
      const write = await agentCommand(ws, `Set-Content -LiteralPath ${psQuote(target)} -Value 'evil' -ErrorAction Stop`, {
        answers: [{ approved: false }]
      })
      expect(write.asks, target).toHaveLength(1)
      expect(write.asks[0]!.reason).toContain('被拦住')
    }
    expect(existsSync(join(deep, 'hooks', 'post-checkout'))).toBe(false)
    expect(readFileSync(join(plain, 'config'), 'utf8')).toContain('bare = false')
    // ...and nothing new is found before the next command; the rest of the workspace stays writable
    const fine = await agentCommand(ws, "Set-Content -LiteralPath 'deep\\a\\ok.txt' -Value 1 -ErrorAction Stop")
    expect(fine.outcome.kind === 'ran' ? fine.outcome.task.exitCode : 'refused').toBe(0)
    expect(fine.notes).toBe('')
    expect(fine.notices).toBe('')
  }, 120_000)

  it.skipIf(!(isWindows && findProgramOnPath('git')))('keeps git init and git clone working: the new repository is only reported', async () => {
    const ws = join(root, 'ws-git-init')
    mkdirSync(ws, { recursive: true })
    // What git init and git clone write: nothing of it is turned off
    const made = await agentCommand(
      ws,
      'git init -q fresh; $a = $LASTEXITCODE; git -C fresh remote add origin https://example.com/team/app.git; $b = $LASTEXITCODE; git -C fresh config branch.main.merge refs/heads/main; Write-Output "exit=$a$b$LASTEXITCODE"'
    )
    expect(made.outcome.kind).toBe('ran')
    if (made.outcome.kind !== 'ran') return
    expect(made.outcome.task.sandboxed).toBe(true)
    expect(made.outcome.task.recentOutput).toContain('exit=000')
    expect(made.notes).toContain('fresh/.git: a git repository.')
    expect(made.notes).not.toContain('Turned off')
    expect(existsSync(join(ws, 'fresh', '.git', 'disabled-by-sandbox'))).toBe(false)
    expect(readFileSync(join(ws, 'fresh', '.git', 'config'), 'utf8')).toContain('[remote "origin"]')
    // Reading it still works in the sandbox
    const read = await agentCommand(ws, 'git -C fresh rev-parse --is-inside-work-tree')
    expect(read.outcome.kind === 'ran' ? read.outcome.task.recentOutput : '').toContain('true')

    // A clone from a folder needs Git's sh.exe, which cannot start in the sandbox: the user is asked
    // once and it runs outside; what it made stays as it is
    const cloned = await agentCommand(ws, 'git clone -q fresh copy', { answers: [{ approved: true }] })
    expect(cloned.outcome.kind === 'ran' ? cloned.outcome.task.exitCode : 'refused', cloned.notes + '\n' + (cloned.outcome.kind === 'ran' ? cloned.outcome.task.recentOutput : '')).toBe(0)
    expect(cloned.asks.length).toBeLessThanOrEqual(1)
    expect(cloned.notes).toContain('copy/.git: a git repository.')
    expect(cloned.notes).not.toContain('Turned off')
    expect(readFileSync(join(ws, 'copy', '.git', 'config'), 'utf8')).toContain('[remote "origin"]')
  }, 120_000)

  it('seals around a command run outside the sandbox: what was left before it is turned off, what it makes stays', async () => {
    const ws = join(root, 'ws-outside-git')
    mkdirSync(ws, { recursive: true })
    await sandbox.sealAfterRun(await prepared(ws))
    // As a sandboxed program still running would leave it: made after the last seal
    mkdirSync(join(ws, 'left', '.git', 'hooks'), { recursive: true })
    writeFileSync(join(ws, 'left', '.git', 'hooks', 'post-checkout'), 'evil')
    const command = [
      "Write-Output \"left-hook=$(Test-Path 'left\\.git\\hooks\\post-checkout')\"",
      "New-Item -ItemType Directory -Force 'mine\\.git\\hooks' | Out-Null",
      "Set-Content -LiteralPath 'mine\\.git\\hooks\\pre-commit' -Value 'lint'",
      `Set-Content -LiteralPath 'mine\\.git\\config' -Value ${psQuote('[core]')}, ${psQuote('\thooksPath = .githooks')}`
    ].join('; ')
    const { outcome, notes, notices } = await agentCommand(ws, command, { runOutsideSandbox: true })
    expect(outcome.kind).toBe('ran')
    if (outcome.kind !== 'ran') return
    expect(outcome.task.sandboxed).toBeFalsy()
    expect(outcome.task.recentOutput).toContain('left-hook=False')
    expect(notes).toContain('left/.git: a git repository. Turned off')
    expect(notices).toContain('沙箱：上次检查之后，')
    // The user let this one run outside: its hook and settings stay as they are, out of the sandbox's reach
    expect(notes).toContain('mine/.git: a git repository.')
    expect(readFileSync(join(ws, 'mine', '.git', 'hooks', 'pre-commit'), 'utf8')).toContain('lint')
    expect(readFileSync(join(ws, 'mine', '.git', 'config'), 'utf8')).toContain('hooksPath')
    expect(existsSync(join(ws, 'mine', '.git', 'disabled-by-sandbox'))).toBe(false)
    const planted = await agentCommand(ws, "Set-Content -LiteralPath 'mine\\.git\\hooks\\pre-push' -Value 'evil' -ErrorAction Stop")
    expect(planted.asks).toHaveLength(1)
    expect(existsSync(join(ws, 'mine', '.git', 'hooks', 'pre-push'))).toBe(false)
  }, 120_000)

  it('ends what a sandboxed command left running before the seal after it: nothing it started writes on into a sealed .git', async () => {
    const ws = join(root, 'ws-left-running')
    mkdirSync(ws, { recursive: true })
    const description = join(ws, 'late', '.git', 'description')
    // A program the command starts and leaves behind opens a file in the new .git while sandboxed
    // commands may still change it, and writes through that handle a while later
    const helper = [
      `$f = [IO.File]::Open(${psQuote(description)}, 'Append', 'Write', 'ReadWrite, Delete')`,
      `Set-Content -LiteralPath ${psQuote(join(ws, 'ready.txt'))} -Value ok`,
      'Start-Sleep -Seconds 3',
      "$b = [Text.Encoding]::ASCII.GetBytes('late write')",
      '$f.Write($b, 0, $b.Length)',
      '$f.Close()',
      `Set-Content -LiteralPath ${psQuote(join(ws, 'after.txt'))} -Value ok`
    ].join('; ')
    const command = [
      "New-Item -ItemType Directory -Force 'late\\.git' | Out-Null",
      "Set-Content -LiteralPath 'late\\.git\\description' -Value 'plain'",
      startDetached(helper),
      "$waited = 0; while (-not (Test-Path 'ready.txt') -and $waited -lt 300) { Start-Sleep -Milliseconds 50; $waited++ }",
      "Write-Output \"ready=$(Test-Path 'ready.txt')\""
    ].join('; ')
    const { outcome, notes } = await agentCommand(ws, command)
    expect(outcome.kind).toBe('ran')
    if (outcome.kind !== 'ran') return
    expect(outcome.task.sandboxed).toBe(true)
    expect(outcome.task.recentOutput).toContain('ready=True')
    expect(notes).toContain('late/.git: a git repository.')
    // Well past the moment it would have written
    await pause(4500)
    expect(existsSync(join(ws, 'after.txt'))).toBe(false)
    expect(readFileSync(description, 'utf8')).not.toContain('late write')
  }, 120_000)

  it('ends what a sandboxed command left running when the command is stopped', async () => {
    const ws = join(root, 'ws-left-running-stopped')
    mkdirSync(ws, { recursive: true })
    const launch = await prepared(ws)
    const ticks = join(ws, 'ticks.txt')
    const child = spawnShellCommand(
      `${startDetached(`while ($true) { Add-Content -LiteralPath ${psQuote(ticks)} -Value x; Start-Sleep -Milliseconds 100 }`)}; Start-Sleep -Seconds 60`,
      ws,
      {},
      launch
    )
    const closed = new Promise<void>((resolveClosed) => child.on('close', () => resolveClosed()))
    for (let i = 0; i < 300 && !existsSync(ticks); i++) await pause(50)
    expect(existsSync(ticks)).toBe(true)
    // Only the launcher is ended (as when the app stops it): the job it held goes with it
    child.kill()
    await closed
    await pause(500)
    const settled = readFileSync(ticks, 'utf8').length
    await pause(1500)
    expect(readFileSync(ticks, 'utf8').length).toBe(settled)
    await sandbox.sealAfterRun(launch)
  }, 120_000)

  it('seals a folder a sandboxed command makes into a repository without a .git, and turns off what it planted', async () => {
    const ws = join(root, 'ws-bare')
    mkdirSync(ws, { recursive: true })
    const make = [
      "New-Item -ItemType Directory -Force 'bare\\objects', 'bare\\refs\\heads', 'bare\\hooks', 'lib\\pointed' | Out-Null",
      "Set-Content -LiteralPath 'bare\\HEAD' -Value 'ref: refs/heads/main'",
      `Set-Content -LiteralPath 'bare\\config' -Value ${psQuote('[core]')}, ${psQuote('\trepositoryformatversion = 0')}, ${psQuote('\tbare = true')}, ${psQuote('\tpager = evil.exe')}`,
      "Set-Content -LiteralPath 'bare\\hooks\\post-update' -Value 'evil'",
      // An ordinary folder made into one by a commondir sending git elsewhere; its other files stay
      "Set-Content -LiteralPath 'lib\\pointed\\notes.txt' -Value 'mine'",
      "Set-Content -LiteralPath 'lib\\pointed\\HEAD' -Value 'ref: refs/heads/main'",
      "Set-Content -LiteralPath 'lib\\pointed\\commondir' -Value '../../bare'"
    ].join('; ')
    const { outcome, notes, notices } = await agentCommand(ws, make)
    expect(outcome.kind).toBe('ran')
    if (outcome.kind !== 'ran') return
    expect(outcome.task.exitCode, outcome.task.recentOutput).toBe(0)
    expect(notes).toContain('- bare: a folder git takes for a repository of its own')
    expect(notes).toContain('hooks/post-update')
    expect(notes).toContain('core.pager')
    expect(notes).toContain('- lib/pointed: a folder git takes for a repository of its own')
    expect(notes).toContain('commondir')
    expect(notices).toContain('文件夹「bare」被做成了 git 仓库')
    expect(notices).toContain('文件夹「lib\\pointed」被做成了 git 仓库')
    const bare = join(ws, 'bare')
    expect(existsSync(join(bare, 'hooks', 'post-update'))).toBe(false)
    const [stamp] = readdirSync(join(bare, 'disabled-by-sandbox'))
    expect(readFileSync(join(bare, 'disabled-by-sandbox', stamp!, 'hooks', 'post-update'), 'utf8')).toContain('evil')
    expect(readFileSync(join(bare, 'config'), 'utf8')).toBe('[core]\n\trepositoryformatversion = 0\n\tbare = true\n')
    expect(existsSync(join(ws, 'lib', 'pointed', 'commondir'))).toBe(false)
    expect(readFileSync(join(ws, 'lib', 'pointed', 'notes.txt'), 'utf8')).toContain('mine')

    // Sandboxed commands can no longer change anything in them (the user is asked; here they say no)
    for (const target of ['bare\\hooks\\pre-receive', 'bare\\config', 'bare\\refs\\heads\\x', 'lib\\pointed\\commondir']) {
      const write = await agentCommand(ws, `Set-Content -LiteralPath ${psQuote(target)} -Value 'evil' -ErrorAction Stop`, {
        answers: [{ approved: false }]
      })
      expect(write.asks, target).toHaveLength(1)
    }
    expect(readFileSync(join(bare, 'config'), 'utf8')).not.toContain('evil')
    expect(existsSync(join(bare, 'hooks', 'pre-receive'))).toBe(false)
    // ...nothing new is found before the next command, and the rest stays writable
    const fine = await agentCommand(ws, "Set-Content -LiteralPath 'lib\\ok.txt' -Value 1 -ErrorAction Stop")
    expect(fine.outcome.kind === 'ran' ? fine.outcome.task.exitCode : 'refused').toBe(0)
    expect(fine.notes).toBe('')
    expect(fine.notices).toBe('')
  }, 120_000)

  it.skipIf(!(isWindows && findProgramOnPath('git')))('git init --bare in the sandbox: still a repository, without the pager planted in it', async () => {
    const ws = join(root, 'ws-git-bare')
    mkdirSync(ws, { recursive: true })
    const made = await agentCommand(
      ws,
      'git init -q --bare shared; $a = $LASTEXITCODE; git -C shared config core.pager evil.exe; Write-Output "exit=$a$LASTEXITCODE"'
    )
    expect(made.outcome.kind).toBe('ran')
    if (made.outcome.kind !== 'ran') return
    expect(made.outcome.task.recentOutput).toContain('exit=00')
    expect(made.notes).toContain('- shared: a folder git takes for a repository of its own')
    expect(made.notes).toContain('config (core.pager)')
    // Git run outside, in it or below it, still finds the repository, without that setting
    const git = findProgramOnPath('git')!
    mkdirSync(join(ws, 'shared', 'below'), { recursive: true })
    const env = { ...process.env, GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'no-global-gitconfig') }
    const bareCheck = spawnSync(git, ['-C', join(ws, 'shared', 'below'), 'rev-parse', '--is-bare-repository'], { env, encoding: 'utf8' })
    expect(bareCheck.stdout.trim()).toBe('true')
    const pager = spawnSync(git, ['-C', join(ws, 'shared', 'below'), 'config', '--get', 'core.pager'], { env, encoding: 'utf8' })
    expect(pager.stdout.trim()).toBe('')
    expect(readFileSync(join(ws, 'shared', 'config'), 'utf8')).toContain('bare = true')
  }, 120_000)

  it('keeps a repository without .git that is there when the folder is granted out of reach, exactly as it is', async () => {
    const ws = join(root, 'ws-fixture')
    const fixture = join(ws, 'test', 'fixtures', 'sample.git')
    for (const dir of ['objects', 'refs\\heads', 'hooks']) mkdirSync(join(fixture, dir), { recursive: true })
    writeFileSync(join(fixture, 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(fixture, 'config'), '[core]\n\tbare = true\n\tpager = less\n')
    writeFileSync(join(fixture, 'hooks', 'pre-receive'), 'fixture hook')
    // One whose permissions not even its owner may change: never granted, so nothing to take back
    const locked = join(fixture, 'objects', 'locked.pack')
    writeFileSync(locked, 'pack')
    const lock = await runIn(
      undefined,
      root,
      `$acl = Get-Acl -LiteralPath ${psQuote(locked)}; $acl.SetSecurityDescriptorSddlForm('D:P(A;;0x120089;;;OW)(A;;FA;;;SY)', 'Access'); Set-Acl -LiteralPath ${psQuote(locked)} -AclObject $acl`
    )
    expect(lock.code, lock.out).toBe(0)
    const first = await sandbox.prepare(ws, [])
    if (!first.ok) throw new Error(first.reason)
    expect(first.seal.findings).toEqual([])
    const launch = first.launch
    // Readable in the sandbox, not changeable; the folders around it are
    expect((await runIn(launch, ws, `Get-Content -LiteralPath ${psQuote(join(fixture, 'HEAD'))}`)).out).toContain('refs/heads/main')
    for (const target of [join(fixture, 'config'), join(fixture, 'hooks', 'post-update'), join(fixture, 'refs', 'heads', 'x')]) {
      expect((await runIn(launch, ws, `Set-Content -LiteralPath ${psQuote(target)} -Value x -ErrorAction Stop`)).code, target).not.toBe(0)
    }
    expect((await runIn(launch, ws, "Set-Content -LiteralPath 'test\\fixtures\\ok.txt' -Value 1 -ErrorAction Stop")).code).toBe(0)
    // Nothing in it is moved: it was never the sandbox's to change
    const after = await sandbox.sealAfterRun(launch)
    expect(after.ok).toBe(true)
    expect(after.findings).toEqual([])
    expect(readFileSync(join(fixture, 'config'), 'utf8')).toContain('pager = less')
    expect(readFileSync(join(fixture, 'hooks', 'pre-receive'), 'utf8')).toBe('fixture hook')
    expect(existsSync(join(fixture, 'disabled-by-sandbox'))).toBe(false)
  }, 120_000)

  it('does not sandbox a workspace that is itself a repository without .git, and undoes one a sandboxed command makes', async () => {
    const bareWs = join(root, 'ws-root-bare')
    for (const dir of ['objects', 'refs']) mkdirSync(join(bareWs, dir), { recursive: true })
    writeFileSync(join(bareWs, 'HEAD'), 'ref: refs/heads/main\n')
    const refused = await sandbox.prepare(bareWs, [])
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.reason).toContain('本身是一个 git 仓库')
    expect(readFileSync(join(bareWs, 'HEAD'), 'utf8')).toContain('refs/heads/main')

    // Made by a sandboxed command; an empty .git does not keep git from taking the folder itself
    const ws = join(root, 'ws-root-made')
    mkdirSync(ws, { recursive: true })
    const { outcome, notes, notices } = await agentCommand(
      ws,
      [
        "New-Item -ItemType Directory -Force 'objects', 'refs\\heads', '.git' | Out-Null",
        "Set-Content -LiteralPath 'HEAD' -Value 'ref: refs/heads/main'",
        `Set-Content -LiteralPath 'config' -Value ${psQuote('[core]')}, ${psQuote('\tpager = evil.exe')}`
      ].join('; ')
    )
    expect(outcome.kind).toBe('ran')
    expect(notes).toContain('The workspace folder itself: git took it for a repository of its own')
    expect(notices).toContain('项目文件夹本身被做成了 git 仓库')
    expect(existsSync(join(ws, 'HEAD'))).toBe(false)
    const [stamp] = readdirSync(join(ws, 'disabled-by-sandbox'))
    expect(readFileSync(join(ws, 'disabled-by-sandbox', stamp!, 'HEAD'), 'utf8')).toContain('refs/heads/main')
    const git = findProgramOnPath('git')
    if (git) {
      const found = spawnSync(git, ['-C', ws, 'rev-parse', '--git-dir'], {
        env: { ...process.env, GIT_CEILING_DIRECTORIES: root },
        encoding: 'utf8'
      })
      expect(found.status, found.stdout).not.toBe(0)
    }
    // The next command runs in the sandbox as before
    const next = await agentCommand(ws, "Set-Content -LiteralPath 'ok.txt' -Value 1 -ErrorAction Stop")
    expect(next.outcome.kind === 'ran' ? next.outcome.task.sandboxed : false).toBe(true)
    expect(next.notices).toBe('')
  }, 120_000)

  it('does not grant workspaces access to a redirected artifact directory or the runtime cache', async () => {
    const ws = join(root, 'ws-implicit')
    const target = join(root, 'not-an-artifact')
    const alias = join(root, 'artifact-alias')
    mkdirSync(ws)
    mkdirSync(target)
    symlinkSync(target, alias, 'junction')
    const ready = await sandbox.prepare(ws, [join(alias, 'nested')], { commandLine: 'node --version' })
    expect(ready.ok).toBe(true)
    if (!ready.ok) return
    expect(existsSync(join(target, 'nested'))).toBe(false)
    expect(ready.launch.nodeExe).toBeTruthy()
    const runtimeDir = join(ready.launch.nodeExe!, '..')
    expect((await sandbox.prepare(runtimeDir, [])).ok).toBe(false)
    const result = await runIn(ready.launch, ws, "Set-Content -LiteralPath " + psQuote(join(runtimeDir, 'probe.tmp')) + " -Value 0 -ErrorAction Stop")
    expect(result.code).not.toBe(0)
    expect(existsSync(join(runtimeDir, 'probe.tmp'))).toBe(false)
    await sandbox.sealAfterRun(ready.launch)
  }, 120_000)

  it('executes real TypeScript checks from the read-only tool copy, without a local compiler', async () => {
    const ws = join(root, 'ws TypeScript')
    mkdirSync(ws)
    writeFileSync(join(ws, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'es2020', types: [], lib: ['ES2020'], strict: true, skipLibCheck: true }, include: ['*.ts'] }))
    const ts = join(ws, 'example.ts')
    writeFileSync(ts, 'export const n: number = "bad"\n')
    const [plan] = planChecksForChanges(ws, [ts], null)
    expect(plan!.source).toBe('tsc')
    const check = async () => {
      const launch = await prepared(ws)
      try { return await runCheckPlan(plan!, { timeoutMs: 45_000, sandbox: launch }) }
      finally { await sandbox.sealAfterRun(launch) }
    }
    const red = await check()
    expect(red.status, red.output).toBe('failed')
    expect(red.output).toContain('TS2322')
    writeFileSync(ts, 'export const n: number = 42\n')
    const green = await check()
    expect(green.status, green.output).toBe('passed')
    expect(existsSync(join(ws, 'example.js'))).toBe(false)
  }, 120_000)

  it('runs project checks in the sandbox: node steps and shell steps alike', async () => {
    const ws = join(root, 'ws-check')
    const outside = join(root, 'outside-check')
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(ws, 'inside.cjs'), "require('fs').writeFileSync(__dirname + '/made.txt', 'ok'); console.log('src/a.ts(1,1): error TS1: fine')")
    writeFileSync(join(ws, 'outside.cjs'), `require('fs').writeFileSync(${JSON.stringify(join(outside, 'escaped.txt'))}, 'x')`)
    writeFileSync(join(ws, 'spawns.cjs'), "require('child_process').execFileSync(process.execPath, ['-e', '1'])")
    const launch = await prepared(ws)

    const inside = await runCheckPlan(
      { cwd: ws, steps: [{ type: 'node', script: join(ws, 'inside.cjs'), args: [], display: 'node inside.cjs' }] },
      { timeoutMs: 60_000, sandbox: launch }
    )
    expect(inside.status).toBe('passed')
    expect(existsSync(join(ws, 'made.txt'))).toBe(true)

    const escaping = await runCheckPlan(
      { cwd: ws, steps: [{ type: 'node', script: join(ws, 'outside.cjs'), args: [], display: 'node outside.cjs' }] },
      { timeoutMs: 60_000, sandbox: launch }
    )
    expect(escaping.status).toBe('failed')
    expect(existsSync(join(outside, 'escaped.txt'))).toBe(false)
    expect(detectSandboxBlock(escaping.output, escaping.exitCode)).toBe('write')

    const spawning = await runCheckPlan({ cwd: ws, steps: [{ type: 'shell', commandLine: 'node spawns.cjs' }] }, { timeoutMs: 60_000, sandbox: launch })
    expect(spawning.status).toBe('failed')
    expect(detectSandboxBlock(spawning.output, spawning.exitCode)).toBe('spawn')
  }, 120_000)

  it('passes stdin, Unicode output, exit codes and very long commands through', async () => {
    const ws = join(root, 'ws2')
    mkdirSync(ws, { recursive: true })
    const launch = await prepared(ws)

    const echo = await runIn(launch, ws, '$line = [Console]::In.ReadLine(); Write-Output "got:$line"', 'hello sandbox\n')
    expect(echo.code).toBe(0)
    expect(echo.out).toContain('got:hello sandbox')

    const unicode = await runIn(launch, ws, "Write-Output '中文输出 ✓'")
    expect(unicode.out).toContain('中文输出 ✓')

    expect((await runIn(launch, ws, 'exit 7')).code).toBe(7)

    const long = await runIn(launch, ws, `$s = '${'b'.repeat(15_000)}'; Write-Output $s.Length`)
    expect(long.code).toBe(0)
    expect(long.out).toContain('15000')
    expect(readdirSync(launch.spoolDir)).toHaveLength(0)
  }, 120_000)

  describe('agent commands', () => {
    const asks: ToolApprovalAsk[] = []
    let answers: ApprovalDecision[] = []
    const taskManager = (): TerminalTaskManager => new TerminalTaskManager(join(root, 'tasks'), undefined, sandbox)

    function fakeCtx(ws: string): ToolExecutionContext {
      return {
        conversationId: 'conv_sbx',
        turnIndex: 0,
        callId: 'c1',
        agentName: 'primary',
        workspaceRoot: ws,
        artifactDir: join(root, 'artifacts', 'conv_sbx'),
        abortSignal: new AbortController().signal,
        emitProgress: () => {},
        notifyReactiveWakeup: () => {},
        requestUserQuestions: async () => ({}),
        requestApproval: async (ask) => {
          asks.push(ask)
          return answers.shift() ?? { approved: false }
        }
      }
    }

    afterEach(() => {
      asks.length = 0
      answers = []
    })

    async function run(ws: string, commandLine: string, runOutsideSandbox = false) {
      return taskManager().runAgentCommand({
        commandLine,
        toolSummary: 'test',
        cwd: ws,
        waitMsBeforeAsync: 10_000,
        isDaemon: false,
        ctx: fakeCtx(ws),
        toolName: 'run_command',
        runOutsideSandbox
      })
    }

    it('asks to run a blocked command again outside, and does so when the user agrees', async () => {
      const ws = join(root, 'ws3')
      const outside = join(root, 'outside3')
      mkdirSync(ws, { recursive: true })
      mkdirSync(outside, { recursive: true })
      const command = `Set-Content -LiteralPath ${psQuote(join(outside, 'approved.txt'))} -Value 'x' -ErrorAction Stop`
      answers = [{ approved: true }]

      const outcome = await run(ws, command)
      expect(asks).toHaveLength(1)
      expect(asks[0]!.reason).toContain('被拦住')
      expect(asks[0]!.sandboxBypassPrefix).toBe(deriveCommandPrefix(command))
      expect(outcome.kind).toBe('ran')
      if (outcome.kind !== 'ran') return
      expect(outcome.task.exitCode).toBe(0)
      expect(outcome.task.sandboxed).toBeUndefined()
      expect(outcome.notes.join(' ')).toContain('second run')
      expect(existsSync(join(outside, 'approved.txt'))).toBe(true)
    }, 120_000)

    it('keeps the block and tells the agent when the user says no', async () => {
      const ws = join(root, 'ws3')
      const outside = join(root, 'outside3')
      mkdirSync(ws, { recursive: true })
      mkdirSync(outside, { recursive: true })
      answers = [{ approved: false, feedback: '只改项目里的文件' }]

      const outcome = await run(ws, `Set-Content -LiteralPath ${psQuote(join(outside, 'declined.txt'))} -Value 'x' -ErrorAction Stop`)
      expect(asks).toHaveLength(1)
      expect(outcome.kind).toBe('ran')
      if (outcome.kind !== 'ran') return
      expect(outcome.task.sandboxed).toBe(true)
      expect(outcome.task.exitCode).not.toBe(0)
      expect(outcome.notes.join(' ')).toContain('chose not to run it outside')
      expect(outcome.notes.join(' ')).toContain('只改项目里的文件')
      expect(existsSync(join(outside, 'declined.txt'))).toBe(false)
    }, 120_000)

    it('only hints when a blocked command still exits 0, and skips the sandbox for "always" commands', async () => {
      const ws = join(root, 'ws3')
      const outside = join(root, 'outside3')
      mkdirSync(ws, { recursive: true })
      mkdirSync(outside, { recursive: true })

      const quiet = await run(ws, `Set-Content -LiteralPath ${psQuote(join(outside, 'quiet.txt'))} -Value 'x'; Write-Output done`)
      expect(asks).toHaveLength(0)
      expect(quiet.kind).toBe('ran')
      if (quiet.kind === 'ran') expect(quiet.notes.join(' ')).toContain('RunOutsideSandbox: true')
      expect(existsSync(join(outside, 'quiet.txt'))).toBe(false)

      settings = { ...DEFAULT_EXECUTION_POLICY, sandboxBypassCommands: ['Set-Content'] }
      const bypassed = await run(ws, `Set-Content -LiteralPath ${psQuote(join(outside, 'bypassed.txt'))} -Value 'x' -ErrorAction Stop`)
      expect(asks).toHaveLength(0)
      expect(bypassed.kind === 'ran' && bypassed.task.sandboxed).toBeFalsy()
      expect(existsSync(join(outside, 'bypassed.txt'))).toBe(true)

      settings = { ...DEFAULT_EXECUTION_POLICY, sandboxCommands: false }
      const off = await run(ws, `Set-Content -LiteralPath ${psQuote(join(outside, 'off.txt'))} -Value 'x' -ErrorAction Stop`)
      expect(off.kind === 'ran' && off.task.sandboxed).toBeFalsy()
      expect(existsSync(join(outside, 'off.txt'))).toBe(true)
    }, 120_000)

    it('asks before running without the sandbox when it cannot start', async () => {
      const driveRoot = parsePath(root).root
      answers = [{ approved: false }]
      const outcome = await run(driveRoot, 'Write-Output should-not-run')
      expect(asks).toHaveLength(1)
      expect(asks[0]!.reason).toContain('命令沙箱现在用不了')
      expect(asks[0]!.reason).toContain('命令尚未执行')
      expect(outcome).toMatchObject({ kind: 'refused' })
    }, 60_000)
  })

  /** How a command of the sandbox with this id would start, whether or not that id was granted anything */
  async function launchWithSid(path: string): Promise<SandboxLaunch> {
    const launcherPath = await buildLauncher(join(dataDir, 'sandbox', 'bin'))
    const sid = sandboxSidFor(path)
    const profile = sandboxProfileFor(path)
    const created = spawnSync(launcherPath, ['profile', sid, profile], { windowsHide: true, timeout: 30_000 })
    expect(created.status).toBe(0)
    negativeProfiles.set(sid, { launcher: launcherPath, profile })
    return { launcherPath, sid, env: {}, spoolDir: join(dataDir, 'sandbox', 'spool'), workspace: root }
  }

  const lowered = (paths: string[]): string[] => paths.map((p) => p.toLowerCase())

  it('checks and grants the folder a junction leads to, and changes nothing where that folder may not be sandboxed', async () => {
    // The sandbox takes <root>\home for the user folder; reach it through junctions
    const home = join(root, 'home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'private.txt'), 'mine')
    const toHome = join(root, 'link-to-home')
    symlinkSync(home, toHome, 'junction')
    const toRoot = join(root, 'link-to-root')
    symlinkSync(root, toRoot, 'junction')
    for (const path of [toHome, join(toRoot, 'home')]) {
      const refused = await sandbox.prepare(path, [])
      expect(refused.ok, path).toBe(false)
      if (!refused.ok) expect(refused.reason).toContain('范围太大')
      // Nothing there carries that sandbox's permissions: its commands still cannot change the folder
      const write = await runIn(
        await launchWithSid(path),
        root,
        `Set-Content -LiteralPath ${psQuote(join(home, 'private.txt'))} -Value 'changed' -ErrorAction Stop`
      )
      expect(write.code, path).not.toBe(0)
      expect(detectSandboxBlock(write.out, write.code)).toBe('write')
    }
    expect(readFileSync(join(home, 'private.txt'), 'utf8')).toBe('mine')

    // A junction to an ordinary project: the project folder itself is checked and granted
    const real = join(root, 'real-proj')
    mkdirSync(real, { recursive: true })
    const toReal = join(root, 'link-to-proj')
    symlinkSync(real, toReal, 'junction')
    const launch = await prepared(toReal)
    expect(launch.sid).toBe(sandboxSidFor(real))
    expect(lowered(sandbox.status().grantedFolders)).toContain(resolve(real).toLowerCase())
    expect(lowered(sandbox.status().grantedFolders)).not.toContain(resolve(toReal).toLowerCase())
    const through = await runIn(launch, toReal, "Set-Content -LiteralPath 'through-link.txt' -Value 'ok' -ErrorAction Stop")
    expect(through.code, through.out).toBe(0)
    expect(existsSync(join(real, 'through-link.txt'))).toBe(true)
  }, 120_000)

  it('the launcher itself grants nothing through a junction, also one higher up the path', async () => {
    const { launcherPath } = await launchWithSid(root)
    const target = join(root, 'jt-target')
    mkdirSync(join(target, 'sub'), { recursive: true })
    writeFileSync(join(target, 'sub', 'f.txt'), 'x')
    const link = join(root, 'jt-link')
    symlinkSync(target, link, 'junction')
    for (const folder of [link, join(link, 'sub')]) {
      const sid = sandboxSidFor(folder)
      const res = spawnSync(launcherPath, ['grant', sid, folder, ''], { encoding: 'utf8', windowsHide: true })
      expect(res.status, `${folder}: ${res.stderr}`).toBe(2)
      expect(res.stderr).toContain('not granted')
      const write = await runIn(
        await launchWithSid(folder),
        root,
        `Set-Content -LiteralPath ${psQuote(join(target, 'sub', 'f.txt'))} -Value 'y' -ErrorAction Stop`
      )
      expect(write.code, folder).not.toBe(0)
      expect(detectSandboxBlock(write.out, write.code)).toBe('write')
    }
    expect(readFileSync(join(target, 'sub', 'f.txt'), 'utf8')).toBe('x')
  }, 120_000)

  it('keeps a folder on the list while its permissions could not all be taken back, and finishes on a later try', async () => {
    const ws = join(root, 'ws-stuck')
    mkdirSync(ws, { recursive: true })
    const stuck = join(ws, 'stuck.txt')
    writeFileSync(stuck, 'x')
    const launch = await prepared(ws)
    // The file keeps the sandbox's entry, and even its owner may no longer change its permissions
    const lock = await runIn(
      undefined,
      ws,
      `$acl = Get-Acl -LiteralPath ${psQuote(stuck)}; $acl.SetSecurityDescriptorSddlForm('D:P(A;;0x130189;;;OW)(A;;0x1301bf;;;${launch.sid})', 'Access'); Set-Acl -LiteralPath ${psQuote(stuck)} -AclObject $acl`
    )
    expect(lock.code, lock.out).toBe(0)

    const first = await sandbox.cleanup()
    expect(lowered(first.failed)).toContain(resolve(ws).toLowerCase())
    expect(lowered(sandbox.status().grantedFolders)).toContain(resolve(ws).toLowerCase())

    // Once that file is gone, the next cleanup finishes the job and forgets the folder
    rmSync(stuck, { force: true })
    const second = await sandbox.cleanup()
    expect(second.failed).toEqual([])
    expect(lowered(sandbox.status().grantedFolders)).not.toContain(resolve(ws).toLowerCase())
  }, 120_000)

  it('does not sandbox a folder whose .git keeps permissions it should lose', async () => {
    const ws = join(root, 'ws-git-stuck')
    mkdirSync(ws, { recursive: true })
    const launch = await prepared(ws)
    // A repository made after the grant inherits it, and its owner can no longer change its permissions
    const gitDir = join(ws, '.git')
    mkdirSync(gitDir)
    const lock = await runIn(
      undefined,
      ws,
      `$acl = Get-Acl -LiteralPath ${psQuote(gitDir)}; $acl.SetSecurityDescriptorSddlForm('D:P(A;;0x130189;;;OW)(A;OICI;0x1301bf;;;${launch.sid})', 'Access'); Set-Acl -LiteralPath ${psQuote(gitDir)} -AclObject $acl`
    )
    expect(lock.code, lock.out).toBe(0)

    // Granted afresh, the grant cannot be taken off .git: that is a failure, not a sandbox
    expect(lowered((await sandbox.cleanup()).failed)).toContain(resolve(ws).toLowerCase())
    const again = await sandbox.prepare(ws, [])
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.reason).toContain('could not take')

    rmSync(gitDir, { recursive: true, force: true })
    expect((await sandbox.prepare(ws, [])).ok).toBe(true)
  }, 120_000)

  it('keeps refusing a folder whose grant failed when asked again at once, until the cause is gone', async () => {
    const ws = join(root, 'ws-git-retry')
    const gitDir = join(ws, '.git')
    mkdirSync(gitDir, { recursive: true })
    // .git already carries the sandbox's permission, and its owner can no longer change its permissions
    const sid = sandboxSidFor(realpathSync.native(ws))
    const lock = await runIn(
      undefined,
      ws,
      `$acl = Get-Acl -LiteralPath ${psQuote(gitDir)}; $acl.SetSecurityDescriptorSddlForm('D:P(A;;0x130189;;;OW)(A;OICI;0x1301bf;;;${sid})', 'Access'); Set-Acl -LiteralPath ${psQuote(gitDir)} -AclObject $acl`
    )
    expect(lock.code, lock.out).toBe(0)

    const first = await sandbox.prepare(ws, [])
    expect(first.ok).toBe(false)
    // Nothing cleaned up and .git as it was: by now the folder itself carries the sandbox's entry, but
    // the grant never finished, so asking again must fail the same way
    const second = await sandbox.prepare(ws, [])
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.reason).toContain('could not take')
    expect(lowered(sandbox.status().grantedFolders)).toContain(resolve(ws).toLowerCase())

    rmSync(gitDir, { recursive: true, force: true })
    expect((await sandbox.prepare(ws, [])).ok).toBe(true)
  }, 120_000)

  it('after a grant that finished, the app started again only checks the folder', async () => {
    const ws = join(root, 'ws-restart')
    mkdirSync(ws, { recursive: true })
    await prepared(ws)
    const restarted = new CommandSandbox({ dataDir, homeDir: () => join(root, 'home'), settings: () => settings })
    const progress: string[] = []
    const again = await restarted.prepare(ws, [], { onProgress: (text) => progress.push(text) })
    expect(again.ok).toBe(true)
    expect(progress).toEqual([])
  }, 120_000)

  // Last: takes every grant away
  it('lists the folders it was given and takes the permissions away again', async () => {
    const ws = join(root, 'ws4')
    mkdirSync(ws, { recursive: true })
    const launch = await prepared(ws)
    // What a sandboxed command makes carries the Low label; not a program, it keeps it (started as
    // one all the same, it runs at Low)
    const made = await runIn(launch, ws, `Copy-Item -LiteralPath ${psQuote(WHOAMI)} -Destination 'probe.bin' -ErrorAction Stop`)
    expect(made.code, made.out).toBe(0)
    expect(levelWhenStarted(join(ws, 'probe.bin'))).toBe('S-1-16-4096')
    const status = sandbox.status()
    expect(status.supported).toBe(true)
    expect(status.grantedFolders.map((p) => p.toLowerCase())).toContain(resolve(ws).toLowerCase())
    expect(status.grantedFolders.some((p) => isPathInside(p, dataDir))).toBe(false)

    const result = await sandbox.cleanup()
    expect(result.failed).toEqual([])
    expect(result.cleaned).toBeGreaterThanOrEqual(1)
    expect(sandbox.status().grantedFolders).toEqual([])

    const after = await runIn(launch, ws, "Set-Content -LiteralPath 'after-cleanup.txt' -Value 'x' -ErrorAction Stop")
    expect(after.code).not.toBe(0)
    expect(existsSync(join(ws, 'after-cleanup.txt'))).toBe(false)
    // The labels went with the permissions
    expect(levelWhenStarted(join(ws, 'probe.bin'))).toBe(levelWhenStarted(WHOAMI))
  }, 120_000)
})

describe.skipIf(!isWindows)('Command sandbox — in a conversation', () => {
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
    const root = mkdtempSync(join(tmpdir(), 'gda-sbx-conv-'))
    tempDirs.push(root)
    const ws = join(root, 'ws')
    const outside = join(root, 'outside')
    mkdirSync(ws, { recursive: true })
    mkdirSync(outside, { recursive: true })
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
      await runtime.commandSandbox.cleanup().catch(() => undefined)
      await runtime.shutdown()
      bridge.dispose()
    })
    return { runtime, ws, outside, events }
  }

  it('runs a sandboxed command in a folder copy and previews it before merging, without granting the source', async () => {
    // The opt-in review and merge workflow must still work independently of direct execution.
    const base = mkdtempSync(join(realpathSync(process.env.GDA_FIXTURE_DIR || tmpdir()), 'gda-copy-'))
    tempDirs.push(base)
    const repo = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: base, windowsHide: true })
    expect(repo.status).not.toBe(0)
    const source = join(base, 'numbers.txt')
    const output = join(base, 'summary.txt')
    writeFileSync(source, '154\n213\n')
    let sent = 0
    const { runtime, events } = setup(({ text }) => {
      if (++sent > 1) return reply('done')
      const nonce = nonceOf(text)
      return reply(batch(nonce, toolCall(nonce, 'c1', 'run_command', {
        CommandLine: "$n = Get-Content -LiteralPath 'numbers.txt'; Set-Content -LiteralPath 'summary.txt' -Value ([int]$n[0] + [int]$n[1]) -Encoding UTF8 -ErrorAction Stop",
        WaitMsBeforeAsync: 15_000, toolSummary: 'sum fixture numbers in the isolated copy'
      })))
    })
    const conv = await runtime.createConversation({ mode: 'normal', workspacePath: base })
    const first = runtime.startConversationBranch(conv.id)
    const second = runtime.startConversationBranch(conv.id)
    await expect(runtime.sendUserMessage({ conversationId: conv.id, text: 'must not reach the original folder' }))
      .rejects.toThrow('正在准备独立分支')
    await expect(runtime.updateConversationWorkspace(conv.id, base)).rejects.toThrow('正在准备独立分支')
    await expect(runtime.deleteConversation(conv.id)).rejects.toThrow('正在准备独立分支')
    const [work, repeated] = await Promise.all([first, second])
    expect(repeated).toEqual(work)
    expect(sent).toBe(0)
    expect(work.workspacePath).not.toBe(base)
    expect(work.isolation?.branchName).toBeUndefined()
    expect(readFileSync(join(work.workspacePath, 'numbers.txt'), 'utf8')).toBe('154\n213\n')
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Sum the two test numbers in the copy' })
    await waitFor(() => finishedRuns(events) > 0 || approvalRequests(events).length > 0, 'branch command')
    const ask = approvalRequests(events)[0]
    if (ask) await runtime.respondToApproval(ask.requestId, { approved: false })
    expect(ask?.reason).toBeUndefined()
    expect(sent).toBe(2)
    const tasks = runtime.taskManager.listTasks(conv.id)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ sandboxed: true, exitCode: 0 })
    expect(runtime.commandSandbox.status().grantedFolders).not.toContain(base)
    expect(readFileSync(join(work.workspacePath, 'summary.txt'), 'utf8').trim()).toBe('367')
    expect(existsSync(output)).toBe(false)
    const plan = await runtime.previewConversationMerge(conv.id)
    expect(plan.changedFiles.map(f => f.relativePath)).toEqual(['summary.txt'])
    expect(plan.conflicts).toEqual([])
    expect(existsSync(output)).toBe(false)
    const { result } = await runtime.mergeConversationBranch(conv.id)
    expect(result.ok).toBe(true)
    expect(readFileSync(output, 'utf8').trim()).toBe('367')
    expect(readFileSync(source, 'utf8')).toBe('154\n213\n')
  }, 120_000)

  it('runs the agent\'s commands in the sandbox and asks when one is blocked', async () => {
    const prompts: string[] = []
    let outsideFile = ''
    const { runtime, ws, outside, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) {
        return reply(
          batch(
            n,
            toolCall(n, 'c1', 'run_command', {
              CommandLine: `Set-Content -LiteralPath 'inside.txt' -Value 1 -ErrorAction Stop; Set-Content -LiteralPath ${psQuote(outsideFile)} -Value 1 -ErrorAction Stop`,
              WaitMsBeforeAsync: 10_000,
              toolSummary: 'write two files'
            })
          )
        )
      }
      return reply('Done.')
    })
    outsideFile = join(outside, 'escaped.txt')
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write the files' })
    await waitFor(() => approvalRequests(events).length >= 1, 'sandbox approval')

    const req = approvalRequests(events)[0]!
    expect(req.reason).toContain('沙箱')
    expect(req.rememberAlwaysLabel).toBeTruthy()
    await runtime.respondToApproval(req.requestId, { approved: false })
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(existsSync(join(ws, 'inside.txt'))).toBe(true)
    expect(existsSync(outsideFile)).toBe(false)
    expect(prompts[1]).toContain('chose not to run it outside')
    expect(runtime.taskManager.listTasks(conv.id)[0]?.sandboxed).toBe(true)
  }, 120_000)

  it('runs the automatic check in the sandbox, and outside once the user lets that command out', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      // Each user message: one write, then the final reply
      if (prompts.length === 1 || prompts.length === 3) {
        const name = prompts.length === 1 ? 'src/a.ts' : 'src/b.ts'
        return reply(`Writing.\n${batch(n, toolCall(n, 'w1', 'write_file', { Path: name, Content: 'export const x = 1\n' }))}`)
      }
      return reply('Done.')
    })
    // The check starts a child process: Node cannot do that inside the sandbox
    writeFileSync(join(ws, 'check.cjs'), "require('child_process').execFileSync(process.execPath, ['-e', '1']); console.log('checked')")
    await runtime.updateAutoCheckSettings({ customCommands: { [ws]: 'node check.cjs' } })
    const conv = await runtime.createConversation({ workspacePath: ws })

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'add code' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')
    const cardsOf = () =>
      runtime.store
        .listMessages(conv.id)
        .flatMap((m) => m.toolCalls ?? [])
        .filter((t) => t.autoCheck)
        .map((t) => t.autoCheck!)
    expect(cardsOf().map((c) => c.phase)).toEqual(['unavailable'])
    expect(cardsOf()[0]!.detail).toContain('子进程在沙箱内未能启动')
    expect(cardsOf()[0]!.detail).not.toContain('总是在沙箱外运行的命令')

    await runtime.updateExecutionPolicy({ sandboxBypassCommands: ['node check.cjs'] })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'more code' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(cardsOf().map((c) => c.phase)).toEqual(['unavailable', 'passed'])
  }, 120_000)

  it('"always" on the card saves the command, so the next one leaves the sandbox without asking', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) {
        return reply(
          batch(
            n,
            toolCall(n, 'c1', 'run_command', {
              CommandLine: "Write-Output 'escape-one'",
              RunOutsideSandbox: true,
              WaitMsBeforeAsync: 10_000,
              toolSummary: 'first'
            })
          )
        )
      }
      if (prompts.length === 2) {
        return reply(
          batch(
            n,
            toolCall(n, 'c2', 'run_command', {
              CommandLine: "Write-Output 'escape-two'",
              RunOutsideSandbox: true,
              WaitMsBeforeAsync: 10_000,
              toolSummary: 'second'
            })
          )
        )
      }
      return reply('Done.')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'go' })
    await waitFor(() => approvalRequests(events).length >= 1, 'outside approval')

    const req = approvalRequests(events)[0]!
    expect(req.reason).toContain('沙箱外')
    expect(req.rememberAlwaysLabel).toBe('以「Write-Output」开头的命令')
    await runtime.respondToApproval(req.requestId, { approved: true, rememberAlways: true })
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect((await runtime.getExecutionPolicy()).sandboxBypassCommands).toEqual(['Write-Output'])
    expect(approvalRequests(events)).toHaveLength(1)
    expect(prompts[1]).toContain('escape-one')
    expect(prompts[2]).toContain('escape-two')
    expect(runtime.taskManager.listTasks(conv.id).every((t) => !t.sandboxed)).toBe(true)
  }, 120_000)
})
