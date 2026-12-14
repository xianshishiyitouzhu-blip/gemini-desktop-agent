import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { BrowserWindow } from 'electron'
import type {
  BrowserActionSnapshot,
  BrowserRecordingResult,
  BrowserTabInfo,
  IBrowserController
} from '@shared/contracts/transport'
import { keyEventsFor } from './browserKeys'
import { buildApng } from './apng'
import type { StealthSessionFactory } from './StealthSessionFactory'
import { normalizeBrowserUrl } from './browserUrls'

export interface ControlledBrowserServiceOptions {
  sessionFactory: StealthSessionFactory
  getHostWindow?: () => BrowserWindow | null
  partition?: string
  viewport?: { width: number; height: number }
  navigationTimeoutMs?: number
  mockMode?: boolean
}

interface ControlledBrowserTab {
  sessionId: string
  /**
   * A window that is never shown and draws off screen: unlike a view parked outside the app
   * window, its page counts as visible, so screenshots, recordings and hover work
   */
  view: BrowserWindow | null
  lastUrl: string
  lastTitle: string
  /** Console errors and failed loads since the last navigation */
  consoleErrors: string[]
}

interface BrowserSessionState {
  tabs: ControlledBrowserTab[]
  active: number
}

const MAX_TABS_PER_SESSION = 8

/** A recording keeps a frame a second (and one after each action), at most this many */
const MAX_RECORDING_FRAMES = 150
const RECORDING_FRAME_WIDTH = 640
/** A pause longer than this plays shorter in the replay */
const MAX_FRAME_DELAY_MS = 2500

interface BrowserRecording {
  frames: Array<{ png: Buffer; at: number }>
  startedAt: number
  timer: ReturnType<typeof setInterval> | null
  capturing: boolean
  truncated: boolean
}

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

const MAX_CONSOLE_ERRORS = 30

/** Development noise that says nothing about whether the page works */
const CONSOLE_NOISE_RE =
  /favicon\.ico|\[vite\]|\[hmr\]|\[webpack-dev-server\]|React DevTools|source ?map|Electron Security Warning/i

function rememberConsoleError(tab: ControlledBrowserTab, text: string): void {
  const line = text.replace(/\s+/g, ' ').trim().slice(0, 500)
  if (!line || CONSOLE_NOISE_RE.test(line) || tab.consoleErrors.includes(line)) return
  if (tab.consoleErrors.length >= MAX_CONSOLE_ERRORS) return
  tab.consoleErrors.push(line)
}

function shortSource(sourceId: string): string {
  try {
    const url = new URL(sourceId)
    return url.pathname.split('/').filter(Boolean).pop() || url.host || sourceId
  } catch {
    return sourceId.split(/[\\/]/).pop() || sourceId
  }
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 }

/**
 * Controlled browser (hidden windows that draw off screen, several tabs per session) implementing `IBrowserController`
 * for the `browser` subagent and general web research workflows.
 *
 * Security & Anti-Bot Discipline:
 * - Strictly detects CAPTCHA / anti-bot gates (`reCAPTCHA`, `hCaptcha`, `Cloudflare Turnstile`, `/sorry/`).
 * - When `captchaDetected === true`, immediately halts automated click/fill interactions and reports
 *   the gated snapshot back to the caller without ever attempting to solve or bypass the challenge.
 */
export class ControlledBrowserService implements IBrowserController {
  private readonly sessionFactory: StealthSessionFactory
  private readonly hostWindowGetter: () => BrowserWindow | null
  private explicitHostWindow: BrowserWindow | null = null
  private readonly partition: string
  private readonly viewport: { width: number; height: number }
  private readonly navigationTimeoutMs: number
  private readonly isMock: boolean
  private readonly sessions = new Map<string, BrowserSessionState>()
  private readonly recordings = new Map<string, BrowserRecording>()

  constructor(opts: ControlledBrowserServiceOptions) {
    this.sessionFactory = opts.sessionFactory
    this.hostWindowGetter = opts.getHostWindow ?? (() => this.explicitHostWindow)
    this.partition = opts.partition ?? 'persist:gda-controlled-browser'
    this.viewport = opts.viewport ?? DEFAULT_VIEWPORT
    this.navigationTimeoutMs = opts.navigationTimeoutMs ?? 20_000
    this.isMock = opts.mockMode ?? process.env.GDA_MOCK_TRANSPORT === '1'
  }

