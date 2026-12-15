import { randomUUID } from 'node:crypto'
import { ParkedRenderer } from './parkedRenderer'
import { isAccountPopup } from './remotePolicy'
import { readPickerModel } from '@shared/modelPicker'
import { COMPOSER_RESERVE_MS, LOGIN_NEEDED, LOGIN_UNCONFIRMED, accountHomeForChat, accountHomeForPage, pageIsSignedIn, RECHECK_AFTER_IDLE_MS, type HomeAccountReading, type WebLoginState } from '@shared/webAccount'
import { diffWebReply } from '@shared/webReply'
import { parseModelSpec } from '@shared/contracts/transport'
import { type ComposerGuard, SUBMIT_IPC_TIMEOUT_MS, GEMINI_PAGE_ERROR, extractChatIdFromUrl, guardSubmissionFailure, isGeminiFailureMessage, isGeminiRetryMessage, matchesComposerTarget } from '@shared/composerGuard'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ipcMain, WebContentsView, type BrowserWindow, type IpcMainEvent, type Session } from 'electron'
import {
  type AttachmentPayload,
  type DiscoveredWebModel,
  type GeminiModelTier,
  type IGeminiTransport,
  type LiveSlotDescriptor,
  type WebModelCheck,
  type RawStreamChunk,
  type SessionCreateOptions
} from '@shared/contracts/transport'
import {
  classifyGeminiErrorCode,
  GeminiFrameStreamParser,
  type ExtractedFrameDelta
} from './GeminiFrameStreamParser'
import type { MultiAccountPoolManager } from './MultiAccountPoolManager'
import type { StealthSessionFactory } from './StealthSessionFactory'
import {
  WEB_TAP_IPC,
  type PreloadCommandRequest,
  type PreloadCommandResponse,
  type WebTapStreamEventPayload
} from './webTapProtocol'

export type MockTurnResponder = (input: {
  slotId: string
  accountId: string
  conversationId: string
  ownerAgentId: string
  text: string
  attachments?: AttachmentPayload[]
}) => AsyncIterable<RawStreamChunk> | RawStreamChunk[] | Promise<RawStreamChunk[]>

export interface ElectronWebviewTransportOptions {
  onWebPreflight?: (info: { conversationId: string; checkId: string; waiting: boolean }) => void
  onSlowReceipt?: (info: { accountId: string; slotId: string; conversationId: string }) => void
  accountPool: MultiAccountPoolManager
  sessionFactory: StealthSessionFactory
  getHostWindow?: () => BrowserWindow | null
  /** Maximum warm WebContentsView instances kept across accounts (default: 8) */
  maxWarmViews?: number
  /** Per-turn stream inactivity watchdog timeout in ms (default: 120_000) */
  turnIdleTimeoutMs?: number
  /** Force deterministic mock mode even if GDA_MOCK_TRANSPORT !== '1' */
  mockMode?: boolean
}

interface ManagedSlot {
  slotId: string
  accountId: string
  ownerAgentId: string
  conversationId: string
  geminiChatId?: string
  lastCompletedRcid?: string
  gemId?: string
  requestedModel: GeminiModelTier
  waitForGoalPicker?: boolean
  modelCheck?: LiveSlotDescriptor['modelCheck']
  chatUrl: string
  /** True only while a single turn is streaming */
  busy: boolean
  /**
   * `${conversationId}::${ownerAgentId}` of the actor holding this slot from acquireSession until
   * releaseSession. `busy` is false between turns (while tools run), so without the lease another
   * actor could take the slot, navigate it to its own chat, and the holder's next prompt would land there.
   */
  leaseOwner?: string
  /** Set by an explicit DRAFT_PRESENT response. Only an empty editor probe can clear it. */
  draftParked?: boolean
  /** Bounded read-only retries for one slow homepage; the timer is also its cancellation token. */
  loginRetry?: ReturnType<typeof setTimeout>
  /** Only on the startup probe, never a user-visible editor or a leased slot. */
  coldProbe?: 'cold' | 'failed'
  homeReading?: HomeAccountReading
  /** A document navigation or an independent, live homepage check; not a DOM reread. */
  documentConfirmedAt?: number
  lastActiveAt: number
  view: WebContentsView | null
  frameParser: GeminiFrameStreamParser
  activeTurnListener?: (ev: WebTapStreamEventPayload) => void
}

function makeSlotLeaseKey(conversationId: string, ownerAgentId: string): string {
  return `${conversationId}::${ownerAgentId}`
}

const PARKED_OFFSCREEN_BOUNDS = { x: -24000, y: 0, width: 1280, height: 840 }
const PROBE_HOME = 'https://gemini.google.com/app'
const ACCOUNT_VIEW_BOUNDS = { ...PARKED_OFFSCREEN_BOUNDS, width: 440, height: 760 }

function resolveGeminiPreloadPath(): string {
  const currentDir =
    typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(currentDir, '../preload/geminiWebPreload.cjs'),
    join(currentDir, '../preload/geminiWebPreload.js'),
    join(process.cwd(), 'out/preload/geminiWebPreload.cjs'),
    join(process.cwd(), 'out/preload/geminiWebPreload.js')
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return candidates[0]!
}

/**
 * Primary Anti-Ban Gemini Web Transport powered by isolated Electron `WebContentsView` slots:
 * - Zero bare HTTP scraping: 100% of prompt submissions are signed and dispatched by Google's own web UI JS
 * - Passive MAIN-world XHR/fetch clone tap + UTF-16 `GeminiFrameStreamParser` for real-time thinking & prose deltas
 * - Multi-request WebChannel `processSession` stream correlation (ignores short-lived handshake closures)
 * - Automatic DOM MutationObserver fallback if upstream wire framing ever shifts to binary protobuf
 * - Native zero-copy local file/screenshot upload via `webContents.debugger` (`DOM.setFileInputFiles`)
 * - Live interactive Drawer mounting onto the host `BrowserWindow.contentView` for seamless multi-account login & CAPTCHA solving
 */
export class ElectronWebviewTransport implements IGeminiTransport {
  public readonly kind = 'electron-webview' as const

  private readonly pool: MultiAccountPoolManager
  private readonly sessionFactory: StealthSessionFactory
  private readonly onWebPreflight: ElectronWebviewTransportOptions['onWebPreflight']
  private readonly onSlowReceipt: ElectronWebviewTransportOptions['onSlowReceipt']
  private hostWindowGetter: () => BrowserWindow | null
  private explicitHostWindow: BrowserWindow | null = null
  private readonly maxWarmViews: number
  private readonly turnIdleTimeoutMs: number
  private readonly isMock: boolean

  private readonly slots = new Map<string, ManagedSlot>()
  private readonly parkedRenderer = new ParkedRenderer()
  private readonly webContentsIdToSlotId = new Map<number, string>()
  private readonly pendingCmdMap = new Map<
    string,
    { senderId: number; resolve: (res: PreloadCommandResponse) => void; timer: NodeJS.Timeout }
  >()
  /**
   * Each view's last navigation (see navigateViewSafely): the next one waits for it. A loadURL that
   * aborts another still in flight, back and forth, crashed the main process (two model syncs at
   * start-up, as React's development mode runs them).
   */
  private readonly navigations = new WeakMap<WebContentsView, Promise<void>>()
  /** Auth checks and model syncs in flight, by account: a second request for one shares the first. */
  private readonly authChecks = new Map<string, Promise<{ authenticated: boolean; email?: string }>>()
  private readonly modelSyncs = new Map<string, Promise<DiscoveredWebModel[]>>()
  private readonly persistentProfiles = new Set<Session>()
  private readonly homeChecks = new Map<string, Promise<boolean>>()
  private readonly accountEpoch = new Map<string, number>()
  private readonly checkingViews = new Set<WebContentsView>()
  private disposed = false

  private mountedDrawerSlotId: string | null = null
  private drawerVisible = false
  private drawerVersion = 0
  private drawerBounds = { x: 800, y: 48, width: 480, height: 760 }
  private ipcRegistered = false
  private mockResponder: MockTurnResponder | null = null

  private readonly boundStreamHandler = (
    event: IpcMainEvent,
    payload: WebTapStreamEventPayload
  ): void => {
    this.handleIncomingWebTapEvent(event.sender.id, payload)
  }

  private readonly boundCmdResHandler = (
    event: IpcMainEvent,
    res: PreloadCommandResponse
  ): void => {
    const pending = this.pendingCmdMap.get(res.requestId)
    if (pending && pending.senderId === event.sender.id) {
      clearTimeout(pending.timer)
      this.pendingCmdMap.delete(res.requestId)
      pending.resolve(res)
    }
  }

  constructor(opts: ElectronWebviewTransportOptions) {
    this.onWebPreflight = opts.onWebPreflight
    this.onSlowReceipt = opts.onSlowReceipt
    this.pool = opts.accountPool
    this.sessionFactory = opts.sessionFactory
    this.hostWindowGetter = opts.getHostWindow ?? (() => this.explicitHostWindow)
    this.maxWarmViews = Math.max(2, opts.maxWarmViews ?? 8)
    this.turnIdleTimeoutMs = opts.turnIdleTimeoutMs ?? 240_000
    this.isMock = opts.mockMode ?? process.env.GDA_MOCK_TRANSPORT === '1'

    if (!this.isMock) {
      this.registerIpcListeners()
    }
  }

  public setHostWindow(win: BrowserWindow | null): void {
    this.explicitHostWindow = win
    if (win && !win.isDestroyed()) {
      for (const slot of this.slots.values()) {
        if (slot.view && !slot.view.webContents.isDestroyed()) {
          if (this.drawerVisible && this.mountedDrawerSlotId === slot.slotId) {
            this.attachAndFocusDrawerView(win, slot)
          } else {
            this.ensureViewParkedOffscreen(slot.view)
          }
        }
      }
    }
  }

  public setMockTurnResponder(responder: MockTurnResponder | null): void {
    this.mockResponder = responder
  }

  /** Drain the normal Chromium stores before a fast restart. Only profiles already opened
   * by this Gemini transport are touched. No reading, copying or extending login data. */
  public async flushProfileWrites(timeoutMs = 3000): Promise<void> {
    if (!this.persistentProfiles.size) return
    const writes = Array.from(this.persistentProfiles, async profile => {
      try { profile.flushStorageData() } finally { await profile.cookies.flushStore() }
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const finished = await Promise.race([
        Promise.allSettled(writes).then(results => results.every(r => r.status === 'fulfilled')),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) })
      ])
      if (!finished) console.warn('[Gemini] 退出前未能确认所有网页的本地存储写入。')
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  public dispose(): void {
    this.disposed = true
    for (const view of this.checkingViews) this.closeCheckView(view)
    this.checkingViews.clear()
    this.drawerVersion++
    this.drawerVisible = false
    this.unmountCurrentDrawerView()
    if (this.ipcRegistered) {
      try {
        ipcMain.removeListener(WEB_TAP_IPC.STREAM_EVENT, this.boundStreamHandler)
        ipcMain.removeListener(WEB_TAP_IPC.COMMAND_RES, this.boundCmdResHandler)
      } catch {
        // Ignore teardown errors when Electron is shutting down
      }
      this.ipcRegistered = false
    }

    for (const [, pending] of this.pendingCmdMap) {
      clearTimeout(pending.timer)
      pending.resolve({ requestId: '', ok: false, error: 'Transport disposed' })
    }
    this.pendingCmdMap.clear()

    for (const slot of this.slots.values()) {
      this.destroySlotView(slot)
    }
    this.slots.clear()
    this.persistentProfiles.clear()
    this.webContentsIdToSlotId.clear()
  }

  public listLiveSlots(): LiveSlotDescriptor[] {
    const out: LiveSlotDescriptor[] = []
    for (const slot of this.slots.values()) {
      const acct = this.pool.getAccount(slot.accountId)
      out.push({
        slotId: slot.slotId,
        accountId: slot.accountId,
        accountLabel: acct?.label ?? slot.accountId,
        modelCheck: slot.modelCheck,
        ownerAgentId: slot.ownerAgentId,
        conversationId: slot.conversationId,
        geminiChatId: slot.geminiChatId,
        chatUrl: slot.chatUrl,
        busy: slot.busy
      })
    }
    return out
  }

  public checkAccountAuth(accountId: string): Promise<{ authenticated: boolean; email?: string }> {
    return this.shareInFlight(this.authChecks, accountId, () => this.checkAccountAuthNow(accountId))
  }

  /** After manual verification, only the user's open drawer can attest the challenge has gone.
   * Never applicable to a disabled or cooling account. No clicks, navigation or form input. */
  public async recheckVisibleChallenge(accountId: string): Promise<void> {
    if (!this.drawerVisible || !this.mountedDrawerSlotId || this.pool.getAccount(accountId)?.status !== 'captcha_required') return
    const slot = this.slots.get(this.mountedDrawerSlotId)
    if (!slot?.view || slot.accountId !== accountId || slot.busy || slot.view.webContents.isDestroyed()) return
    const url = slot.view.webContents.getURL()
    if (!url.startsWith('https://gemini.google.com/')) return
    const state = await this.probeAccountPage(slot)
    if (!state.ok || !state.auth?.authenticated || state.auth.signedOut || !state.auth.hasComposer) return
    const res = await this.sendPreloadCommand(slot, { requestId: randomUUID(), action: 'check_captcha' }, 4_000)
    if (res.ok && res.captcha?.detected === false && this.drawerVisible && this.mountedDrawerSlotId === slot.slotId &&
      !slot.view.webContents.isDestroyed() && slot.view.webContents.getURL() === url &&
      this.pool.getAccount(accountId)?.status === 'captcha_required') {
      this.pool.setAccountStatus(accountId, 'ready')
    }
  }

