import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const session = createRequire(import.meta.url)('../scripts/desktop-session.cjs')
describe('Desktop launcher integrity check', () => {
  let base: string
  let root: string
  const marker = '.gda/desktop-build.sha256'
  const lock = '.gda/desktop-build.lock'
  function put(path: string, data = path) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), data)
  }
  function run(...args: string[]) {
    const proc = spawnSync(process.execPath, [join(root, 'scripts/ensure-desktop.cjs'), ...args], {
      cwd: base, encoding: 'utf8', windowsHide: true, timeout: 12_000
    })
    if (proc.error) throw proc.error
    return proc.status
  }
  const calls = () => readFileSync(join(root, 'builds'), 'utf8').length

  beforeEach(() => {
    base = realpathSync(process.env.GDA_FIXTURE_DIR ?? tmpdir())
    root = mkdtempSync(join(base, '桌面 启动测试-'))
    mkdirSync(join(root, 'scripts'))
    copyFileSync('scripts/ensure-desktop.cjs', join(root, 'scripts/ensure-desktop.cjs'))
    put('package.json', '{}')
    for (const file of ['src/app.ts', 'resources/text.txt', 'electron.vite.config.ts', 'tsconfig.json', 'pnpm-lock.yaml']) put(file)
    // A local disposable builder, with no Electron process or external calls.
    put('node_modules/electron-vite/package.json', '{}')
    put('node_modules/electron-vite/bin/electron-vite.js', [
      "const fs = require('node:fs')",
      "fs.appendFileSync('builds', 'x')",
      "if (fs.existsSync('fail')) process.exit(2)",
      "for(const dir of ['out/main', 'out/preload', 'out/renderer/assets']) fs.mkdirSync(dir, {recursive: true})",
      "for(const p of ['main/index.cjs', 'preload/uiPreload.cjs', 'preload/geminiWebPreload.cjs', 'renderer/assets/ui.js', 'renderer/assets/style.css', 'renderer/assets/lazy.js']) fs.writeFileSync('out/' + p, p)",
      'fs.writeFileSync("out/renderer/index.html", \'<link href="./assets/style.css"><script src="./assets/ui.js"></script>\')',
      "if (fs.existsSync('changed')) fs.appendFileSync('src/app.ts','changed')"
    ].join('\n'))
  })
  afterEach(() => {
    if (root && existsSync(root) && dirname(root) === base && realpathSync(root) === root &&
      /^桌面 启动测试-[a-zA-Z0-9]{6}$/.test(basename(root))) rmSync(root, { recursive: true, force: true })
  })

  function checkpoint(options: {
    pid?: number; age?: number; policy?: object; announced?: number; raw?: string | null
  } = {}) {
    const path = join(root, 'session.sqlite')
    const db = new DatabaseSync(path)
    try {
      db.exec('CREATE TABLE lead_checkpoints(owner_pid INTEGER, announced INTEGER, goal_resume TEXT);' +
        'CREATE TABLE app_settings(key TEXT, value_json TEXT)')
      const ticket = options.raw === undefined ? JSON.stringify({
        version: 1, issued: Date.now() - (options.age ?? 5_000), remaining: 10, digest: 'a'.repeat(64)
      }) : options.raw
      db.prepare('INSERT INTO lead_checkpoints VALUES(?,?,?)').run(options.pid ?? 118, options.announced ?? 0, ticket)
      if (options.policy) db.prepare("INSERT INTO app_settings VALUES('auto_check', ?)").run(JSON.stringify(options.policy))
      return path
    } finally { db.close() }
  }

  it('recognises fatal exits, not normal closure, Ctrl-C, SIGTERM, or launch errors', () => {
    for (const code of [null, 0, 1, 2, 130, 143, 0xc000013a, 0x40010004]) {
      expect(session.interrupted({ code, signal: null })).toBe(false)
    }
    expect(session.interrupted({ code: 74, signal: 'SIGTERM' })).toBe(false)
    for (const code of [74, 134, 0xc0000005, 0xc0000409 | 0]) {
      expect(session.interrupted({ code, signal: null })).toBe(true)
    }
  })

  it.each([
    { pid: 119 }, { age: 3_600_001 }, { age: -60_000 }, { announced: 1 }, { raw: null }, { raw: 'err' },
    { raw: '{}' }, { policy: { autoResumeGoals: false } }, { policy: { maxFixRounds: 0 } }, { policy: { enabled: false } }
  ])('does not relaunch an ineligible ticket %#', options => {
    const file = checkpoint(options)
    expect(session.hasTicket(file, 118)).toBe(false)
  })

  it('never creates a missing DB or consumes even a valid checkpoint', () => {
    const absent = join(root, 'absent')
    expect(session.hasTicket(absent, 118)).toBe(false)
    expect(existsSync(absent)).toBe(false)
    const file = checkpoint()
    const before = readFileSync(file)
    expect(session.hasTicket(file, 118)).toBe(true)
    expect(readFileSync(file)).toEqual(before)
  })

  it.each(['another owner', 'changed build', 'second crash'] as const)(
    'starts at most one more process and rechecks before it: %s', async reason => {
      vi.useFakeTimers()
      try {
        const database = checkpoint()
        const calls: boolean[] = []
        const launch = (again: boolean) => {
          calls.push(again)
          const child = Object.assign(new EventEmitter(), { pid: 118 })
          setTimeout(() => { child.emit('spawn'); child.emit('exit', 74, null) }, 5)
          return child
        }
        const task = session.runSession({ launch, database, unchanged: () => reason !== 'changed build' })
        await vi.advanceTimersByTimeAsync(1_000)
        expect(calls).toEqual([false])
        if (reason === 'another owner') {
          const db = new DatabaseSync(database)
          try { db.exec('UPDATE lead_checkpoints SET announced=1') } finally { db.close() }
        }
        await vi.advanceTimersByTimeAsync(4_000)
        expect((await task).code).toBe(74)
        expect(calls).toEqual(reason === 'second crash' ? [false, true] : [false])
      } finally { vi.useRealTimers() }
    })

  it('stays read-only during --check, rebuilds missing or corrupt outputs and does not rebuild on a second launch', () => {
    expect(run('--check')).toBe(1)
    expect(existsSync(join(root, '.gda'))).toBe(false)
    expect(run()).toBe(0)
    expect(run('--check')).toBe(0)
    expect(run()).toBe(0)
    expect(calls()).toBe(1)
    rmSync(join(root, 'out/preload/geminiWebPreload.cjs'))
    expect(run('--check')).toBe(1)
    expect(run()).toBe(0)
    put('out/renderer/assets/lazy.js', 'broken')
    expect(run('--check')).toBe(1)
    expect(run()).toBe(0)
    put('src/app.ts', 'new source')
    expect(run()).toBe(0)
    expect(calls()).toBe(4)
    expect(run('--check')).toBe(0)
  })

  it('defers to a running builder without touching its lock', () => {
    put(lock, String(process.pid))
    expect(run()).toBe(2)
    expect(existsSync(join(root, 'builds'))).toBe(false)
    expect(readFileSync(join(root, lock), 'utf8')).toBe(String(process.pid))
  })

  it.each(['fail', 'changed'])('does not certify an interrupted or inconsistent build: %s', flag => {
    put(flag)
    expect(run()).toBe(1)
    expect(existsSync(join(root, lock))).toBe(false)
    expect(existsSync(join(root, marker))).toBe(false)
    expect(run('--check')).toBe(1)
  })
})