  /** The app window: hand-off windows open over it */
  public setHostWindow(win: BrowserWindow | null): void {
    this.explicitHostWindow = win
  }

  public dispose(): void {
    for (const sessionId of Array.from(this.sessions.keys())) {
      void this.closeSession(sessionId)
    }
  }

  public async navigate(sessionId: string, url: string): Promise<BrowserActionSnapshot> {
    const normalizedUrl = normalizeBrowserUrl(url)
    const tab = this.getOrCreateTab(sessionId)
    tab.consoleErrors = []

    if (this.isMock || !tab.view) {
      tab.lastUrl = normalizedUrl
      tab.lastTitle = `Mock Page (${normalizedUrl})`
      return {
        url: normalizedUrl,
        title: tab.lastTitle,
        interactiveElements: [
          {
            refId: 'e1',
            tag: 'a',
            role: 'link',
            text: 'More information',
            selector: '[data-gda-ref="e1"]'
          }
        ],
        textExcerpt: `Mock rendered content for ${normalizedUrl}`,
        captchaDetected: false,
        consoleErrors: []
      }
    }

    await Promise.race([
      tab.view.webContents.loadURL(normalizedUrl),
      new Promise<void>((resolve) => setTimeout(resolve, this.navigationTimeoutMs))
    ]).catch(() => {
      // Proceed to snapshot even on partial subresource load error
    })

    await sleep(300)
    return this.snapshot(sessionId)
  }

  public async snapshot(sessionId: string): Promise<BrowserActionSnapshot> {
    const tab = this.getOrCreateTab(sessionId)
    if (this.isMock || !tab.view) {
      return {
        url: tab.lastUrl || 'about:blank',
        title: tab.lastTitle || 'Blank',
        interactiveElements: [],
        textExcerpt: '',
        captchaDetected: false,
        consoleErrors: [...tab.consoleErrors]
      }
    }

    const rawSnap = (await tab.view.webContents.executeJavaScript(SNAPSHOT_PAGE_SCRIPT, true)) as
      | BrowserActionSnapshot
      | undefined

    if (!rawSnap) {
      return {
        url: tab.view.webContents.getURL(),
        title: tab.view.webContents.getTitle(),
        interactiveElements: [],
        textExcerpt: '',
        captchaDetected: false,
        consoleErrors: [...tab.consoleErrors]
      }
    }

    tab.lastUrl = rawSnap.url
    tab.lastTitle = rawSnap.title
    if (this.recordings.has(sessionId)) void this.captureFrame(sessionId)
    return { ...rawSnap, consoleErrors: [...tab.consoleErrors] }
  }

  public async click(sessionId: string, selectorOrRef: string): Promise<BrowserActionSnapshot> {
    const preSnap = await this.snapshot(sessionId)
    if (preSnap.captchaDetected) {
      return {
        ...preSnap,
        textExcerpt: `[BLOCKED: Page is gated by a CAPTCHA / human verification challenge. Automated click halted.]\n${preSnap.textExcerpt}`
      }
    }

    const tab = this.getOrCreateTab(sessionId)
    if (this.isMock || !tab.view) {
      return preSnap
    }

    const cssSelector = normalizeSelectorOrRef(selectorOrRef)
    const clicked = (await tab.view.webContents.executeJavaScript(
      buildClickScript(cssSelector),
      true
    )) as { ok: boolean; error?: string }

    if (!clicked?.ok) {
      throw new Error(clicked?.error ?? `Element not found or not visible: ${selectorOrRef}`)
    }

    await sleep(450)
    return this.snapshot(sessionId)
  }

