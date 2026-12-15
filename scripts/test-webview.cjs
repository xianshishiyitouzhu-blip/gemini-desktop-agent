// Exercise the production preload, including actual browser layout and IPC, offline.
// This process has a fresh user-data directory and one non-persistent, networkless view.
// No login form, real account, existing data directory or live service is used.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const root = path.resolve(__dirname, '..')
const preload = path.join(root, 'out/preload/geminiWebPreload.cjs')
const ENTRY = 'https://gemini.google.com/app'

if (!process.versions.electron) {
  const { spawnSync } = require('node:child_process')
  assert(fs.existsSync(preload), 'Run pnpm build first')
  const parent = path.resolve(process.env.GDA_FIXTURE_DIR || path.join(root, '.gda', 'fixtures'))
  fs.mkdirSync(parent, { recursive: true })
  const base = fs.realpathSync(parent)
  const profile = fs.mkdtempSync(path.join(base, 'webview-test-'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const run = spawnSync(require('electron'), [__filename, '--user-data-dir=' + profile, '--offline-fixture'], {
    cwd: root, stdio: 'inherit', windowsHide: true, timeout: 130_000, env
  })
  if (run.error) throw run.error
  process.exitCode = run.status ?? 1
  if (!process.exitCode && fs.realpathSync(profile) === profile && path.dirname(profile) === base &&
    /^webview-test-[a-zA-Z0-9]{6}$/.test(path.basename(profile))) {
    fs.rmSync(profile, { force: true, recursive: true, maxRetries: 5, retryDelay: 200 })
  }
} else {
  assert(process.argv.includes('--offline-fixture') && process.argv.some(a => /^--user-data-dir=.+webview-test-/.test(a)))
  const { app, ipcMain, session, WebContentsView } = require('electron')
  app.whenReady().then(() => test({ ipcMain, session, WebContentsView }))
    .then(() => app.exit(0), e => { console.error(e); app.exit(1) })
}

// This is intentionally not a replica of the web app. It contains only the relevant
// accessibility controls, and has no remote dependencies or editable login fields.
function fixture() {
  const $ = id => document.getElementById(id)
  const dialog = $('overlay')
  const stats = { opens: 0, levels: 0, sent: [], model: '自动', effort: '低', ignoreFirst: true }
  window.stats = stats
  function close() {
    dialog.replaceChildren()
    $('picker').setAttribute('aria-expanded', 'false')
  }
  function option(text, handler, checked) {
    const b = document.createElement('button')
    b.setAttribute('role', checked === undefined ? 'menuitem' : 'menuitemradio')
    if (checked !== undefined) b.setAttribute('aria-checked', String(checked))
    b.textContent = text
    b.onclick = handler
    dialog.appendChild(b)
  }
  function levels() {
    stats.levels++
    for (const name of ['低', '中', '高']) option(name, () => {
      if (!stats.ignoreLevel) stats.effort = name
      close()
    }, stats.effort === name)
  }
  function picker() {
    $('picker').textContent = stats.model
    $('picker').setAttribute('aria-label', '打开模式选择器，当前模式为“' + stats.model + '”')
  }
  $('picker').onclick = () => {
    stats.opens++
    if (stats.ignoreFirst) { stats.ignoreFirst = false; return }
    $('picker').setAttribute('aria-expanded', 'true')
    const backdrop = document.createElement('div')
    backdrop.className = 'cdk-overlay-backdrop'
    backdrop.onclick = close
    dialog.appendChild(backdrop)
    for (const model of ['自动', 'Neon', 'Hydrogen']) option(model, () => {
      stats.model = model
      picker()
      close()
    }, stats.model === model)
    option('思考等级', levels)
  }
  picker()
  $('send').onclick = async () => {
    const text = $('editor').value
    stats.sent.push(text)
    if (stats.receiptDelay) await new Promise(resolve => setTimeout(resolve, stats.receiptDelay))
    $('editor').value = ''
    const q = document.createElement('user-query')
    q.textContent = text
    const response = document.createElement('message-content')
    response.textContent = '正在分析'
    $('messages').append(q, response)
    history.pushState({}, '', '/app/abcd1234')
    if (stats.stall) {
      response.textContent = ''
      const stop = document.createElement('button')
      stop.id = 'busy'
      stop.setAttribute('aria-label', '停止回答')
      stop.textContent = 'Stop'
      stop.onclick = () => {
        stats.stops++
        stop.remove()
        const marker = '你已让系统停止这条回答'
        if (['late-output', 'after-marker', 'footer'].includes(stats.stall)) {
          if (stats.stall === 'late-output') response.textContent = '<ag:call:unclosed'
          if (stats.stall === 'after-marker') setTimeout(() => { response.textContent = 'Partial output' }, 50)
          const note = document.createElement('div')
          note.className = 'stopped-response'
          note.textContent = marker
          response.after(note)
        } else if (stats.stall === 'quoted-stop') {
          const code = document.createElement('code')
          code.textContent = marker
          response.append(code)
        } else if (stats.stall !== 'unconfirmed') response.textContent = marker
      }
      $('send').after(stop)
      return
    }
    setTimeout(() => { response.textContent = '743' }, 2800)
  }
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') close()
  })
}

