import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { cp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { isPathInside } from '../runtime/executionPolicy'

type Stage = (emptyDirectory: string) => Promise<void>
type Runtime = { dir: string; nodeFlags?: string }
type Part = { source: string; dest: string }

const OMIT = /^(?:\.npmrc|\.pnpmfile\.cjs|\.pypirc|\.env(?:\..*)?|site-packages|__pycache__|test|tests|idlelib|ensurepip|\.git|\.ssh|\.venv)$/i
const pending = new Map<string, Promise<Runtime>>()

// libuv on Windows tries non-LOCAL pipes for captured child stdio. In an AppContainer
// some releases spin rather than returning EPERM. Fail quickly; never run the child on
// the host. Inherited or file-backed stdio (including npm scripts) continues to work.
const PIPE_GUARD = [
  "'use strict'",
  "const cp = require('node:child_process')",
  // JS realpath visits ancestors (even the drive root). The native implementation
  // resolves the final handle, subject to the same OS access checks, like fs.promises.
  "const fs = require('node:fs')",
  "for (const op of ['realpathSync', 'realpath']) {",
  "  const native = fs[op].native",
  "  if (native) fs[op] = Object.assign((...args) => native(...args), { native })",
  "}",
  "const blocked = () => Object.assign(new Error('GDA_PIPE_UNAVAILABLE: Windows AppContainer cannot open a captured subprocess pipe. Use inherited stdio or run the check directly.'), { code: 'GDA_PIPE_UNAVAILABLE' })",
  "function check(opts) {",
  "  const s = opts && opts.stdio",
  "  if (s === 'inherit' || s === 'ignore') return",
  "  if (Array.isArray(s) && s.length >= 3 && !Array.from(s).some((v,i) => (v == null && i < 3) || ['pipe','overlapped','ipc'].includes(v))) return",
  "  throw blocked()",
  "}",
  "for (const name of ['spawnSync','execFileSync','execSync']) {",
  "  const original = cp[name]",
  "  cp[name] = function (...args) {",
  "    const opts = args[Array.isArray(args[1]) ? 2 : 1]",
  "    check(opts)",
  "    return Reflect.apply(original, this, args)",
  "  }",
  "}",
  "const spawn = cp.ChildProcess.prototype.spawn",
  "cp.ChildProcess.prototype.spawn = function(opts) { check(opts); return Reflect.apply(spawn, this, arguments) }",
  "require('node:module').syncBuiltinESMExports()",
  // Node 22.8–23.5: only a plain test invocation needs a CLI flag. This preload
  // runs before tests, including under npm. Keep the child's AppContainer and
  // inherited stdio. Do not replay user options or interpret filenames as flags.
  "if (process.env.GDA_SANDBOX === '1' && process.env.GDA_TEST_ISOLATION_CLI === '1' &&",
  "    process.execArgv.length === 1 && process.execArgv[0] === '--test') {",
  "  const args = ['--experimental-test-isolation=none', '--test', '--', ...process.argv.slice(1)]",
  "  const child = cp.spawnSync(process.execPath, args, { stdio: 'inherit', windowsHide: true })",
  "  if (child.error) throw child.error",
  "  process.exit(child.status ?? 1)",
  "}",
  ''
].join('\n')

function realDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() && resolve(realpathSync.native(path)).toLowerCase() === resolve(path).toLowerCase()
  } catch {
    return false
  }
}