  public async fill(
    sessionId: string,
    selectorOrRef: string,
    value: string
  ): Promise<BrowserActionSnapshot> {
    const preSnap = await this.snapshot(sessionId)
    if (preSnap.captchaDetected) {
      return {
        ...preSnap,
        textExcerpt: `[BLOCKED: Page is gated by a CAPTCHA / human verification challenge. Automated fill halted.]\n${preSnap.textExcerpt}`
      }
    }

    const tab = this.getOrCreateTab(sessionId)
    if (this.isMock || !tab.view) {
      return preSnap
    }

    const cssSelector = normalizeSelectorOrRef(selectorOrRef)
    const filled = (await tab.view.webContents.executeJavaScript(
      buildFillScript(cssSelector, value),
      true
    )) as { ok: boolean; error?: string }

    if (!filled?.ok) {
      throw new Error(filled?.error ?? `Editable input element not found: ${selectorOrRef}`)
    }

    await sleep(250)
    return this.snapshot(sessionId)
  }

  public async scroll(
    sessionId: string,
    direction: 'up' | 'down',
    pixels = 600
  ): Promise<BrowserActionSnapshot> {
    const tab = this.getOrCreateTab(sessionId)
    if (!this.isMock && tab.view) {
      const deltaY = direction === 'down' ? Math.abs(pixels) : -Math.abs(pixels)
      await tab.view.webContents.executeJavaScript(
        `window.scrollBy({ top: ${deltaY}, left: 0, behavior: 'instant' });`,
        true
      )
      await sleep(200)
    }
    return this.snapshot(sessionId)
  }

  public async captureScreenshot(
    sessionId: string,
    savePath: string
  ): Promise<{ savedPath: string }> {
    const tab = this.getOrCreateTab(sessionId)
    mkdirSync(dirname(savePath), { recursive: true })

    if (this.isMock || !tab.view) {
      // Write a valid 1x1 transparent PNG in mock mode
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64'
      )
      writeFileSync(savePath, tinyPng)
      return { savedPath: savePath }
    }

