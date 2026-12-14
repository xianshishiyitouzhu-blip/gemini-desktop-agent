import { randomUUID } from 'node:crypto'
import type {
  AccountHealthStatus,
  AntiBanPolicyConfig,
  GoogleAccountProfile
} from '@shared/contracts/accounts'

export interface AccountPoolPersistenceAdapter {
  loadAccounts?: () => GoogleAccountProfile[]
  saveAccount?: (account: GoogleAccountProfile) => void
  deleteAccount?: (accountId: string) => void
  loadPolicy?: () => AntiBanPolicyConfig | undefined
  savePolicy?: (policy: AntiBanPolicyConfig) => void
}

export interface MultiAccountPoolCallbacks {
  onAccountsChanged?: (accounts: GoogleAccountProfile[], policy: AntiBanPolicyConfig) => void
  onCaptchaAlert?: (alert: { accountId: string; accountLabel: string; message: string }) => void
}

export interface AcquireAccountLeaseOptions {
  conversationId: string
  preferredAccountId?: string
  /** If true, strictly binds to the sticky/preferred account and throws if unavailable */
  strictAccount?: boolean
  signal?: AbortSignal
}

export interface AccountTurnLease {
  account: GoogleAccountProfile
  /** Applies human-like inter-turn pacing jitter before sending a prompt on this account */
  waitForHumanPacing: (signal?: AbortSignal) => Promise<void>
  /** Acquires the per-account exclusive media lock (concurrency = 1 for image/video gen) */
  acquireMediaMutex: (signal?: AbortSignal) => Promise<() => void>
  /** Releases the concurrency slot when the turn stream completes or errors */
  release: () => void
}

interface InternalWaiter {
  preferredAccountId?: string
  strictAccount: boolean
  resolve: (accountId: string) => void
  reject: (err: Error) => void
  cleanupAbort?: () => void
}

export const DEFAULT_ANTI_BAN_POLICY: AntiBanPolicyConfig = {
  minInterTurnDelayMs: 900,
  maxInterTurnDelayMs: 2400,
  maxConcurrentPerAccount: 2,
  autoPauseOnCaptcha: true,
  sanitizeUserAgent: true
}

/**
 * Multi-Google-Account Pool Manager enforcing Anti-Ban First discipline:
 * - Physical partition mapping (`persist:gemini-acct-<id>`)
 * - Sticky conversation-to-account affinity so multi-turn `/app/<cid>` threads stay intact
 * - Bounded per-account concurrency semaphore (`<= maxConcurrency`) + least-loaded LRU routing
 * - Per-account exclusive media generation mutex (`= 1`)
 * - Log-normal / jittered inter-turn human pacing delay
 * - Exponential backoff rate-limit cooldown & instant CAPTCHA circuit breaker
 */