  /**
   * A cold restart can see the signed-in header a minute before the editor.
   * Let the same page finish loading; never enter a login flow or select an account.
   * The ordinary send path still verifies the bound chat, draft and model.
   */
  public async confirmGoalAccount(accountId: string, current: () => boolean): Promise<boolean> {
    if (this.disposed || !current()) return false
    const original = this.pool.getAccount(accountId)
    if (!original || !['ready', 'unauthenticated'].includes(original.status)) return false
    const sameProfile = () => {
      const state = this.pool.getAccount(accountId)
      if (!state || state.partition !== original.partition || state.createdAt !== original.createdAt ||
          (original.email && state.email !== original.email)) return
      return state
    }
    const first = await this.checkAccountAuth(accountId)
    if (this.disposed || !current()) return false
    const initial = sameProfile()
    if (!initial) return false
    if (this.isMock) return first.authenticated
    if (!initial.webPending) return first.authenticated && initial.status === 'ready'
    const deadline = Date.now() + 180_000
    for (let seconds = 1; Date.now() < deadline; seconds++) {
      await new Promise(resolve => setTimeout(resolve, 1_000))
      if (this.disposed || !current()) return false
      const state = sameProfile()
      if (!state) return false
      if (state.status === 'ready' && !state.webPending) return true
      if (state.status !== 'unauthenticated' || !state.webPending) return false
      if (state.webPending === 'login' && (seconds === 5 || seconds === 20 || seconds === 60)) {
        await this.retryFailedGoalHome(accountId)
        if (this.disposed || !current() || !sameProfile()) return false
      }
      // An actively leased page has no late-login timer. Use bounded passive checks
      // in that case only, never navigate or click the existing editor.
      if ((seconds === 5 || seconds === 20 || seconds === 60 || seconds === 120) &&
          ![...this.slots.values()].some(s => s.accountId === accountId && s.loginRetry !== undefined)) {
        const checked = await this.checkAccountAuth(accountId)
        if (!checked.authenticated && !this.pool.getAccount(accountId)?.webPending) return false
      }
    }
    return false
  }

  /** A new, unattended account homepage can fail before there is any document
   * to check. Never reload a live editor, a sign-in screen or a previously shown
   * tab. One additional navigation is reserved for a reported network failure
   * during initial startup, not a slow load, a guest, or an unknown badge. */
  private async retryFailedGoalHome(accountId: string): Promise<void> {
    const candidates = [...this.slots.values()].filter(s => s.accountId === accountId)
    if (candidates.length !== 1) return
    const slot = candidates[0]!
    if (slot.coldProbe !== 'failed' || !this.isIdleColdProbe(slot) || !slot.view) return
    const wc = slot.view.webContents
    if (wc.isLoadingMainFrame() || !['', 'data:text/html,', PROBE_HOME].includes(wc.getURL())) return
    // The network failure listener has already been consumed. Permit the
    // replacement document one paint, but not another navigation.
    slot.coldProbe = 'cold'
    await this.loadAccountDocument(slot.view, PROBE_HOME)
  }

  private watchFirstHomeLoad(slot: ManagedSlot): void {
    if (!slot.view) return
    slot.coldProbe = 'cold'
    const wc = slot.view.webContents
    // The first main-frame result consumes this listener. A later load failure
    // in a healthy tab (or an app redirect) is not a failed initial homepage.
    const onFailure = (_ev: unknown, _code: number, reason: string, url: string, main: boolean): void => {
      if (!main) return
      detach()
      if (slot.coldProbe !== 'cold') return
      slot.coldProbe = url === PROBE_HOME &&
        /^(?:net::)?ERR_(?:CONNECTION_(?:RESET|CLOSED|TIMED_OUT)|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|EMPTY_RESPONSE)$/.test(reason)
        ? 'failed' : undefined
    }
    const detach = () => {
      wc.removeListener('did-fail-load', onFailure)
      wc.removeListener('did-finish-load', detach)
    }
    wc.on('did-fail-load', onFailure)
    wc.once('did-finish-load', detach)
    wc.once('did-redirect-navigation', () => { slot.coldProbe = undefined; detach() })
  }

  private isIdleColdProbe(slot: ManagedSlot): boolean {
    const account = this.pool.getAccount(slot.accountId)
    if (this.disposed || this.slots.get(slot.slotId) !== slot || slot.ownerAgentId !== 'probe' ||
        slot.conversationId !== 'probe_' + slot.accountId || this.mountedDrawerSlotId === slot.slotId ||
        slot.busy || slot.leaseOwner || slot.draftParked || !slot.view || slot.view.webContents.isDestroyed() ||
        account?.status !== 'unauthenticated' || account.webPending !== 'login' || account.activeSlots) return false
    const { x, width } = slot.view.getBounds()
    return width > 0 && x + width < 0
  }

  private async checkAccountAuthNow(
    accountId: string
  ): Promise<{ authenticated: boolean; email?: string }> {
    const acct = this.pool.getAccount(accountId)
    if (!acct) {
      throw new Error(`Account "${accountId}" not found in MultiAccountPoolManager.`)
    }

    if (this.isMock) {
      const mockEmail = acct.email ?? `${acct.id}@mock.gemini.local`
      this.pool.updateAccountAuth(accountId, true, mockEmail)
      return { authenticated: true, email: mockEmail }
    }

    for (const s of this.slots.values()) if (s.accountId === accountId) this.cancelLoginRetry(s)
    // A guest page can have an editor as well as stale session data. The visible Gemini
    // account control on the selected page is the only positive sign-in evidence.
    const mounted = this.mountedDrawerSlotId && this.slots.get(this.mountedDrawerSlotId)
    const slot = mounted && mounted.accountId === accountId && mounted.view && !mounted.view.webContents.isDestroyed()
      ? mounted : await this.getOrCreateAccountProbeSlot(accountId)
    const view = slot.view
    let authenticated = false
    const url = view && !view.webContents.isDestroyed() ? view.webContents.getURL() : ''
    let signedOut = url.startsWith('https://accounts.google.com/')
    let waitingForControls = false
    if (view && url.startsWith('https://gemini.google.com/')) {
      const res = await this.probeAccountPage(slot, {}, true)
      const current = slot.view === view && !view.webContents.isDestroyed() ? view.webContents.getURL() : ''
      signedOut = res.auth?.signedOut === true || current.startsWith('https://accounts.google.com/')
      authenticated = res.ok && res.auth?.authenticated === true && !signedOut && current === url &&
        (!res.auth.url || res.auth.url === url)
      waitingForControls = authenticated && res.auth?.waitingForControls === true
      // A long-lived SPA can keep the old account button after the session has
      // expired. Recheck that badge only on an idle, unchanged page, using a
      // read-only view in the same partition. Never reload or clear the editor.
      const age = Date.now() - (slot.documentConfirmedAt ?? Date.now())
      if (authenticated && !waitingForControls && (age >= RECHECK_AFTER_IDLE_MS || age < 0) &&
          !slot.busy && !slot.leaseOwner && !acct.activeSlots && !slot.homeReading &&
          (acct.status === 'ready' || acct.status === 'unauthenticated')) {
        const home = accountHomeForPage(url)
        if (home) {
          const epoch = this.accountEpoch.get(accountId) ?? 0
          const origin = slot.documentConfirmedAt
          const profile = view.webContents.session
          const reading = await this.readHomeState(profile, home)
          if (this.disposed || slot.view !== view || view.webContents.isDestroyed() ||
              view.webContents.getURL() !== url || view.webContents.session !== profile ||
              (this.accountEpoch.get(accountId) ?? 0) !== epoch ||
              slot.documentConfirmedAt !== origin || slot.busy || slot.leaseOwner ||
              this.pool.getAccount(accountId)?.activeSlots !== 0) return { authenticated: false }
          if (reading !== 'signed-in') {
            // An offline or slow check is not a sign-out. Do not schedule the
            // normal late DOM retry against the very badge we know is stale.
            this.markLoginRequired(accountId, reading === 'unknown')
            return { authenticated: false }
          }
          slot.documentConfirmedAt = Date.now()
        }
      }
    }
    if (signedOut || authenticated) slot.coldProbe = undefined
    // Never navigate a sign-in screen away from the user when they press “检测”.
    if (!this.disposed && this.pool.getAccount(accountId)) {
      if (!authenticated) this.invalidateHomeReadings(accountId)
      this.pool.updateAccountAuth(accountId, authenticated ? true : signedOut ? false : undefined, undefined, waitingForControls)
      if ((!authenticated || waitingForControls) && !signedOut && matchesComposerTarget(url, {})) {
        this.observeLateLogin(slot, url)
      }
    }
    return { authenticated, email: authenticated ? acct.email : undefined }
  }

  private cancelLoginRetry(slot: ManagedSlot): void {
    if (slot.loginRetry !== undefined) clearTimeout(slot.loginRetry)
    slot.loginRetry = undefined
  }

  /** A cold homepage can show an editor for a minute before mounting the account badge.
   * Never reload, allocate a view, open a menu or resume a message. A manual check,
   * navigation, lease, removal, cooldown or shutdown supersedes this observation. */
  private observeLateLogin(slot: ManagedSlot, url: string, attempt = 0): void {
    // One final passive reading covers a two-minute cold start. No positive
    // badge means no promotion; a definite sign-out cancels this immediately.
    const controls = this.pool.getAccount(slot.accountId)?.webPending === 'controls'
    if (attempt >= 8 && !controls) return
    const delay = [1_000, 2_500, 5_000, 10_000, 16_000, 24_000, 30_000, controls ? 30_000 : 45_000, 30_000][attempt]
    const wc = slot.view?.webContents
    if (!wc || delay === undefined) return
    const current = (): boolean => {
      if (this.disposed || this.slots.get(slot.slotId) !== slot || slot.busy || slot.leaseOwner ||
          slot.view?.webContents !== wc || wc.isDestroyed() || wc.getURL() !== url) return false
      const profile = this.pool.getAccount(slot.accountId)
      return profile?.status === 'unauthenticated' && !!profile.webPending
    }
    if (!current()) return
    const timer = setTimeout(async () => {
      try {
        if (slot.loginRetry !== timer || !current()) return
        const res = await this.sendPreloadCommand(slot, { requestId: randomUUID(), action: 'probe_auth' }, 8_000)
        if (slot.loginRetry !== timer || !current()) return
        if (res.ok && res.auth?.url === url) {
          if (res.auth.signedOut || res.auth.authenticated) slot.coldProbe = undefined
          if (res.auth.signedOut) return this.markLoginRequired(slot.accountId)
          // A stalled first paint can hide the account control. This is not
          // login proof: only a later DOM probe can establish readiness.
          if (res.auth.signedOut === false && res.auth.authenticated === false && url === PROBE_HOME &&
              slot.coldProbe === 'cold' && this.isIdleColdProbe(slot)) {
            const check = await this.sendPreloadCommand(slot, { requestId: randomUUID(), action: 'check_captcha' }, 2_000)
            if (slot.loginRetry !== timer || !current()) return
            const canPaint = slot.coldProbe === 'cold' && this.isIdleColdProbe(slot)
            slot.coldProbe = undefined
            if (canPaint && check.ok && check.captcha?.detected === false && slot.view) {
              await this.parkedRenderer.afterColdHomeProbe(slot.view, res)
              if (slot.loginRetry !== timer || !current()) return
            }
          }
          if (res.auth.authenticated && res.auth.waitingForControls) {
            if (this.pool.getAccount(slot.accountId)?.webPending !== 'controls') {
              this.pool.updateAccountAuth(slot.accountId, true, undefined, true)
            }
          } else if (res.auth.authenticated && res.auth.hasComposer) {
            this.pool.updateAccountAuth(slot.accountId, true)
            return
          }
        }
        this.observeLateLogin(slot, url, attempt + 1)
      } catch {
        // A closed or navigating page is not evidence of login.
      } finally {
        if (slot.loginRetry === timer) slot.loginRetry = undefined
      }
    }, delay)
    slot.loginRetry = timer
  }

  public discoverAccountModels(accountId?: string): Promise<DiscoveredWebModel[]> {
    return this.shareInFlight(this.modelSyncs, accountId ?? '', () => this.discoverAccountModelsNow(accountId))
  }

  private async discoverAccountModelsNow(accountId?: string): Promise<DiscoveredWebModel[]> {
    const targetAcct =
      (accountId ? this.pool.getAccount(accountId) : undefined) ??
      this.pool.listAccounts().find((a) => a.status === 'ready') ??
      this.pool.listAccounts()[0]

    if (!targetAcct) return []

    if (this.isMock) {
      return [
        {
          id: 'web:4 Carbon',
          title: '4 Carbon',
          subtitle: 'Code & complex work',
          isSelected: true,
          supportsThinking: true
        },
        {
          id: 'web:4 Neon',
          title: '4 Neon',
          subtitle: 'Deeper analysis',
          isSelected: false,
          supportsThinking: true
        },
        {
          id: 'web:4 Hydrogen',
          title: '4 Hydrogen',
          subtitle: 'Everyday help',
          isSelected: false,
          supportsThinking: true
        }
      ]
    }

    const slot = await this.getOrCreateAccountProbeSlot(targetAcct.id)
    if (!slot.view || slot.view.webContents.isDestroyed() || slot.busy || slot.leaseOwner) return []

    const currentUrl = slot.view.webContents.getURL()
    if (!currentUrl.startsWith('https://gemini.google.com/app')) return []

    const res = await this.sendPreloadCommand(
      slot,
      { requestId: randomUUID(), action: 'discover_models' },
      10_000
    )
    return res.ok && res.discoveredModels ? res.discoveredModels : []
  }