async function test({ ipcMain, session, WebContentsView }) {
  const partition = session.fromPartition('isolated-test-' + randomUUID(), { cache: false })
  assert(!partition.isPersistent())
  const html = '<!doctype html><html lang="zh"><meta charset="utf-8">' +
    '<style>body{margin:8px}textarea,button,user-query,message-content {display:block; min-height:30px; min-width:90px}</style>' +
    '<button id="account" aria-label="登录">登录</button><button id="picker" aria-haspopup="menu"></button>' +
    // Mixed old and new containers must each count once, including nested markup.
    '<main><div id="messages"><model-response style="display:block">Old answer<button aria-label="Google Account: not a profile">demo@example.org</button></model-response>' +
    '<div class="model-response-text"><message-content>Prior answer</message-content></div></div>' +
    '<div class="input-area"><textarea id="editor" aria-label="问问 Gemini"></textarea><button id="send" aria-label="发送">Send</button></div></main>' +
    '<div id="overlay" class="cdk-overlay-container" role="menu"></div><script>(' + fixture.toString() + ')()</script></html>'
  let pages = 0
  // Intercept only within this isolated memory partition. No fallback route to the network.
  partition.protocol.handle('https', request => {
    if (request.url !== ENTRY || request.method !== 'GET') return new Response(null, { status: 404 })
    pages++
    return new Response(html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'"
      }
    })
  })
  partition.protocol.handle('http', () => new Response(null, { status: 404 }))
  assert(await partition.protocol.isProtocolHandled('https'))
  const view = new WebContentsView({ webPreferences: {
    session: partition, preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false
  } })
  view.setBounds({ x: 0, y: 0, width: 900, height: 760 })
  const wc = view.webContents
  const route = 'gda-web-tap:'
  const events = []
  ipcMain.on(route + 'stream-event', (event, data) => {
    if (event.sender === wc && (data.kind.startsWith('dom_fallback_') || data.kind === 'slow_receipt')) events.push(data)
  })
  function request(action, payload = {}) {
    const requestId = randomUUID()
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { done(); reject(new Error('IPC timeout: ' + action)) }, action === 'switch_model' ? 54_000 : action === 'submit_prompt' ? 43_000 : 16_000)
      function done() {
        clearTimeout(timeout)
        ipcMain.removeListener(route + 'cmd-res', receive)
      }
      function receive(event, data) {
        if (event.sender !== wc || data.requestId !== requestId) return
        done()
        resolve(data)
      }
      ipcMain.on(route + 'cmd-res', receive)
      wc.send(route + 'cmd-req', { action, requestId, ...payload })
    })
  }
  const js = code => wc.executeJavaScript(code)
  const blank = { checkDraft: true, expectedTarget: {} }
  const high = { ...blank, model: '4-neon@high' }
  const low = { ...blank, model: '4-hydrogen@low' }
  const send = { ...blank, expectedModel: high.model, turnToken: 'unit-test', text: '478 + 265' }
  const probe = extra => request('probe_auth', { ...blank, ...extra })
  try {
    await wc.loadURL(ENTRY)
    assert.equal(pages, 1)
    const guest = await probe({ expectedTarget: { geminiChatId: 'abcd1234' } })
    assert(guest.ok && guest.auth.hasComposer && guest.auth.signedOut && !guest.auth.authenticated)
    for (const [action, arg] of [['switch_model', high], ['submit_prompt', send], ['prepare_file_input', blank]]) {
      assert.match((await request(action, arg)).error, /^AUTH_REQUIRED:/)
    }
    assert.equal(await js('stats.opens + stats.sent.length + editor.value.length'), 0)
    console.log('PASS guest redirect, editor, attachment, model and send blocks')
    await js('account.textContent = "A"; account.setAttribute("aria-label","Google 账号：测试"); editor.value = "d".repeat(32000)')
    assert.match((await probe()).error, /^DRAFT_PRESENT:/)
    assert.match((await request('switch_model', high)).error, /^DRAFT_PRESENT:/)
    assert.equal(await js('editor.value.length'), 32000)
    await js('editor.value = ""')
    // Account chrome often appears a frame before a restored editor or attachment.
    await js('editor.hidden = true; editor.style.display = "none"; setTimeout(() => { editor.hidden = false; editor.style.display = "block"; editor.value = "restored" }, 300)')
    assert.match((await probe()).error, /^DRAFT_PRESENT:/)
    assert.equal(await js('editor.value'), 'restored')
    await js('editor.value = ""')
    assert((await probe()).auth.authenticated)
    assert.match((await probe({ expectedTarget: { geminiChatId: 'abcd1234' } })).error, /^CHAT_CHANGED:/)
    console.log('PASS draft preservation and wrong conversation')
    // On a cold start the welcome screen is replaced, including its editor.
    // The model switcher only appears on focus of the *new* blank editor.
    await js(`document.getElementById("picker").style.display = "none"
      setTimeout(() => {
        const old = document.getElementById("editor")
        const current = old.cloneNode(true)
        // A non-displayed test document can have an activeElement without
        // a window focus event. The fallback click must also be on that editor.
        current.onfocus = current.onclick = () => {
          if (document.activeElement !== current) return
          stats.activatedReplacement = true
          document.getElementById("picker").style.display = "block"
        }
        old.replaceWith(current)
      }, 720)`)
    const verified = await request('switch_model', high)
    assert.equal(await js('stats.activatedReplacement'), true)
    assert(verified.ok, verified.error)
    assert.equal(verified.modelCheck.effort, 'high')
    assert(verified.modelCheck.effortVerified)
    assert((await js('stats.levels')) >= 2)
    assert.equal(await js('stats.sent.length'), 0)
    console.log('PASS cold picker, nested effort and fresh high readback without a submission')
    await js(`document.getElementById("picker").style.display = "none"
      setTimeout(() => {
        const old = document.getElementById("editor")
        const current = old.cloneNode(true)
        current.value = 'private restored draft'
        old.replaceWith(current)
      }, 600)`)
    assert.match((await request('switch_model', high)).error, /^DRAFT_PRESENT:/)
    assert.equal(await js('editor.value'), 'private restored draft')
    assert.equal(await js('stats.sent.length'), 0)
    await js('editor.value = ""; document.getElementById("picker").style.display = "block"')
    console.log('PASS late editor replacement: focus only a blank editor, preserve restored text')
    // A resumed, code-heavy chat may paint the editor long before the model pill.
    await js(`history.replaceState({}, '', '/app/abcd1234')
      editor.onfocus = editor.onclick = null
      document.getElementById("picker").style.display = "none"
      setTimeout(() => { document.getElementById("picker").style.display = "block" }, 17_400)`)
    const bound = { ...blank, expectedTarget: { geminiChatId: 'abcd1234' } }
    const peek = () => request('peek_model_picker', bound)
    const beforePeek = await js('document.activeElement === editor')
    assert.equal((await peek()).pickerVisible, false)
    assert.equal(await js('document.activeElement === editor'), beforePeek)
    assert.match((await request('peek_model_picker', blank)).error, /^CHAT_CHANGED:/)
    await js("editor.value = 'keep this new draft'")
    assert.match((await peek()).error, /^DRAFT_PRESENT:/)
    assert.equal(await js('editor.value'), 'keep this new draft')
    await js("editor.value = ''; account.setAttribute('aria-label','登录')")
    assert.match((await peek()).error, /^AUTH_REQUIRED:/)
    await js("account.setAttribute('aria-label','Google Account: Test')")
    const resumed = await request('switch_model', { ...high, expectedTarget: { geminiChatId: 'abcd1234' } })
    assert(resumed.ok, resumed.error)
    const visiblePeek = await peek()
    assert.equal(visiblePeek.pickerVisible, true)
    assert.equal(visiblePeek.modelCheck, undefined)
    console.log('PASS passive header observation: no focus, no model proof, late drafts and sign-out stop')
    assert.equal(resumed.modelCheck.effort, 'high')
    assert(resumed.modelCheck.effortVerified)
    assert.equal(await js('editor.value.length + stats.sent.length'), 0)
    await js("history.replaceState({}, '', '/app')")
    console.log('PASS delayed picker in a resumed chat: verify the actual model, no draft or send')
    const peekHome = () => request('peek_model_picker', { ...blank, goalHome: true })
    assert.match((await request('peek_model_picker', blank)).error, /^CHAT_CHANGED:/)
    const homeFocus = await js('document.activeElement === editor')
    assert.equal((await peekHome()).pickerVisible, true)
    assert.equal(await js('document.activeElement === editor'), homeFocus)
    await js("editor.value = 'draft at startup'")
    assert.match((await peekHome()).error, /^DRAFT_PRESENT:/)
    assert.equal(await js('editor.value'), 'draft at startup')
    await js("editor.value = ''; account.setAttribute('aria-label','登录')")
    assert.match((await peekHome()).error, /^AUTH_REQUIRED:/)
    await js("account.setAttribute('aria-label','Google Account: Test'); history.replaceState({}, '', '/app/other123')")
    assert.match((await peekHome()).error, /^CHAT_CHANGED:/)
    await js("history.replaceState({}, '', '/app')")
    assert.equal(await js('editor.value.length + stats.sent.length'), 0)
    console.log('PASS new goal homepage: passive layout check only on a signed-in blank home; no send')
    await js('account.setAttribute("aria-label","登录")')
    assert.match((await request('submit_prompt', send)).error, /^AUTH_REQUIRED:/)
    assert.equal(await js('editor.value.length + stats.sent.length'), 0)
    await js('account.setAttribute("aria-label","Google Account: Test"); stats.ignoreLevel = true')
    assert.match((await request('switch_model', low)).error, /^MODEL_UNAVAILABLE:/)
    assert.equal(await js('stats.sent.length'), 0)
    await js('stats.ignoreLevel = false')
    const checked = await request('switch_model', low)
    assert(checked.ok, checked.error)
    assert.equal(checked.modelCheck.effort, 'low')
    console.log('PASS logout between check and submit; wrong effort is never accepted')
    // The welcome editor may look ready for a few hundred milliseconds and then restore an old draft.
    await js('setTimeout(() => { editor.value = "newly restored" }, 350)')
    const collision = await request('submit_prompt', { ...send, expectedModel: low.model })
    assert.match(collision.error, /^DRAFT_PRESENT:/)
    assert.equal(await js('editor.value'), 'newly restored')
    assert.equal(await js('stats.sent.length'), 0)
    console.log('PASS draft restored after model readback: no edit, no click')
    await js('editor.value = ""; stats.receiptDelay = 24000')
    assert((await request('switch_model', low)).ok)
    const posted = await request('submit_prompt', { ...send, expectedModel: low.model })
    assert(posted.ok, posted.error)
    assert.equal(posted.submitted.geminiChatId, 'abcd1234')
    assert.equal(posted.submitted.baselineCount, 2)
    assert.equal(events.filter(e => e.kind === 'slow_receipt').length, 1)
    assert.equal(await js('stats.sent.length'), 1)
    console.log('PASS 24-second late receipt: one status notice and one click, no resend')
    const until = Date.now() + 8500
    while (Date.now() < until && !events.some(e => e.kind === 'dom_fallback_complete')) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.equal(events.at(-1)?.kind, 'dom_fallback_complete')
    assert.equal(events.at(-1)?.fullText.trim(), '743')
    assert(!events.some(e => /Old answer|Prior answer/.test(e.fullText || '')))
    assert.deepEqual(await js('stats.sent'), [send.text])
    assert.equal(pages, 1)
    console.log('PASS exactly one send, binding and revised DOM reply: 743')
    // A networkless stalled turn, not a fabricated delivery response. The
    // production preload must prove identity, ownership and stop in the DOM.
    await js('stats.stops = 0; stats.receiptDelay = 0')
    async function stalled(kind) {
      await js('stats.stall = ' + JSON.stringify(kind) + '; editor.value = ""; document.querySelector("#busy")?.remove()')
      const ready = await request('switch_model', { ...low, ...bound })
      assert(ready.ok, ready.error)
      const token = 'stall-' + kind
      const posted = await request('submit_prompt', { ...send, ...bound, turnToken:token, watchIdleGoal:true,
        expectedModel:low.model, text:'Local result ' + kind + '\nNext local step.' })
      assert(posted.ok, posted.error)
      const before = await js('stats.stops')
      const stop = (id=token) => request('stop_generation', { expectedTarget:bound.expectedTarget, idleGoalToken:id })
      if (kind === 'other') assert(!(await stop('a-different-submission')).stoppedIdleGoal)
      if (kind === 'manual') await js('document.querySelector("#busy").click()')
      if (kind === 'draft') await js('editor.value="another draft"')
      if (kind === 'moved') await js('history.replaceState({}, "", "/app/other1234")')
      if (kind === 'different') await js('document.querySelectorAll("user-query").item(stats.sent.length-1).textContent="another prompt"')
      if (kind === 'old-marker') await js('messages.insertAdjacentHTML("beforeend", "<div class=stopped-response>You stopped this response</div>")')
      if (kind === 'partial') await js('messages.lastElementChild.textContent="<ag:call:unclosed"')
      const result = await stop()
      const clean = kind === 'other' || kind === 'footer'
      assert.equal(result.stoppedIdleGoal, clean ? token : undefined, kind + ': proof')
      const clicks = await js('stats.stops')-before
      assert.equal(clicks, ['manual','other','unconfirmed','late-output','quoted-stop','after-marker','footer'].includes(kind) ? 1 : 0, kind + ': stop clicks; '+(result.error||''))
      if (kind === 'draft') assert.equal(await js('editor.value'), 'another draft')
      if (kind === 'moved') await js('history.replaceState({}, "", "/app/abcd1234")')
      if (clean) assert(!(await stop()).stoppedIdleGoal)
    }
    for (const kind of ['different','draft','partial','moved','manual','unconfirmed','other','late-output','quoted-stop','after-marker','old-marker','footer']) await stalled(kind)
    assert.equal(await js('stats.sent.length'), 13)
    assert.equal(pages, 1)
    console.log('PASS silent goal: exact posted turn and observed stop; stale, draft, changed chat, partial, late output, quoted marker and manual stop excluded')
  } finally {
    wc.close()
    partition.protocol.unhandle('https')
    partition.protocol.unhandle('http')
  }
}