    const nativeImg = await tab.view.webContents.capturePage()
    writeFileSync(savePath, nativeImg.toPNG())
    return { savedPath: savePath }
  }

  public async closeSession(sessionId: string): Promise<void> {
    const rec = this.recordings.get(sessionId)
    if (rec?.timer) clearInterval(rec.timer)
    this.recordings.delete(sessionId)
    const state = this.sessions.get(sessionId)
    if (!state) return
    this.sessions.delete(sessionId)
    for (const tab of state.tabs) this.destroyTab(tab)
  }

  private destroyTab(tab: ControlledBrowserTab): void {
    if (tab.view && !tab.view.isDestroyed()) {
      try {
        tab.view.destroy()
      } catch {
        // Ignore teardown race
      }
    }
  }

  private isAlive(tab: ControlledBrowserTab | undefined): tab is ControlledBrowserTab {
    return Boolean(tab && (this.isMock || (tab.view && !tab.view.isDestroyed() && !tab.view.webContents.isDestroyed())))
  }

  /** The session's active tab, made when there is none (or it was closed under us) */
  private getOrCreateTab(sessionId: string): ControlledBrowserTab {
    const state = this.sessions.get(sessionId)
    const current = state?.tabs[state.active]
    if (this.isAlive(current)) return current
    const tab = this.createTab(sessionId)
    if (!state) this.sessions.set(sessionId, { tabs: [tab], active: 0 })
    else if (current) state.tabs[state.active] = tab
    else {
      state.tabs.push(tab)
      state.active = state.tabs.length - 1
    }
    return tab
  }

  private createTab(sessionId: string): ControlledBrowserTab {
    if (this.isMock) {
      return { sessionId, view: null, lastUrl: 'about:blank', lastTitle: 'Blank', consoleErrors: [] }
    }

    const ses = this.sessionFactory.getOrCreateAccountSession(this.partition, {
      sanitizeUserAgent: true
    })

    const view = new BrowserWindow({
      show: false,
      width: this.viewport.width,
      height: this.viewport.height,
      useContentSize: true,
      skipTaskbar: true,
      webPreferences: {
        session: ses,
        offscreen: true,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    })
    // Pages change slowly for an agent; fewer frames keep the off-screen drawing cheap
    view.webContents.setFrameRate(10)
    view.webContents.setBackgroundThrottling(false)
    view.webContents.setAudioMuted(true)
    const tab: ControlledBrowserTab = {
      sessionId,
      view,
      lastUrl: 'about:blank',
      lastTitle: '',
      consoleErrors: []
    }
    view.webContents.setWindowOpenHandler(({ url }) => {
      // A link that opens a new window opens a new tab of the session
      if (/^https?:\/\//i.test(url)) void this.newTab(sessionId, url).catch(() => {})
      return { action: 'deny' }
    })
    this.watchPageErrors(tab, view)
    return tab
  }

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  public async listTabs(sessionId: string): Promise<BrowserTabInfo[]> {
    const state = this.sessions.get(sessionId)
    if (!state) return []
    return state.tabs.map((tab, index) => {
      const live = !this.isMock && tab.view && !tab.view.webContents.isDestroyed()
      return {
        index,
        url: live ? tab.view!.webContents.getURL() || tab.lastUrl : tab.lastUrl,
        title: live ? tab.view!.webContents.getTitle() || tab.lastTitle : tab.lastTitle,
        active: index === state.active
      }
    })
  }

  public async newTab(sessionId: string, url?: string): Promise<BrowserActionSnapshot> {
    let state = this.sessions.get(sessionId)
    if (state && state.tabs.length >= MAX_TABS_PER_SESSION) {
      throw new Error(`最多开 ${MAX_TABS_PER_SESSION} 个标签页，先关掉一些（browser_tabs action "close"）。`)
    }
    const tab = this.createTab(sessionId)
    if (!state) {
      state = { tabs: [], active: 0 }
      this.sessions.set(sessionId, state)
    }
    state.tabs.push(tab)
    state.active = state.tabs.length - 1
    if (url && url.trim()) return this.navigate(sessionId, url)
    return this.snapshot(sessionId)
  }

  public async switchTab(sessionId: string, index: number): Promise<BrowserActionSnapshot> {
    const state = this.sessions.get(sessionId)
    if (!state || !state.tabs[index]) throw new Error(`没有第 ${index} 个标签页（用 browser_tabs action "list" 看有哪些）。`)
    state.active = index
    return this.snapshot(sessionId)
  }

  public async closeTab(sessionId: string, index: number): Promise<BrowserTabInfo[]> {
    const state = this.sessions.get(sessionId)
    const tab = state?.tabs[index]
    if (!state || !tab) throw new Error(`没有第 ${index} 个标签页。`)
    state.tabs.splice(index, 1)
    this.destroyTab(tab)
    if (state.tabs.length === 0) {
      this.sessions.delete(sessionId)
      return []
    }
    if (state.active >= index) state.active = Math.max(0, state.active - 1)
    return this.listTabs(sessionId)
  }

  // ---------------------------------------------------------------------------
  // Keys and hover (through the page's DevTools protocol: the user's window keeps the focus)
  // ---------------------------------------------------------------------------

  private async cdp(tab: ControlledBrowserTab, method: string, params: Record<string, unknown>): Promise<unknown> {
    const dbg = tab.view!.webContents.debugger
    if (!dbg.isAttached()) dbg.attach('1.3')
    return dbg.sendCommand(method, params)
  }

  public async pressKey(sessionId: string, key: string, selectorOrRef?: string): Promise<BrowserActionSnapshot> {
    const events = keyEventsFor(key)
    const preSnap = await this.snapshot(sessionId)
    if (preSnap.captchaDetected) {
      return {
        ...preSnap,
        textExcerpt: `[BLOCKED: Page is gated by a CAPTCHA / human verification challenge. Automated key press halted.]\n${preSnap.textExcerpt}`
      }
    }
    const tab = this.getOrCreateTab(sessionId)
    if (this.isMock || !tab.view) return preSnap
    if (selectorOrRef?.trim()) {
      const focused = (await tab.view.webContents.executeJavaScript(
        buildFocusScript(normalizeSelectorOrRef(selectorOrRef)),
        true
      )) as { ok: boolean; error?: string }
      if (!focused?.ok) throw new Error(focused?.error ?? `Element not found: ${selectorOrRef}`)
    }
    for (const event of events) await this.cdp(tab, 'Input.dispatchKeyEvent', event)
    await sleep(300)
    return this.snapshot(sessionId)
  }

  public async hover(sessionId: string, selectorOrRef: string): Promise<BrowserActionSnapshot> {
    const tab = this.getOrCreateTab(sessionId)
    if (this.isMock || !tab.view) return this.snapshot(sessionId)
    const point = (await tab.view.webContents.executeJavaScript(
      buildPointScript(normalizeSelectorOrRef(selectorOrRef)),
      true
    )) as { ok: boolean; x?: number; y?: number; error?: string }
    if (!point?.ok || point.x === undefined || point.y === undefined) {
      throw new Error(point?.error ?? `Element not found or not visible: ${selectorOrRef}`)
    }
    await this.cdp(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' })
    await sleep(350)
    return this.snapshot(sessionId)
  }

  // ---------------------------------------------------------------------------
  // Recording: a frame a second and after each action, joined into an animated PNG on stop
  // ---------------------------------------------------------------------------

  public isRecording(sessionId: string): boolean {
    return this.recordings.has(sessionId)
  }

  public async startRecording(sessionId: string): Promise<void> {
    if (this.recordings.has(sessionId)) return
    const rec: BrowserRecording = { frames: [], startedAt: Date.now(), timer: null, capturing: false, truncated: false }
    this.recordings.set(sessionId, rec)
    await this.captureFrame(sessionId)
    rec.timer = setInterval(() => void this.captureFrame(sessionId), 1000)
  }

  /** Stops the recording and saves the replay; null when there was none (or nothing was shown) */
  public async stopRecording(sessionId: string, savePath: string): Promise<BrowserRecordingResult | null> {
    const rec = this.recordings.get(sessionId)
    if (!rec) return null
    if (rec.timer) clearInterval(rec.timer)
    rec.timer = null
    while (rec.capturing) await sleep(50)
    await this.captureFrame(sessionId, true)
    this.recordings.delete(sessionId)
    if (rec.frames.length === 0) return null
    const frames = rec.frames.map((f, i) => {
      const next = rec.frames[i + 1]
      const delayMs = next ? Math.min(MAX_FRAME_DELAY_MS, Math.max(100, next.at - f.at)) : 1500
      return { png: f.png, delayMs }
    })
    mkdirSync(dirname(savePath), { recursive: true })
    writeFileSync(savePath, buildApng(frames))
    const last = rec.frames[rec.frames.length - 1]!
    return {
      savedPath: savePath,
      frames: rec.frames.length,
      seconds: Math.round((last.at - rec.startedAt) / 1000),
      truncated: rec.truncated
    }
  }

  private async captureFrame(sessionId: string, force = false): Promise<void> {
    const rec = this.recordings.get(sessionId)
    if (!rec || (rec.capturing && !force)) return
    if (rec.frames.length >= MAX_RECORDING_FRAMES) {
      rec.truncated = true
      if (rec.timer) clearInterval(rec.timer)
      rec.timer = null
      return
    }
    const state = this.sessions.get(sessionId)
    const tab = state?.tabs[state.active]
    if (!tab) return
    rec.capturing = true
    try {
      let png: Buffer
      if (this.isMock || !tab.view) {
        png = Buffer.from(TINY_PNG_BASE64, 'base64')
      } else {
        if (tab.view.webContents.isDestroyed()) return
        const img = await tab.view.webContents.capturePage()
        if (img.isEmpty()) return
        const height = Math.round((RECORDING_FRAME_WIDTH * this.viewport.height) / this.viewport.width)
        png = img.resize({ width: RECORDING_FRAME_WIDTH, height, quality: 'good' }).toPNG()
      }
      const prev = rec.frames[rec.frames.length - 1]
      // An unchanged page only makes the previous frame stay longer
      if (prev && prev.png.equals(png)) return
      rec.frames.push({ png, at: Date.now() })
    } catch {
      // A page between loads gives no picture; the next tick tries again
    } finally {
      rec.capturing = false
    }
  }

  // ---------------------------------------------------------------------------
  // Handing the page to the user (sign-in, a human check): a window of its own, until they close it
  // ---------------------------------------------------------------------------

  public async showForUser(
    sessionId: string,
    opts: { message: string; signal?: AbortSignal; timeoutMs?: number }
  ): Promise<BrowserActionSnapshot> {
    const tab = this.getOrCreateTab(sessionId)
    if (this.isMock || !tab.view) return this.snapshot(sessionId)
    const startUrl = tab.view.webContents.getURL()
    // The same browser profile as the agent's tabs: what the user signs in to, the agent is signed in to
    const ses = this.sessionFactory.getOrCreateAccountSession(this.partition, { sanitizeUserAgent: true })
    const host = this.hostWindowGetter()
    const win = new BrowserWindow({
      width: this.viewport.width,
      height: this.viewport.height,
      useContentSize: true,
      title: opts.message,
      autoHideMenuBar: true,
      show: false,
      webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true }
    })
    if (host && !host.isDestroyed()) {
      const [hx, hy] = host.getPosition()
      win.setPosition((hx ?? 0) + 40, (hy ?? 0) + 40)
    }
    win.on('page-title-updated', (e) => e.preventDefault())
    // Sign-in pop-ups ("Sign in with Google") open as real windows the user sees
    win.webContents.setWindowOpenHandler(() => ({
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        webPreferences: { session: ses, contextIsolation: true, nodeIntegration: false, sandbox: true }
      }
    }))
    let lastUrl = startUrl
    const noteUrl = () => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) lastUrl = win.webContents.getURL() || lastUrl
    }
    win.webContents.on('did-navigate', noteUrl)
    win.webContents.on('did-navigate-in-page', noteUrl)

    const closed = new Promise<void>((resolveWait) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
        resolveWait()
      }
      const onAbort = () => {
        noteUrl()
        if (!win.isDestroyed()) win.close()
        finish()
      }
      const timer = setTimeout(onAbort, opts.timeoutMs ?? 15 * 60_000)
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      win.on('close', noteUrl)
      win.on('closed', finish)
    })
    if (/^(?:https?|file):/i.test(startUrl)) void win.loadURL(startUrl).catch(() => {})
    win.show()
    win.focus()
    await closed

    // The agent's tab picks up where the user left off (and with their sign-in)
    if (/^(?:https?|file):/i.test(lastUrl)) return this.navigate(sessionId, lastUrl)
    return this.snapshot(sessionId)
  }

  /** Collects what a developer would see in red in DevTools: console errors, failed loads, crashes. */
  private watchPageErrors(tab: ControlledBrowserTab, view: BrowserWindow): void {
    // Electron 36 passes one event object; older versions passed (event, level, message, line, sourceId)
    view.webContents.on('console-message', (...args: unknown[]) => {
      const event = args[0] as { level?: unknown; message?: unknown; lineNumber?: unknown; sourceId?: unknown }
      const level =
        typeof event?.level === 'string' ? event.level : args[1] === 3 ? 'error' : String(args[1] ?? '')
      if (level !== 'error') return
      const message = typeof event?.message === 'string' ? event.message : String(args[2] ?? '')
      const sourceId = typeof event?.sourceId === 'string' ? event.sourceId : String(args[4] ?? '')
      const line = typeof event?.lineNumber === 'number' ? event.lineNumber : Number(args[3] ?? 0)
      const where = sourceId && !/^(?:about|chrome|devtools):/i.test(sourceId) ? ` (${shortSource(sourceId)}:${line})` : ''
      rememberConsoleError(tab, `${message}${where}`)
    })
    view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 is a navigation replaced by another one, not a failure
      if (errorCode === -3) return
      rememberConsoleError(
        tab,
        `${isMainFrame ? 'Page' : 'Frame'} failed to load: ${validatedURL} (${errorDescription}, ${errorCode})`
      )
    })
    view.webContents.on('render-process-gone', (_event, details) => {
      rememberConsoleError(tab, `The page crashed (${details.reason})`)
    })
  }

}