  public async loginWithSystemBrowser(
    accountId: string
  ): Promise<{ authenticated: boolean; email?: string; importedCount: number }> {
    const acct = this.pool.getAccount(accountId)
    if (!acct) {
      throw new Error(`Account "${accountId}" not found.`)
    }

    if (this.isMock) {
      const mockEmail = acct.email ?? `${acct.id}@mock.gemini.local`
      this.pool.updateAccountAuth(accountId, true, mockEmail)
      return { authenticated: true, email: mockEmail, importedCount: 8 }
    }

    const policy = this.pool.getPolicy()
    const ses = this.sessionFactory.getOrCreateAccountSession(acct.partition, {
      sanitizeUserAgent: policy.sanitizeUserAgent
    })

    const { importedCount } = await this.sessionFactory.loginViaSystemBrowserAndImportCookies({
      accountId,
      targetSession: ses
    })

    this.invalidateHomeReadings(accountId)
    // Refresh any existing WebContentsView slots for this account so Live Web shows the logged-in app
    for (const slot of this.slots.values()) {
      if (slot.accountId === accountId && slot.view && !slot.view.webContents.isDestroyed()) {
        await this.navigateViewSafely(slot.view, 'https://gemini.google.com/app')
      }
    }

    // A check of its own: one already in flight started before the sign-in cookies arrived
    const verify = await this.checkAccountAuthNow(accountId)
    return {
      authenticated: verify.authenticated,
      email: verify.email,
      importedCount
    }
  }

  public async resetAccountSession(accountId: string): Promise<void> {
    const acct = this.pool.getAccount(accountId)
    if (!acct || this.isMock) return
    if (Array.from(this.slots.values()).some(s => s.accountId === accountId && (s.busy || s.leaseOwner || s.draftParked))) {
      throw new Error('当前账号有正在使用的网页或未处理草稿，未重置。')
    }

    const policy = this.pool.getPolicy()
    const ses = this.sessionFactory.getOrCreateAccountSession(acct.partition, {
      sanitizeUserAgent: policy.sanitizeUserAgent
    })
    this.invalidateHomeReadings(accountId)
    await this.sessionFactory.clearSessionStorage(ses)
    this.pool.updateAccountAuth(accountId, false)

    for (const slot of this.slots.values()) {
      if (slot.accountId === accountId && slot.view && !slot.view.webContents.isDestroyed()) {
        slot.geminiChatId = undefined
        slot.lastCompletedRcid = undefined
        await this.navigateViewSafely(slot.view, 'https://gemini.google.com/app')
      }
    }
  }

  public async openLiveDrawer(opts: {
    accountId?: string
    slotId?: string
    visible: boolean
    bounds?: { x: number; y: number; width: number; height: number }
  }): Promise<void> {
    const version = ++this.drawerVersion
    this.drawerVisible = opts.visible
    if (opts.bounds) {
      this.drawerBounds = {
        x: Math.round(opts.bounds.x),
        y: Math.round(opts.bounds.y),
        width: Math.max(120, Math.round(opts.bounds.width)),
        height: Math.max(120, Math.round(opts.bounds.height))
      }
    }

    if (this.isMock) {
      return
    }

    const hostWin = this.getLiveHostWindow()
    if (!opts.visible || !hostWin) {
      this.unmountCurrentDrawerView()
      return
    }
    if (opts.accountId && !this.pool.getAccount(opts.accountId)) {
      this.unmountCurrentDrawerView()
      return
    }

    let targetSlot: ManagedSlot | undefined
    if (opts.slotId) {
      targetSlot = this.slots.get(opts.slotId)
      if (!targetSlot || (opts.accountId && opts.accountId !== targetSlot.accountId)) {
        this.unmountCurrentDrawerView()
        return
      }
    } else {
      const targetAccountId =
        opts.accountId ?? this.pool.listAccounts()[0]?.id ?? this.pool.ensureDefaultAccount().id
      // The first slot is often a login probe. Show the most recent agent page instead,
      // so a draft warning can be reconciled in the editor that actually blocked the turn.
      const live = Array.from(this.slots.values())
        .filter(s => s.accountId === targetAccountId && s.view && !s.view.webContents.isDestroyed())
        .sort((a, b) => Number(b.busy) - Number(a.busy) ||
          Number(a.ownerAgentId === 'probe') - Number(b.ownerAgentId === 'probe') ||
          b.lastActiveAt - a.lastActiveAt)
      targetSlot = live[0] ?? await this.getOrCreateAccountProbeSlot(targetAccountId)
    }

    // Opening a fresh profile can take seconds. A later hide, account switch or overlay
    // wins, even if this navigation resolves last.
    if (version !== this.drawerVersion || !this.drawerVisible || this.getLiveHostWindow() !== hostWin) return
    if (!targetSlot?.view || targetSlot.view.webContents.isDestroyed() || !this.pool.getAccount(targetSlot.accountId)) return

    if (this.mountedDrawerSlotId && this.mountedDrawerSlotId !== targetSlot.slotId) {
      this.unmountCurrentDrawerView()
    }

    this.attachAndFocusDrawerView(hostWin, targetSlot)
  }

  public async acquireSession(
    opts: SessionCreateOptions
  ): Promise<{ slotId: string; accountId: string; geminiChatId?: string }> {
    if (opts.signal?.aborted) throw new Error('已停止，未打开对话。')
    const stickyAcctId =
      opts.preferredAccountId ?? this.pool.getConversationAffinity(opts.conversationId)

    const targetAccount = this.selectBestAccountForSession(
      stickyAcctId,
      Boolean(opts.resumeChatId || opts.strictAccount)
    )
    this.pool.bindConversationAffinity(opts.conversationId, targetAccount.id)

    // Slots are leased synchronously on selection (before any await) so concurrent acquires by
    // other actors (subagents, swarm workers, other conversations) can never pick the same slot.
    const leaseKey = makeSlotLeaseKey(opts.conversationId, opts.ownerAgentId)
    const isFreeFor = (s: ManagedSlot): boolean =>
      !s.busy && (!s.leaseOwner || s.leaseOwner === leaseKey)

    if (this.isMock) {
      const existingMock = Array.from(this.slots.values()).find(
        (s) =>
          isFreeFor(s) &&
          s.accountId === targetAccount.id &&
          ((opts.resumeChatId && s.geminiChatId === opts.resumeChatId) ||
            s.conversationId === opts.conversationId)
      )
      if (existingMock) {
        existingMock.leaseOwner = leaseKey
        existingMock.ownerAgentId = opts.ownerAgentId
        existingMock.requestedModel = opts.model ?? existingMock.requestedModel
        existingMock.lastActiveAt = Date.now()
        // Mirror the live path: a reused slot is pointed at the requested chat (or a fresh one)
        if (existingMock.geminiChatId !== opts.resumeChatId) {
          existingMock.geminiChatId = opts.resumeChatId
          existingMock.chatUrl = opts.resumeChatId
            ? `https://gemini.google.com/app/${opts.resumeChatId}`
            : 'https://gemini.google.com/app'
        }
        return {
          slotId: existingMock.slotId,
          accountId: existingMock.accountId,
          geminiChatId: existingMock.geminiChatId
        }
      }

      const slotId = `slot_${randomUUID().slice(0, 8)}`
      const geminiChatId = opts.resumeChatId
      const chatUrl = geminiChatId
        ? `https://gemini.google.com/app/${geminiChatId}`
        : 'https://gemini.google.com/app'
      const mockSlot: ManagedSlot = {
        slotId,
        accountId: targetAccount.id,
        ownerAgentId: opts.ownerAgentId,
        conversationId: opts.conversationId,
        geminiChatId,
        gemId: opts.gemId,
        requestedModel: opts.model ?? 'auto',
        chatUrl,
        busy: false,
        leaseOwner: leaseKey,
        lastActiveAt: Date.now(),
        view: null,
        frameParser: new GeminiFrameStreamParser()
      }
      this.slots.set(slotId, mockSlot)
      return { slotId, accountId: targetAccount.id, geminiChatId }
    }

    if (opts.resumeChatId && !matchesComposerTarget(`https://gemini.google.com/app/${opts.resumeChatId}`, { geminiChatId: opts.resumeChatId })) {
      throw new Error('CHAT_CHANGED: 原对话标识无效，未发送。')
    }

    const goalPicker = opts.waitForGoalPicker && opts.ownerAgentId === 'primary' && !opts.gemId
    // 1. Hot reuse: check if an idle slot on this account is ALREADY sitting on `resumeChatId`
    if (opts.resumeChatId) {
      const exactMatch = Array.from(this.slots.values()).find(
        (s) =>
          isFreeFor(s) &&
          s.accountId === targetAccount.id &&
          s.geminiChatId === opts.resumeChatId &&
          s.view &&
          !s.view.webContents.isDestroyed() &&
          matchesComposerTarget(s.view.webContents.getURL(), s)
      )
      if (exactMatch) {
        exactMatch.leaseOwner = leaseKey
        exactMatch.ownerAgentId = opts.ownerAgentId
        exactMatch.conversationId = opts.conversationId
        exactMatch.requestedModel = opts.model ?? exactMatch.requestedModel
        exactMatch.waitForGoalPicker = goalPicker
        exactMatch.lastActiveAt = Date.now()
        return {
          slotId: exactMatch.slotId,
          accountId: exactMatch.accountId,
          geminiChatId: exactMatch.geminiChatId
        }
      }
    }

    // A draft in another conversation belongs to that view, not to this request. Probe
    // the target first so an unrelated blank slot cannot mask the target's own draft.
    const belongsToTarget = (s: ManagedSlot) => s.conversationId === opts.conversationId ||
      Boolean(opts.resumeChatId && (
        s.geminiChatId?.replace(/^c_/, '') === opts.resumeChatId.replace(/^c_/, '') ||
        (s.view && matchesComposerTarget(s.view.webContents.getURL(), { geminiChatId: opts.resumeChatId }))
      ))
    const candidates = Array.from(this.slots.values())
      .filter(s => s.accountId === targetAccount.id && s.view && !s.view.webContents.isDestroyed())
      .sort((a, b) => Number(belongsToTarget(b)) - Number(belongsToTarget(a)))
    let slot: ManagedSlot | undefined
    let skippedDraft = false

    const desiredUrl = opts.resumeChatId
      ? `https://gemini.google.com/app/${opts.resumeChatId}`
      : opts.gemId
        ? `https://gemini.google.com/gems/view/${opts.gemId}`
        : 'https://gemini.google.com/app'

    for (const candidate of candidates) {
      // Another acquire can take a later candidate while this one awaits its probe.
      if (!isFreeFor(candidate) || !candidate.view || candidate.view.webContents.isDestroyed()) continue
      if (!candidate.view.webContents.getURL().startsWith('https://gemini.google.com/')) {
        if (candidate.draftParked) throw new Error('DRAFT_PRESENT: 原网页有未处理的草稿。')
        // Do not interrupt an interactive Google login with a navigation to /app.
        this.markLoginRequired(candidate.accountId)
        throw new Error(LOGIN_NEEDED)
      }
      candidate.coldProbe = undefined
      candidate.leaseOwner = leaseKey
      try {
        const check = await this.probeAccountPage(candidate, { checkDraft: true })
        if (check.ok && (!check.auth?.authenticated || check.auth.signedOut)) {
          this.markLoginRequired(candidate.accountId, !check.auth?.signedOut)
          throw new Error(check.auth?.signedOut ? LOGIN_NEEDED : LOGIN_UNCONFIRMED)
        }
        if (check.ok && !check.auth?.hasComposer) {
          throw new Error('COMPOSER_CHANGED: 原编辑框尚未就绪，暂时无法核对草稿。')
        }
        if (!check.ok && check.error?.startsWith('DRAFT_PRESENT')) {
          candidate.draftParked = true
          if (!belongsToTarget(candidate)) {
            candidate.leaseOwner = undefined
            skippedDraft = true
            continue
          }
        }
        if (!check.ok) throw new Error(check.error ?? '无法确认网页草稿状态，已暂停切换会话。')
        candidate.draftParked = false
        slot = candidate
        break
      } catch (err) {
        if (candidate.leaseOwner === leaseKey) candidate.leaseOwner = undefined
        throw err
      }
    }
    if (slot && slot.view) {
      const reused = slot
      const reusedView = slot.view
      reused.leaseOwner = leaseKey
      const switchingConversation = reused.conversationId !== opts.conversationId || !opts.resumeChatId
      reused.ownerAgentId = opts.ownerAgentId
      reused.conversationId = opts.conversationId
      reused.geminiChatId = opts.resumeChatId
      if (switchingConversation) {
        reused.lastCompletedRcid = undefined
      }
      reused.gemId = opts.gemId
      reused.requestedModel = opts.model ?? 'auto'
      reused.waitForGoalPicker = goalPicker
      reused.lastActiveAt = Date.now()

      try {
        const currentUrl = reusedView.webContents.getURL()
        if (opts.resumeChatId) {
          if (!matchesComposerTarget(currentUrl, reused)) {
            await this.withWebCheck(reused, opts.signal, () => this.navigateViewSafely(reusedView, desiredUrl, opts.signal))
            await this.warmGoalDocument(reused, opts.signal)
          }
        } else if (opts.gemId) {
          if (!currentUrl.includes(`/gems/view/${opts.gemId}`)) {
            await this.navigateViewSafely(reusedView, desiredUrl)
          } else {
            const res = await this.sendPreloadCommand(reused, {
              requestId: randomUUID(),
              action: 'start_new_chat', checkDraft: true
            })
            if (res.error) throw new Error(res.error)
            if (!res.ok) {
              await this.navigateViewSafely(reusedView, desiredUrl)
            }
          }
        } else {
          // Fresh chat requested on existing `/app/...` page: prefer lightweight SPA New Chat click, fallback to hard nav
          if (currentUrl.startsWith('https://gemini.google.com/app/')) {
            const res = await this.sendPreloadCommand(reused, {
              requestId: randomUUID(),
              action: 'start_new_chat', checkDraft: true
            })
            if (res.error) throw new Error(res.error)
            if (!res.ok) {
              await this.navigateViewSafely(reusedView, desiredUrl)
            }
          } else if (!currentUrl.startsWith('https://gemini.google.com/app')) {
            await this.navigateViewSafely(reusedView, desiredUrl)
          }
        }
        reused.chatUrl = reusedView.webContents.getURL() || desiredUrl
      } catch (err) {
        if (reused.leaseOwner === leaseKey) reused.leaseOwner = undefined
        throw err
      }
      return {
        slotId: reused.slotId,
        accountId: reused.accountId,
        geminiChatId: reused.geminiChatId
      }
    }

    // 3. Evict oldest idle slot across pool if warm limit reached, then create fresh WebContentsView
    this.evictOldestIdleSlotIfNeeded()
    // A pool full of draft holders may overflow its warm limit by one view, not one
    // per request (for instance if the website restores the same draft on each load).
    if (skippedDraft && Array.from(this.slots.values())
      .filter(s => s.view && !s.view.webContents.isDestroyed()).length > this.maxWarmViews) {
      throw new Error('DRAFT_PRESENT: 网页槽已满，已保留现有草稿。请先在 Live Web 处理草稿。')
    }
    slot = await this.createFreshWebContentsSlot({
      accountId: targetAccount.id,
      partition: targetAccount.partition,
      ownerAgentId: opts.ownerAgentId,
      conversationId: opts.conversationId,
      geminiChatId: opts.resumeChatId,
      gemId: opts.gemId,
      model: opts.model ?? 'auto',
      initialUrl: desiredUrl,
      signal: opts.signal,
      leaseOwner: leaseKey
    })
    slot.waitForGoalPicker = goalPicker
    await this.warmGoalDocument(slot, opts.signal)

    return {
      slotId: slot.slotId,
      accountId: slot.accountId,
      geminiChatId: slot.geminiChatId
    }
  }

