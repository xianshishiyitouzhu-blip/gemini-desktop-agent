import { app, BrowserWindow, session } from 'electron'
import { pathToFileURL } from 'node:url'
import { ControlledBrowserService } from '@main/bridge/ControlledBrowserService'
import { join, basename, resolve } from 'node:path'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createGeminiBridgeSuite } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import type { AgentStreamEvent } from '@shared/index'
import { useAgentStore as desktop } from '@renderer/store/useAgentStore'
import { getAgentApi } from '@renderer/lib/ipcClient'

/** Exercise the actual offscreen window, including DOM state after native controls emit events. */
async function testProjectForm(bridge: ReturnType<typeof createGeminiBridgeSuite>, root: string): Promise<void> {
  const id = 'offline-form'
  const partition = 'offline-form-test'
  const local = bridge.sessionFactory.getOrCreateAccountSession(partition)
  const path = join(root, 'form.html')
  const target = pathToFileURL(path).href
  // Serve a completely synthetic nonlocal origin in memory; no network fallback.
  const remote = 'https://offline-form.invalid/page'
  local.protocol.handle('https', req => req.url === remote ? new Response(
    '<input aria-label="Notes" value="private-prefill"><select aria-label="Project"><option value="opaque-key">North</option></select>',
    { headers: { 'Content-Type': 'text/html' } }) : new Response(null, { status: 404 }))
  assert(await local.protocol.isProtocolHandled('https'))
  let outside = 0
  local.webRequest.onBeforeRequest((d, cb) => {
    const allow = d.url === target || d.url === remote || d.url === 'about:blank'
    if (!allow) outside++
    cb({ cancel: !allow })
  })
  const browser = new ControlledBrowserService({ sessionFactory: bridge.sessionFactory, partition, mockMode: false })
  writeFileSync(path, `<!doctype html><meta charset="utf-8">
    <button id="open" onclick="document.querySelector('dialog').showModal()">Open</button>
    <input type="password" value="private-fixture">
    <dialog><select id="wood">
      <option value="OAK">白橡</option><option value="WAL">胡桃</option>
      <option disabled value="OFF">Unavailable</option>
      <optgroup label="Group" disabled><option value="OLD">Old</option></optgroup>
    </select>
    <input type="date" value="2028-02-29" id="date">
    <input type="number" readonly value="5" id="fixed">
    <button disabled>delete</button>
    <button id="save" onclick="document.querySelector('dialog').close()">Save</button></dialog>
    <output id="log"></output><script>
      const wood = document.getElementById('wood')
      for (const name of ['input', 'change']) document.addEventListener(name, e => {
        if (e.target === wood) document.getElementById('log').textContent += name + ':' + wood.value + ';'
      })
    </script>`, { flag: 'wx' })
  const fill = (ref: string, value: string) => browser.fill(id, ref, value)
  try {
    const page = await browser.navigate(id, path)
    assert(!JSON.stringify(page).includes('private-fixture'))
    const dialog = await browser.click(id, '#open')
    assert(!dialog.interactiveElements.some(el => el.text === 'Open'))
    const dropdown = dialog.interactiveElements.find(el => el.tag === 'select')!
    assert.match(dropdown.text, /selected=OAK.*WAL:胡桃/)
    await assert.rejects(() => browser.click(id, '#open'), /dialog/)
    await assert.rejects(() => browser.click(id, 'button[disabled]'), /disabled/)
    await assert.rejects(() => fill('#fixed', '4'), /read-only/)
    await assert.rejects(() => fill('#date', '2028-02-30'), /invalid/i)
    const updated = await fill(dropdown.refId, 'WAL')
    assert.match(updated.textExcerpt, /input:WAL;change:WAL;/)
    assert(updated.interactiveElements.some(el => el.text.includes('2028-02-29')))
    await assert.rejects(() => fill('#wood', 'bad'), /option not found/i)
    for (const value of ['OLD', 'OFF']) await assert.rejects(() => fill('#wood', value), /disabled/)
    const current = await browser.snapshot(id)
    assert(current.interactiveElements.some(el => el.text.includes('selected=WAL')))
    assert.match((await fill('#wood', '白橡')).textExcerpt, /input:OAK;change:OAK;/)
    await browser.click(id, '#save')
    await assert.rejects(() => fill(dropdown.refId, 'WAL'), /not found/i)
    await assert.rejects(() => fill('#wood', 'WAL'), /hidden/)
    const external = await browser.navigate(id, remote)
    assert(external.interactiveElements.some(el => el.text === 'Notes'))
    assert(external.interactiveElements.some(el => el.text === 'Project'))
    assert.doesNotMatch(JSON.stringify(external), /opaque-key|private-prefill/)
    assert.equal(outside, 0)
    console.log('PASS: real browser -> local form, valid selects, rejected hidden/disabled/stale fields, no network')
  } finally {
    browser.dispose()
  }
}