function normalizeSelectorOrRef(raw: string): string {
  const trimmed = raw.trim()
  if (/^e\d+$/i.test(trimmed)) {
    return `[data-gda-ref="${trimmed.toLowerCase()}"]`
  }
  const bracketRef = /^\[?ref=(e\d+)\]?$/i.exec(trimmed)
  if (bracketRef) {
    return `[data-gda-ref="${bracketRef[1]!.toLowerCase()}"]`
  }
  return trimmed
}

/** Shared by snapshots and actions. A background control behind a modal is not interactive. */
const CONTROL_STATE = `
  const visible = (el) => {
    if (!(el instanceof HTMLElement) || !el.isConnected || el.closest('[inert]')) return false;
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 2 || rect.height <= 2) return false;
    const modal = document.querySelector('dialog:modal');
    return !modal || !!el.closest('dialog:modal');
  };
  const disabled = (el) => el.matches(':disabled') || !!el.closest('[aria-disabled="true"]');
  const sensitive = (el) => el instanceof HTMLInputElement && (
    el.type === 'password' || el.type === 'file' ||
    /(?:password|one-time-code|cc-number|cc-csc)/i.test(el.autocomplete)
  );
`

const SNAPSHOT_PAGE_SCRIPT = `(() => {
  ${CONTROL_STATE}

  const isVisible = (el) => {
    if (!el || !(el instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };

  // Strict read-only CAPTCHA / anti-bot challenge detection
  const captchaSelectors = [
    'iframe[src*="recaptcha"]',
    'iframe[src*="hcaptcha.com"]',
    'iframe[src*="challenges.cloudflare.com"]',
    '#challenge-running',
    '#cf-challenge-running',
    '[id*="cf-turnstile"]',
    '.g-recaptcha',
    '.h-captcha',
    'form[action*="/sorry/index"]'
  ];
  let captchaDetected = false;
  for (const sel of captchaSelectors) {
    const el = document.querySelector(sel);
    if (el && isVisible(el)) {
      captchaDetected = true;
      break;
    }
  }
  if (!captchaDetected) {
    const titleAndBody = (document.title + ' ' + (document.body ? document.body.innerText.slice(0, 1500) : '')).toLowerCase();
    if (
      titleAndBody.includes('verify you are human') ||
      titleAndBody.includes('just a moment...') && document.querySelector('script[src*="challenge-platform"]')
    ) {
      captchaDetected = true;
    }
  }

  const candidates = Array.from(
    document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [role="link"], [contenteditable="true"]')
  ).filter(visible);

  const interactiveElements = [];
  // Stable while this document lives. Never leave a hidden, previously open
  // dialog with the same lookup handle as a newly opened form.
  const key = Symbol.for('gda.browser.elementRefs');
  const refs = document[key] || (document[key] = { next: 1, ids: new WeakMap() });
  // Expose literal option keys and current form values only on project pages.
  // Remote pages can contain autofilled values or opaque account identifiers.
  const projectPage = location.protocol === 'file:' ||
    (['http:', 'https:'].includes(location.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname));
  const shown = new Set(candidates.slice(0, 80));
  document.querySelectorAll('[data-gda-ref]').forEach(el => {
    if (!shown.has(el)) el.removeAttribute('data-gda-ref');
  });
  const compact = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  for (const el of shown) {
    if (!refs.ids.has(el)) refs.ids.set(el, 'e' + refs.next++);
    const refId = refs.ids.get(el);
    if (el.getAttribute('data-gda-ref') !== refId) el.setAttribute('data-gda-ref', refId);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || undefined;
    const prefix = disabled(el) ? '[disabled] ' : el.readOnly ? '[readonly] ' : '';
    const label = compact(el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
      el.getAttribute('title') || el.labels?.[0]?.childNodes?.[0]?.textContent || el.name || el.id);
    let rawLabel;
    if (sensitive(el)) {
      rawLabel = '[private field]';
    } else if (!projectPage && (el instanceof HTMLSelectElement || el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement)) {
      rawLabel = label;
    } else if (el instanceof HTMLSelectElement) {
      const choices = Array.from(el.options).slice(0, 12).map(o =>
        (disabled(o) ? '(disabled)' : '') + compact(o.value).slice(0, 40) + ':' + compact(o.label).slice(0, 44)
      );
      rawLabel = label.slice(0, 40) + ' selected=' + compact(el.value).slice(0, 42) +
        ' options=' + choices.join(' | ') + (el.length > 12 ? ' …' : '');
    } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const check = el.type === 'checkbox' || el.type === 'radio';
      rawLabel = label + (check ? ' checked=' + el.checked : (el.value ? ' value=' + compact(el.value) : ''));
    } else {
      rawLabel = compact(el.innerText) || label;
    }
    interactiveElements.push({
      refId, tag, role, text: (prefix + rawLabel).slice(0, tag === 'select' ? 300 : 100),
      selector: '[data-gda-ref="' + refId + '"]'
    });
  }

  const bodyText = document.body ? (document.body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, 4500) : '';

  return {
    url: window.location.href,
    title: document.title || '',
    interactiveElements,
    textExcerpt: bodyText,
    captchaDetected
  };
})();`

