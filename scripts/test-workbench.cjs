'use strict'
// Same entry, packaged dependencies and real renderer, with a temporary profile.
// Does not require or read an actual account, conversation, project or config.
const { spawnSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } = require('node:fs')
const { basename, dirname, join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const assert = require('node:assert/strict')
const root = resolve(__dirname, '..')

async function test() {
  const portable = Boolean(process.versions.electron) && process.env.ELECTRON_RUN_AS_NODE === '1'
  if (portable) require('./portable-integrity.cjs').verify(root)
  const exe = portable ? process.execPath : require('electron')
  assert.equal((await import('typescript')).version, require('typescript').version)
  assert((await import('@modelcontextprotocol/sdk/client/index.js')).Client)
  for (const file of ['uiPreload', 'geminiWebPreload']) {
    assert(readFileSync(join(root, 'out', 'preload', file + '.cjs')).length > 0)
  }
  const parent = realpathSync.native(tmpdir())
  const work = mkdtempSync(join(parent, 'gda-workbench-'))
  const profile = join(work, 'profile')
  const project = join(work, 'project')
  for (const dir of [profile, project]) mkdirSync(dir)
  const env = {
    ...process.env, GDA_MOCK_TRANSPORT: '1', GDA_SMOKE_TEST: '1',
    GDA_DEFAULT_WORKSPACE: project, GDA_USER_DATA_DIR: join(work, 'data')
  }
  for (const key of ['ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[key]
  const check = spawnSync(exe, [join(root, 'out/main/index.cjs'), '--user-data-dir=' + profile, '--smoke-test'], {
    env, cwd: project, windowsHide: true, encoding: 'utf8', timeout: 60000
  })
  if (check.error) throw check.error
  assert.equal(check.status, 0, 'Workbench exit ' + check.status + ': ' + check.stderr.slice(-700))
  const json = check.stdout.split(/\r?\n/).find(s => s.startsWith('{"smokeOk":'))
  assert(json, 'Missing smoke result')
  const r = JSON.parse(json)
  assert(r.smokeOk && r.uiHasApi && r.uiReady)
  assert.equal(r.inheritedMcpCount + r.inheritedSkillsCount + r.inheritedRulesCount, 0)
  assert.equal(r.liveAuthCheck, null)
  if (dirname(work) === parent && realpathSync.native(work) === work &&
      /^gda-workbench-[a-zA-Z0-9]{6}$/.test(basename(work))) {
    rmSync(work, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
  }
  if (portable && process.argv.includes('--with-profile')) {
    console.log('PASS application files and isolated workbench. Checking desktop profile separately...')
    const code = require('./desktop-session.cjs').profile('--diagnose')
    if (code !== 0) {
      console.error('PROFILE_CHECK_FAILED See README.txt. No automatic restore has been attempted.')
      process.exitCode = code
      return
    }
  }
  console.log('PASS ' + (portable ? 'Windows bundle' : 'source') + ': renderer, IPC, local database, TypeScript and MCP imports; no login')
}
test().catch(error => { console.error(error); process.exitCode = 1 })
