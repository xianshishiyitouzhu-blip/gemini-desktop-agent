'use strict'
// Session parent for the normal Windows launcher. No service, login entry,
// scheduled task, polling, or restart loop. Watches only the child it launched.
const { fork, spawn, spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const portable = !!process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1'
const marker = portable ? path.join(root, 'runtime.sha256') : path.join(root, '.gda', 'desktop-build.sha256')

// Launch failure (1), normal close (0), Ctrl+C, external termination and
// unknown codes are deliberately NOT automatic restart signals.
const crashes = new Set([
  74, 134, // interrupted I/O, abort
  0x80000003, 0xc0000005, 0xc000001d, 0xc0000094, 0xc00000fd,
  0xc0000374, 0xc0000409, 0xc0000602, 0xe06d7363
])

function interrupted(result) {
  return !result.signal && Number.isInteger(result.code) && crashes.has(result.code >>> 0)
}

function hasTicket(filename, pid, now = Date.now()) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !filename) return false
  let db
  try {
    // Open only after the child has died. A legacy Node/DB or an unreadable
    // profile simply leaves the ticket for next manual launch.
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(filename, { readOnly: true })
    const policy = db.prepare("SELECT value_json FROM app_settings WHERE key='auto_check'").get()
    let windowHours = 1
    if (policy) {
      const s = JSON.parse(policy.value_json)
      if (s?.restartWindowHours === 4 || s?.restartWindowHours === 12) windowHours = s.restartWindowHours
      if (!s || s.enabled === false || s.autoResumeGoals === false || s.maxFixRounds === 0) return false
    }
    const rows = db.prepare(
      'SELECT goal_resume FROM lead_checkpoints WHERE owner_pid=? AND announced=0 AND length(goal_resume) BETWEEN 1 AND 384'
    ).all(pid)
    return rows.some(row => {
      const t = JSON.parse(row.goal_resume)
      if (t?.budget && (t.budget.webSends >= t.budget.maxWebSends ||
          now - t.budget.startedAtMs >= t.budget.maxMinutes * 60_000)) return false
      return t?.version === 1 && Number.isSafeInteger(t.issued) && t.issued <= now &&
        now - t.issued <= windowHours * 3_600_000 && Number.isSafeInteger(t.remaining) && t.remaining > 0 &&
        typeof t.digest === 'string' && /^[0-9a-f]{64}$/.test(t.digest)
    })
  } catch {
    return false
  } finally {
    db?.close()
  }
}

function runOnce(launch, resuming, started) {
  return new Promise((resolve, reject) => {
    const child = launch(resuming)
    child.once('error', reject)
    child.once('spawn', () => started?.(child.pid))
    child.once('exit', (code, signal) => resolve({ code, signal, pid: child.pid }))
  })
}

async function runSession({ launch, database, unchanged, started }) {
  const result = await runOnce(launch, false, started)
  if (!interrupted(result) || !hasTicket(database, result.pid)) return result
  // Let Chromium release the shared profile lock. A manual reopen can consume
  // the ticket first. Never steal focus from it or rebuild modified code.
  await new Promise(resolve => setTimeout(resolve, 1_500))
  if (!unchanged() || !hasTicket(database, result.pid)) return result
  // The client, not this launcher, verifies the checkpoint, files, policy,
  // original account, conversation, readiness and model before any message.
  return runOnce(launch, true)
}

async function watch() {
  const exe = portable ? path.join(root, 'runtime', 'electron.exe') :
    path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  if (portable) require('./portable-integrity.cjs').verify(root)
  const entry = path.join(root, 'out', 'main', 'index.cjs')
  const initial = readFileSync(marker, 'utf8')
  const dir = process.env.GDA_USER_DATA_DIR?.trim() ||
    (process.env.APPDATA && path.join(process.env.APPDATA, 'GeminiDesktopAgent', 'agent-data'))
  const database = dir && path.resolve(root, dir, 'gda_state.sqlite')
  const launch = resuming => spawn(exe, resuming ? [entry, '--gda-resume-goal'] : [entry], {
    // The GUI, unlike its console-free session parent, must be allowed its
    // first ShowWindow. SW_HIDE here would require a second double-click.
    cwd: root, env, windowsHide: false, stdio: 'ignore'
  })
  const unchanged = () => {
    if (readFileSync(marker, 'utf8') !== initial) return false
    if (portable) {
      require('./portable-integrity.cjs').verify(root)
      return true
    }
    return spawnSync(process.execPath, [path.join(__dirname, 'ensure-desktop.cjs'), '--check'], {
      cwd: root, windowsHide: true, stdio: 'ignore', timeout: 30_000
    }).status === 0
  }
  await runSession({ launch, database, unchanged, started: pid => {
    if (process.connected) process.send({ pid })
  } })
}

// Release the invoking console after successful process creation. The session
// parent exits with the application, including on the second exit after a crash.
function start() {
  const child = fork(__filename, ['--watch'], {
    cwd: root, execArgv: [], detached: true, windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  })
  let launched = false
  child.once('message', event => {
    launched = Number.isSafeInteger(event?.pid) && event.pid > 0
    if (child.connected) child.disconnect()
    child.unref()
  })
  child.once('error', () => { process.exitCode = 1 })
  child.once('exit', () => { if (!launched) process.exitCode = 1 })
}

function profile(raw, confirm) {
  const allowed = ['--diagnose', '--read-only', '--list-backups', '--export-diagnostics', '--backup', '--restore-latest',
    '--restore-previous', '--rollback-interrupted']
  if (!allowed.includes(raw)) return 2
  const changesProfile = ['--restore-latest', '--restore-previous', '--rollback-interrupted'].includes(raw)
  if (changesProfile && confirm !== '--confirm') {
    console.error('PROFILE_CONFIRMATION_REQUIRED Close the desktop, then add --confirm to restore. Current files will be retained.')
    return 2
  }
  if (portable) require('./portable-integrity.cjs').verify(root)
  const exe = portable ? path.join(root, 'runtime', 'electron.exe') : require('electron')
  const env = { ...process.env }
  for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'NODE_OPTIONS', 'NODE_PATH', 'GDA_SMOKE_TEST', 'GDA_MOCK_TRANSPORT']) delete env[key]
  if (!env.APPDATA || !path.isAbsolute(env.APPDATA)) return 2
  const userData = path.join(env.APPDATA, 'GeminiDesktopAgent')
  const args = [path.join(root, 'out', 'main', 'index.cjs'), '--user-data-dir=' + userData, '--gda-profile=' + raw.slice(2)]
  if (changesProfile) args.push('--confirm')
  const run = spawnSync(exe, args, { env, cwd: root, windowsHide: true, encoding: 'utf8', timeout: 180000 })
  const lines = [run.stdout, run.stderr].join('\n').split(/\r?\n/).filter(line => /^PROFILE_[A-Z_-]+(?: |$)/.test(line))
  for (const line of lines) console.log(line)
  if (!lines.length || run.error) console.error('PROFILE_MAINTENANCE_FAILED')
  return lines.length && !run.error && run.status === 0 ? 0 : 2
}

module.exports = { interrupted, hasTicket, runSession, profile }
if (require.main === module) {
  if (process.argv.length === 2) start()
  else if (process.argv[2] === '--watch' && process.connected) {
    watch().catch(() => { process.exitCode = 1 })
  } else process.exitCode = profile(process.argv[2], process.argv[3])
}