function buildClickScript(selector: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || !(el instanceof HTMLElement)) {
      return { ok: false, error: 'Element not found: ' + ${JSON.stringify(selector)} };
    }
    ${CONTROL_STATE}
    if (!visible(el)) return { ok: false, error: 'Control is hidden or outside the active dialog.' };
    if (disabled(el)) return { ok: false, error: 'Control is disabled.' };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    const cx = Math.round(r.left + r.width * 0.5);
    const cy = Math.round(r.top + r.height * 0.5);
    const opts = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0 };
    el.dispatchEvent(new MouseEvent('mousedown', { ...opts, buttons: 1 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
    el.click();
    return { ok: true };
  })();`
}

function buildFocusScript(selector: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || !(el instanceof HTMLElement)) {
      return { ok: false, error: 'Element not found: ' + ${JSON.stringify(selector)} };
    }
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    el.focus();
    return { ok: true };
  })();`
}

/** The middle of an element in the viewport, scrolled into view (for a mouse move there) */
function buildPointScript(selector: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || !(el instanceof Element)) {
      return { ok: false, error: 'Element not found: ' + ${JSON.stringify(selector)} };
    }
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return { ok: false, error: 'Element is not visible: ' + ${JSON.stringify(selector)} };
    return { ok: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })();`
}

function buildFillScript(selector: string, value: string): string {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el || !(el instanceof HTMLElement)) {
      return { ok: false, error: 'Input element not found: ' + ${JSON.stringify(selector)} };
    }
    ${CONTROL_STATE}
    if (!visible(el)) return { ok: false, error: 'Control is hidden or outside the active dialog.' };
    if (disabled(el)) return { ok: false, error: 'Control is disabled.' };
    if (sensitive(el)) return { ok: false, error: 'Use browser_handoff for a private field or file selection.' };
    if (el.readOnly || el.getAttribute('aria-readonly') === 'true') return { ok: false, error: 'Field is read-only.' };
    const val = ${JSON.stringify(value)};
    const focus = () => {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      el.focus();
    };
    const notify = () => {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    if (el instanceof HTMLSelectElement) {
      if (el.multiple) return { ok: false, error: 'Multiple selection is not supported by browser_fill.' };
      const options = Array.from(el.options);
      let matches = options.filter(o => o.value === val);
      if (!matches.length) matches = options.filter(o => o.label.trim() === val.trim());
      if (!matches.length) return { ok: false, error: 'Option not found. Use an exact value or visible label.' };
      if (matches.length !== 1) return { ok: false, error: 'Ambiguous option. Choose a unique option value.' };
      const option = matches[0];
      if (disabled(option) || option.closest('optgroup[disabled]') || option.hidden)
        return { ok: false, error: 'Option is disabled or hidden.' };
      focus();
      if (!el.contains(option)) return { ok: false, error: 'Choices changed. Read a new snapshot.' };
      el.selectedIndex = option.index;
      notify();
      if (el.isConnected && el.value !== option.value)
        return { ok: false, error: 'Page rejected the selected option.' };
      return { ok: true };
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el instanceof HTMLInputElement && /^(?:checkbox|radio|button|reset|submit|image|hidden)$/.test(el.type))
        return { ok: false, error: 'Not a text input. Use browser_click for a checkable control.' };
      // A date or number field silently converts malformed values to the empty
      // string. Detect that on a detached element before touching the user's form.
      const probe = el.cloneNode(false);
      probe.value = val;
      if ((val && !probe.value) || (el.maxLength >= 0 && val.length > el.maxLength))
        return { ok: false, error: 'Invalid value or length for this field.' };
      focus();
      const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, val);
      else el.value = val;
      notify();
      if (el.isConnected && el.value !== probe.value)
        return { ok: false, error: 'Page changed or rejected the input. Check its new value.' };
      return { ok: true };
    }
    if (el.isContentEditable) {
      focus();
      el.textContent = val;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val }));
      return { ok: true };
    }
    return { ok: false, error: 'Expected an editable input, textarea, select or contenteditable.' };
  })();`
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
