// Offline end-to-end check: fresh profile, real preload and runtime, no live accounts.
// Keep it out of the desktop executable and of the app's normal launch path.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
assert.equal(process.platform, 'win32', 'This check requires the Windows command sandbox')
assert(!process.versions.electron)
const cli = spawnSync(process.execPath, ['scripts/ensure-desktop.cjs', '--check'], { cwd: root, windowsHide: true })
assert.equal(cli.status, 0, 'Run node scripts/ensure-desktop.cjs first')
const parent = path.resolve(process.env.GDA_FIXTURE_DIR || path.join(root, '.gda', 'fixtures'))
fs.mkdirSync(parent, {recursive:true})
const base = fs.realpathSync.native(parent)
const stage = fs.mkdtempSync(path.join(base, 'agent-test-'))
const profile = path.join(stage, 'profile')
fs.mkdirSync(profile)
const entry = path.join(stage, 'entry.cjs')
// Vite already supplies esbuild, also when pnpm isolates transitive dependencies.
const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }))
esbuild.buildSync({
  absWorkingDir: root, entryPoints: ['tests/offline_agent.ts'], tsconfig: 'tsconfig.json',
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile: entry,
  loader: { '.cs': 'text' }, logLevel: 'error',
  external: ['electron', '@modelcontextprotocol/sdk', 'typescript', 'bufferutil', 'utf-8-validate']
})
const env = { ...process.env, NODE_PATH: path.join(root, 'node_modules') }
for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'GDA_MOCK_TRANSPORT', 'GDA_USER_DATA_DIR', 'GDA_SMOKE_TEST']) delete env[key]
const result = spawnSync(require('electron'), [entry, '--user-data-dir=' + profile, '--offline-agent-test'], {
  env, cwd: root, windowsHide: true, stdio: 'inherit', timeout: 210000
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
if (!process.exitCode && fs.realpathSync.native(stage) === stage && path.dirname(stage) === base &&
    /^agent-test-[a-zA-Z0-9]{6}$/.test(path.basename(stage))) {
  fs.rmSync(stage, { recursive:true, force:true, maxRetries:5, retryDelay:250 })
} else if (process.exitCode) {
  console.error('Diagnostic fixture retained at:', stage)
}
if (!process.exitCode) require('../tests/offline_desktop_exit.cjs')
