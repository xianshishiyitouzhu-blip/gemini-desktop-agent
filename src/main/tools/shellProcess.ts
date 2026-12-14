import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, relative, sep } from 'node:path'
import { encodeCommandLine, type SandboxLaunch } from '../sandbox/commandSandbox'

// Full paths: given a bare name, Node looks in the command's working folder first, so a project
// holding its own powershell.exe or taskkill.exe would run that instead
const SYSTEM32 = join(process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows', 'System32')
export const POWERSHELL = join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const TASKKILL = join(SYSTEM32, 'taskkill.exe')

/**
 * The full path of a program on PATH (Windows: .exe or .com, the kinds Node starts without a shell),
 * never the working folder's own copy; null when there is none. Elsewhere the name is returned as is
 * (spawn does not look in the working folder there).
 */
export function findProgramOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== 'win32') return name
  const pathValue = env.Path ?? env.PATH ?? ''
  const extensions = /\.(?:exe|com)$/i.test(name) ? [''] : ['.exe', '.com']
  for (const dir of pathValue.split(delimiter)) {
    const folder = dir.trim().replace(/^"(.*)"$/, '$1')
    // A relative PATH entry would point into the working folder again
    if (!folder || !isAbsolute(folder)) continue
    for (const ext of extensions) {
      const candidate = join(folder, `${name}${ext}`)
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      } catch {
        // unreadable PATH entry
      }
    }
  }
  return null
}

/**
 * The environment with the sandbox's variables (its temp and cache folders) in place of the same
 * ones, however they are spelled: Windows ignores case, and of two spellings a program finds the one
 * that sorts first, so the user's NPM_CONFIG_CACHE would win over the sandbox's npm_config_cache.
 */
export function withSandboxEnv(env: NodeJS.ProcessEnv, sandboxEnv: Record<string, string>): NodeJS.ProcessEnv {
  const replaced = new Set(Object.keys(sandboxEnv).map((key) => key.toUpperCase()))
  const kept: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) if (!replaced.has(key.toUpperCase())) kept[key] = value
  return { ...kept, ...sandboxEnv }
}

const WINDOWS_MODULES = [
  join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'Modules'),
  join(process.env.ProgramFiles ?? 'C:\\Program Files', 'WindowsPowerShell', 'Modules')
]

// An app launched from pwsh can inherit PowerShell 7's incompatible version
// of Microsoft.PowerShell.Security. Prefer 5.1's modules only in the new child.
// Keep extra absolute module directories for explicitly approved host commands.
export function windowsPowerShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const extra = Object.entries(env).find(([k]) => k.toLowerCase() === 'psmodulepath')?.[1]?.split(';') ?? []
  const paths = new Map<string, string>()
  for (const entry of [...WINDOWS_MODULES, ...extra]) {
    const path = entry.trim()
    if (!path || !isAbsolute(path) || /[\\/]PowerShell[\\/]7(?:[.-][^\\/]*)?[\\/]Modules[\\/]?$/i.test(path)) continue
    if (!paths.has(path.toLowerCase())) paths.set(path.toLowerCase(), path)
  }
  return withSandboxEnv(env, { PSModulePath: [...paths.values()].join(';') })
}

// A sandbox does not need the parent's API keys, shell profiles, debugger variables,
// npm tokens, NODE_OPTIONS, etc. Keep system basics and the app's explicit check flags.
export function commandEnvironment(env: NodeJS.ProcessEnv, launch: Pick<SandboxLaunch, 'env'>): NodeJS.ProcessEnv {
  const basic: NodeJS.ProcessEnv = {}
  for (const [key, val] of Object.entries(env)) {
    if (/^(?:systemroot|windir|comspec|os|systemdrive|programdata|programfiles(?:\(x86\))?|programw6432|commonprogramfiles(?:\(x86\))?|commonprogramw6432|userprofile|username|homedrive|homepath|appdata|localappdata|processor_(?:architecture|architecturew6432|level|revision)|number_of_processors|pathext|lang|lc_all|ci|force_color|no_color|pythonioencoding|pythonutf8|electron_run_as_node)$/i.test(key)) basic[key] = val
  }
  basic.PSModulePath = WINDOWS_MODULES.join(';')
  return withSandboxEnv(basic, launch.env)
}

/**
 * Windows PowerShell's filesystem provider tries to stat every ancestor on startup.
 * AppContainer can open this project, not the user's parent directories. Mount only
 * a PowerShell-session drive, never a user/system drive, and preserve subfolder CWD.
 */