// A deterministic local peer. It does not have filesystem or Node access. Responses
// must pass through the real composer, result rendering, ATCP parsing and policy.
function pageFixture(): void {
  const get = (id: string) => document.getElementById(id)!
  const textarea = get('editor') as HTMLTextAreaElement
  const key = 'offline-turn'
  get('send').onclick = () => {
    const raw = textarea.value
    const turn = Number(localStorage.getItem(key) ?? '0')
    const nonce = localStorage.getItem('nonce') || /\[ATCP:([a-z0-9]{4,12})/.exec(raw)?.[1] || ''
    const call = (id: string, tool: string, args: object) => [
      '<ag:call:' + nonce + ' id="' + id + '" name="' + tool + '">',
      '<ag:args:' + nonce + '>' + JSON.stringify(args) + '</ag:args:' + nonce + '>',
      '</ag:call:' + nonce + '>'
    ].join('\n')
    const batch = (...items: string[]) => ['<ag:batch:' + nonce + '>', ...items, '</ag:batch:' + nonce + '>'].join('\n')
    const test = (id: string) => call(id, 'run_command', {
      Cwd: 'demo', CommandLine: 'npm test', WaitMsBeforeAsync: 10000, toolSummary: 'Run the local arithmetic test'
    })
    const edit = (id: string, from: string, to: string) => call(id, 'edit_file', {
      Path: 'demo/math.cjs', Target: from, Replacement: to
    })
    let reply = 'Unexpected fixture state ' + turn
    if (turn === 0 && nonce && raw.includes('OFFLINE_PROJECT_CASE')) {
      localStorage.setItem('nonce', nonce)
      history.pushState({}, '', '/app/acbd12345678')
      reply = batch(call('inspect', 'read_file', { Path: 'demo/math.cjs' }), test('red'))
    } else if (turn === 1 && raw.includes('a-b') && raw.includes('arithmetic contract')) {
      reply = batch(edit('first', 'a-b', 'a*b'))
    } else if (turn === 2 && raw.includes('first')) {
      // A green claim must not be enough: this edit is deliberately wrong.
      reply = 'The implementation is done, all tests passed.'
    } else if (turn === 3 && raw.includes('[Auto Check]') && raw.includes('arithmetic contract')) {
      reply = batch(edit('repair', 'a*b', 'a+b'), test('green'))
    } else if (turn === 4 && raw.includes('green') && raw.includes('contract confirmed')) {
      reply = 'OFFLINE_VERIFIED'
    }
    localStorage.setItem(key, String(turn + 1))
    textarea.value = ''
    const query = document.createElement('user-query')
    query.textContent = raw
    const answer = document.createElement('message-content')
    answer.textContent = '正在分析'
    get('messages').append(query, answer)
    setTimeout(() => { answer.textContent = reply }, 2500)
  }
}

async function test(): Promise<void> {
  assert(process.argv.includes('--offline-agent-test'))
  assert.equal(process.platform, 'win32')
  const root = realpathSync.native(__dirname)
  assert(/^agent-test-[a-zA-Z0-9]{6}$/.test(basename(root)))
  const profile = join(root, 'profile')
  assert(process.argv.includes('--user-data-dir=' + profile))
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
  app.on('window-all-closed', () => {})
  await app.whenReady()
  for (const path of ['userData', 'sessionData'] as const) {
    assert.equal(realpathSync.native(app.getPath(path)), profile)
  }
  const dataDir = join(root, 'data')
  const home = join(root, 'home')
  const ws = join(root, 'project')
  const project = join(ws, 'demo')
  for (const dir of [home, project, dataDir]) mkdirSync(dir, { recursive: true })
  const source = join(project, 'math.cjs')
  const suite = join(project, 'verify.cjs')
  const original = [
    "const value = require('./math.cjs')(7, 5)",
    "require('node:fs').appendFileSync('attempts.log', value + ';')",
    "require('node:assert/strict').equal(value,12,'arithmetic contract')",
    "console.log('contract confirmed')"
  ].join('\n')
  writeFileSync(source, 'module.exports = (a,b) => a-b\n', { flag: 'wx' })
  writeFileSync(suite, original, { flag: 'wx' })
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'offline-probe', scripts: {test: 'node verify.cjs'} }), {flag: 'wx'})

  const win = new BrowserWindow({ show: false, width: 1200, height: 860 })
  const partition = 'persist:gemini-acct-default'
  const sandboxPage = session.fromPartition(partition)
  assert(sandboxPage.storagePath && resolve(sandboxPage.storagePath).startsWith(profile + '\\'))
  const homeUrl = 'https://gemini.google.com/app'
  const allowed = new Set([homeUrl, homeUrl + '/acbd12345678'])
  const html = '<!doctype html><meta charset="utf-8"><style>textarea,button,user-query,message-content{display:block;min-height:30px;min-width:80px;white-space:pre-wrap}</style>' +
    '<button aria-label="Google Account: Offline">Test</button><button aria-label="当前模式为 Hydrogen 低" data-test-id="bard-mode-menu-button">Hydrogen 低</button>' +
    '<div id="messages"></div><div class="input-area"><textarea id="editor" aria-label="问问 Gemini"></textarea><button id="send" aria-label="发送">Send</button></div>' +
    '<script>(' + pageFixture.toString() + ')()</script>'
  let expired = false
  let homeLoads = 0
  sandboxPage.protocol.handle('https', req => {
    if (!allowed.has(req.url) || req.method !== 'GET') return new Response(null, { status:404 })
    if (req.url === homeUrl) homeLoads++
    const page = expired ? html.replace('<button aria-label="Google Account: Offline">Test</button>',
      '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>') : html
    return new Response(page, { headers: {'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'"} })
  })
  sandboxPage.protocol.handle('http', () => new Response(null, { status:404 }))
  assert(await sandboxPage.protocol.isProtocolHandled('https'))
  // Exercise the same account-to-slot updates as the installed app. No remote
  // cookies, renderer injection or real Google requests are needed.
  let attached: DesktopAgentRuntime | undefined
  const bridge = createGeminiBridgeSuite({
    mockMode: false, getHostWindow: () => win, turnIdleTimeoutMs: 25000,
    persistence: { saveAccount: account => { attached?.store.upsertAccount(account) } },
    callbacks: {
      onAccountsChanged: accounts => attached?.emitStreamEvent({
        type: 'accounts:updated', accounts, slots: bridge.transport.listLiveSlots()
      })
    }
  })
  const active = bridge.accountPool.listAccounts()[0]!
  assert.equal(active.partition, partition)
  const runtime = new DesktopAgentRuntime({
    dataDir, defaultWorkspacePath: ws, customHomeDir: home, transport: bridge.transport, browserController: bridge.browserController,
    accountPoolAdapter: { listAccounts: () => bridge.accountPool.listAccounts() }, maxReactIterationsPerRun: 8
  })
  attached = runtime
  // The standalone runner has no renderer IPC. Bind the real workbench store
  // directly to this isolated runtime and forward its real stream events.
  const api = getAgentApi()
  api.createConversation = opts => runtime.createConversation(opts)
  api.getConversationDetail = id => runtime.getConversationDetail(id)
  api.getCustomizations = path => runtime.getCustomizations(path)
  api.listAccounts = () => runtime.listAccounts()
  api.sendUserMessage = message => runtime.sendUserMessage(message)
  api.toggleLiveDrawer = opts => runtime.toggleLiveDrawer(opts)
  const events: AgentStreamEvent[] = []
  let mounting: Promise<void> | undefined
  let mountedSlot: string | undefined
  const unsubscribe = runtime.subscribeStreamEvents(e => {
    events.push(e)
    desktop.getState().handleStreamEvent(structuredClone(e))
    const state = desktop.getState()
    if (!mounting && state.inspectorOpen && state.inspectorTab === 'live' && state.liveTargetSlotId) {
      mountedSlot = state.liveTargetSlotId
      mounting = api.toggleLiveDrawer({
        visible: true, slotId: mountedSlot, accountId: state.liveTargetAccountId,
        bounds: { x: 720, y: 35, width: 452, height: 770 }
      })
      void mounting.catch(() => {}) // surfaced at the assertion below
    }
  })
  try {
    assert(runtime.commandSandbox.isActive())
    const profile = await runtime.verifyAccountLogin(active.id)
    assert.equal(profile.status, 'ready')
    await desktop.getState().refreshAccounts()
    await desktop.getState().createNewConversation({ mode: 'normal', workspacePath: ws, model: '4-hydrogen@low' })
    const conv = desktop.getState().activeConversation!
    assert.equal(conv.workspacePath, ws)
    desktop.getState().setComposerDraft('OFFLINE_PROJECT_CASE: Fix the arithmetic implementation and run npm test in demo.')
    await desktop.getState().sendMessage()
    assert.equal(desktop.getState().composerDraft, '')
    assert.equal(desktop.getState().runningByConv[conv.id], true)
    const stop = Date.now() + 145_000
    const done = () => events.some(e => e.type === 'run:status' && !e.running)
    while (!done() && Date.now() < stop) {
      if (events.some(e => e.type === 'approval:requested' || e.type === 'question:requested' || e.type === 'captcha:alert')) {
        await runtime.abortConversation(conv.id)
        throw new Error('Unexpected confirmation; nothing approved')
      }
      await new Promise(r => setTimeout(r, 100))
    }
    const { messages, conversation } = await runtime.getConversationDetail(conv.id)
    const tools = messages.flatMap(m => m.toolCalls ?? [])
    const report = tools.find(t => t.runReport)?.runReport
    console.log('Tools:', tools.map(t => t.name + ':' + t.status).join(', '))
    console.log('Checks:', tools.filter(t => t.autoCheck).map(t => t.autoCheck?.phase).join(', '))
    assert(done(), 'End-to-end timeout')
    assert(mounting && mountedSlot, 'The first project turn did not open its own live slot')
    await mounting
    const firstSlot = events.findIndex(e => e.type === 'accounts:updated' &&
      e.slots.some(s => s.slotId === mountedSlot && s.conversationId === conv.id && s.ownerAgentId === 'primary'))
    const firstTool = events.findIndex(e => e.type === 'tool:updated')
    assert(firstSlot !== -1 && firstSlot < firstTool, 'Expected a primary web slot before the first tool')
    const rendered = desktop.getState()
    assert.equal(rendered.runningByConv[conv.id], false)
    assert.equal(rendered.recentRuns.find(r => r.conversationId === conv.id)?.outcome, 'finished')
    assert.deepEqual(rendered.messages.flatMap(m => m.toolCalls ?? []).find(t => t.runReport)?.runReport, report)
    console.log('PASS: desktop store -> matching Agent slot -> completion + same report in workbench')
    assert.equal(conversation.geminiChatId, 'acbd12345678')
    assert.equal(messages.filter(m => m.role === 'user').length, 1)
    assert.equal(messages.filter(m => m.role === 'assistant').at(-1)?.content.trim(), 'OFFLINE_VERIFIED')
    assert.equal(report?.outcome, 'finished')
    assert.equal(report.verification, 'verified')
    assert.deepEqual(report.files.map(f => f.displayPath), ['demo/math.cjs'])
    assert.deepEqual(report.commands.map(c => [c.status, !!c.stale]), [['failed',true],['passed',false]])
    assert.deepEqual(report.checks.map(c => [c.phase, !!c.stale]), [['failed',true]])
    assert(runtime.taskManager.listTasks(conv.id).every(t => t.sandboxed))
    assert.equal(readFileSync(source, 'utf8'), 'module.exports = (a,b) => a+b\n')
    assert.equal(readFileSync(suite, 'utf8'), original)
    assert.equal(readFileSync(join(project, 'attempts.log'), 'utf8'), '2;35;12;')
    console.log('PASS: offline web -> read -> npm red -> wrong edit -> automatic failure -> repair -> npm green, tests unchanged')
    await testProjectForm(bridge, root)
    // Change only the local test server. The mounted page deliberately keeps
    // its old "signed in" button and a synthetic draft, like a suspended SPA.
    const internals = bridge.transport as unknown as {
      slots: Map<string, { documentConfirmedAt?: number; view: { webContents: Electron.WebContents } }>
    }
    const tab = internals.slots.get(mountedSlot)!
    const wc = tab.view.webContents
    await wc.executeJavaScript("document.getElementById('editor').value = 'UNSENT_FIXTURE'")
    const initialUrl = wc.getURL()
    expired = true
    tab.documentConfirmedAt = Date.now() - 15 * 60_000
    const beforeRefresh = homeLoads
    const signedOut = await runtime.verifyAccountLogin(active.id)
    assert.equal(homeLoads, beforeRefresh + 1, 'expected one separate same-partition home check')
    assert.equal(signedOut.status, 'unauthenticated')
    assert.equal(signedOut.webPending, undefined)
    assert.equal(wc.getURL(), initialUrl)
    assert.equal(await wc.executeJavaScript("document.getElementById('editor').value"), 'UNSENT_FIXTURE')
    console.log('PASS: idle stale badge -> fresh signed-out homepage -> original editor and draft untouched')
  } finally {
    unsubscribe()
    attached = undefined
    const cleanup = await runtime.cleanupSandbox()
    await runtime.shutdown()
    await bridge.transport.flushProfileWrites()
    bridge.dispose()
    win.destroy()
    assert.deepEqual(cleanup.failed, [])
  }
}
test().then(() => app.exit(0), err => { console.error(err); app.exit(1) })