function normalFile(path: string): boolean {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * A stock install of Node or Python may be runnable from the host but not readable by
 * a package SID. Never change the installed programs' permissions. Stage only the runtime
 * and bundled tools (no user configuration or arbitrary PATH directories), once per version.
 */
async function stageRuntime(root: string, kind: string, parts: Part[], stage: Stage): Promise<Runtime> {
  const hash = createHash('sha256').update('gda-appcontainer-v2').update(PIPE_GUARD)
  for (const item of parts) {
    const st = statSync(item.source)
    hash.update(JSON.stringify([item.source, item.dest, st.size, st.mtimeMs]))
  }
  const version = hash.digest('hex').slice(0, 20)
  const dir = join(root, kind + '-' + version)
  const key = dir.toLowerCase()
  const old = pending.get(key)
  if (old) return old
  const stageOnce = async (): Promise<Runtime> => {
    await mkdir(root, { recursive: true })
    if (!realDirectory(root)) throw new Error('本地工具缓存不是独立目录')
    const ready = (): boolean => realDirectory(dir) && normalFile(join(dir, '.complete')) &&
      readFileSync(join(dir, '.complete'), 'utf8') === version && parts.every(p => existsSync(join(dir, p.dest)))
    if (!ready()) {
      const temp = join(root, '.stage-' + randomUUID())
      await mkdir(temp)
      try {
        await stage(temp)
        for (const p of parts) {
          const dest = join(temp, p.dest)
          if (!isPathInside(dest, temp)) throw new Error('工具缓存目标位置无效')
          await mkdir(dirname(dest), { recursive: true })
          await cp(p.source, dest, {
            recursive: true, dereference: false, force: false, errorOnExist: true,
            filter: (src) => {
              if (OMIT.test(basename(src))) return false
              const info = lstatSync(src)
              return info.isDirectory() || info.isFile()
            }
          })
        }
        if (kind === 'node') {
          await writeFile(join(temp, 'pipe-guard.cjs'), PIPE_GUARD)
          if (existsSync(join(temp, 'node_modules', 'typescript', 'lib', 'tsc.js'))) {
            await writeFile(join(temp, 'tsc.cmd'), '@"%~dp0node.exe" "%~dp0node_modules\\typescript\\lib\\tsc.js" %*\r\n')
          }
          if (existsSync(join(temp, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'))) {
            await writeFile(join(temp, 'pnpm.cmd'), '@"%~dp0node.exe" "%~dp0node_modules\\pnpm\\bin\\pnpm.cjs" %*\r\n')
          }
        }
        await writeFile(join(temp, '.complete'), version)
        try { await rename(temp, dir) } catch (err) { if (!ready()) throw err }
      } finally {
        if (isPathInside(temp, root) && realDirectory(temp)) await rm(temp, { recursive: true, force: true }).catch(() => undefined)
      }
    }
    if (!ready()) throw new Error('命令工具副本不完整')
    return { dir }
  }
  const entry = stageOnce()
  pending.set(key, entry)
  try { return await entry } finally { if (pending.get(key) === entry) pending.delete(key) }
}

/** The known compiler shipped with this app, never a path chosen by the model. */
export function bundledTypeScript(): string | null {
  try {
    const path = createRequire(typeof __filename === 'string' ? __filename : import.meta.url).resolve('typescript/lib/tsc.js')
    return realpathSync.native(path)
  } catch {
    return null
  }
}

async function nodeTools(root: string, stage: Stage): Promise<Runtime | undefined> {
  const install = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs')
  const exe = join(install, 'node.exe')
  if (!realDirectory(install) || !normalFile(exe)) return undefined
  const parts: Part[] = [{ source: exe, dest: 'node.exe' }]
  const npm = join(install, 'node_modules', 'npm')
  if (realDirectory(npm) && normalFile(join(npm, 'bin', 'npm-cli.js'))) {
    for (const name of ['npm.cmd', 'npx.cmd']) {
      if (normalFile(join(install, name))) parts.push({ source: join(install, name), dest: name })
    }
    parts.push({ source: npm, dest: join('node_modules', 'npm') })
  }
  // npm's global prefix is often a user-owned junction to a data drive. Resolve
  // that prefix once, but still reject redirects within the pnpm package.
  const prefix = process.env.APPDATA && join(process.env.APPDATA, 'npm')
  let pnpm: string | undefined
  if (prefix) {
    try { pnpm = join(realpathSync.native(prefix), 'node_modules', 'pnpm') } catch { /* optional tool */ }
  }
  if (pnpm && realDirectory(pnpm) && normalFile(join(pnpm, 'bin', 'pnpm.cjs'))) {
    for (const name of ['bin', 'dist', 'package.json']) {
      const source = join(pnpm, name)
      if (normalFile(source) || realDirectory(source)) parts.push({ source, dest: join('node_modules', 'pnpm', name) })
    }
  }
  const tsc = bundledTypeScript()
  if (tsc && realDirectory(dirname(tsc))) {
    // Only the compiler and standard declarations, not the app, its dependency
    // store or the containing checkout. Global tsc is a fallback, not a replacement
    // for the project's compiler (npm's node_modules/.bin is still preferred).
    const lib = dirname(tsc)
    for (const name of readdirSync(lib)) {
      if (!/^(?:_?tsc\.js|lib(?:\.[\w.-]+)?\.d\.ts)$/.test(name)) continue
      const source = join(lib, name)
      if (normalFile(source)) parts.push({ source, dest: join('node_modules', 'typescript', 'lib', name) })
    }
  }
  const tools = await stageRuntime(root, 'node', parts, stage)
  const guard = join(tools.dir, 'pipe-guard.cjs').replace(/\\/g, '/')
  return { ...tools, nodeFlags: '--preserve-symlinks-main --preserve-symlinks --require="' + guard + '"' }
}

/** Only inspect stock CPython layouts. Do not use PATH, an active virtualenv,
 * a project-supplied executable, or launch an interpreter outside the sandbox. */
export function sandboxPythonInstall(): string | undefined {
  const roots: { dir: string; hosted?: true }[] = []
  const { LOCALAPPDATA, ProgramFiles, GITHUB_ACTIONS, RUNNER_OS, RUNNER_ENVIRONMENT, RUNNER_TOOL_CACHE } = process.env
  if (LOCALAPPDATA && isAbsolute(LOCALAPPDATA)) roots.push({ dir: join(LOCALAPPDATA, 'Programs', 'Python') })
  if (ProgramFiles && isAbsolute(ProgramFiles)) roots.push({ dir: ProgramFiles })
  // GitHub-hosted Windows puts CPython in its versioned tool cache rather
  // than the runner user's profile. Do not import this location on desktops.
  if (GITHUB_ACTIONS === 'true' && RUNNER_ENVIRONMENT === 'github-hosted' && RUNNER_OS === 'Windows' &&
      RUNNER_TOOL_CACHE && /^[A-Za-z]:[\\/]/.test(RUNNER_TOOL_CACHE) &&
      /[\\/]hostedtoolcache[\\/]windows$/i.test(resolve(RUNNER_TOOL_CACHE))) {
    roots.push({ dir: join(RUNNER_TOOL_CACHE, 'Python'), hosted: true })
  }
  for (const { dir, hosted } of roots) {
    if (!realDirectory(dir)) continue
    let names: string[]
    try { names = readdirSync(dir) } catch { continue }
    const installs = names.flatMap(name => {
      const match = (hosted ? /^3\.(\d{1,2})\.(\d{1,5})$/ : /^Python(?:3| 3\.)(\d{1,2})$/i).exec(name)
      return match ? [{
        version: Number(match[1]), patch: Number(match[2] ?? 0),
        folder: hosted ? join(dir, name, 'x64') : join(dir, name)
      }] : []
    })
    for (const { version, folder } of installs.sort((a, b) => b.version - a.version || b.patch - a.patch)) {
      if (realDirectory(folder) && normalFile(join(folder, 'python.exe')) &&
          normalFile(join(folder, 'python3' + version + '.dll')) &&
          realDirectory(join(folder, 'Lib')) && realDirectory(join(folder, 'Lib', 'encodings')) &&
          normalFile(join(folder, 'Lib', 'encodings', '__init__.py'))) return folder
    }
  }
  return undefined
}

async function pythonTools(root: string, stage: Stage): Promise<Runtime | undefined> {
  const install = sandboxPythonInstall()
  if (!install) return
  const files = readdirSync(install).filter(s => /^(?:python\.exe|python3\d{0,2}\.dll|vcruntime\d+(?:_\d+)?\.dll|DLLs|Lib)$/i.test(s))
  return stageRuntime(root, 'python', files.map(name => ({ source: join(install, name), dest: name })), stage)
}

export async function commandTools(base: string, command: string | undefined, stage: Stage): Promise<{
  path: string
  nodeFlags?: string
  nodeExe?: string
  pythonHome?: string
}> {
  const root = join(base, 'runtimes')
  const node = !command || /\b(?:node(?:js)?|npx|npm|pnpm|yarn|tsc|typecheck|vitest|jest|tsx|vite|bun)\b|\.[cm]?[jt]sx?\b/i.test(command)
    ? await nodeTools(root, stage) : undefined
  const python = command && /\b(?:python(?:3(?:\.\d+)?)?|py|pip|pytest)\b|\.py\b/i.test(command)
    ? await pythonTools(root, stage) : undefined
  const windows = process.env.SystemRoot ?? 'C:\\Windows'
  const programs = process.env.ProgramFiles ?? 'C:\\Program Files'
  const entries = [node?.dir, python?.dir, join(windows,'System32'), windows,
    join(windows, 'System32', 'WindowsPowerShell', 'v1.0'), join(programs, 'Git', 'cmd')]
  const path = entries.filter(Boolean).join(delimiter)
  return { path, nodeFlags: node?.nodeFlags, nodeExe: node ? join(node.dir, 'node.exe') : undefined, pythonHome: python?.dir }
}