export function sandboxWorkingDirectory(cwd: string, root: string): string {
  const real = (path: string): string => {
    try { return realpathSync.native(path) } catch { return path }
  }
  const base = real(root)
  const child = real(cwd)
  const sub = relative(base, child)
  const outside = isAbsolute(sub) || sub === '..' || sub.startsWith('..' + sep)
  const quote = (text: string): string => "'" + text.replace(/'/g, "''") + "'"
  const project = quote(outside ? child : base)
  const location = quote('GDA:\\' + (outside ? '' : sub))
  return 'try { $null = New-PSDrive -Name GDA -PSProvider FileSystem -Root ' + project +
    ' -Scope Global -ErrorAction Stop; Set-Location -LiteralPath ' + location +
    ' -ErrorAction Stop } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 125 }; '
}

// WinPS 5.1 normalizes a relative source for these three cmdlets all the way to
// the drive root and aborts on unreadable ancestors. Use the same filesystem
// provider with the exact resolved literal. No catch-and-retry: a mutating command
// may already have performed part of its work. Leave other providers, wildcards,
// relative parent paths and pipeline values requiring special handling untouched.
export function sandboxFileCommands(command: string): string {
  const specs = [
    ['Remove-Item', /\b(?:Remove-Item|rm|ri|del|erase|rd|rmdir)\b/i, '[switch]$Recurse'],
    ['Rename-Item', /\b(?:Rename-Item|rni|ren)\b/i, '[Parameter(Mandatory=$true,Position=1)][string]$NewName, [switch]$PassThru'],
    ['Move-Item', /\b(?:Move-Item|mi|mv|move)\b/i, '[Parameter(Position=1)][string]$Destination, [switch]$PassThru']
  ] as const
  return specs.filter(([, re]) => re.test(command)).map(([name,, options]) => [
    'function ' + name + ' {',
    "[CmdletBinding(DefaultParameterSetName='Path',SupportsShouldProcess=$true)]",
    'param(',
    "[Parameter(Mandatory=$true,Position=0,ParameterSetName='Path',ValueFromPipeline=$true,ValueFromPipelineByPropertyName=$true)][string[]]$Path,",
    "[Parameter(Mandatory=$true,ParameterSetName='LiteralPath',ValueFromPipelineByPropertyName=$true)][Alias('PSPath','LP')][string[]]$LiteralPath,",
    '[switch]$Force, [string]$Filter, [string[]]$Include, [string[]]$Exclude, [pscredential]$Credential, ' + options + ')',
    'process {',
    '  $a = @{} + $PSBoundParameters; $k = $PSCmdlet.ParameterSetName',
    "  if ($PWD.Drive.Name -eq 'GDA' -and $a[$k].Count -and !$Filter -and !$Include -and !$Exclude) {",
    '    $items = @(foreach ($v in $a[$k]) {',
    "      if ($v -and $v -notmatch '^[. /\\\\]+$|:|^[/\\\\]|(^|[/\\\\])\\.\\.(?:[/\\\\]|$)' -and ($k -eq 'LiteralPath' -or $v -notmatch '[?*\\[\\]\x60]')) {",
    '        $resolved = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($v)',
    "        if ($k -eq 'LiteralPath' -or $resolved -notmatch '[?*\\[\\]\x60]') { 'Microsoft.PowerShell.Core\\FileSystem::' + $resolved; continue }",
    '      }; $v',
    name === 'Rename-Item' ? '    }); $a[$k] = $items[0]' : '    }); $a[$k] = $items',
    '  }',
    '  Microsoft.PowerShell.Management\\' + name + ' @a',
    '} }; '
  ].join('\n').replaceAll('[string[]]$Path,', name === 'Rename-Item' ? '[string]$Path,' : '[string[]]$Path,')
    .replaceAll('[string[]]$LiteralPath,', name === 'Rename-Item' ? '[string]$LiteralPath,' : '[string[]]$LiteralPath,')).join('')
}

/** Starts a program through the sandbox's launcher (see spawnShellCommand). */
export function spawnSandboxedProgram(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  sandbox: SandboxLaunch
): ChildProcessWithoutNullStreams {
  return spawn(sandbox.launcherPath, ['run', sandbox.sid, encodeCommandLine([file, ...args], sandbox.spoolDir)], {
    cwd,
    windowsHide: true,
    env: commandEnvironment(env, sandbox)
  })
}

/** Kills a process and everything it started (taskkill /T on Windows, the process group elsewhere). */
export async function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || pid <= 0) return
  if (process.platform === 'win32') {
    await new Promise<void>((resolvePromise) => {
      const killer = spawn(TASKKILL, ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true
      })
      killer.on('error', () => resolvePromise())
      killer.on('close', () => resolvePromise())
    })
  } else {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // ignore
      }
    }
  }
}

/** Makes Windows PowerShell read and write UTF-8 (it uses the console's code page otherwise) */
export const POWERSHELL_UTF8_PREAMBLE =
  'try { [Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; '

/**
 * Starts a command line the way run_command does: Windows PowerShell 5.1 with UTF-8 console
 * encoding on Windows, /bin/sh elsewhere (in its own process group, so killProcessTree reaches it).
 * With `sandbox`, PowerShell starts through the sandbox's launcher (Windows only), which waits for
 * it and passes its exit code on; killing the launcher's tree stops the command too.
 */
export function spawnShellCommand(
  commandLine: string,
  cwd: string,
  extraEnv: Record<string, string> = {},
  sandbox?: SandboxLaunch
): ChildProcessWithoutNullStreams {
  if (process.platform === 'win32') {
    const init = sandbox ? sandboxWorkingDirectory(cwd, sandbox.workspace) + sandboxFileCommands(commandLine) : ''
    const args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `${POWERSHELL_UTF8_PREAMBLE}${init}${commandLine}`]
    const env = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      ...extraEnv
    }
    if (sandbox) return spawnSandboxedProgram(POWERSHELL, args, cwd, env, sandbox)
    return spawn(POWERSHELL, args, { cwd, windowsHide: true, env: windowsPowerShellEnv(env) })
  }
  return spawn('/bin/sh', ['-c', commandLine], {
    cwd,
    detached: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      LANG: 'en_US.UTF-8',
      ...extraEnv
    }
  })
}