  /** The native page may need over a minute to restore a long conversation.
   * This indicator is local and transient: no message, navigation or receipt. */
  private async withWebCheck<T>(
    slot: ManagedSlot | undefined, signal: AbortSignal | undefined, work: () => Promise<T>
  ): Promise<T> {
    const onStatus = this.onWebPreflight
    if (!onStatus || !slot || !['primary', 'model-check'].includes(slot.ownerAgentId)) return work()
    const { conversationId, leaseOwner, slotId } = slot
    const notify = (info: Parameters<typeof onStatus>[0]) => {
      try { onStatus(info) } catch { /* A closing renderer cannot change the check outcome. */ }
    }
    let checkId: string | undefined
    const done = () => {
      if (!checkId) return
      const id = checkId
      checkId = undefined
      notify({ conversationId, checkId: id, waiting: false })
    }
    const timer = setTimeout(() => {
      if (this.disposed || signal?.aborted || this.slots.get(slotId) !== slot ||
          slot.leaseOwner !== leaseOwner || slot.conversationId !== conversationId) return
      checkId = randomUUID()
      notify({ conversationId, checkId, waiting: true })
    }, 10_000)
    signal?.addEventListener('abort', done, { once: true })
    try { return await work() }
    finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      done()
    }
  }

  /** Also used by the menu's explicit no-message check. Never types or uploads anything. */
  public async verifySessionModel(slotId: string, signal?: AbortSignal): Promise<WebModelCheck> {
    return this.withWebCheck(this.slots.get(slotId), signal, () => this.verifyActiveModel(slotId, signal))
  }

  private async verifyActiveModel(slotId: string, signal?: AbortSignal): Promise<WebModelCheck> {
    const slot = this.slots.get(slotId)
    if (!slot?.view || slot.view.webContents.isDestroyed() || this.isMock) {
      throw new Error('MODEL_UNAVAILABLE: 需要就绪的 Gemini 网页才能核对。')
    }
    slot.modelCheck = undefined
    const expectedTarget = { geminiChatId: slot.geminiChatId, gemId: slot.gemId }
    const page = slot.view.webContents
    const requestedModel = slot.requestedModel
    const owner = slot.leaseOwner
    const goal = !!owner && slot.waitForGoalPicker && slot.ownerAgentId === 'primary' && !slot.gemId
    const goalHome = goal && !expectedTarget.geminiChatId
    const originalUrl = page.getURL()
    const epoch = this.accountEpoch.get(slot.accountId)
    const ensureCurrent = () => {
      if (signal?.aborted) throw new Error('网页核对已停止。')
      if (this.disposed || this.slots.get(slotId) !== slot || slot.view?.webContents !== page ||
          page.isDestroyed() || !matchesComposerTarget(page.getURL(), expectedTarget) ||
          slot.requestedModel !== requestedModel || slot.leaseOwner !== owner ||
          (goalHome && page.getURL() !== originalUrl) ||
          this.accountEpoch.get(slot.accountId) !== epoch) {
        throw new Error('CHAT_CHANGED: 当前网页或会话已变化，未发送。')
      }
    }
    const preflight = async (fresh: boolean) => {
      ensureCurrent()
      const check = await this.probeAccountPage(slot, { checkDraft: true, expectedTarget }, fresh)
      if (!check.ok) {
        if (check.error?.startsWith('DRAFT_PRESENT:')) slot.draftParked = true
        throw new Error(check.error || 'COMPOSER_CHANGED: 无法确认网页状态。')
      }
      if (!check.auth?.authenticated || check.auth.signedOut) {
        this.markLoginRequired(slot.accountId, !check.auth?.signedOut)
        throw new Error(check.auth?.signedOut ? LOGIN_NEEDED : LOGIN_UNCONFIRMED)
      }
      if (fresh && !check.auth.hasComposer) throw new Error('COMPOSER_CHANGED: 网页编辑框未就绪，未发送。')
      ensureCurrent()
    }
    // The explicit picker action can be invoked without sendTurn's preflight.
    if (!slot.busy) await preflight(false)
    const spec = parseModelSpec(requestedModel)
    const readPicker = () => {
      ensureCurrent()
      return this.sendPreloadCommand(
        slot,
        { requestId: randomUUID(), action: 'switch_model', model: requestedModel, expectedTarget, checkDraft: true },
        expectedTarget.geminiChatId ? 54_000 : 42_000
      )
    }
    let response = await readPicker()
    // Resumed chats have taken over a minute to paint the header. If the
    // picker was entirely absent, observe it in place rather than repeatedly
    // focusing an editor, loading account pages or selecting a different model.
    // Never retry a failed choice, a mismatched readback or an IPC timeout.
    // A cold /goal can take longer than a resumed foreground chat even after
    // the editor is visible. The homepage exception requires an active goal
    // lease, an unchanged URL and a fresh visible login control on every peek.
    if ((expectedTarget.geminiChatId || goalHome) && !response.ok && response.modelPickerPending) {
      const seconds = goal ? 150 : 85
      const deadline = Date.now() + seconds * 1_000
      for (let i = 0; i < seconds && Date.now() < deadline; i++) {
        ensureCurrent()
        const peek = await this.sendPreloadCommand(slot, {
          requestId: randomUUID(), action: 'peek_model_picker', checkDraft: true, expectedTarget,
          ...(goalHome ? { goalHome: true as const } : {})
        }, 4_000)
        ensureCurrent()
        if (!peek.ok || typeof peek.pickerVisible !== 'boolean') {
          response = { requestId: peek.requestId, ok: false, error: peek.ok ? undefined : peek.error }
          break
        }
        if (peek.pickerVisible) {
          // Visibility is not proof of login or selection. Recheck everything
          // before the only second attempt, still before files or prompt text.
          await preflight(true)
          response = await readPicker()
          break
        }
        await new Promise(resolve => setTimeout(resolve, 1_000))
      }
    }
    if (response.ok) ensureCurrent()
    const observed = response.modelCheck
    const reading = observed && readPickerModel(spec, observed.model)
    if (!response.ok || !observed || !reading ||
        (spec.supportsThinking && (!observed.effortVerified || observed.effort !== spec.effort ||
          (reading.effort && reading.effort !== spec.effort)))) {
      const reason = response.error && /^(AUTH_REQUIRED|MODEL_UNAVAILABLE|DRAFT_PRESENT|CHAT_CHANGED|GENERATION_BUSY|COMPOSER_CHANGED):/.test(response.error)
        ? response.error : 'MODEL_UNAVAILABLE: 网页未确认 ' + spec.pillLabel + '，未上传附件，也没有换模型发送。'
      if (reason.startsWith('DRAFT_PRESENT:')) slot.draftParked = true
      if (reason.startsWith('AUTH_REQUIRED:')) this.markLoginRequired(slot.accountId, reason.includes(LOGIN_UNCONFIRMED))
      throw new Error(reason)
    }
    slot.modelCheck = observed
    return observed
  }

  public async *sendTurn(
    slotId: string,
    input: { text: string; attachments?: AttachmentPayload[] },
    signal?: AbortSignal
  ): AsyncIterable<RawStreamChunk> {
    const slot = this.slots.get(slotId)
    if (!slot) {
      yield {
        type: 'error',
        code: 'NETWORK_ERROR',
        message: `Session slot "${slotId}" does not exist or was already released.`,
        recoverable: true,
        delivered: false
      }
      return
    }

    if (slot.busy) {
      yield {
        type: 'error',
        code: 'NETWORK_ERROR',
        message: `Session slot "${slotId}" is already executing another turn.`,
        recoverable: true,
        delivered: false
      }
      return
    }

    slot.busy = true
    slot.lastActiveAt = Date.now()

    // Flipped by driveLiveTurnStream once the prompt has been submitted to the page
    const turnState = { submitted: false }
    let lease: Awaited<ReturnType<MultiAccountPoolManager['acquireAccountLease']>> | null = null
    try {
      lease = await this.pool.acquireAccountLease({
        conversationId: slot.conversationId,
        preferredAccountId: slot.accountId,
        strictAccount: true,
        signal
      })

      await lease.waitForHumanPacing(signal)

      if (this.isMock) {
        yield* this.executeMockTurn(slot, input, signal)
        return
      }

      if (!slot.view || slot.view.webContents.isDestroyed()) {
        yield {
          type: 'error',
          code: 'NETWORK_ERROR',
          message: 'Underlying WebContentsView was unexpectedly destroyed.',
          accountId: slot.accountId,
          recoverable: true,
          delivered: false
        }
        return
      }

      // Verify authentication before typing prompt
      const expectedTarget = { geminiChatId: slot.geminiChatId, gemId: slot.gemId }
      const probe = () => this.withWebCheck(slot, signal, () =>
        this.probeAccountPage(slot, { checkDraft: true, expectedTarget }))
      // The network stream can finish before the previous Stop button disappears.
      // Only poll the untouched editor on a bound chat; never resubmit the previous prompt.
      let authCheck = await probe()
      const idleDeadline = Date.now() + 9_000
      while (!authCheck.ok && authCheck.error?.startsWith('GENERATION_BUSY:') &&
        expectedTarget.geminiChatId && Date.now() < idleDeadline) {
        if (signal?.aborted) return
        await new Promise(resolve => setTimeout(resolve, 300))
        if (signal?.aborted) return
        authCheck = await probe()
      }
      if (signal?.aborted) return
      if (!authCheck.ok || !authCheck.auth) {
        if (authCheck.error?.startsWith('DRAFT_PRESENT')) slot.draftParked = true
        yield { type: 'error', code: 'DOM_CHANGED', message: authCheck.error || '网页编辑区状态未确认，未发送。',
          accountId: slot.accountId, recoverable: false, delivered: false }
        return
      }
      if (!authCheck.auth.authenticated || authCheck.auth.signedOut) {
        this.markLoginRequired(slot.accountId, !authCheck.auth.signedOut)
        yield {
          type: 'error',
          code: 'AUTH_REQUIRED',
          message: authCheck.auth.signedOut ? LOGIN_NEEDED : LOGIN_UNCONFIRMED,
          accountId: slot.accountId,
          recoverable: false,
          delivered: false
        }
        return
      }
      this.pool.updateAccountAuth(slot.accountId, true, authCheck.auth.email)
      if (!authCheck.auth.hasComposer) {
        yield { type: 'error', code: 'DOM_CHANGED', message: 'COMPOSER_CHANGED: 网页编辑框未就绪，未发送。',
          accountId: slot.accountId, recoverable: false, delivered: false }
        return
      }

      if (!matchesComposerTarget(slot.view.webContents.getURL(), expectedTarget)) {
        yield { type: 'error', code: 'DOM_CHANGED', message: 'CHAT_CHANGED: 当前网页不是目标对话，未发送。',
          accountId: slot.accountId, recoverable: false, delivered: false }
        return
      }
      // A manual Live Web selection or navigation invalidates cached selections.
      // Confirm the actual picker before uploading any file, including on follow-up turns.
      await this.verifySessionModel(slotId, signal)

      // Inject multimodal local file/image attachments via CDP `DOM.setFileInputFiles`
      if (signal?.aborted) return
      if (input.attachments && input.attachments.length > 0) {
        await this.injectAttachmentsViaCdp(slot, input.attachments)
      }

      // Picking a model or waiting for an upload can consume the original
      // headroom. Read the same profile again before handing off any text.
      if (signal?.aborted) return
      if (slot.homeReading && !pageIsSignedIn('unknown', slot.view.webContents.getURL(),
          slot.homeReading, Date.now(), COMPOSER_RESERVE_MS)) {
        const fresh = await this.probeAccountPage(slot, {
          checkDraft: true, expectedTarget, uploadedCount: input.attachments?.length
        }, true)
        if (signal?.aborted) return
        if (!fresh.ok) throw new Error(fresh.error || 'COMPOSER_CHANGED: 无法核对编辑框，未发送。')
        if (fresh.auth?.signedOut) throw new Error(LOGIN_NEEDED)
        if (!fresh.auth?.authenticated || !fresh.auth.hasComposer) throw new Error(LOGIN_UNCONFIRMED)
      }

      // Stream execution loop backed by AsyncChunkQueue
      yield* this.driveLiveTurnStream(slot, input.text, lease, signal, turnState, input.attachments?.length)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const isAborted = Boolean(signal?.aborted) || /aborted/i.test(msg)
      if (isAborted) {
        yield { type: 'turn_complete', finishReason: 'interrupted' }
      } else {
        const authLost = msg.startsWith('AUTH_REQUIRED:')
        if (authLost) this.markLoginRequired(slot.accountId, msg.includes(LOGIN_UNCONFIRMED))
        yield {
          type: 'error',
          code: authLost ? 'AUTH_REQUIRED'
            : /^(?:MODEL_UNAVAILABLE|CHAT_CHANGED|ATTACHMENT_MISSING|DRAFT_PRESENT|COMPOSER_CHANGED|GENERATION_BUSY)/.test(msg)
            ? 'DOM_CHANGED' : 'NETWORK_ERROR',
          message: msg,
          accountId: slot.accountId,
          recoverable: !authLost && !turnState.submitted && guardSubmissionFailure(msg).recoverable,
          delivered: turnState.submitted ? undefined : false
        }
      }
    } finally {
      slot.activeTurnListener = undefined
      slot.busy = false
      slot.lastActiveAt = Date.now()
      lease?.release()
    }
  }

  public async releaseSession(slotId: string, keepRemoteChat = true): Promise<void> {
    const slot = this.slots.get(slotId)
    if (!slot) return

    slot.activeTurnListener = undefined
    slot.busy = false
    slot.leaseOwner = undefined
    slot.waitForGoalPicker = undefined
    slot.lastActiveAt = Date.now()

    if (!keepRemoteChat) {
      slot.geminiChatId = undefined
      slot.lastCompletedRcid = undefined
    }

    // Keep WebContentsView warm in pool for fast subsequent turns unless pool exceeds maxWarmViews
    if (!slot.draftParked && this.slots.size > this.maxWarmViews && this.mountedDrawerSlotId !== slotId) {
      this.destroySlotView(slot)
      this.slots.delete(slotId)
    }
  }

  // ---------------- Internal Live Stream Orchestration ----------------

  private async *driveLiveTurnStream(
    slot: ManagedSlot,
    promptText: string,
    lease: Awaited<ReturnType<MultiAccountPoolManager['acquireAccountLease']>>,
    signal: AbortSignal | undefined,
    turnState: { submitted: boolean },
    uploadedCount = 0
  ): AsyncIterable<RawStreamChunk> {
    const queue = new AsyncChunkQueue<RawStreamChunk>()
    const turnToken = `turn_${randomUUID().slice(0, 8)}`
    const looksLikeMediaPrompt =
      /\b(generate an image|create an image|draw)\b|画一张|生成图片|生成一张图/i.test(promptText)
    let releaseMediaLock: (() => void) | null = null
    if (looksLikeMediaPrompt) {
      releaseMediaLock = await lease.acquireMediaMutex(signal)
    }

    slot.frameParser.resetTurnState()

    const bound = slot.geminiChatId
    const owner = slot.leaseOwner
    const watchIdleGoal = Boolean(bound && owner && slot.waitForGoalPicker &&
      slot.ownerAgentId === 'primary' && !slot.gemId && !uploadedCount && !looksLikeMediaPrompt)
    let sessionBoundEmitted = Boolean(slot.geminiChatId)
    let observedBoundPath = sessionBoundEmitted
    let firstPageCid: string | undefined
    let editorAcknowledged = false
    let requestedLiveView = false
    let publishedText = ''
    const publishSnapshot = (text: string) => {
      const patch = diffWebReply(publishedText, text)
      if (patch) {
        resetWatchdog()
        queue.push(patch)
      }
      publishedText = text
    }
    let fallbackSentThinking = ''
    let finished = false
    let sawImageRefInWire = false

    // Multi-request WebChannel `processSession` state tracking:
    // Only streams that yielded actual candidate frames may trigger turn completion on `net_stream_end`.
    const streamsWithCandidate = new Set<string>()
    let hasReceivedRealCandidate = false
    let latestTurnRcid: string | undefined
    let completionSettleTimer: NodeJS.Timeout | null = null

    const clearCompletionSettleTimer = () => {
      if (completionSettleTimer) {
        clearTimeout(completionSettleTimer)
        completionSettleTimer = null
      }
    }

    // For errors raised mid-turn: once the model has produced output it certainly saw the prompt;
    // before that we only know whether submission happened, not whether the chat kept the prompt.
    const deliveryStatus = (): boolean | undefined =>
      hasReceivedRealCandidate || publishedText.length > 0 || fallbackSentThinking.length > 0
        ? true
        : turnState.submitted
          ? undefined
          : false

    let watchdogTimer: NodeJS.Timeout | null = null
    // The web client sends heartbeat packets even when a generation is stuck.
    // Reset only on a first receipt or real growth/change for this turn. Old
    // DOM snapshots, unrelated polling and repeated candidates buy no time.
    const resetWatchdog = () => {
      if (finished) return
      if (watchdogTimer) clearTimeout(watchdogTimer)
      watchdogTimer = setTimeout(async () => {
        if (finished) return
        clearCompletionSettleTimer()
        finished = true
        // A click/empty editor is NOT a receipt. Only a new, exactly matching
        // posted bubble and a confirmed stop on this very turn can distinguish
        // a silent generation from uncertain delivery. No prompt is sent again.
        const current = () => watchIdleGoal && editorAcknowledged && !this.disposed &&
          !signal?.aborted && slot.leaseOwner === owner && slot.geminiChatId === bound &&
          slot.waitForGoalPicker && !publishedText && !fallbackSentThinking && !sawImageRefInWire
        const verify = current()
        let confirmed = false
        try {
          const stop = await this.sendPreloadCommand(slot, {
            requestId: randomUUID(), action: 'stop_generation',
            ...(verify ? { idleGoalToken: turnToken, expectedTarget: { geminiChatId: bound } } : {})
          }, 3_000)
          confirmed = !!verify && stop.ok && stop.stoppedIdleGoal === turnToken && !!current()
        } catch { /* A closed renderer cannot prove a receipt. */ }
        queue.push({
          type: 'error',
          code: 'NETWORK_ERROR',
          message: `Gemini Web stream timed out after ${Math.round(this.turnIdleTimeoutMs / 1000)}s of inactivity.`,
          accountId: slot.accountId,
          recoverable: true,
          delivered: confirmed ? true : deliveryStatus(),
          ...(confirmed ? { confirmedStall: true as const } : {})
        })
        queue.close()
      }, this.turnIdleTimeoutMs)
    }

    const stopOnChatChange = (): void => {
      finished = true
      clearCompletionSettleTimer()
      if (watchdogTimer) clearTimeout(watchdogTimer)
      queue.push({ type: 'error', code: 'DOM_CHANGED', accountId: slot.accountId, recoverable: false,
        delivered: deliveryStatus(), message: 'CHAT_CHANGED: 网页已切换到其他对话，已停止处理。请核对 Live Web。' })
      queue.close()
    }
    const emitSessionBoundOnce = (cid: string, url?: string) => {
      const cleanCid = cid.replace(/^c_/, '')
      if ((slot.geminiChatId && slot.geminiChatId.replace(/^c_/, '') !== cleanCid) ||
          (firstPageCid && firstPageCid !== cleanCid)) {
        stopOnChatChange()
        return
      }
      if (firstPageCid) observedBoundPath = true
      slot.geminiChatId = cleanCid
      slot.chatUrl = url || `https://gemini.google.com/app/${cleanCid}`
      if (!sessionBoundEmitted) {
        sessionBoundEmitted = true
        resetWatchdog()
        queue.push({
          type: 'session_bound',
          accountId: slot.accountId,
          geminiChatId: cleanCid,
          chatUrl: slot.chatUrl
        })
      }
    }

    const failPageResponse = (cid?: string, retrySuggested = false) => {
      if (cid) emitSessionBoundOnce(cid)
      if (finished) return
      finished = true
      clearCompletionSettleTimer()
      if (watchdogTimer) clearTimeout(watchdogTimer)
      queue.push({ type: 'error', code: 'NETWORK_ERROR', accountId: slot.accountId, recoverable: false,
        delivered: true, message: GEMINI_PAGE_ERROR, ...(retrySuggested ? { retrySuggested: true } : {}) })
      queue.close()
    }

    const emitHeldBackStreamTail = () => {
      const tail = slot.frameParser.finalizeStreamTail()
      if (tail.thinkingDelta) {
        queue.push({ type: 'thinking_delta', delta: tail.thinkingDelta })
      }
      if (tail.textDelta) {
        publishSnapshot(slot.frameParser.getAccumulatedText())
      }
    }

    const finalizeTurnWithImagesAndClose = async (
      finishReason: 'stop' | 'interrupted' | 'max_tokens'
    ) => {
      if (finished) return
      finished = true
      clearCompletionSettleTimer()
      if (watchdogTimer) {
        clearTimeout(watchdogTimer)
        watchdogTimer = null
      }
      if (latestTurnRcid) {
        slot.lastCompletedRcid = latestTurnRcid
      }

      if (finishReason === 'stop' && (sawImageRefInWire || looksLikeMediaPrompt)) {
        try {
          const imgRes = await this.sendPreloadCommand(
            slot,
            { requestId: randomUUID(), action: 'harvest_images' },
            10_000
          )
          if (imgRes.ok && imgRes.images && imgRes.images.length > 0) {
            const outDir = join(tmpdir(), 'gda-generated-images')
            mkdirSync(outDir, { recursive: true })
            for (const img of imgRes.images) {
              const ext = img.mimeType.includes('jpeg') ? 'jpg' : 'png'
              const filePath = join(
                outDir,
                `gemini_${Date.now()}_${randomUUID().slice(0, 6)}.${ext}`
              )
              writeFileSync(filePath, Buffer.from(img.base64Data, 'base64'))
              queue.push({
                type: 'image_generated',
                filePath,
                mimeType: img.mimeType,
                alt: img.alt
              })
            }
          }
        } catch {
          // Non-fatal if image harvest fails
        }
      }

      queue.push({ type: 'turn_complete', finishReason })
      queue.close()
    }

    /**
     * Schedules graceful turn completion after seeing `isCompleted` (`cand[8][0] === 2` / Protobuf `f5.f9.f1 === 2`)
     * or `isFinalChunk` (`part[25]` / Protobuf `f26`). Waiting 750ms on `isCompleted` (or shortening to 120ms once
     * `isFinalChunk` arrives) lets Gemini 4 WebChannel finish its trailing title + contextToken frames and clean
     * socket close before the next ReAct turn submits into the same slot.
     */
    const scheduleCandidateCompletion = (delayMs = 750, forceShorten = false) => {
      if (finished) return
      if (completionSettleTimer) {
        if (!forceShorten) return
        clearTimeout(completionSettleTimer)
        completionSettleTimer = null
      }
      completionSettleTimer = setTimeout(() => {
        completionSettleTimer = null
        if (finished) return
        emitHeldBackStreamTail()
        void finalizeTurnWithImagesAndClose('stop')
      }, delayMs)
    }

    /**
     * Processes decoded wire deltas for a specific `streamId`.
     * Returns `true` if the turn was terminated due to an upstream error frame.
     */
    const processExtractedDeltas = (streamId: string, deltas: ExtractedFrameDelta[]): boolean => {
      for (const d of deltas) {
        // Ignore stale replayed frames from the previous completed turn on reused WebChannel sockets
        if (d.rcid && slot.lastCompletedRcid && d.rcid === slot.lastCompletedRcid) {
          continue
        }

        if (d.errorCode !== undefined) {
          finished = true
          clearCompletionSettleTimer()
          if (watchdogTimer) clearTimeout(watchdogTimer)
          const classified = classifyGeminiErrorCode(d.errorCode)
          if (classified.code === 'RATE_LIMITED') {
            this.pool.reportRateLimit(slot.accountId)
          } else if (classified.code === 'AUTH_REQUIRED') {
            this.markLoginRequired(slot.accountId)
          }
          queue.push({
            type: 'error',
            code: classified.code,
            message: classified.message,
            accountId: slot.accountId,
            recoverable: classified.recoverable,
            delivered: deliveryStatus()
          })
          queue.close()
          return true
        }

        if (d.cid) {
          emitSessionBoundOnce(d.cid)
          if (finished) return true
        }

        const isRealCandidate = Boolean(
          d.hasCandidate ||
            d.rcid ||
            d.thinkingDelta ||
            d.textDelta ||
            d.generatedImageRefs.length > 0 ||
            d.isCompleted
        )
        if (isRealCandidate) {
          if (!hasReceivedRealCandidate || d.thinkingDelta || (d.generatedImageRefs.length && !sawImageRefInWire)) {
            resetWatchdog()
          }
          streamsWithCandidate.add(streamId)
          hasReceivedRealCandidate = true
          if (d.rcid) {
            latestTurnRcid = d.rcid
          }
        }

        if (d.generatedImageRefs.length > 0) {
          sawImageRefInWire = true
        }

        if (d.thinkingDelta) {
          if (fallbackSentThinking.length > 0) {
            const accT = slot.frameParser.getAccumulatedThinking()
            if (accT.length > fallbackSentThinking.length) {
              queue.push({
                type: 'thinking_delta',
                delta: accT.slice(fallbackSentThinking.length)
              })
              fallbackSentThinking = ''
            }
          } else {
            queue.push({ type: 'thinking_delta', delta: d.thinkingDelta })
          }
        }

        if (d.textSnapshot !== undefined) publishSnapshot(d.textSnapshot)
        else if (d.textDelta) publishSnapshot(publishedText + d.textDelta)

        if (d.isFinalChunk && hasReceivedRealCandidate) {
          scheduleCandidateCompletion(120, true)
        } else if (d.isCompleted) {
          scheduleCandidateCompletion(750, false)
        }
      }
      return false
    }

    slot.activeTurnListener = (ev: WebTapStreamEventPayload) => {
      if (finished) return
      switch (ev.kind) {
        case 'slow_receipt': {
          if (ev.turnToken !== turnToken || requestedLiveView || editorAcknowledged || hasReceivedRealCandidate ||
            this.mountedDrawerSlotId || slot.ownerAgentId !== 'primary' || signal?.aborted) break
          requestedLiveView = true
          this.onSlowReceipt?.({ accountId: slot.accountId, slotId: slot.slotId, conversationId: slot.conversationId })
          break
        }
        case 'url_changed': {
          slot.chatUrl = ev.url
          // Never adopt a different chat just because the user navigated in Live Web.
          const pageCid = extractChatIdFromUrl(ev.url)
          if (slot.geminiChatId) {
            // A first-turn wire CID may precede SPA navigation by several seconds.
            if (matchesComposerTarget(ev.url, slot)) observedBoundPath = true
            else if (observedBoundPath || !matchesComposerTarget(ev.url, {})) stopOnChatChange()
          } else if (firstPageCid && firstPageCid !== pageCid) {
            stopOnChatChange()
          } else if (pageCid) {
            firstPageCid = pageCid
            if (editorAcknowledged) emitSessionBoundOnce(pageCid, ev.url)
          }
          break
        }

        case 'captcha_detected': {
          finished = true
          clearCompletionSettleTimer()
          if (watchdogTimer) clearTimeout(watchdogTimer)
          this.pool.reportCaptcha(slot.accountId, ev.reason)
          if (this.pool.getPolicy().autoPauseOnCaptcha) {
            void this.openLiveDrawer({
              accountId: slot.accountId,
              slotId: slot.slotId,
              visible: true
            })
          }
          queue.push({
            type: 'error',
            code: 'CAPTCHA_BLOCKED',
            message: ev.reason,
            accountId: slot.accountId,
            recoverable: true,
            delivered: deliveryStatus()
          })
          queue.close()
          break
        }

        case 'net_stream_chunk': {
          const deltas = slot.frameParser.feed(ev.chunk, ev.streamId)
          if (processExtractedDeltas(ev.streamId, deltas)) {
            return
          }
          break
        }

        case 'net_stream_end': {
          const flushed = slot.frameParser.flush(ev.streamId)
          if (processExtractedDeltas(ev.streamId, flushed)) {
            return
          }

          if (ev.status === 429) {
            finished = true
            clearCompletionSettleTimer()
            if (watchdogTimer) clearTimeout(watchdogTimer)
            this.pool.reportRateLimit(slot.accountId)
            queue.push({
              type: 'error',
              code: 'RATE_LIMITED',
              message: 'Gemini Web returned HTTP 429 Too Many Requests.',
              accountId: slot.accountId,
              recoverable: true,
              delivered: deliveryStatus()
            })
            queue.close()
            return
          }

          if (ev.status === 401 || ev.status === 403) {
            finished = true
            clearCompletionSettleTimer()
            if (watchdogTimer) clearTimeout(watchdogTimer)
            this.markLoginRequired(slot.accountId)
            queue.push({
              type: 'error',
              code: 'AUTH_REQUIRED',
              message: `Gemini Web authentication rejected (HTTP ${ev.status}).`,
              accountId: slot.accountId,
              recoverable: false,
              delivered: deliveryStatus()
            })
            queue.close()
            return
          }

          // CRITICAL: Ignore `net_stream_end` from short-lived WebChannel `processSession` handshake
          // requests (`ofs=0`, `ofs=1`, session init) that never produced any candidate frames!
          if (!streamsWithCandidate.has(ev.streamId)) {
            break
          }

          emitHeldBackStreamTail()
          void finalizeTurnWithImagesAndClose('stop')
          break
        }

        case 'net_stream_error': {
          // If candidate completion was already signaled (`isCompleted` / `isFinalChunk`), settle cleanly
          if (completionSettleTimer) {
            emitHeldBackStreamTail()
            void finalizeTurnWithImagesAndClose('stop')
            break
          }

          // Ignore routine WebChannel long-poll rotation aborts or side-channel handshake errors
          const isInternalPollAbort = /abort/i.test(ev.error) && !signal?.aborted
          if (!streamsWithCandidate.has(ev.streamId) || isInternalPollAbort) {
            break
          }

          finished = true
          clearCompletionSettleTimer()
          if (watchdogTimer) clearTimeout(watchdogTimer)
          queue.push({
            type: 'error',
            code: 'NETWORK_ERROR',
            message: `Gemini stream transport error: ${ev.error}`,
            accountId: slot.accountId,
            recoverable: true,
            delivered: deliveryStatus()
          })
          queue.close()
          break
        }

        case 'dom_fallback_delta': {
          if (ev.turnToken !== turnToken || hasReceivedRealCandidate) break
          if (ev.fullThinking.length > fallbackSentThinking.length) {
            resetWatchdog()
            const deltaT = ev.fullThinking.slice(fallbackSentThinking.length)
            fallbackSentThinking = ev.fullThinking
            queue.push({ type: 'thinking_delta', delta: deltaT })
          }
          if (ev.fullText) publishSnapshot(ev.fullText)
          break
        }

        case 'dom_fallback_complete': {
          if (ev.turnToken !== turnToken || hasReceivedRealCandidate) break
          if (ev.interrupted) {
            void finalizeTurnWithImagesAndClose('interrupted')
            break
          }
          if (isGeminiFailureMessage(ev.fullText)) {
            failPageResponse(editorAcknowledged ? firstPageCid : undefined, isGeminiRetryMessage(ev.fullText))
            break
          }
          if (ev.fullThinking.length > fallbackSentThinking.length) {
            queue.push({
              type: 'thinking_delta',
              delta: ev.fullThinking.slice(fallbackSentThinking.length)
            })
            fallbackSentThinking = ev.fullThinking
          }
          publishSnapshot(ev.fullText)
          void finalizeTurnWithImagesAndClose('stop')
          break
        }
      }
    }

    const onAbort = () => {
      if (finished) return
      clearCompletionSettleTimer()
      void this.sendPreloadCommand(
        slot,
        { requestId: randomUUID(), action: 'stop_generation' },
        3_000
      )
      void finalizeTurnWithImagesAndClose('interrupted')
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    resetWatchdog()

    try {
      if (signal?.aborted) return
      // While awaiting IPC a click may already have occurred. Only an explicit pre-send refusal
      // proves non-delivery; a lost ACK or an early network error must not trigger replay.
      turnState.submitted = true
      const submitRes = await this.sendPreloadCommand(
        slot,
        {
          requestId: randomUUID(),
          action: 'submit_prompt',
          expectedModel: slot.requestedModel,
          ...(watchIdleGoal ? { watchIdleGoal: true } : {}),
          uploadedCount,
          expectedTarget: { geminiChatId: slot.geminiChatId, gemId: slot.gemId },
          text: promptText,
          turnToken
        },
        SUBMIT_IPC_TIMEOUT_MS
      )

      if (!submitRes.ok && !finished && submitRes.error === 'GEMINI_PAGE_ERROR' && submitRes.submitted) {
        failPageResponse(submitRes.submitted.geminiChatId ?? firstPageCid, submitRes.submitted.retrySuggested)
      } else if (!submitRes.ok && !finished && !hasReceivedRealCandidate && !publishedText && !fallbackSentThinking) {
        finished = true
        clearCompletionSettleTimer()
        if (watchdogTimer) clearTimeout(watchdogTimer)
        const errMsg = submitRes.error ?? 'Failed to submit prompt to Gemini Web UI'
        if (/^(?:DRAFT_PRESENT|COMPOSER_CHANGED|SUBMISSION_UNCERTAIN)/.test(errMsg)) slot.draftParked = true
        const isCaptcha = errMsg.startsWith('CAPTCHA_BLOCKED')
        const authLost = errMsg.startsWith('AUTH_REQUIRED:')
        if (authLost) this.markLoginRequired(slot.accountId, errMsg.includes(LOGIN_UNCONFIRMED))
        if (isCaptcha) {
          this.pool.reportCaptcha(slot.accountId, errMsg)
        }
        queue.push({
          type: 'error',
          code: isCaptcha ? 'CAPTCHA_BLOCKED' : authLost ? 'AUTH_REQUIRED' : 'DOM_CHANGED',
          message: errMsg,
          accountId: slot.accountId,
          ...(authLost ? { recoverable: false, delivered: false as const } : guardSubmissionFailure(errMsg))
        })
        queue.close()
      } else if (submitRes.ok && !finished) {
        editorAcknowledged = true
        resetWatchdog()
        if (submitRes.submitted?.geminiChatId || firstPageCid) {
          observedBoundPath = true
          emitSessionBoundOnce(submitRes.submitted?.geminiChatId ?? firstPageCid!)
        }
      }

      for await (const item of queue) {
        yield item
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      clearCompletionSettleTimer()
      if (watchdogTimer) clearTimeout(watchdogTimer)
      releaseMediaLock?.()
    }
  }

  private async injectAttachmentsViaCdp(
    slot: ManagedSlot,
    attachments: AttachmentPayload[]
  ): Promise<void> {
    if (!slot.view) throw new Error('CHAT_CHANGED: 附件目标窗口已关闭。')
    const validFiles = attachments.map((a) => a.filePath)
    const ensureFilesAvailable = () => {
      for (const path of validFiles) {
        try {
          if (statSync(path).isFile()) continue
        } catch { /* Do not leak path details. */ }
        throw new Error('ATTACHMENT_MISSING: 附件不存在或不可读取，整条消息未发送。请重新选择附件。')
      }
    }
    ensureFilesAvailable()

    const prep = await this.sendPreloadCommand(
      slot,
      { requestId: randomUUID(), action: 'prepare_file_input', checkDraft: true,
        expectedTarget: { geminiChatId: slot.geminiChatId, gemId: slot.gemId } },
      8_000
    )
    if (!prep.ok || !prep.fileInputSelector) {
      throw new Error(prep.error ?? 'Unable to prepare <input type="file"> for attachment upload.')
    }

    const dbg = slot.view.webContents.debugger
    let attachedHere = false
    try {
      if (!dbg.isAttached()) {
        dbg.attach('1.3')
        attachedHere = true
      }
      const doc = (await dbg.sendCommand('DOM.getDocument', { depth: 0 })) as {
        root: { nodeId: number }
      }
      const query = (await dbg.sendCommand('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: prep.fileInputSelector
      })) as { nodeId: number }

      if (!query.nodeId) {
        throw new Error(`CDP DOM.querySelector found no node for ${prep.fileInputSelector}`)
      }

      if (!matchesComposerTarget(slot.view.webContents.getURL(), slot)) {
        throw new Error('CHAT_CHANGED: 网页会话已切换，未上传附件。')
      }
      ensureFilesAvailable()
      await dbg.sendCommand('DOM.setFileInputFiles', {
        nodeId: query.nodeId,
        files: validFiles
      })

      // Give Gemini Web's upload widget time to upload the bytes to `content-push.googleapis.com`
      const waitMs = Math.min(4_500, 650 + validFiles.length * 500)
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    } finally {
      if (attachedHere && dbg.isAttached()) {
        try {
          dbg.detach()
        } catch {
          // Ignore detach race
        }
      }
    }
  }

  // ---------------- Deterministic Mock Replay Mode ----------------

  private async *executeMockTurn(
    slot: ManagedSlot,
    input: { text: string; attachments?: AttachmentPayload[] },
    signal?: AbortSignal
  ): AsyncIterable<RawStreamChunk> {
    if (!slot.geminiChatId) {
      slot.geminiChatId = `mock_chat_${randomUUID().slice(0, 8)}`
      slot.chatUrl = `https://gemini.google.com/app/${slot.geminiChatId}`
      yield {
        type: 'session_bound',
        accountId: slot.accountId,
        geminiChatId: slot.geminiChatId,
        chatUrl: slot.chatUrl
      }
    }

    if (this.mockResponder) {
      const customOut = await this.mockResponder({
        slotId: slot.slotId,
        accountId: slot.accountId,
        conversationId: slot.conversationId,
        ownerAgentId: slot.ownerAgentId,
        text: input.text,
        attachments: input.attachments
      })
      if (Array.isArray(customOut)) {
        for (const chunk of customOut) {
          if (signal?.aborted) {
            yield { type: 'turn_complete', finishReason: 'interrupted' }
            return
          }
          yield chunk
        }
      } else {
        for await (const chunk of customOut) {
          if (signal?.aborted) {
            yield { type: 'turn_complete', finishReason: 'interrupted' }
            return
          }
          yield chunk
        }
      }
      return
    }

    // Default deterministic mock stream
    yield { type: 'thinking_delta', delta: 'Analyzing request in deterministic mock mode...\n' }
    const reply = `Mock Gemini response from account "${slot.accountId}" (${slot.ownerAgentId}).`
    const mid = Math.ceil(reply.length / 2)
    yield { type: 'text_delta', delta: reply.slice(0, mid) }
    yield { type: 'text_delta', delta: reply.slice(mid) }
    yield { type: 'turn_complete', finishReason: 'stop' }
  }

  // ---------------- Slot & View Lifecycle Helpers ----------------

  private selectBestAccountForSession(
    preferredId: string | undefined,
    strictResume: boolean
  ) {
    const all = this.pool.listAccounts()
    if (strictResume && preferredId && !all.some(a => a.id === preferredId)) {
      throw new Error('AUTH_REQUIRED: 原对话绑定的账号不存在，未切换到其他账号。')
    }
    if (all.length === 0) {
      return this.pool.ensureDefaultAccount()
    }

    if (preferredId) {
      const pref = all.find((a) => a.id === preferredId)
      if (
        pref &&
        (strictResume || pref.status === 'ready' || !all.some((x) => x.status === 'ready'))
      ) {
        return pref
      }
    }

    const ready = all.filter((a) => a.status === 'ready')
    if (ready.length > 0) {
      ready.sort((a, b) => a.activeSlots - b.activeSlots)
      return ready[0]!
    }
    return all[0]!
  }

  private async getOrCreateAccountProbeSlot(accountId: string): Promise<ManagedSlot> {
    const alive = Array.from(this.slots.values()).filter(
      (s) => s.accountId === accountId && s.view && !s.view.webContents.isDestroyed()
    )
    // Prefer a slot no agent is holding, so probes (model menu, auth checks) don't poke a live chat
    const existing = alive.find((s) => !s.leaseOwner && !s.busy) ?? alive[0]
    if (existing) return existing

    const acct = this.pool.getAccount(accountId)
    if (!acct) throw new Error('AUTH_REQUIRED: 未找到指定的 Google 账号。')
    this.evictOldestIdleSlotIfNeeded()
    return this.createFreshWebContentsSlot({
      accountId: acct.id,
      partition: acct.partition,
      ownerAgentId: 'probe',
      conversationId: `probe_${acct.id}`,
      model: 'auto',
      initialUrl: 'https://gemini.google.com/app'
    })
  }

  private async createFreshWebContentsSlot(params: {
    accountId: string
    partition: string
    ownerAgentId: string
    conversationId: string
    geminiChatId?: string
    gemId?: string
    model: GeminiModelTier
    initialUrl: string
    signal?: AbortSignal
    leaseOwner?: string
  }): Promise<ManagedSlot> {
    const policy = this.pool.getPolicy()
    const ses = this.sessionFactory.getOrCreateAccountSession(params.partition, {
      sanitizeUserAgent: policy.sanitizeUserAgent
    })
    if (params.partition.startsWith('persist:')) this.persistentProfiles.add(ses)

    const preloadPath = resolveGeminiPreloadPath()
    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        backgroundThrottling: false
      }
    })

    view.webContents.setBackgroundThrottling(false)
    view.webContents.setAudioMuted(true)
    // A parked native view can report new bounds but retain its original CSS
    // viewport until shown. Give a startup probe desktop width *at creation*.
    this.ensureViewParkedOffscreen(view, PARKED_OFFSCREEN_BOUNDS)

    if (process.platform === 'win32' && !this.isMock && !params.gemId &&
        ['probe', 'primary', 'model-check'].includes(params.ownerAgentId)) {
      // Do not advertise this view as an available slot during its local
      // bootstrap. Shutdown/removal must not leave an orphan or start a load.
      this.checkingViews.add(view)
      try {
        await this.parkedRenderer.prepare(view)
        if (this.disposed || params.signal?.aborted || view.webContents.isDestroyed() ||
            this.pool.getAccount(params.accountId)?.partition !== params.partition) {
          throw new Error('后台窗口或账号已变化，未发送。')
        }
        this.checkingViews.delete(view)
      } catch (err) {
        this.closeCheckView(view)
        throw err
      }
    }

    // Keep popups (e.g. Google Sign-In steps) inside the same view so user can complete login in Live Drawer
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (isAccountPopup(url)) {
        void this.navigateViewSafely(view, url).catch(() => {})
      }
      return { action: 'deny' }
    })

    const slotId = `slot_${randomUUID().slice(0, 8)}`
    const slot: ManagedSlot = {
      slotId,
      accountId: params.accountId,
      ownerAgentId: params.ownerAgentId,
      conversationId: params.conversationId,
      geminiChatId: params.geminiChatId,
      gemId: params.gemId,
      requestedModel: params.model,
      chatUrl: params.initialUrl,
      busy: false,
      // Leased before it becomes visible in `this.slots`, i.e. before the navigation await below
      leaseOwner: params.leaseOwner,
      lastActiveAt: Date.now(),
      view,
      frameParser: new GeminiFrameStreamParser()
    }

    const wcId = view.webContents.id
    this.slots.set(slotId, slot)
    this.webContentsIdToSlotId.set(wcId, slotId)

    // Auto-refresh account status whenever user completes interactive login inside the Live Drawer
    view.webContents.on('did-navigate', (_ev, url) => {
      if (url !== PROBE_HOME) slot.coldProbe = undefined
      this.parkedRenderer.didNavigate(view, url)
      this.cancelLoginRetry(slot)
      slot.homeReading = undefined
      slot.documentConfirmedAt = Date.now()
      slot.chatUrl = url
      if (url.startsWith('https://accounts.google.com/') && this.pool.getAccount(slot.accountId)) {
        this.markLoginRequired(slot.accountId)
      }
    })
    const checkIdlePage = (): void => {
      if (!this.disposed && !view.webContents.isDestroyed() && view.webContents.getURL().startsWith('https://gemini.google.com/') &&
        !slot.busy && !slot.leaseOwner) {
        const url = view.webContents.getURL()
        if (!matchesComposerTarget(url, {}) && !accountHomeForChat(url)) return
        void this.checkAccountAuth(slot.accountId).catch(() => {})
      }
    }
    // A long navigation can outlive loadAccountDocument's deadline. DOM readiness
    // still triggers a fresh observation even if slow resources delay window.load.
    view.webContents.on('dom-ready', checkIdlePage)
    view.webContents.on('did-finish-load', checkIdlePage)

    if (params.ownerAgentId === 'probe' && !params.leaseOwner && params.initialUrl === PROBE_HOME) {
      this.watchFirstHomeLoad(slot)
      await this.loadAccountDocument(view, params.initialUrl)
    } else if (params.geminiChatId) {
      try {
        await this.withWebCheck(slot, params.signal, () => this.navigateViewSafely(view, params.initialUrl, params.signal))
      } catch (err) {
        slot.leaseOwner = undefined
        throw err
      }
    } else {
      await this.navigateViewSafely(view, params.initialUrl)
    }
    return slot
  }

  /** Runs `work` unless the same `key` already has a run in flight, whose result it then shares. */
  private shareInFlight<T>(runs: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
    const running = runs.get(key)
    if (running) return running
    const run = work().finally(() => {
      if (runs.get(key) === run) runs.delete(key)
    })
    runs.set(key, run)
    return run
  }

  /** Loads `url` in `view` once the view's previous navigation has settled (see `navigations`). */
  private navigateViewSafely(view: WebContentsView, url: string, signal?: AbortSignal): Promise<void> {
    const previous = this.navigations.get(view) ?? Promise.resolve()
    const chat = extractChatIdFromUrl(url)
    const next = previous.then(() => chat
      ? this.openBoundChat(view, url, chat, signal)
      : this.navigateNow(view, url))
    this.navigations.set(view, next.catch(() => {}))
    return next
  }

  /**
   * A cold account page may already show its controls while window.load is still
   * outstanding. Stopping it and accepting a load promise with any nonempty URL
   * can hand its old /app editor to a resumed actor. Wait on ONE navigation,
   * require the exact chat and a ready document, and still run all normal probes
   * afterwards. A redirect, cancellation or timeout must never start a new chat.
   */
  private openBoundChat(view: WebContentsView, url: string, cid: string, signal?: AbortSignal): Promise<void> {
    const wc = view.webContents
    const target = { geminiChatId: cid }
    return new Promise<void>((resolve, reject) => {
      let done = false
      const finish = (failure?: string) => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        wc.removeListener('dom-ready', ready)
        wc.removeListener('did-navigate', committed)
        wc.removeListener('destroyed', closed)
        if (failure) reject(new Error(failure))
        else resolve()
      }
      const closed = () => finish('CHAT_CHANGED: 目标对话窗口已关闭，未发送。')
      const cancel = () => finish('目标对话加载已停止，未发送。')
      const committed = (_event: unknown, next: string) => {
        if (!matchesComposerTarget(next, target)) {
          finish(next.startsWith('https://accounts.google.com/') ? LOGIN_NEEDED :
            'CHAT_CHANGED: 未返回原对话，未发送。请在实况 Web 核对。')
        }
      }
      const ready = () => {
        if (done) return
        if (this.disposed || wc.isDestroyed()) return closed()
        if (matchesComposerTarget(wc.getURL(), target)) finish()
      }
      const timer = setTimeout(() => finish('CHAT_CHANGED: 等待原对话加载超时，未发送。'), 40_000)
      if (signal?.aborted) return cancel()
      if (this.disposed || wc.isDestroyed()) return closed()
      signal?.addEventListener('abort', cancel, { once: true })
      wc.on('dom-ready', ready)
      wc.on('did-navigate', committed)
      wc.once('destroyed', closed)
      const failed = () => finish('CHAT_CHANGED: 原对话加载失败，未发送。')
      try { void wc.loadURL(url).then(ready, failed) } catch { failed() }
    })
  }

  private async navigateNow(view: WebContentsView, url: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (view.webContents.isDestroyed()) return
      try {
        // Still loading after an earlier navigation gave up waiting (16 s): end that one first
        if (view.webContents.isLoading()) view.webContents.stop()
        await Promise.race([
          view.webContents.loadURL(url),
          new Promise<void>((resolve) => setTimeout(resolve, 16_000))
        ])
        const landedUrl = view.webContents.getURL()
        if (landedUrl && !landedUrl.startsWith('chrome-error://')) {
          return
        }
      } catch {
        // Retry once on transient proxy connection reset (e.g. ERR_CONNECTION_CLOSED)
      }
      if (attempt === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 900))
      }
    }
  }

  private evictOldestIdleSlotIfNeeded(): void {
    const liveSlots = Array.from(this.slots.values()).filter((s) => s.view !== null)
    if (liveSlots.length < this.maxWarmViews) return

    const evictable = liveSlots
      .filter((s) => !s.draftParked && !s.busy && !s.leaseOwner && s.slotId !== this.mountedDrawerSlotId)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt)

    if (evictable.length > 0) {
      const victim = evictable[0]!
      this.destroySlotView(victim)
      this.slots.delete(victim.slotId)
    }
  }

  private destroySlotView(slot: ManagedSlot): void {
    this.cancelLoginRetry(slot)
    if (!slot.view) return
    if (this.mountedDrawerSlotId === slot.slotId) {
      this.mountedDrawerSlotId = null
    }
    const hostWin = this.getLiveHostWindow()
    if (hostWin) {
      try {
        if (hostWin.contentView.children.includes(slot.view)) {
          hostWin.contentView.removeChildView(slot.view)
        }
      } catch {
        // Ignore if already detached
      }
    }
    const wc = slot.view.webContents
    if (!wc.isDestroyed()) {
      this.webContentsIdToSlotId.delete(wc.id)
      try {
        wc.close()
      } catch {
        // Ignore close error
      }
    }
    slot.view = null
  }

  private ensureViewParkedOffscreen(view: WebContentsView, initial?: typeof PARKED_OFFSCREEN_BOUNDS): void {
    const hostWin = this.getLiveHostWindow()
    if (!hostWin) {
      if (initial) view.setBounds(initial)
      return
    }
    try {
      if (!hostWin.contentView.children.includes(view)) {
        hostWin.contentView.addChildView(view)
      }
      // A view born entirely outside its parent can report innerWidth/Height = 0
      // even after setBounds. Lay out only the brand-new empty view, then move
      // it back synchronously, before the first URL is loaded or any paint.
      if (initial && !view.webContents.getURL()) view.setBounds({ ...initial, x: 0, y: 0 })
    } catch {
      // Ignore if window is closing
    } finally {
      if (!view.webContents.isDestroyed()) view.setBounds(initial ?? PARKED_OFFSCREEN_BOUNDS)
    }
  }

  private attachAndFocusDrawerView(hostWin: BrowserWindow, slot: ManagedSlot): void {
    if (!slot.view || slot.view.webContents.isDestroyed()) return
    try {
      // Re-adding brings the target WebContentsView above any sibling parked views
      hostWin.contentView.addChildView(slot.view)
      slot.coldProbe = undefined
      this.mountedDrawerSlotId = slot.slotId
      slot.view.setBounds(this.drawerBounds)
    } catch {
      // Ignore if host window was closed mid-call
    }
  }

  private unmountCurrentDrawerView(): void {
    if (!this.mountedDrawerSlotId) return
    const prevSlot = this.slots.get(this.mountedDrawerSlotId)
    this.mountedDrawerSlotId = null
    if (prevSlot?.view && !prevSlot.view.webContents.isDestroyed()) {
      // Park offscreen rather than removing from contentView so Chromium keeps a live 1280x840 layout viewport
      this.ensureViewParkedOffscreen(prevSlot.view)
    }
  }

  private getLiveHostWindow(): BrowserWindow | null {
    const win = this.hostWindowGetter()
    if (!win || win.isDestroyed()) return null
    return win
  }

  private registerIpcListeners(): void {
    if (this.ipcRegistered) return
    this.ipcRegistered = true
    ipcMain.on(WEB_TAP_IPC.STREAM_EVENT, this.boundStreamHandler)
    ipcMain.on(WEB_TAP_IPC.COMMAND_RES, this.boundCmdResHandler)
  }

  private handleIncomingWebTapEvent(
    senderWebContentsId: number,
    payload: WebTapStreamEventPayload
  ): void {
    const slotId = this.webContentsIdToSlotId.get(senderWebContentsId)
    if (!slotId) return
    const slot = this.slots.get(slotId)
    if (!slot) return

    if (payload.kind === 'url_changed') {
      if (slot.homeReading && slot.homeReading.chatUrl !== payload.url) slot.homeReading = undefined
      slot.chatUrl = payload.url
      if (!slot.busy && !slot.leaseOwner) slot.geminiChatId = extractChatIdFromUrl(payload.url)
    }

    if (slot.activeTurnListener) {
      slot.activeTurnListener(payload)
    } else if (payload.kind === 'captcha_detected') {
      this.pool.reportCaptcha(slot.accountId, payload.reason)
    }
  }

  private invalidateHomeReadings(accountId: string): void {
    this.accountEpoch.set(accountId, (this.accountEpoch.get(accountId) ?? 0) + 1)
    for (const s of this.slots.values()) if (s.accountId === accountId) {
      this.cancelLoginRetry(s)
      s.homeReading = undefined
    }
  }

  private markLoginRequired(accountId: string, unconfirmed = false): void {
    this.invalidateHomeReadings(accountId)
    if (!this.disposed && this.pool.getAccount(accountId)) this.pool.updateAccountAuth(accountId, unconfirmed ? undefined : false)
  }

  /** On a fresh account view the editor and account badge can be usable long before
   * window.load (slow fonts, images, etc.). DOM readiness only allows a read-only
   * probe; it is never positive evidence of login. Never navigate an existing editor. */
  private loadAccountDocument(view: WebContentsView, home: string, confirmingChat = false): Promise<boolean> {
    const wc = view.webContents
    if (this.disposed || wc.isDestroyed()) return Promise.resolve(false)
    return new Promise(resolve => {
      let done = false
      const finish = (ok: boolean): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        wc.removeListener('dom-ready', ready)
        wc.removeListener('destroyed', failed)
        resolve(ok && !this.disposed && !wc.isDestroyed() && wc.getURL() === home)
      }
      const ready = (): void => finish(true)
      const failed = (): void => finish(false)
      // An idle account view remains alive and can signal a later dom-ready.
      // The one-off view backing a compact chat would instead be closed here.
      // Slow background chats can exceed 40 s even with a valid session. Bound
      // the single navigation, never reload or accept a badge from another URL.
      const timer = setTimeout(failed, confirmingChat ? 90_000 : 20_000)
      wc.once('dom-ready', ready)
      wc.once('destroyed', failed)
      // Even after dom-ready, closing the temporary view can reject the outstanding
      // loadURL promise. Keep the rejection handler, but settle and clean up only once.
      try { void wc.loadURL(home).then(ready, failed) } catch { failed() }
    })
  }

  private closeCheckView(view: WebContentsView): void {
    if (!this.checkingViews.delete(view)) return
    const host = this.getLiveHostWindow()
    try {
      if (host?.contentView.children.includes(view)) host.contentView.removeChildView(view)
    } catch {
      // The owner can be destroyed concurrently with a verification in progress.
    } finally {
      if (!view.webContents.isDestroyed()) view.webContents.close()
    }
  }

  /** Give a same-session homepage a real layout viewport, parked outside the client.
   * It is never shown in the drawer, focused, clicked or typed into. A login redirect,
   * challenge, error or missing badge is not proof. */
  private async readAccountHome(profile: Session, home: string): Promise<boolean> {
    return await this.readHomeState(profile, home, true) === 'signed-in'
  }

  private async readHomeState(profile: Session, home: string, confirmingChat = false): Promise<WebLoginState> {
    if (this.disposed || !profile) return 'unknown'
    const view = new WebContentsView({ webPreferences: {
      session: profile, preload: resolveGeminiPreloadPath(), contextIsolation: true, nodeIntegration: false,
      sandbox: true, backgroundThrottling: false, spellcheck: false
    } })
    this.checkingViews.add(view)
    const wc = view.webContents
    try {
      this.ensureViewParkedOffscreen(view, ACCOUNT_VIEW_BOUNDS)
      wc.setAudioMuted(true)
      wc.setWindowOpenHandler(() => ({ action: 'deny' }))
      wc.on('will-redirect', (event, url) => {
        if (!url.startsWith('https://gemini.google.com/')) event.preventDefault()
      })
      const loaded = await this.loadAccountDocument(view, home, confirmingChat)
      if (!loaded || this.disposed || wc.isDestroyed() || wc.getURL() !== home) return 'unknown'
      const probe = await this.readPageLogin({ view }, {}, confirmingChat)
      if (!probe.ok || !probe.auth || probe.auth.url !== home || this.disposed ||
          wc.isDestroyed() || wc.getURL() !== home || wc.session !== profile) return 'unknown'
      if (probe.auth.signedOut) return 'signed-out'
      if (!probe.auth.authenticated) return 'unknown'
      const challenge = await this.sendPreloadCommand({ view }, { requestId: randomUUID(), action: 'check_captcha' }, 2_000)
      return challenge.ok && challenge.captcha?.detected === false &&
        !this.disposed && !wc.isDestroyed() && wc.getURL() === home && wc.session === profile
        ? 'signed-in' : 'unknown'
    } catch {
      return 'unknown'
    } finally {
      this.closeCheckView(view)
    }
  }

  /** Only warm a newly loaded, explicitly bound goal. A cold document gets
   * a read-only probe; model selection and sending still require the regular
   * preflight. Do not open the drawer or navigate to obtain proof here. */
  private async warmGoalDocument(slot: ManagedSlot, signal?: AbortSignal): Promise<void> {
    if (!slot.waitForGoalPicker || !slot.geminiChatId || !slot.view || !slot.leaseOwner ||
        this.disposed || signal?.aborted || !this.parkedRenderer.needsProbe(slot.view) ||
        !matchesComposerTarget(slot.view.webContents.getURL(), slot)) return
    await this.sendPreloadCommand(slot, {
      requestId: randomUUID(), action: 'probe_auth', checkDraft: true,
      expectedTarget: { geminiChatId: slot.geminiChatId }
    }, 8_000).catch(() => undefined)
  }

  /** The first probe may arrive before the app hydrates. Only repeat the read-only
   * observation on an unchanged, unrecognised homepage. Do not reload, click or post. */
  private async readPageLogin(
    slot: Pick<ManagedSlot, 'view' | 'draftParked' | 'homeReading'>, guard: ComposerGuard = {}, confirmingChat = false
  ): Promise<PreloadCommandResponse> {
    const wc = slot.view?.webContents
    const probe = () => this.sendPreloadCommand(slot, { requestId: randomUUID(), action: 'probe_auth', ...guard }, 8_000)
    const deadline = Date.now() + 90_000
    let result = await probe()
    // A slow header has taken longer than twelve 3.6s observations even
    // after dom-ready. Give only the unchanged, read-only verification view
    // one more window. Never reload or extend the life of an old reading.
    const maxReadings = confirmingChat ? 24 : 3
    for (let attempt = 1; attempt < maxReadings; attempt++) {
      const auth = result.auth
      if (!result.ok || !auth || auth.authenticated || auth.signedOut !== false ||
          !matchesComposerTarget(auth.url, {}) || this.disposed || !wc || wc.isDestroyed() ||
          slot.view?.webContents !== wc || wc.getURL() !== auth.url) break
      if (confirmingChat && Date.now() >= deadline) break
      if (confirmingChat && attempt === 12) {
        const challenge = await this.sendPreloadCommand(slot, { requestId: randomUUID(), action: 'check_captcha' }, 2_000)
        if (!challenge.ok || challenge.captcha?.detected !== false || this.disposed || wc.isDestroyed() ||
            slot.view?.webContents !== wc || wc.getURL() !== auth.url || Date.now() >= deadline) break
      }
      result = await probe()
    }
    return result
  }

  private async probeAccountPage(
    slot: ManagedSlot, guard: ComposerGuard = {}, refresh = false
  ): Promise<PreloadCommandResponse> {
    const current = slot.view?.webContents
    // A positive reading from the beginning of the preceding turn may still
    // be technically valid but expire between injecting the text and clicking.
    if (refresh || (guard.checkDraft && slot.homeReading && current && !current.isDestroyed() &&
        !pageIsSignedIn('unknown', current.getURL(), slot.homeReading, Date.now(), COMPOSER_RESERVE_MS))) {
      slot.homeReading = undefined
    }
    const probe = () => this.readPageLogin(slot, guard)
    const first = await probe()
    const auth = first.auth
    if (auth?.signedOut) this.invalidateHomeReadings(slot.accountId)
    if (!first.ok || !auth || auth.authenticated || auth.signedOut !== false || !auth.hasComposer || !current ||
        current.isDestroyed() || this.disposed || current.getURL() !== auth.url) return first
    const home = accountHomeForChat(auth.url)
    if (!home) return first
    const profile = current.session
    const epoch = this.accountEpoch.get(slot.accountId) ?? 0
    const key = slot.accountId + ':' + epoch + ':' + home
    const signedIn = await this.shareInFlight(this.homeChecks, key, () => this.readAccountHome(profile, home))
    if (!signedIn || this.disposed || (this.accountEpoch.get(slot.accountId) ?? 0) !== epoch ||
        slot.view?.webContents !== current || current.isDestroyed() ||
        current.getURL() !== auth.url || current.session !== profile || !this.pool.getAccount(slot.accountId)) return first
    slot.homeReading = { chatUrl: auth.url, checkedAt: Date.now() }
    // Re-read the actual page: a draft, sign-out button or navigation might have appeared.
    const checked = await probe()
    if (checked.auth?.signedOut) this.invalidateHomeReadings(slot.accountId)
    return checked
  }

  private sendPreloadCommand(
    slot: Pick<ManagedSlot, 'view' | 'draftParked' | 'homeReading'>,
    req: PreloadCommandRequest & ComposerGuard,
    timeoutMs = 10_000
  ): Promise<PreloadCommandResponse> {
    if (!slot.view || slot.view.webContents.isDestroyed()) {
      return Promise.resolve({
        requestId: req.requestId,
        ok: false,
        error: 'WebContentsView is not available'
      })
    }

    const view = slot.view
    return new Promise<PreloadCommandResponse>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingCmdMap.delete(req.requestId)
        resolve({
          requestId: req.requestId,
          ok: false,
          error: `Timed out waiting for preload command "${req.action}" (${timeoutMs}ms)`
        })
      }, timeoutMs)

      this.pendingCmdMap.set(req.requestId, {
        senderId: slot.view!.webContents.id, timer,
        resolve: (res) => {
          if (res.error?.startsWith('DRAFT_PRESENT')) slot.draftParked = true
          else if (req.checkDraft && res.ok && res.auth?.authenticated && !res.auth.signedOut && res.auth.hasComposer) slot.draftParked = false
          resolve(res)
        }
      })
      const wc = slot.view!.webContents
      if (slot.homeReading && !pageIsSignedIn('unknown', wc.getURL(), slot.homeReading)) slot.homeReading = undefined
      wc.send(WEB_TAP_IPC.COMMAND_REQ, slot.homeReading ? { ...req, homeReading: slot.homeReading } : req)
    }).then(async res => {
      if (req.action === 'probe_auth' && !this.disposed && slot.view === view) {
        await this.parkedRenderer.afterProbe(view, res)
      }
      return res
    })
  }
}

/**
 * Zero-allocation async iterable push queue bridging event callbacks into `for await...of` generators.
 */
class AsyncChunkQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = []
  private readonly resolvers: Array<(res: IteratorResult<T>) => void> = []
  private closed = false

  public push(item: T): void {
    if (this.closed) return
    if (this.resolvers.length > 0) {
      const resolve = this.resolvers.shift()!
      resolve({ value: item, done: false })
    } else {
      this.items.push(item)
    }
  }

  public close(): void {
    if (this.closed) return
    this.closed = true
    while (this.resolvers.length > 0) {
      const resolve = this.resolvers.shift()!
      resolve({ value: undefined as unknown as T, done: true })
    }
  }

  public [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false })
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true })
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.resolvers.push(resolve)
        })
      }
    }
  }
}
