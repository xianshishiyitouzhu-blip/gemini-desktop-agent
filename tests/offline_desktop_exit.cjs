'use strict'
// Actual production main process and renderer, fresh agent state, no live model.
// Closing a workbench must not strand the single-instance lock merely because
// browser tools have a hidden offscreen window. Reopen the same profile once.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process')
  const fixtures = path.resolve(process.env.GDA_FIXTURE_DIR || path.join(root, '.gda', 'fixtures'))
  fs.mkdirSync(fixtures, { recursive: true })
  const parent = fs.realpathSync.native(fixtures)
  const stage = fs.mkdtempSync(path.join(parent, 'desktop-close-'))
  const profile = path.join(stage, 'profile')
  const project = path.join(stage, 'project')
  const home = path.join(stage, 'home')
  for (const p of [profile, project, home]) fs.mkdirSync(p)
  const env = {
    ...process.env, GDA_MOCK_TRANSPORT: '1', GDA_DEFAULT_WORKSPACE: project,
    GDA_USER_DATA_DIR: path.join(stage, 'data'), USERPROFILE: home, HOME: home, APPDATA: home, LOCALAPPDATA: home,
  }
  for (const k of ['GDA_SMOKE_TEST', 'ELECTRON_RENDERER_URL', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH']) delete env[k]
  const proof = path.join(stage, 'quit.log')
  for (const phase of ['hidden-tab', 'reopen']) {
    const args = [__filename, '--user-data-dir=' + profile, '--check-desktop-close=' + phase]
    if (phase === 'hidden-tab') args.push('--gda-resume-goal')
    const run = spawnSync(require('electron'), args, {
      env, cwd: project, windowsHide: true, timeout: 30000, encoding: 'utf8'
    })
    if (run.error) throw run.error
    assert.equal(run.status, 0, phase + ': exit=' + run.status + ' ' + run.stderr.slice(-500))
    assert.equal(fs.readFileSync(proof, 'utf8'), phase === 'hidden-tab' ? 'hidden-tab\n' : 'hidden-tab\nreopen\n')
  }
  console.log('PASS desktop close: offscreen tab present, single clean exit and same-profile reopen')
  if (path.dirname(stage) === parent && fs.realpathSync.native(stage) === stage &&
      /^desktop-close-[A-Za-z0-9]{6}$/.test(path.basename(stage))) {
    fs.rmSync(stage, { force: true, recursive: true, maxRetries: 5, retryDelay: 250 })
  }
} else {
  const { app, BrowserWindow } = require('electron')
  const phase = app.commandLine.getSwitchValue('check-desktop-close')
  const profile = app.commandLine.getSwitchValue('user-data-dir')
  const stage = path.dirname(profile)
  assert(['hidden-tab', 'reopen'].includes(phase))
  assert.equal(process.env.GDA_MOCK_TRANSPORT, '1')
  assert.equal(path.basename(profile), 'profile')
  assert.match(path.basename(stage), /^desktop-close-[A-Za-z0-9]{6}$/)
  assert.equal(process.env.GDA_USER_DATA_DIR, path.join(stage, 'data'))
  app.on('session-created', ses => {
    ses.webRequest.onBeforeRequest({ urls: ['https://*/*', 'http://*/*'] }, (_details, done) => done({ cancel: true }))
  })
  const fail = err => { console.error(String(err)); app.exit(3) }
  app.once('browser-window-created', (_event, main) => {
    main.on('show', () => main.hide())
    main.webContents.once('did-finish-load', () => setImmediate(async () => {
      try {
        assert.equal(path.resolve(app.getPath('userData')), profile)
        assert(fs.existsSync(path.join(stage, 'data', 'gda_state.sqlite')))
        if (phase === 'hidden-tab') {
          const tab = new BrowserWindow({
            show: false, skipTaskbar: true,
            webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false, sandbox: true }
          })
          await tab.loadURL('data:text/html,<title>Offline browser tool</title>')
          assert(!tab.isVisible() && !tab.isDestroyed())
          assert(BrowserWindow.getAllWindows().length >= 2)
        }
        let closing = false
        app.on('before-quit', () => {
          assert(closing)
          fs.appendFileSync(path.join(stage, 'quit.log'), phase + '\n')
        })
        closing = true
        main.close()
        setTimeout(() => fail(new Error('main closed but child is still alive; remaining windows=' +
          BrowserWindow.getAllWindows().length)), 9000)
      } catch (err) { fail(err) }
    }))
  })
  require(path.join(root, 'out/main/index.cjs'))
}