export class MultiAccountPoolManager {
  private readonly accounts = new Map<string, GoogleAccountProfile>()
  private policy: AntiBanPolicyConfig
  private readonly stickyConversationMap = new Map<string, string>()
  private readonly lastDispatchAtMs = new Map<string, number>()
  private readonly rateLimitStrikes = new Map<string, number>()
  private readonly lastCaptchaAlertAtMs = new Map<string, number>()
  private readonly mediaMutexQueues = new Map<string, Array<() => void>>()
  private readonly mediaMutexLocked = new Set<string>()
  private readonly waiters: InternalWaiter[] = []
  private cooldownTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly persistence: AccountPoolPersistenceAdapter = {},
    private readonly callbacks: MultiAccountPoolCallbacks = {}
  ) {
    const persistedPolicy = this.persistence.loadPolicy?.()
    this.policy = {
      ...DEFAULT_ANTI_BAN_POLICY,
      ...(persistedPolicy ?? {})
    }

    const persistedAccounts = this.persistence.loadAccounts?.() ?? []
    for (const acct of persistedAccounts) {
      this.accounts.set(acct.id, {
        ...acct,
        activeSlots: 0
      })
    }

    if (this.accounts.size === 0) {
      this.ensureDefaultAccount()
    }

    this.startCooldownRecoveryTicker()
  }

  public dispose(): void {
    if (this.cooldownTimer) {
      clearInterval(this.cooldownTimer)
      this.cooldownTimer = null
    }
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!
      w.cleanupAbort?.()
      w.reject(new Error('MultiAccountPoolManager disposed'))
    }
  }

  public ensureDefaultAccount(): GoogleAccountProfile {
    const existing = this.listAccounts()[0]
    if (existing) return existing

    const now = new Date().toISOString()
    const id = 'default'
    const profile: GoogleAccountProfile = {
      id,
      label: 'Primary Google Account',
      partition: `persist:gemini-acct-${id}`,
      status: process.env.GDA_MOCK_TRANSPORT === '1' ? 'ready' : 'unauthenticated',
      activeSlots: 0,
      maxConcurrency: this.policy.maxConcurrentPerAccount,
      totalTurns: 0,
      createdAt: now
    }
    this.accounts.set(id, profile)
    this.persistence.saveAccount?.(profile)
    this.emitChanged()
    return { ...profile }
  }

  public listAccounts(): GoogleAccountProfile[] {
    this.refreshExpiredCooldowns()
    return Array.from(this.accounts.values())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((a) => ({ ...a }))
  }

  public getAccount(accountId: string): GoogleAccountProfile | undefined {
    this.refreshExpiredCooldowns()
    const found = this.accounts.get(accountId)
    return found ? { ...found } : undefined
  }

  public getPolicy(): AntiBanPolicyConfig {
    return { ...this.policy }
  }

  public updatePolicy(patch: Partial<AntiBanPolicyConfig>): AntiBanPolicyConfig {
    const minDelay = Math.max(0, patch.minInterTurnDelayMs ?? this.policy.minInterTurnDelayMs)
    const maxDelay = Math.max(minDelay, patch.maxInterTurnDelayMs ?? this.policy.maxInterTurnDelayMs)
    const maxConc = Math.max(1, Math.min(6, patch.maxConcurrentPerAccount ?? this.policy.maxConcurrentPerAccount))

    this.policy = {
      ...this.policy,
      ...patch,
      minInterTurnDelayMs: minDelay,
      maxInterTurnDelayMs: maxDelay,
      maxConcurrentPerAccount: maxConc
    }
    this.persistence.savePolicy?.(this.policy)
    this.emitChanged()
    this.drainWaiters()
    return this.getPolicy()
  }

  public addAccount(label: string, customId?: string): GoogleAccountProfile {
    const id = customId?.trim() || `acct-${randomUUID().slice(0, 8)}`
    const cleanLabel = label.trim() || `Google Account ${this.accounts.size + 1}`
    const now = new Date().toISOString()
    const profile: GoogleAccountProfile = {
      id,
      label: cleanLabel,
      partition: `persist:gemini-acct-${id}`,
      status: process.env.GDA_MOCK_TRANSPORT === '1' ? 'ready' : 'unauthenticated',
      activeSlots: 0,
      maxConcurrency: this.policy.maxConcurrentPerAccount,
      totalTurns: 0,
      createdAt: now
    }
    this.accounts.set(id, profile)
    this.persistence.saveAccount?.(profile)
    this.emitChanged()
    this.drainWaiters()
    return { ...profile }
  }

  public removeAccount(accountId: string): void {
    if (!this.accounts.has(accountId)) return
    this.accounts.delete(accountId)
    this.lastDispatchAtMs.delete(accountId)
    this.rateLimitStrikes.delete(accountId)
    for (const [convId, boundAcct] of this.stickyConversationMap.entries()) {
      if (boundAcct === accountId) {
        this.stickyConversationMap.delete(convId)
      }
    }
    this.persistence.deleteAccount?.(accountId)
    if (this.accounts.size === 0) {
      this.ensureDefaultAccount()
    } else {
      this.emitChanged()
    }
  }

  public updateAccountAuth(
    accountId: string,
    authenticated: boolean | undefined,
    email?: string,
    waitingForControls = false
  ): GoogleAccountProfile {
    const acct = this.accounts.get(accountId)
    if (!acct) {
      throw new Error(`Unknown Google account profile: ${accountId}`)
    }
    // A login check is not permission to undo a suspension, cooldown or user disable.
    if (acct.status === 'disabled' || acct.status === 'captcha_required' || acct.status === 'rate_limited') {
      return { ...acct }
    }
    if (email) {
      acct.email = email
    }
    // Only a positive login and a usable page can release work to a slot.
    if (authenticated === undefined) acct.webPending = 'login'
    else if (authenticated && waitingForControls) acct.webPending = 'controls'
    else delete acct.webPending
    if (authenticated && !waitingForControls) {
      acct.status = 'ready'
      acct.cooldownUntil = undefined
      this.rateLimitStrikes.set(accountId, 0)
      this.lastCaptchaAlertAtMs.delete(accountId)
    } else {
      acct.status = 'unauthenticated'
    }
    this.persistence.saveAccount?.(acct)
    this.emitChanged()
    if (acct.status === 'ready') {
      this.drainWaiters()
    }
    return { ...acct }
  }

  public setAccountStatus(
    accountId: string,
    status: AccountHealthStatus,
    cooldownUntil?: number
  ): GoogleAccountProfile | undefined {
    const acct = this.accounts.get(accountId)
    if (!acct) return undefined
    acct.status = status
    delete acct.webPending
    acct.cooldownUntil = cooldownUntil
    this.persistence.saveAccount?.(acct)
    this.emitChanged()
    if (status === 'ready') {
      this.drainWaiters()
    }
    return { ...acct }
  }

  public bindConversationAffinity(conversationId: string, accountId: string): void {
    if (conversationId && this.accounts.has(accountId)) {
      this.stickyConversationMap.set(conversationId, accountId)
    }
  }

  public getConversationAffinity(conversationId: string): string | undefined {
    return this.stickyConversationMap.get(conversationId)
  }

  /**
   * Reports an upstream rate-limit (`1037` / `1060` / HTTP 429) on an account,
   * applying exponential backoff cooldown so new work routes to healthy accounts.
   */
  public reportRateLimit(accountId: string, explicitCooldownMs?: number): void {
    const acct = this.accounts.get(accountId)
    if (!acct) return
    const strikes = (this.rateLimitStrikes.get(accountId) ?? 0) + 1
    this.rateLimitStrikes.set(accountId, strikes)
    const backoffMs =
      explicitCooldownMs ?? Math.min(15 * 60_000, 45_000 * Math.pow(2, strikes - 1))
    acct.status = 'rate_limited'
    delete acct.webPending
    acct.cooldownUntil = Date.now() + backoffMs
    this.persistence.saveAccount?.(acct)
    this.emitChanged()
  }

  /**
   * Reports a CAPTCHA / anti-bot challenge on an account.
   * Trips the circuit breaker immediately and fires `onCaptchaAlert` so the user can solve it in the Live Drawer.
   */
  public reportCaptcha(accountId: string, message?: string): void {
    const acct = this.accounts.get(accountId)
    if (!acct) return
    const now = Date.now()
    const prevAlertAt = this.lastCaptchaAlertAtMs.get(accountId) ?? 0
    const alreadyPaused = acct.status === 'captcha_required'

    const alertMsg =
      message ||
      `Google account "${acct.label}" encountered a human verification challenge. Please complete verification in the Live Gemini Web drawer.`

    if (this.policy.autoPauseOnCaptcha && !alreadyPaused) {
      acct.status = 'captcha_required'
      delete acct.webPending
      this.persistence.saveAccount?.(acct)
      this.emitChanged()
    }

    if (!alreadyPaused || now - prevAlertAt >= 15_000) {
      this.lastCaptchaAlertAtMs.set(accountId, now)
      this.callbacks.onCaptchaAlert?.({
        accountId: acct.id,
        accountLabel: acct.label,
        message: alertMsg
      })
    }
  }

  /**
   * Acquires a concurrency-guarded lease on the optimal Google account for a turn.
   */
  public async acquireAccountLease(opts: AcquireAccountLeaseOptions): Promise<AccountTurnLease> {
    if (opts.signal?.aborted) {
      throw new Error('Aborted while acquiring Google account lease')
    }

    this.refreshExpiredCooldowns()

    const stickyId = opts.preferredAccountId ?? this.stickyConversationMap.get(opts.conversationId)
    const immediateId = this.pickAvailableAccountId(stickyId, opts.strictAccount ?? false)

    let chosenId: string
    // A waiter is handed its slot already taken (see drainWaiters)
    let slotTaken = false
    if (immediateId) {
      chosenId = immediateId
    } else {
      // Check whether any account can ever satisfy this request without immediate user intervention
      this.throwIfNoViableAccounts(stickyId, opts.strictAccount ?? false)
      chosenId = await this.enqueueWaiter(stickyId, opts.strictAccount ?? false, opts.signal)
      slotTaken = true
    }

    const acct = this.accounts.get(chosenId)
    if (!acct) {
      throw new Error(`Selected account "${chosenId}" no longer exists`)
    }

    if (!slotTaken) acct.activeSlots += 1
    acct.totalTurns += 1
    acct.lastUsedAt = new Date().toISOString()
    if (opts.conversationId) {
      this.stickyConversationMap.set(opts.conversationId, acct.id)
    }
    this.persistence.saveAccount?.(acct)
    this.emitChanged()

    let released = false
    return {
      account: { ...acct },
      waitForHumanPacing: (sig?: AbortSignal) => this.waitForAccountPacing(acct.id, sig ?? opts.signal),
      acquireMediaMutex: (sig?: AbortSignal) => this.acquireAccountMediaMutex(acct.id, sig ?? opts.signal),
      release: () => {
        if (released) return
        released = true
        const current = this.accounts.get(acct.id)
        if (current) {
          current.activeSlots = Math.max(0, current.activeSlots - 1)
          this.emitChanged()
        }
        this.drainWaiters()
      }
    }
  }

  /**
   * Computes a human-like log-normal jittered delay within `[minInterTurnDelayMs, maxInterTurnDelayMs]`
   * relative to the last prompt dispatched on the same Google account.
   */
  public sampleHumanDelayMs(): number {
    const min = this.policy.minInterTurnDelayMs
    const max = this.policy.maxInterTurnDelayMs
    if (max <= 0) return 0
    if (max <= min) return min

    // Box-Muller transform skewed toward natural reading/typing rhythm
    const u1 = Math.max(1e-6, Math.random())
    const u2 = Math.random()
    const z0 = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2)
    // Map standard normal [-2.5, +2.5] onto [0, 1] with slight right skew
    const normalized = Math.min(1, Math.max(0, (z0 + 2.2) / 4.8))
    return Math.round(min + normalized * (max - min))
  }

  private async waitForAccountPacing(accountId: string, signal?: AbortSignal): Promise<void> {
    if (process.env.GDA_MOCK_TRANSPORT === '1') {
      this.lastDispatchAtMs.set(accountId, Date.now())
      return
    }
    const targetGap = this.sampleHumanDelayMs()
    const prevTs = this.lastDispatchAtMs.get(accountId) ?? 0
    const elapsed = Date.now() - prevTs
    const waitMs = targetGap - elapsed

    if (waitMs > 15) {
      await abortableSleep(waitMs, signal)
    }
    this.lastDispatchAtMs.set(accountId, Date.now())
  }

  private async acquireAccountMediaMutex(
    accountId: string,
    signal?: AbortSignal
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error('Aborted while waiting for media generation mutex')
    }

    if (!this.mediaMutexLocked.has(accountId)) {
      this.mediaMutexLocked.add(accountId)
      return () => this.releaseAccountMediaMutex(accountId)
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false
      const queue = this.mediaMutexQueues.get(accountId) ?? []
      this.mediaMutexQueues.set(accountId, queue)

      const grant = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve(() => this.releaseAccountMediaMutex(accountId))
      }

      const onAbort = () => {
        if (settled) return
        settled = true
        const idx = queue.indexOf(grant)
        if (idx >= 0) queue.splice(idx, 1)
        cleanup()
        reject(new Error('Aborted while waiting for media generation mutex'))
      }

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      queue.push(grant)
    })
  }

  private releaseAccountMediaMutex(accountId: string): void {
    const queue = this.mediaMutexQueues.get(accountId)
    if (queue && queue.length > 0) {
      const nextGrant = queue.shift()!
      nextGrant()
      return
    }
    this.mediaMutexLocked.delete(accountId)
  }

  private effectiveConcurrencyCap(acct: GoogleAccountProfile): number {
    return Math.max(1, Math.min(acct.maxConcurrency || 2, this.policy.maxConcurrentPerAccount || 2))
  }

  private isAccountEligibleForDispatch(acct: GoogleAccountProfile): boolean {
    if (acct.status === 'disabled' || acct.status === 'captcha_required') {
      return false
    }
    if (acct.status === 'rate_limited' && acct.cooldownUntil && acct.cooldownUntil > Date.now()) {
      return false
    }
    // Allow 'ready' accounts first; 'unauthenticated' is only picked as a last resort if user logged in without manual probe yet
    return acct.status === 'ready'
  }

  private pickAvailableAccountId(
    preferredAccountId: string | undefined,
    strictAccount: boolean
  ): string | null {
    if (preferredAccountId) {
      const pref = this.accounts.get(preferredAccountId)
      if (pref) {
        const cap = this.effectiveConcurrencyCap(pref)
        if (this.isAccountEligibleForDispatch(pref) && pref.activeSlots < cap) {
          return pref.id
        }
        // An unverified page still has to prove its login before typing or uploading.
        if (
          pref.status === 'unauthenticated' &&
          (strictAccount || !this.hasAnyReadyAccount()) &&
          pref.activeSlots < cap
        ) {
          return pref.id
        }
      }
      if (strictAccount) {
        return null
      }
    }

    // Least-loaded first, tie-break by oldest lastUsedAt (LRU)
    const readyCandidates = Array.from(this.accounts.values()).filter(
      (a) => this.isAccountEligibleForDispatch(a) && a.activeSlots < this.effectiveConcurrencyCap(a)
    )

    if (readyCandidates.length > 0) {
      readyCandidates.sort((a, b) => {
        const loadA = a.activeSlots / this.effectiveConcurrencyCap(a)
        const loadB = b.activeSlots / this.effectiveConcurrencyCap(b)
        if (loadA !== loadB) return loadA - loadB
        const tsA = a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0
        const tsB = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0
        return tsA - tsB
      })
      return readyCandidates[0]!.id
    }

    // If zero accounts have been verified 'ready' yet, try the first 'unauthenticated' account with capacity
    // so ElectronWebviewTransport can verify the signed-in UI, not guest composer availability
    if (!this.hasAnyReadyAccount()) {
      const unauth = Array.from(this.accounts.values()).find(
        (a) => a.status === 'unauthenticated' && a.activeSlots < this.effectiveConcurrencyCap(a)
      )
      if (unauth) return unauth.id
    }

    return null
  }

  private hasAnyReadyAccount(): boolean {
    for (const a of this.accounts.values()) {
      if (a.status === 'ready') return true
    }
    return false
  }

  private throwIfNoViableAccounts(
    preferredAccountId: string | undefined,
    strictAccount: boolean
  ): void {
    const all = Array.from(this.accounts.values())
    if (all.length === 0) {
      throw new Error('No Google account profiles configured.')
    }

    if (strictAccount && preferredAccountId) {
      const target = this.accounts.get(preferredAccountId)
      if (!target) {
        throw new Error(`Pinned Google account "${preferredAccountId}" does not exist.`)
      }
      if (target.status === 'captcha_required') {
        throw new Error(`Google account "${target.label}" requires CAPTCHA verification in the Live Drawer.`)
      }
      if (target.status === 'disabled') {
        throw new Error(`Google account "${target.label}" is disabled.`)
      }
      return
    }

    const hasPotentiallyUsable = all.some(
      (a) => a.status === 'ready' || a.status === 'rate_limited' || a.status === 'unauthenticated'
    )
    if (!hasPotentiallyUsable) {
      const captchaAcct = all.find((a) => a.status === 'captcha_required')
      if (captchaAcct) {
        throw new Error(
          `All Google accounts are paused pending CAPTCHA verification (e.g. "${captchaAcct.label}"). Open the Live Gemini Web tab to verify.`
        )
      }
      throw new Error('All configured Google accounts are currently disabled.')
    }
  }

  private enqueueWaiter(
    preferredAccountId: string | undefined,
    strictAccount: boolean,
    signal?: AbortSignal
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const waiter: InternalWaiter = {
        preferredAccountId,
        strictAccount,
        resolve,
        reject
      }

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter)
          if (idx >= 0) this.waiters.splice(idx, 1)
          reject(new Error('Aborted while waiting in MultiAccountPool queue'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanupAbort = () => signal.removeEventListener('abort', onAbort)
      }

      this.waiters.push(waiter)
    })
  }

  private drainWaiters(): void {
    this.refreshExpiredCooldowns()
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i]!
      const picked = this.pickAvailableAccountId(w.preferredAccountId, w.strictAccount)
      if (picked) {
        this.waiters.splice(i, 1)
        i--
        w.cleanupAbort?.()
        // Taken now, not when the waiter resumes (later): the next one in line must see the slot gone
        this.accounts.get(picked)!.activeSlots += 1
        w.resolve(picked)
      }
    }
  }

  private refreshExpiredCooldowns(): void {
    const now = Date.now()
    let changed = false
    for (const acct of this.accounts.values()) {
      if (acct.status === 'rate_limited' && acct.cooldownUntil && acct.cooldownUntil <= now) {
        acct.status = 'ready'
        acct.cooldownUntil = undefined
        this.persistence.saveAccount?.(acct)
        changed = true
      }
    }
    if (changed) {
      this.emitChanged()
    }
  }

  private startCooldownRecoveryTicker(): void {
    this.cooldownTimer = setInterval(() => {
      if (this.waiters.length > 0) {
        this.drainWaiters()
      } else {
        this.refreshExpiredCooldowns()
      }
    }, 3_000)
    this.cooldownTimer.unref?.()
  }

  private emitChanged(): void {
    this.callbacks.onAccountsChanged?.(
      Array.from(this.accounts.values()).map((a) => ({ ...a })),
      { ...this.policy }
    )
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('Aborted during human pacing delay'))

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)

    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Aborted during human pacing delay'))
    }

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
