import { app, BrowserWindow, WebContentsView } from 'electron'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createGeminiBridgeSuite } from '@main/bridge'

// Same transport, DOM preflight and preload as desktop. All requests stay in an
// isolated Chromium partition with local protocol handlers. No real web service.
async function test() {
  assert(process.argv.includes('--offline-parked-goal'))
  await app.whenReady()
  const compact = process.argv.includes('--compact-home')
  assert.equal(resolve(app.getPath('userData')), join(__dirname, compact ? 'compact' : 'parked'))
  const win = new BrowserWindow({ show: false, width: 468, height: 790 })
  let shown = false
  win.on('show', () => { shown = true })
  const bridge = createGeminiBridgeSuite({ mockMode: false, getHostWindow: () => win })
  const account = bridge.accountPool.listAccounts()[0]!
  const partition = bridge.sessionFactory.getOrCreateAccountSession(account.partition)
  const home = 'https://gemini.google.com/app'
  const cid = 'abc123456def'
  const chat = home + '/' + cid
  const pages: string[] = []
  // An account control and an editor can be present even when layout never
  // advances past the first animation frame. Only mount the picker after three.
  const html = `<!doctype html><meta charset="utf-8"><title>waiting</title>
    <button id="account" aria-label="Google 账号：测试">A</button>
    <button id="mode" aria-haspopup="menu" hidden>Gemini Neon Low</button>
    <main><div class="input-area"><textarea aria-label="问问 Gemini"></textarea></div></main>
    <script>
      const requiresDesktop = ${compact} && location.href === '${home}'
      const badge = document.getElementById('account')
      if (requiresDesktop) badge.removeAttribute('aria-label')
      let frames = 0
      function draw() {
        if (++frames < 3) { requestAnimationFrame(draw); return }
        document.getElementById('mode').hidden = false
        if (requiresDesktop && innerWidth >= 1024) badge.setAttribute('aria-label', 'Google 账号：测试')
        document.title = 'painted'
      }
      requestAnimationFrame(draw)
    </script>`
  partition.protocol.handle('https', request => {
    if (request.method !== 'GET' || ![home, chat].includes(request.url)) return new Response(null, { status: 404 })
    pages.push(request.url)
    return new Response(html, { headers: {
      'Content-Type': 'text/html;charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'"
    } })
  })
  partition.protocol.handle('http', () => new Response(null, { status: 404 }))
  const expectRendered = async (url: string) => {
    const until = Date.now() + 5_000
    do {
      const view = win.contentView.children.find(v => v instanceof WebContentsView && !v.webContents.isDestroyed() &&
        v.webContents.getURL() === url) as WebContentsView | undefined
      if (view && view.webContents.getTitle() === 'painted') {
        assert(view.getBounds().x + view.getBounds().width < 0)
        if (compact && url === home) assert(view.getBounds().width >= 1024)
        assert(!view.webContents.isBeingCaptured())
        return
      }
      await new Promise(resolve => setTimeout(resolve, 70))
    } while (Date.now() < until)
    assert.fail('Parked ' + (url === home ? 'home' : 'bound chat') + ' never painted its third frame')
  }
  try {
    assert(await bridge.transport.confirmGoalAccount(account.id, () => true))
    await expectRendered(home)
    const lease = await bridge.transport.acquireSession({
      conversationId: 'offline-parked', resumeChatId: cid, ownerAgentId: 'primary', model: '4-neon@low',
      waitForGoalPicker: true, preferredAccountId: account.id, strictAccount: true
    })
    await expectRendered(chat)
    const reading = await bridge.transport.verifySessionModel(lease.slotId)
    assert(reading.effort === 'low' && reading.effortVerified && /neon/i.test(reading.model))
    assert.deepEqual(pages, [home, chat])
    assert(!shown && !win.isVisible())
    await bridge.transport.releaseSession(lease.slotId, true)
    console.log(compact ? 'PASS cold account: badge gated on desktop layout and a real frame, verified parked home, same tab, no submit' :
      'PASS Electron parked goal: home + bound chat painted and Low verified, no drawer, no submit')
  } finally {
    bridge.dispose()
    if (!win.isDestroyed()) win.destroy()
  }
}
test().then(() => app.exit(0), err => { console.error(err); app.exit(1) })
