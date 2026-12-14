import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { app, BrowserWindow, ipcMain } from 'electron'
import { IPC_CHANNELS, type MessageCursor } from '@shared/index'
import { createGeminiBridgeSuite } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'

// Serialized into the isolated test renderer. No network or user-supplied content.
async function navigateHistory() {
  const wait = async <T>(read: () => T, name: string): Promise<NonNullable<T>> => {
    const end = performance.now() + 8000
    do {
      const value = read()
      if (value) return value
      await new Promise(r => setTimeout(r, 25))
    } while (performance.now() < end)
    throw Error('Transcript: timed out waiting for ' + name)
  }
  const rows = () => Array.from(document.querySelectorAll<HTMLElement>('[data-message-id]'))
  const row = (i: number) => document.querySelector<HTMLElement>('[data-message-id="hist-' + i + '"]')
  const page = async (dir: string) => {
    const btn = await wait(() => document.querySelector<HTMLButtonElement>('[data-page="' + dir + '"]:not(:disabled)'), dir)
    btn.click()
  }
  const history = await wait(() => Array.from(document.querySelectorAll<HTMLElement>('.gda-session'))
    .find(el => el.title.split('\n')[0] === 'History-2000'), 'history')
  const started = performance.now()
  history.click()
  await wait(() => row(2000), 'tail')
  const initial = rows().length
  const anchor = await wait(() => row(1921), 'initial first row')
  const area = anchor.closest<HTMLElement>('.overflow-y-auto')!
  const bottom = () => Math.abs(area.scrollHeight - area.scrollTop - area.clientHeight) < 4
  const layoutMs = performance.now() - started
  await wait(bottom, 'initial scroll to latest')
  area.scrollTop = 0
  await new Promise(r => setTimeout(r, 150))
  const top = anchor.getBoundingClientRect().top
  await page('older')
  await wait(() => row(1849) && row(1921), 'older history')
  await wait(() => Math.abs(row(1921)!.getBoundingClientRect().top - top) <= 4, 'anchor position')
  const moved = Math.abs(row(1921)!.getBoundingClientRect().top - top)
  await page('newer')
  await wait(() => row(2000) && !row(1849), 'next page')
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))
  const field = await wait(() => Array.from(document.querySelectorAll('input'))
    .find(i => i.placeholder.includes('聊过的内容')), 'search palette')
  const phrase = '第 1201 条'
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, phrase)
  field.dispatchEvent(new Event('input', { bubbles: true }))
  const hit = await wait(() => Array.from(document.querySelectorAll('button'))
    .find(btn => btn.textContent?.includes(phrase)), 'search result')
  hit.click()
  await wait(() => {
    const found = row(1201)
    if (!found?.classList.contains('gda-flash')) return false
    const y = found.getBoundingClientRect().top
    const frame = area.getBoundingClientRect()
    return y >= frame.top && y < frame.bottom
  }, 'highlighted result in view')
  await page('latest')
  await wait(() => row(2000) && !row(1201) && bottom(), 'return to latest')
  return { initial, moved, layoutMs, final: rows().length }
}

async function probe() {
  assert(process.argv.includes('--offline-history'))
  await app.whenReady()
  assert.equal(resolve(app.getPath('userData')), join(__dirname, 'profile'))
  const ws = join(__dirname, 'workspace')
  mkdirSync(ws)
  const bridge = createGeminiBridgeSuite({ mockMode: true })
  const runtime = new DesktopAgentRuntime({
    dataDir: join(__dirname, 'state'), defaultWorkspacePath: ws, customHomeDir: __dirname,
    transport: bridge.transport, browserController: bridge.browserController
  })
  const db = runtime.store
  db.transaction(() => {
    for (const n of [0, 2000]) {
      const id = 'History-' + n
      db.createConversation({ id, title: id, workspacePath: ws, model: '4-neon@low', mode: 'goal' })
      for (let i = 1; i <= n; i++) db.insertMessage({
        conversationId: id, id: 'hist-' + i, agentName: 'primary', role: i % 2 ? 'user' : 'assistant', turnIndex: i,
        createdAt: new Date(1700000000000 + i * 1200).toISOString(),
        content: i % 2 ? '请检查这次改动并说明结果。第 ' + i + ' 条。' : '**检查 ' + i + '**\n\n- 完成文件核对。\n- 离线测试通过。'
      })
    }
  })
  let fetched = 0
  const handlers: Record<string, (...args: any[]) => unknown> = {
    listConversations: () => db.listConversations().sort((a, b) => a.id.localeCompare(b.id)),
    listAccounts: () => ({ accounts: [], slots: [], policy: db.getAntiBanPolicy() }),
    getCustomizations: () => ({ mcpServers: [], skills: [], rules: [], hooks: [] }),
    getActivityOverview: () => runtime.getActivityOverview(),
    getMessagePage: (id: string, cursor: MessageCursor) => runtime.getMessagePage(id, cursor),
    searchMessages: (q: string) => runtime.searchMessages(q),
    getConversationDetail: async (id: string) => {
      const result = await runtime.getConversationDetail(id)
      fetched = Math.max(fetched, result.messages.length)
      return result
    },
    getAutoCheckSettings: () => db.getAutoCheckSettings(),
    getExecutionPolicy: () => db.getExecutionPolicy(),
    getNotificationSettings: () => db.getNotificationSettings(),
    getMemorySettings: () => db.getMemorySettings(),
    toggleLiveDrawer: () => ({})
  }
  for (const [key, channel] of Object.entries(IPC_CHANNELS)) {
    if (key !== 'streamEvent') ipcMain.handle(channel, (_event, ...args) => handlers[key]?.(...args))
  }
  const product = join(process.cwd(), 'out')
  const win = new BrowserWindow({
    show: false, width: 1520, height: 940, webPreferences: {
      preload: join(product, 'preload', 'uiPreload.cjs'), sandbox: false,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  })
  try {
    const wc = win.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, cb) => cb({ cancel: true }))
    await win.loadFile(join(product, 'renderer', 'index.html'))
    const result = await wc.executeJavaScript('(' + navigateHistory.toString() + ')()')
    assert.equal(result.initial, 80)
    assert.equal(result.final, 80)
    assert.equal(fetched, 80)
    assert(result.moved <= 4)
    console.log('PASS Electron history: 2000 messages, paging, anchor, search and tail', JSON.stringify(result))
  } finally {
    win.destroy()
    await runtime.shutdown()
    bridge.dispose()
  }
}

probe().then(() => app.exit(0), err => { console.error(err); app.exit(1) })
