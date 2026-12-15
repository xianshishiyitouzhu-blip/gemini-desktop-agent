// A real Electron process exits with SQLite still open. The next one uses the same throwaway
// workspace/database and an isolated Chromium profile. No live transport or user data.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const { runSession } = require('./desktop-session.cjs')
const root = path.resolve(__dirname, '..')
const fixtures = path.resolve(process.env.GDA_FIXTURE_DIR || path.join(root, '.gda', 'fixtures'))
fs.mkdirSync(fixtures, { recursive: true })
const stage = fs.mkdtempSync(path.join(fs.realpathSync.native(fixtures), 'goal-exit-'))
const entry = path.join(stage, 'exit.cjs')
const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }))
esbuild.buildSync({
  absWorkingDir: root, entryPoints: {
    exit: 'tests/offline_goal_restart.ts', render: 'tests/offline_parked_goal.ts', history: 'tests/offline_transcript.ts'
  }, tsconfig: 'tsconfig.json',
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', outdir: stage, outExtension: { '.js': '.cjs' },
  loader: { '.cs': 'text' }, logLevel: 'error',
  external: ['electron', '@modelcontextprotocol/sdk', 'typescript', 'bufferutil', 'utf-8-validate']
})
const env = { ...process.env, NODE_PATH: path.join(root, 'node_modules') }
for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'GDA_MOCK_TRANSPORT', 'GDA_USER_DATA_DIR', 'GDA_SMOKE_TEST']) delete env[k]
if (process.platform === 'win32') {
  for (const layout of ['parked', 'compact']) {
    const profile = path.join(stage, layout)
    fs.mkdirSync(profile)
    const result = spawnSync(require('electron'), [
      path.join(stage, 'render.cjs'), '--user-data-dir=' + profile, '--offline-parked-goal',
      ...(layout === 'compact' ? ['--compact-home'] : [])
    ], { env, cwd: root, windowsHide: true, stdio: 'inherit', timeout: 45000 })
    assert.equal(result.status, 0, layout + ' render: ' + (result.error || result.signal || result.status))
  }
}
function verifyHistory() {
  const profile = path.join(stage, 'profile')
  fs.mkdirSync(profile)
  const result = spawnSync(require('electron'), [
    path.join(stage, 'history.cjs'), '--user-data-dir=' + profile, '--offline-history'
  ], { env, cwd: root, windowsHide: true, stdio: 'inherit', timeout: 60000 })
  assert.equal(result.status, 0, 'history: ' + (result.error || result.signal || result.status))
}

async function verifySession(kind) {
  const dir = path.join(stage, kind)
  fs.mkdirSync(dir)
  const phases = []
  const start = phase => {
    const profile = path.join(dir, 'profile-' + phase)
    fs.mkdirSync(profile)
    phases.push(phase)
    const child = spawn(require('electron'), [entry, '--user-data-dir=' + profile, '--offline-goal-exit', kind, phase], {
      env, cwd: root, windowsHide: true, stdio: 'inherit', timeout: 70_000
    })
    if (phase === 'start') child.once('exit', code => {
      assert.equal(code, kind === 'stop' ? 0 : 74)
      if (kind === 'changed') fs.writeFileSync(path.join(dir, 'ws', 'first.txt'), 'manual edit')
      if (kind === 'changed-suite') fs.appendFileSync(path.join(dir, 'ws', 'proof.test.cjs'), '\n// manual edit')
    })
    return child
  }
  function manual(phase) {
    return new Promise((resolve, reject) => {
      const child = start(phase)
      child.once('error', reject)
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(kind + '/' + phase + ': ' + code)))
    })
  }
  // Exercise the very same process parent as start-agent.bat. Unconfirmed and
  // stopped turns must not reopen the application, even before the ledger check.
  const result = await runSession({
    database: path.join(dir, 'state', 'gda_state.sqlite'),
    launch: retry => start(retry ? 'recover' : 'start'),
    unchanged: () => true
  })
  const restarted = ['confirmed', 'changed', 'checked', 'changed-suite', 'delayed', 'setup', 'slot', 'twice'].includes(kind)
  assert.equal(result.code, kind === 'ambiguous' || kind === 'twice' ? 74 : 0)
  assert.deepEqual(phases, restarted ? ['start', 'recover'] : ['start'])
  if (!restarted) await manual('recover')
  await manual('reopen')
  console.log('PASS Electron restart: ' + kind + '; automatic reopen=' + restarted)
}
async function main() {
  verifyHistory()
  for (const kind of ['confirmed', 'ambiguous', 'changed', 'stop', 'checked', 'changed-suite', 'delayed', 'setup', 'slot', 'twice']) await verifySession(kind)
}
main().catch(err => { console.error(err); process.exitCode = 1 })
