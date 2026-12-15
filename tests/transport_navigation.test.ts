import type { WebContentsView } from 'electron'
import { ParkedRenderer } from '@main/bridge/parkedRenderer'
import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { createGeminiBridgeSuite, type PreloadCommandRequest } from '@main/bridge'
import type { RawStreamChunk } from '@shared/contracts/transport'

/**
 * A stand-in for a WebContentsView whose page loads finish only when the test says so, and which
 * notes whether one ever started while another was still in flight.
 */
function fakeView() {
  const calls: string[] = []
  const pending: Array<() => void> = []
  let inFlight = 0
  let overlapped = false
  let url = ''
  const view = {
    webContents: {
      isDestroyed: () => false,
      isLoading: () => inFlight > 0,
      stop: () => {},
      getURL: () => url,
      loadURL: (next: string) => {
        calls.push(next)
        if (inFlight > 0) overlapped = true
        inFlight += 1
        return new Promise<void>((resolve) => {
          pending.push(() => {
            inFlight -= 1
            url = next
            resolve()
          })
        })
      }
    }
  }
  return { view, calls, finishNext: () => pending.shift()?.(), overlapped: () => overlapped }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

interface TransportInternals {
  navigateViewSafely(view: unknown, url: string): Promise<void>
  loadAccountDocument(view: unknown, url: string, confirmingChat?: boolean): Promise<boolean>
  ensureViewParkedOffscreen(view: unknown, initial?: {x: number; y: number; width: number; height: number}): void
}

function draftPool() {
  const bridge = createGeminiBridgeSuite({ mockMode: true })
  const accountId = bridge.accountPool.listAccounts()[0]!.id
  const makeSlot = (slotId: string, draft: boolean, geminiChatId?: string) => ({
    slotId, draft, geminiChatId, accountId, conversationId: slotId, busy: false,
    requestedModel: '4-neon@high',
    modelCheck: undefined as { model: string; effortVerified: boolean } | undefined,
    leaseOwner: undefined as string | undefined,
    view: { webContents: {
      isDestroyed: () => false, getURL: () => 'https://gemini.google.com/app', close: vi.fn()
    } }
  })
  type Slot = ReturnType<typeof makeSlot>
  const internals = bridge.transport as unknown as {
    isMock: boolean
    maxWarmViews: number
    slots: Map<string, Slot>
    sendPreloadCommand: (slot: Slot, req: PreloadCommandRequest) => Promise<object>
    injectAttachmentsViaCdp: () => Promise<void>
    driveLiveTurnStream: () => AsyncIterable<RawStreamChunk>
    createFreshWebContentsSlot: () => Promise<Slot>
  }
  // Exercise live selection, but never construct or navigate any real WebContentsView.
  internals.isMock = false
  internals.maxWarmViews = 2
  const add = (id: string, draft: boolean, cid?: string) => {
    const slot = makeSlot(id, draft, cid)
    internals.slots.set(id, slot)
    return slot
  }
  internals.sendPreloadCommand = async s => s.draft
    ? { ok: false, error: 'DRAFT_PRESENT: old draft' }
    : { ok: true, auth: { authenticated: true, hasComposer: true } }
  const fresh = vi.fn(async () => add('fresh', true)) // new page also has a draft on the next probe
  internals.createFreshWebContentsSlot = fresh
  const acquire = (conversationId: string, resumeChatId?: string) => bridge.transport.acquireSession({
    preferredAccountId: accountId, ownerAgentId: 'primary', conversationId, resumeChatId
  })
  return { bridge, add, acquire, fresh, internals }
}

describe('Gemini web: signed-in controls, not guest editors', () => {
  it.each(['match', 'guest', 'missing-badge', 'signed-out-during-check', 'navigated'] as const)(
    'rechecks a compact header on the same profile without typing or guessing: %s', async scenario => {
      const { bridge, add, internals } = draftPool()
      const slot = add('compact', false, 'abcd1234')
      let url = 'https://gemini.google.com/app/abcd1234'
      slot.view.webContents.getURL = () => url
      const session = {}
      Object.assign(slot.view.webContents, { session })
      const check = vi.fn(async () => {
        if (scenario === 'navigated') url += 'ff'
        return scenario !== 'missing-badge'
      })
      Object.assign(internals, { readAccountHome: check })
      let probes = 0
      internals.sendPreloadCommand = async (target, req) => {
        expect(req.action).toBe('probe_auth')
        probes++
        const signedOut = scenario === 'guest' || (probes === 2 && scenario === 'signed-out-during-check')
        const reading = (target as unknown as { homeReading?: {chatUrl: string} }).homeReading
        return { ok: true, auth: { hasComposer: true, authenticated: !signedOut && reading?.chatUrl === url, signedOut, url } }
      }
      try {
        const result = await bridge.transport.checkAccountAuth(slot.accountId)
        expect(result.authenticated).toBe(scenario === 'match')
        if (scenario === 'guest') expect(check).not.toHaveBeenCalled()
        else expect(check).toHaveBeenCalledExactlyOnceWith(session, 'https://gemini.google.com/app')
        expect(probes).toBe(scenario === 'match' || scenario === 'signed-out-during-check' ? 2 : 1)
      } finally { bridge.dispose() }
    }
  )

  it.each(['fresh', 'aged', 'expired-in-picker', 'unconfirmed', 'logged-out'] as const)(
    'refreshes aging same-chat proof before typing a tool result: %s', async scenario => {
      const { bridge, add, internals } = draftPool()
      const slot = add('ongoing', false, 'abcd1234')
      const url = 'https://gemini.google.com/app/abcd1234'
      slot.view.webContents.getURL = () => url
      const session = {}
      const reading = { chatUrl: url, checkedAt: Date.now() - (scenario === 'fresh' || scenario === 'expired-in-picker' ? 1_000 : 59_900) }
      Object.assign(slot, { homeReading: reading })
      Object.assign(slot.view.webContents, { session })
      bridge.accountPool.updateAccountAuth(slot.accountId, true)
      const lease = vi.spyOn(bridge.accountPool, 'acquireAccountLease').mockResolvedValue({
        account: bridge.accountPool.listAccounts()[0]!, waitForHumanPacing: async () => {},
        acquireMediaMutex: async () => () => {}, release: vi.fn()
      })
      const check = vi.fn(async () => scenario !== 'unconfirmed')
      const post = vi.fn(async function* (): AsyncGenerator<RawStreamChunk> {
        yield { type: 'turn_complete', finishReason: 'stop' }
      })
      Object.assign(internals, { readAccountHome: check, driveLiveTurnStream: post })
      internals.sendPreloadCommand = async (target, req) => {
        if (req.action === 'switch_model') {
          if (scenario === 'expired-in-picker') reading.checkedAt = Date.now() - 58_999
          return { ok: true, modelCheck: { model: 'Neon', effortVerified: true, effort: 'high' } }
        }
        expect(req.action).toBe('probe_auth')
        const proof = (target as unknown as { homeReading?: { chatUrl: string } }).homeReading
        const signedOut = scenario === 'logged-out'
        return { ok: true, auth: { authenticated: !signedOut && proof?.chatUrl === url, hasComposer: true, signedOut, url } }
      }
      try {
        const events: RawStreamChunk[] = []
        for await (const event of bridge.transport.sendTurn(slot.slotId, { text: 'result' })) events.push(event)
        if (scenario === 'fresh' || scenario === 'logged-out') expect(check).not.toHaveBeenCalled()
        else expect(check).toHaveBeenCalledExactlyOnceWith(session, 'https://gemini.google.com/app')
        if (scenario === 'unconfirmed' || scenario === 'logged-out') {
          expect(post).not.toHaveBeenCalled()
          expect(events).toMatchObject([{ type: 'error', code: 'AUTH_REQUIRED', delivered: false }])
        } else expect(post).toHaveBeenCalledOnce()
      } finally {
        lease.mockRestore()
        bridge.dispose()
      }
    }
  )

  it('does not reopen a dismissed drawer when its original page finally loads', async () => {
    const { bridge, add, internals } = draftPool()
    const accountId = bridge.accountPool.listAccounts()[0]!.id
    const ui = internals as unknown as {
      getLiveHostWindow(): object
      attachAndFocusDrawerView(): void
    }
    const win = {}
    ui.getLiveHostWindow = () => win
    const mount = vi.fn()
    ui.attachAndFocusDrawerView = mount
    let finish!: () => void
    internals.createFreshWebContentsSlot = () => new Promise(resolve => {
      finish = () => resolve(add('slow', false))
    })
    try {
      const old = bridge.transport.openLiveDrawer({ visible: true, accountId })
      await bridge.transport.openLiveDrawer({ visible: false })
      finish()
      await old
      expect(mount).not.toHaveBeenCalled()
      await bridge.transport.openLiveDrawer({ visible: true, accountId })
      expect(mount).toHaveBeenCalledOnce()
      await bridge.transport.openLiveDrawer({ visible: true, accountId: 'removed' })
      expect(mount).toHaveBeenCalledOnce()
    } finally {
      bridge.dispose()
    }
  })

  it('never resumes a saved chat with a missing profile on another account', async () => {
    const { bridge } = draftPool()
    try {
      await expect(bridge.transport.acquireSession({ ownerAgentId: 'primary', conversationId: 'saved',
        preferredAccountId: 'removed', resumeChatId: 'abcdef123' })).rejects.toThrow(/^AUTH_REQUIRED:/)
    } finally { bridge.dispose() }
  })

  it('can check a pinned but unverified page even with another ready account; never queues for a different profile', async () => {
    const { bridge } = draftPool()
    const pool = bridge.accountPool
    const first = pool.listAccounts()[0]!
    pool.updateAccountAuth(first.id, false)
    const second = pool.addAccount('second')
    pool.updateAccountAuth(second.id, true)
    try {
      const lease = await pool.acquireAccountLease({ conversationId: 'saved', preferredAccountId: first.id,
        strictAccount: true, signal: AbortSignal.timeout(500) })
      expect(lease.account.id).toBe(first.id)
      expect(lease.account.status).toBe('unauthenticated')
      lease.release()
    } finally { bridge.dispose() }
  })

  it('drains each opened persistent profile once, bounds shutdown, and never needs to read session data', async () => {
    const { bridge, internals } = draftPool()
    const profiles = (internals as unknown as { persistentProfiles: Set<object> }).persistentProfiles
    const store = vi.fn(async () => {})
    const storage = vi.fn()
    const session = { flushStorageData: storage, cookies: { flushStore: store } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      profiles.add(session)
      profiles.add(session)
      await bridge.transport.flushProfileWrites()
      expect(store).toHaveBeenCalledOnce()
      expect(storage).toHaveBeenCalledOnce()
      expect(warn).not.toHaveBeenCalled()
      profiles.add({ flushStorageData() {}, cookies: { flushStore: () => new Promise(() => {}) } })
      await bridge.transport.flushProfileWrites(15)
      expect(warn).toHaveBeenCalledOnce()
      expect(store).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
      bridge.dispose()
    }
  })

  it.each([true, false])('blocks guest and unconfirmed accounts with an editor, signedOut=%s', async signedOut => {
    const { bridge, add, internals, acquire } = draftPool()
    const slot = add('guest', false, 'abcdef123')
    bridge.accountPool.updateAccountAuth(slot.accountId, true)
    const release = vi.fn()
    const lease = vi.spyOn(bridge.accountPool, 'acquireAccountLease').mockResolvedValue({
      account: bridge.accountPool.listAccounts()[0]!, waitForHumanPacing: async () => {},
      acquireMediaMutex: async () => () => {}, release
    })
    const upload = vi.fn(async () => {})
    const submit = vi.fn(async function* (): AsyncGenerator<RawStreamChunk> {
      yield { type: 'turn_complete', finishReason: 'stop' }
    })
    internals.injectAttachmentsViaCdp = upload
    internals.driveLiveTurnStream = submit
    const calls: string[] = []
    internals.sendPreloadCommand = async (_s, req) => {
      calls.push(req.action)
      return { ok: true, auth: { signedOut, authenticated: false, hasComposer: true } }
    }
    try {
      expect(await bridge.transport.checkAccountAuth(slot.accountId)).toMatchObject({ authenticated: false })
      expect(bridge.accountPool.getAccount(slot.accountId)?.status).toBe('unauthenticated')
      await expect(acquire('guest', 'abcdef123')).rejects.toThrow(/^AUTH_REQUIRED:/)
      expect(slot.leaseOwner).toBeUndefined()
      const events: RawStreamChunk[] = []
      for await (const e of bridge.transport.sendTurn(slot.slotId, {
        text: 'do not post', attachments: [{ displayName: 'file', filePath: 'test', mimeType: 'text/plain' }]
      })) events.push(e)
      expect(events).toMatchObject([{ type: 'error', code: 'AUTH_REQUIRED', delivered: false, recoverable: false }])
      expect(calls).toEqual(['probe_auth', 'probe_auth', 'probe_auth'])
      expect(submit).not.toHaveBeenCalled()
      expect(upload).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledOnce()
    } finally {
      lease.mockRestore()
      bridge.dispose()
    }
  })

  it('will not navigate away when a profile is signed in but the editor is still loading', async () => {
    const { bridge, add, acquire, internals } = draftPool()
    const slot = add('late', false)
    const cmd = vi.fn(async () => ({ ok: true, auth: { authenticated: true, hasComposer: false } }))
    internals.sendPreloadCommand = cmd
    try {
      await expect(acquire('desired', 'abcd1234')).rejects.toThrow(/^COMPOSER_CHANGED:/)
      expect(slot.leaseOwner).toBeUndefined()
      expect(slot.conversationId).toBe('late')
      expect(cmd).toHaveBeenCalledTimes(1)
    } finally { bridge.dispose() }
  })

  it('never navigates a Google sign-in form away or treats it as a signed-in chat', async () => {
    const { bridge, add, acquire, internals } = draftPool()
    const slot = add('interactive-login', false)
    slot.view.webContents.getURL = () => 'https://accounts.google.com/signin'
    const cmd = vi.fn(async () => ({ ok: true }))
    internals.sendPreloadCommand = cmd
    try {
      expect(await bridge.transport.checkAccountAuth(slot.accountId)).toMatchObject({ authenticated: false })
      await expect(acquire('new')).rejects.toThrow(/^AUTH_REQUIRED:/)
      expect(await bridge.transport.discoverAccountModels(slot.accountId)).toEqual([])
      expect(cmd).not.toHaveBeenCalled()
    } finally {
      bridge.dispose()
    }
  })

  it.each(['rate_limited', 'disabled', 'captcha_required'] as const)('keeps %s when a login check succeeds', async status => {
    const { bridge, add } = draftPool()
    const slot = add('existing', false)
    try {
      bridge.accountPool.setAccountStatus(slot.accountId, status, Date.now() + 60_000)
      await bridge.transport.checkAccountAuth(slot.accountId)
      expect(bridge.accountPool.getAccount(slot.accountId)?.status).toBe(status)
      bridge.accountPool.updateAccountAuth(slot.accountId, false)
      expect(bridge.accountPool.getAccount(slot.accountId)?.status).toBe(status)
    } finally {
      bridge.dispose()
    }
  })
})

describe('Gemini web transport: verify Neon before uploading or submitting', () => {
  it.each(['late', 'draft', 'navigated', 'logout', 'timeout', 'wrong model', 'wrong choice', 'new chat', 'stopped', 'peek draft', 'peek moved', 'peek timeout', 'peek stopped', 'bad signal'] as const)(
    'revalidates before one bounded wait for a slow resumed picker: %s', async scenario => {
      const { bridge, add, internals } = draftPool()
      const cid = scenario === 'new chat' ? undefined : 'abcd1234'
      const slot = add('resume', false, cid)
      let url = 'https://gemini.google.com/app' + (cid ? '/' + cid : '')
      slot.view.webContents.getURL = () => url
      const abort = new AbortController()
      const promote = { model: 'Neon', effort: 'high', effortVerified: true }
      let probes = 0, picks = 0, peeks = 0
      internals.sendPreloadCommand = async (_slot, req) => {
        if (req.action === 'probe_auth') {
          probes++
          if (probes > 1 && scenario === 'draft') return { ok: false, error: 'DRAFT_PRESENT: restored' }
          const signedOut = probes > 1 && scenario === 'logout'
          return { ok: true, auth: { authenticated: !signedOut, signedOut, url, hasComposer: true } }
        }
        if (req.action === 'peek_model_picker') {
          peeks++
          if (scenario === 'peek draft') return { ok: false, error: 'DRAFT_PRESENT: restored' }
          if (scenario === 'peek moved') url += 'af'
          if (scenario === 'peek stopped') abort.abort()
          if (scenario === 'peek timeout') return { ok: false, error: 'IPC timeout' }
          if (scenario === 'bad signal') return { ok: true, modelCheck: promote }
          return { ok: true, pickerVisible: true }
        }
        if (req.action !== 'switch_model') throw new Error('Unexpected IPC: ' + req.action)
        picks++
        if (scenario === 'navigated') url = 'https://gemini.google.com/app/bad98765'
        if (scenario === 'stopped') abort.abort()
        if (scenario === 'wrong model') return { ok: false, error: 'MODEL_UNAVAILABLE: not offered' }
        if (picks === 1 || scenario === 'timeout') return { ok: false, modelPickerPending: true, error: 'MODEL_UNAVAILABLE: still loading' }
        return { ok: true, modelCheck: scenario === 'wrong choice' ? { ...promote, effort: 'low' } : promote }
      }
      try {
        const check = bridge.transport.verifySessionModel('resume', abort.signal)
        if (scenario === 'late') await expect(check).resolves.toEqual(promote)
        else {
          await expect(check).rejects.toThrow(scenario.includes('draft') ? /DRAFT_PRESENT/ : /MODEL_UNAVAILABLE|CHAT_CHANGED|AUTH_REQUIRED|中止|停止/)
          expect(slot.modelCheck).toBeUndefined()
        }
        expect(peeks).toBe(['new chat', 'stopped', 'wrong model', 'navigated'].includes(scenario) ? 0 : 1)
        const checkedAgain = ['timeout', 'wrong choice', 'late'].includes(scenario)
        expect(picks).toBe(checkedAgain ? 2 : 1)
        expect(probes).toBe(checkedAgain || scenario === 'draft' || scenario === 'logout' ? 2 : 1)
      } finally { bridge.dispose() }
    }
  )

  it.each(['ready', 'late draft', 'navigated', 'stopped', 'timed out'] as const)(
    'only a leased goal can wait passively for a missing homepage picker: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, add, internals } = draftPool()
      const slot = add('new-goal', false)
      const accountId = slot.accountId
      bridge.accountPool.updateAccountAuth(accountId, true)
      let url = slot.view.webContents.getURL()
      slot.view.webContents.getURL = () => url
      const abort = new AbortController()
      let picks = 0
      let peeks = 0
      const calls: string[] = []
      const checked = { model: 'Gemini Neon', effortVerified: true, effort: 'low' }
      internals.sendPreloadCommand = async (_slot, req) => {
        calls.push(req.action)
        if (req.action === 'probe_auth') return { ok: true,
          auth: { url, hasComposer: true, authenticated: true, signedOut: false } }
        if (req.action === 'switch_model') return ++picks === 1
          ? { ok: false, error: 'MODEL_UNAVAILABLE: loading', modelPickerPending: true }
          : { ok: true, modelCheck: checked }
        if (req.action !== 'peek_model_picker' || !req.goalHome) throw Error('not a passive home check')
        if (++peeks === 3) {
          if (scenario === 'late draft') return { ok: false, error: 'DRAFT_PRESENT: returned draft' }
          if (scenario === 'navigated') url += '/other123'
          if (scenario === 'stopped') abort.abort()
        }
        return { ok: true, pickerVisible: scenario !== 'timed out' && peeks > 110 }
      }
      try {
        const s = await bridge.transport.acquireSession({
          preferredAccountId: accountId, conversationId: 'new-goal', ownerAgentId: 'primary',
          model: '4-neon@low', waitForGoalPicker: true
        })
        const verify = bridge.transport.verifySessionModel(s.slotId, abort.signal).catch(e => e as Error)
        await vi.advanceTimersByTimeAsync(170_000)
        if (scenario === 'ready') {
          expect(await verify).toEqual(checked)
          expect(picks).toBe(2)
          expect(calls.at(-2)).toBe('probe_auth')
          expect(calls.at(-1)).toBe('switch_model')
        } else {
          expect(await verify).toBeInstanceOf(Error)
          expect(picks).toBe(1)
          expect(slot.modelCheck).toBeUndefined()
        }
        expect(peeks).toBe(scenario === 'ready' ? 111 : scenario === 'timed out' ? 150 : 3)
        expect([...new Set(calls)]).toEqual(['probe_auth', 'switch_model', 'peek_model_picker'])
      } finally { abort.abort(); bridge.dispose(); vi.useRealTimers() }
    }
  )

  it.each(['arrives', 'late goal', 'never', 'user stops', 'restored draft'] as const)(
    'observes the missing header without touching the editor or repeating auth: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, add, internals } = draftPool()
      const cid = 'abcd1234', slot = add('cold-resume', false, cid)
      const notices: { conversationId: string; checkId: string; waiting: boolean }[] = []
      const arrives = scenario === 'arrives' || scenario === 'late goal'
      Object.assign(slot, { ownerAgentId: scenario === 'arrives' ? 'model-check' : 'primary',
        ...(scenario === 'late goal' ? { waitForGoalPicker: true, leaseOwner: 'goal' } : {}) })
      Object.assign(internals, { onWebPreflight: (ev: typeof notices[number]) => notices.push(ev) })
      const url = 'https://gemini.google.com/app/' + cid
      slot.view.webContents.getURL = () => url
      const abort = new AbortController()
      const modelCheck = { model: 'Neon', effort: 'high', effortVerified: true }
      let probes = 0, picks = 0, peeks = 0
      internals.sendPreloadCommand = async (_slot, req) => {
        if (req.action === 'probe_auth') {
          probes++
          return { ok: true, auth: { authenticated: true, signedOut: false, url, hasComposer: true } }
        }
        if (req.action === 'peek_model_picker') {
          expect(req).toMatchObject({ checkDraft: true, expectedTarget: { geminiChatId: cid } })
          peeks++
          if (scenario === 'user stops' && peeks === 14) abort.abort()
          if (scenario === 'restored draft' && peeks === 8) return { ok: false, error: 'DRAFT_PRESENT: late' }
          expect(req.goalHome).toBeUndefined()
          return { ok: true, pickerVisible: arrives && peeks === (scenario === 'late goal' ? 143 : 71) }
        }
        if (req.action !== 'switch_model') throw new Error('Unexpected IPC: ' + req.action)
        return ++picks === 1 ? { ok: false, modelPickerPending: true, error: 'MODEL_UNAVAILABLE: no header' }
          : { ok: true, modelCheck }
      }
      try {
        const run = bridge.transport.verifySessionModel('cold-resume', abort.signal)
        const check = arrives ? expect(run).resolves.toEqual(modelCheck)
          : expect(run).rejects.toThrow(scenario === 'never' ? /MODEL_UNAVAILABLE/ : scenario === 'user stops' ? /停止/ : /DRAFT_PRESENT/)
        await vi.advanceTimersByTimeAsync(160_000)
        await check
        expect(picks).toBe(arrives ? 2 : 1)
        expect(probes).toBe(picks)
        expect(peeks).toBe({ arrives: 71, 'late goal': 143, never: 85, 'user stops': 14, 'restored draft': 8 }[scenario])
        if (scenario === 'restored draft') expect(notices).toEqual([])
        else {
          const checkId = notices[0]?.checkId
          expect(checkId).toBeTruthy()
          expect(notices).toEqual([true, false].map(waiting => ({ conversationId: 'cold-resume', checkId, waiting })))
        }
      } finally { bridge.dispose(); vi.useRealTimers() }
    }
  )

  it.each([false, true])('waits only on a busy bound editor, then rechecks the draft (edited: %s)', async edited => {
    const { bridge, add, internals } = draftPool()
    const slot = add('busy', false, 'abcdef123')
    slot.view.webContents.getURL = () => 'https://gemini.google.com/app/abcdef123'
    const lease = vi.spyOn(bridge.accountPool, 'acquireAccountLease').mockResolvedValue({
      account: bridge.accountPool.listAccounts()[0]!,
      waitForHumanPacing: async () => {},
      acquireMediaMutex: async () => () => {},
      release: vi.fn()
    })
    const submit = vi.fn(async function* (): AsyncGenerator<RawStreamChunk> {
      yield { type: 'turn_complete', finishReason: 'stop' }
    })
    internals.driveLiveTurnStream = submit
    const calls: string[] = []
    internals.sendPreloadCommand = async (_slot, req) => {
      calls.push(req.action)
      if (calls.length === 1) return { ok: false, error: 'GENERATION_BUSY: still rendering' }
      if (req.action === 'probe_auth') return edited ? { ok: false, error: 'DRAFT_PRESENT: edited' } :
        { ok: true, auth: { authenticated: true, hasComposer: true } }
      return { ok: true, modelCheck: { model: 'Neon', effortVerified: true, effort: 'high' } }
    }
    try {
      const events: RawStreamChunk[] = []
      for await (const event of bridge.transport.sendTurn(slot.slotId, { text: 'next step' })) events.push(event)
      expect(calls).toEqual(edited ? ['probe_auth', 'probe_auth'] : ['probe_auth', 'probe_auth', 'switch_model'])
      expect(submit).toHaveBeenCalledTimes(edited ? 0 : 1)
      expect(events[0]).toMatchObject(edited ? { type: 'error', delivered: false } : { type: 'turn_complete' })
    } finally {
      lease.mockRestore()
      bridge.dispose()
    }
  })

  it.each([
    { scenario: 'different model', reply: { ok: true, modelCheck: { model: 'Gemini Carbon', effortVerified: true } } },
    { scenario: 'level not shown', reply: { ok: true, modelCheck: { model: 'Gemini Neon', effortVerified: false } } },
    { scenario: 'missing radio readback', reply: { ok: true, modelCheck: { model: 'Gemini Neon', effortVerified: true } } },
    { scenario: 'wrong level', reply: { ok: true, modelCheck: { model: 'Gemini Neon', effortVerified: true, effort: 'low' } } },
    { scenario: 'click without readback', reply: { ok: true } },
    { scenario: 'unavailable model', reply: { ok: false, error: 'MODEL_UNAVAILABLE: Neon' } },
    { scenario: 'lost IPC response', reply: { ok: false, error: 'Timed out waiting for preload command' } }
  ])('stops a follow-up turn on $scenario, even after a successful first turn', async ({ reply }) => {
    const { bridge, add, internals } = draftPool()
    const slot = add('neon', false)
    const release = vi.fn()
    const lease = vi.spyOn(bridge.accountPool, 'acquireAccountLease').mockResolvedValue({
      account: bridge.accountPool.listAccounts()[0]!,
      waitForHumanPacing: async () => {},
      acquireMediaMutex: async () => () => {},
      release
    })
    // Keep sendTurn real; intercept both side effects before any filesystem, CDP or renderer access.
    const upload = vi.fn(async () => {})
    const submit = vi.fn(async function* (): AsyncGenerator<RawStreamChunk> {
      yield { type: 'turn_complete', finishReason: 'stop' }
    })
    internals.injectAttachmentsViaCdp = upload
    internals.driveLiveTurnStream = submit
    const requested: string[] = []
    const verified = { model: 'Gemini Neon', effortVerified: true, effort: 'high' }
    internals.sendPreloadCommand = async (_slot, req) => {
      if (req.action === 'probe_auth') return { ok: true, auth: { authenticated: true, hasComposer: true } }
      if (req.action !== 'switch_model') throw new Error('Unexpected IPC: ' + req.action)
      requested.push(req.model)
      return requested.length === 1 ? { ok: true, modelCheck: verified } : reply
    }
    const turn = async () => {
      const events: RawStreamChunk[] = []
      for await (const event of bridge.transport.sendTurn(slot.slotId, {
        text: 'inspect the attachment',
        attachments: [{ filePath: 'not-a-real-file.txt', displayName: 'draft.txt', mimeType: 'text/plain' }]
      })) events.push(event)
      return events
    }
    try {
      expect(await turn()).toEqual([{ type: 'turn_complete', finishReason: 'stop' }])
      expect(slot.modelCheck).toEqual(verified)
      expect(upload).toHaveBeenCalledTimes(1)
      expect(submit).toHaveBeenCalledTimes(1)
      upload.mockClear()
      submit.mockClear()
      expect(await turn()).toMatchObject([{
        type: 'error', code: 'DOM_CHANGED', message: expect.stringMatching(/^MODEL_UNAVAILABLE:/),
        delivered: false, recoverable: false
      }])
      expect(requested).toEqual(['4-neon@high', '4-neon@high'])
      expect(slot.modelCheck).toBeUndefined()
      expect(upload).not.toHaveBeenCalled()
      expect(submit).not.toHaveBeenCalled()
      expect(slot.busy).toBe(false)
      expect(release).toHaveBeenCalledTimes(2)
    } finally {
      lease.mockRestore()
      bridge.dispose()
    }
  })
})

describe('parked draft ownership', () => {
  it('uses an empty slot for another conversation and rechecks the original after user clears it', async () => {
    const { bridge, add, acquire, fresh } = draftPool()
    try {
      const old = add('old', true)
      add('spare', false)
      expect((await acquire('next')).slotId).toBe('spare')
      expect(old.leaseOwner).toBeUndefined()
      await bridge.transport.releaseSession('spare')
      await expect(acquire('old')).rejects.toThrow('DRAFT_PRESENT')
      old.draft = false
      expect((await acquire('old')).slotId).toBe('old')
      expect(fresh).not.toHaveBeenCalled()
    } finally { bridge.dispose() }
  })

  it('never jumps past a same-conversation or same-CID draft for a blank slot', async () => {
    const { bridge, add, acquire, fresh } = draftPool()
    try {
      add('spare', false)
      add('old', true, 'oldchat')
      await expect(acquire('old')).rejects.toThrow('DRAFT_PRESENT')
      await expect(acquire('next', 'c_oldchat')).rejects.toThrow('DRAFT_PRESENT')
      expect(fresh).not.toHaveBeenCalled()
    } finally { bridge.dispose() }
  })

  it('parks full-pool drafts without evicting them and bounds fresh fallback slots', async () => {
    const { bridge, add, acquire, fresh } = draftPool()
    try {
      const a = add('a', true)
      const b = add('b', true)
      expect((await acquire('next')).slotId).toBe('fresh')
      await bridge.transport.releaseSession('a')
      await expect(acquire('more')).rejects.toThrow('DRAFT_PRESENT')
      expect(fresh).toHaveBeenCalledTimes(1)
      expect(a.view.webContents.close).not.toHaveBeenCalled()
      expect(b.view.webContents.close).not.toHaveBeenCalled()
    } finally { bridge.dispose() }
  })
})

describe('Gemini web transport: page loads and probes that overlap', () => {
  it.each(['late', 'late-second', 'guest', 'unknown', 'changed', 'challenge', 'unreadable', 'moved', 'slow'] as const)(
    'a temporary verification view tolerates slow chat revalidation, without reloading or trusting a guest: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, internals } = draftPool()
      const transport = bridge.transport as unknown as {
        loadAccountDocument: (view: unknown, home: string, chat: boolean) => Promise<boolean>
        readPageLogin: (slot: unknown, guard: object, chat: boolean) => Promise<{
          auth?: { authenticated: boolean; signedOut: boolean }
        }>
      }
      const home = 'https://gemini.google.com/app'
      let url = home, probes = 0
      const wc = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        getURL: () => url,
        loadURL: vi.fn(() => new Promise<void>(() => {}))
      })
      const view = { webContents: wc }
      let challengeChecks = 0
      internals.sendPreloadCommand = async (_slot, req) => {
        if (req.action === 'check_captcha') {
          challengeChecks++
          if (scenario === 'moved') url += '/abcd1234'
          return { ok: scenario !== 'unreadable', captcha: { detected: scenario === 'challenge' } }
        }
        expect(req.action).toBe('probe_auth')
        probes++
        if (scenario === 'slow') vi.setSystemTime(Date.now() + 10_000)
        if (scenario === 'changed' && probes === 2) url += '/abcd1234'
        return { ok: true, auth: {
          url: home, hasComposer: true, signedOut: scenario === 'guest' && probes === 2,
          authenticated: (scenario === 'late' && probes === 9) || (scenario === 'late-second' && probes === 18)
        } }
      }
      try {
        const ready = transport.loadAccountDocument(view, home, true)
        await vi.advanceTimersByTimeAsync(scenario === 'late-second' ? 61_000 : 23_500)
        wc.emit('dom-ready')
        expect(await ready).toBe(true)
        const result = await transport.readPageLogin({ view }, {}, true)
        expect(result.auth?.authenticated).toBe(scenario === 'late' || scenario === 'late-second')
        expect(probes).toBe({
          late: 9, 'late-second': 18, guest: 2, unknown: 24, changed: 2,
          challenge: 12, unreadable: 12, moved: 12, slow: 9
        }[scenario])
        expect(challengeChecks).toBe(probes >= 12 ? 1 : 0)
        expect(wc.loadURL).toHaveBeenCalledExactlyOnceWith(home)
        expect(wc.listenerCount('dom-ready') + wc.listenerCount('destroyed')).toBe(0)
      } finally {
        bridge.dispose()
        vi.useRealTimers()
      }
    }
  )

  it.each(['dom-ready', 'wrong-profile', 'destroyed', 'timeout', 'rejected', 'chat-timeout', 'chat-destroyed', 'chat-wrong'] as const)(
    'a fresh login check waits for the right document, not every resource: %s', async scenario => {
      vi.useFakeTimers()
      const bridge = createGeminiBridgeSuite({ mockMode: true })
      const transport = bridge.transport as unknown as TransportInternals
      const home = 'https://gemini.google.com/u/1/app'
      let rejectLoad!: (e: Error) => void
      const wc = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        getURL: () => (scenario === 'wrong-profile' || scenario === 'chat-wrong') ? 'https://gemini.google.com/u/0/app' : home,
        loadURL: vi.fn(() => new Promise<void>((_, reject) => { rejectLoad = reject }))
      })
      try {
        const chat = scenario.startsWith('chat-')
        const check = transport.loadAccountDocument({ webContents: wc }, home, chat)
        if (chat) {
          await vi.advanceTimersByTimeAsync(60_001)
          expect(wc.listenerCount('dom-ready')).toBe(1)
        }
        if (scenario === 'chat-timeout') await vi.advanceTimersByTimeAsync(30_000)
        else if (scenario === 'timeout') await vi.advanceTimersByTimeAsync(20_001)
        else if (scenario === 'rejected') rejectLoad(new Error('navigation failed'))
        else wc.emit(scenario.endsWith('destroyed') ? 'destroyed' : 'dom-ready')
        expect(await check).toBe(scenario === 'dom-ready')
        // An image request can still be holding up loadURL after the check concludes.
        rejectLoad(new Error('view closed while assets were loading'))
        await Promise.resolve()
        expect(wc.listenerCount('dom-ready')).toBe(0)
        expect(wc.listenerCount('destroyed')).toBe(0)
        expect(wc.loadURL).toHaveBeenCalledExactlyOnceWith(home)
      } finally {
        bridge.dispose()
        vi.useRealTimers()
      }
    }
  )

  it('lays out only a never-navigated view before parking it, without flashing an existing page', () => {
    const host = { isDestroyed: () => false, contentView: { children: [] as unknown[], addChildView: vi.fn() } }
    const bridge = createGeminiBridgeSuite({ mockMode: true, getHostWindow: () => host as never })
    const internals = bridge.transport as unknown as TransportInternals
    const blank = { webContents: { getURL: () => '', isDestroyed: () => false }, setBounds: vi.fn() }
    const page = { webContents: { getURL: () => 'https://gemini.google.com/app', isDestroyed: () => false }, setBounds: vi.fn() }
    const parked = { x: -24000, y: 0, width: 440, height: 760 }
    try {
      internals.ensureViewParkedOffscreen(blank, parked)
      expect(blank.setBounds.mock.calls).toEqual([[{ ...parked, x: 0 }], [parked]])
      internals.ensureViewParkedOffscreen(page, parked)
      expect(page.setBounds.mock.calls).toEqual([[parked]])
    } finally { bridge.dispose() }
  })

  it.each(['signed-in', 'signed-out', 'unknown', 'navigation', 'busy', 'recent'] as const)(
    'checks an old ready badge without navigating the editor or trusting a late reading: %s', async scenario => {
      const { bridge, internals, add } = draftPool()
      const slot = add('old-page', false)
      const profile = {}
      const url = 'https://gemini.google.com/u/2/app'
      let current = url
      slot.view.webContents.getURL = () => current
      Object.assign(slot.view.webContents, { session: profile })
      Object.assign(slot, { documentConfirmedAt: Date.now() - (scenario === 'recent' ? 2000 : 900_000) })
      bridge.accountPool.setAccountStatus(slot.accountId, 'ready')
      const probe = vi.fn(async (session: unknown, home: string) => {
        expect(session).toBe(profile)
        expect(home).toBe(url)
        if (scenario === 'navigation') current = 'https://accounts.google.com/'
        if (scenario === 'busy') slot.busy = true
        return scenario === 'signed-in' ? 'signed-in' : scenario === 'unknown' ? 'unknown' : 'signed-out'
      })
      Object.assign(internals, { readHomeState: probe })
      const actions: string[] = []
      internals.sendPreloadCommand = async (_, req) => {
        actions.push(req.action)
        return { ok: true, auth: { url, authenticated: true, hasComposer: true, signedOut: false } }
      }
      try {
        const res = await bridge.transport.checkAccountAuth(slot.accountId)
        const state = () => bridge.accountPool.getAccount(slot.accountId)
        expect(probe).toHaveBeenCalledTimes(scenario === 'recent' ? 0 : 1)
        expect(res.authenticated).toBe(scenario === 'signed-in' || scenario === 'recent')
        if (scenario === 'signed-out' || scenario === 'unknown') {
          expect(state()?.status).toBe('unauthenticated')
          expect(state()?.webPending).toBe(scenario === 'unknown' ? 'login' : undefined)
          // A stale positive badge cannot race the newer reading and restore ready.
          expect((await bridge.transport.checkAccountAuth(slot.accountId)).authenticated).toBe(false)
          expect(state()?.status).toBe('unauthenticated')
        } else {
          expect(state()?.status).toBe('ready')
        }
        if (scenario === 'signed-in') {
          await bridge.transport.checkAccountAuth(slot.accountId)
          expect(probe).toHaveBeenCalledOnce()
        }
        expect([...new Set(actions)]).toEqual(['probe_auth'])
        expect(slot.view.webContents.close).not.toHaveBeenCalled()
      } finally { bridge.dispose() }
    }
  )

  it.each(['ready', 'very slow', 'guest', 'busy', 'captcha', 'switched', 'timeout', 'cancel', 'dispose'] as const)(
    'rechecks the original account passively for goal recovery: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, internals, add, fresh } = draftPool()
      const slot = add('pending', false)
      const started = Date.now()
      const auth = { url: slot.view.webContents.getURL(), hasComposer: true, authenticated: true }
      const actions: string[] = []
      let current = true
      internals.sendPreloadCommand = async (_, req) => {
        actions.push(req.action)
        if (scenario === 'guest') return { ok: true, auth: { ...auth, signedOut: true, authenticated: false } }
        if (scenario === 'switched') bridge.accountPool.updateAccountAuth(slot.accountId, true, 'other@example.test')
        return { ok: true, auth: { ...auth, waitingForControls:
          scenario === 'timeout' || scenario !== 'switched' && actions.length < 3 ||
          scenario === 'very slow' && Date.now() - started < 125_000 } }
      }
      try {
        if (scenario === 'switched') bridge.accountPool.updateAccountAuth(slot.accountId, true, 'first@example.test')
        if (scenario === 'busy') slot.leaseOwner = 'primary'
        const result = bridge.transport.confirmGoalAccount(slot.accountId, () => current)
        await vi.advanceTimersByTimeAsync(300)
        if (scenario === 'cancel') current = false
        if (scenario === 'captcha') bridge.accountPool.reportCaptcha(slot.accountId)
        if (scenario === 'dispose') bridge.dispose()
        await vi.advanceTimersByTimeAsync(185_000)
        expect(await result).toBe(scenario === 'ready' || scenario === 'busy' || scenario === 'very slow')
        expect([...new Set(actions)]).toEqual(['probe_auth'])
        if (scenario === 'guest') expect(actions).toHaveLength(1)
        if (scenario === 'ready' || scenario === 'busy') expect(actions).toHaveLength(3)
        if (scenario === 'timeout') expect(actions.length).toBeLessThanOrEqual(10)
        expect(fresh).not.toHaveBeenCalled()
      } finally { bridge.dispose(); vi.useRealTimers() }
    }
  )

  it.each(['transient', 'network switch', 'redirect', 'subframe', 'cancelled', 'certificate', 'other site',
    'already loaded', 'already used', 'repeated failure'] as const)(
    'classifies only a failed initial home navigation for one retry: %s', scenario => {
      const { bridge, add } = draftPool()
      const slot = Object.assign(add('first-home', false), { coldProbe: undefined as string | undefined })
      const wc = new EventEmitter()
      slot.view.webContents = Object.assign(wc, slot.view.webContents)
      const target = scenario === 'other site' ? 'https://example.org/' : slot.view.webContents.getURL()
      const reason = scenario === 'cancelled' ? 'ERR_ABORTED' : scenario === 'certificate' ? 'ERR_CERT_DATE_INVALID'
        : scenario === 'network switch' ? 'net::ERR_NETWORK_CHANGED' : 'ERR_CONNECTION_RESET'
      const transport = bridge.transport as unknown as { watchFirstHomeLoad(s: unknown): void }
      try {
        transport.watchFirstHomeLoad(slot)
        if (scenario === 'redirect') wc.emit('did-redirect-navigation', {})
        if (scenario === 'already loaded') wc.emit('did-finish-load')
        if (scenario === 'already used') slot.coldProbe = undefined
        const fail = () => wc.emit('did-fail-load', {}, -1, reason, target, scenario !== 'subframe')
        fail()
        if (scenario === 'repeated failure') {
          expect(slot.coldProbe).toBe('failed')
          slot.coldProbe = 'cold'
          fail()
        }
        expect(slot.coldProbe === 'failed').toBe(['transient', 'network switch'].includes(scenario))
        wc.emit('did-finish-load')
        expect(wc.listenerCount('did-fail-load')).toBe(0)
      } finally { bridge.dispose() }
    }
  )

  it.each(['compact', 'no evidence', 'guest', 'captcha', 'no challenge result', 'already visible', 'mounted', 'leased',
    'different page', 'previously used', 'draft', 'no longer pending', 'dispose'] as const)(
    'keeps a cold probe offscreen while waiting for the first paint: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, internals, add, fresh } = draftPool()
      const slot = add('cold-home', false)
      const url = slot.view.webContents.getURL()
      const home = scenario === 'different page' ? url + '/feedbeef' : url
      slot.view.webContents.getURL = () => home
      const bounds = { x: scenario === 'already visible' ? -20 : -24000, y: 0, width: 440, height: 760 }
      const request = vi.fn()
      Object.assign(internals, { parkedRenderer: { afterColdHomeProbe: request } })
      Object.assign(slot.view, { getBounds: () => bounds })
      Object.assign(slot, {
        ownerAgentId: 'probe', conversationId: 'probe_' + slot.accountId,
        coldProbe: scenario === 'previously used' ? undefined : 'cold', draftParked: scenario === 'draft'
      })
      if (scenario === 'mounted') Object.assign(internals, { mountedDrawerSlotId: slot.slotId })
      if (scenario === 'leased') slot.leaseOwner = 'pending'
      const actions: string[] = []
      internals.sendPreloadCommand = async (_, req) => {
        actions.push(req.action)
        if (req.action === 'check_captcha') {
          if (scenario === 'no longer pending') bridge.accountPool.reportCaptcha(slot.accountId)
          if (scenario === 'dispose') bridge.dispose()
          return scenario === 'no challenge result' ? { ok: false } : { ok: true, captcha: { detected: scenario === 'captcha' } }
        }
        return { ok: true, auth: { url: home, hasComposer: true, signedOut: scenario === 'guest',
          framePending: true, authenticated: scenario === 'compact' && request.mock.calls.length > 0 } }
      }
      try {
        const result = bridge.transport.confirmGoalAccount(slot.accountId, () => true)
        await vi.advanceTimersByTimeAsync(185_000)
        const shouldChange = scenario === 'compact' || scenario === 'no evidence'
        expect(request).toHaveBeenCalledTimes(shouldChange ? 1 : 0)
        if (shouldChange) expect(bounds.x + bounds.width).toBeLessThan(0)
        expect(await result).toBe(scenario === 'compact')
        expect(actions.every(a => a === 'probe_auth' || a === 'check_captcha')).toBe(true)
        expect(fresh).not.toHaveBeenCalled()
      } finally { bridge.dispose(); vi.useRealTimers() }
    }
  )

  it.each(['success', 'still failed', 'interactive', 'loading', 'other url', 'mounted', 'not idle', 'draft', 'switched',
    'cancelled', 'captcha', 'replaced'] as const)(
    'only reopens a confirmed failed cold start for the original goal once: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, internals, add, fresh } = draftPool()
      const slot = add('failed-probe', false)
      const home = slot.view.webContents.getURL()
      let url = scenario === 'other url' ? 'https://accounts.google.com/' : 'data:text/html,'
      slot.view.webContents.getURL = () => url
      Object.assign(slot.view.webContents, { isLoadingMainFrame: () => scenario === 'loading' })
      Object.assign(slot.view, { getBounds: () => ({ x: -24000, y: 0, width: 440, height: 760 }) })
      Object.assign(slot, {
        ownerAgentId: 'probe', conversationId: 'probe_' + slot.accountId, coldProbe: scenario === 'interactive' ? undefined : 'failed',
        draftParked: scenario === 'draft', busy: scenario === 'not idle'
      })
      if (scenario === 'mounted') Object.assign(internals, { mountedDrawerSlotId: slot.slotId })
      const reload = vi.fn(async (v: unknown, address: string) => {
        if (scenario === 'success' && v === slot.view && address === home) url = home
        return url === home
      })
      Object.assign(internals, { loadAccountDocument: reload })
      internals.sendPreloadCommand = async (_, req) => ({ ok: req.action === 'probe_auth', auth: {
        authenticated: url === home, hasComposer: true, signedOut: false, url } })
      let current = true
      try {
        if (scenario === 'switched') bridge.accountPool.updateAccountAuth(slot.accountId, true, 'a@example.test')
        const result = bridge.transport.confirmGoalAccount(slot.accountId, () => current)
        await vi.advanceTimersByTimeAsync(300)
        if (scenario === 'cancelled') current = false
        if (scenario === 'switched') bridge.accountPool.updateAccountAuth(slot.accountId, true, 'b@example.test')
        if (scenario === 'captcha') bridge.accountPool.reportCaptcha(slot.accountId)
        if (scenario === 'replaced') Object.assign(slot, { coldProbe: undefined, ownerAgentId: 'primary' })
        await vi.advanceTimersByTimeAsync(205_000)
        expect(reload).toHaveBeenCalledTimes(['success','still failed'].includes(scenario) ? 1 : 0)
        expect(await result).toBe(scenario === 'success')
        expect(fresh).not.toHaveBeenCalled()
      } finally { bridge.dispose(); vi.useRealTimers() }
    }
  )

  it('does not report ready on an authenticated loading shell before the model controls arrive', async () => {
    vi.useFakeTimers()
    const { bridge, internals, add } = draftPool()
    const slot = add('shell', false)
    const account = () => bridge.accountPool.getAccount(slot.accountId)
    const auth = { url: slot.view.webContents.getURL(), hasComposer: true, signedOut: false, authenticated: true }
    const actions: string[] = []
    internals.sendPreloadCommand = async (_, req) => {
      actions.push(req.action)
      return { ok: true, auth: { ...auth, waitingForControls: actions.length < 3 } }
    }
    try {
      expect((await bridge.transport.checkAccountAuth(slot.accountId)).authenticated).toBe(true)
      expect(account()).toMatchObject({ status: 'unauthenticated', webPending: 'controls' })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(account()?.status).not.toBe('ready')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(account()?.status).toBe('ready')
      expect(account()?.webPending).toBeUndefined()
      expect(actions).toEqual(['probe_auth', 'probe_auth', 'probe_auth'])
    } finally { bridge.dispose(); vi.useRealTimers() }
  })

  it.each(['hydrated', 'unknown', 'guest', 'navigated'] as const)(
    'only repeats read-only checks on an unchanged homepage: %s', async scenario => {
      const { bridge, add, internals } = draftPool()
      const slot = add('slow', false)
      const home = slot.view.webContents.getURL()
      let count = 0
      internals.sendPreloadCommand = async (_, req) => {
        expect(req.action).toBe('probe_auth')
        count++
        if (scenario === 'navigated') slot.view.webContents.getURL = () => home + '/abcdef12'
        const confirmed = scenario === 'hydrated' && count === 2
        return { ok: true, auth: { authenticated: confirmed, signedOut: scenario === 'guest', hasComposer: true, url: home } }
      }
      try {
        const result = await bridge.transport.checkAccountAuth(slot.accountId)
        expect(result.authenticated).toBe(scenario === 'hydrated')
        expect(count).toBe(scenario === 'hydrated' ? 2 : scenario === 'unknown' ? 3 : 1)
      } finally { bridge.dispose() }
    }
  )

  it.each(['late-badge', 'guest', 'navigation', 'leased', 'destroyed', 'cooldown', 'captcha', 'removed', 'dispose', 'no-badge'] as const)(
    'observes a late account control on the same idle homepage without a new navigation or send: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, internals, add, fresh } = draftPool()
      const slot = add('slow-home', false)
      const account = () => bridge.accountPool.getAccount(slot.accountId)
      const url = slot.view.webContents.getURL()
      const actions: string[] = []
      internals.sendPreloadCommand = async (_, req) => {
        actions.push(req.action)
        const late = actions.length > 3
        return { ok: true, auth: { url, hasComposer: true, signedOut: late && scenario === 'guest',
          authenticated: late && scenario !== 'no-badge' && scenario !== 'guest' } }
      }
      try {
        expect((await bridge.transport.checkAccountAuth(slot.accountId)).authenticated).toBe(false)
        expect(account()).toMatchObject({ status: 'unauthenticated', webPending: 'login' })
        expect(actions).toHaveLength(3)
        if (scenario === 'navigation') slot.view.webContents.getURL = () => url + '/abcde123'
        if (scenario === 'leased') slot.leaseOwner = 'new-owner'
        if (scenario === 'destroyed') slot.view.webContents.isDestroyed = () => true
        if (scenario === 'cooldown') bridge.accountPool.reportRateLimit(slot.accountId, 300_000)
        if (scenario === 'captcha') bridge.accountPool.reportCaptcha(slot.accountId)
        if (scenario === 'removed') {
          bridge.accountPool.addAccount('remaining')
          bridge.accountPool.removeAccount(slot.accountId)
        }
        if (scenario === 'dispose') bridge.dispose()
        await vi.advanceTimersByTimeAsync(150_000)
        if (scenario === 'late-badge' || scenario === 'guest') {
          expect(actions).toHaveLength(4)
          expect(account()?.status).toBe(scenario === 'guest' ? 'unauthenticated' : 'ready')
          expect(account()?.webPending).toBeUndefined()
        } else if (scenario === 'no-badge') {
          expect(account()?.webPending).toBe('login')
          expect(actions.length).toBeGreaterThan(3)
          expect(actions.length).toBeLessThanOrEqual(11)
          const finished = actions.length
          await vi.advanceTimersByTimeAsync(150_000)
          expect(actions).toHaveLength(finished)
        } else {
          expect(actions).toHaveLength(3)
          expect(account()?.status).not.toBe('ready')
          if (scenario === 'cooldown') expect(account()?.status).toBe('rate_limited')
          if (scenario === 'captcha') expect(account()?.status).toBe('captcha_required')
          if (scenario === 'captcha' || scenario === 'cooldown') expect(account()?.webPending).toBeUndefined()
          if (scenario === 'removed') expect(account()).toBeUndefined()
        }
        expect(fresh).not.toHaveBeenCalled()
        expect([...new Set(actions)]).toEqual(['probe_auth'])
      } finally { bridge.dispose(); vi.useRealTimers() }
    }
  )

  it('can recognize a verified badge after a two-minute cold start without opening the drawer', async () => {
    vi.useFakeTimers()
    const { bridge, internals, add, fresh } = draftPool()
    const slot = add('very-slow-home', false)
    const startedAt = Date.now()
    const actions: string[] = []
    internals.sendPreloadCommand = async (_, req) => {
      actions.push(req.action)
      return { ok: true, auth: {
        url: slot.view.webContents.getURL(), hasComposer: true, signedOut: false,
        authenticated: Date.now() - startedAt >= 120000
      } }
    }
    try {
      expect((await bridge.transport.checkAccountAuth(slot.accountId)).authenticated).toBe(false)
      await vi.advanceTimersByTimeAsync(119999)
      expect(bridge.accountPool.getAccount(slot.accountId)?.webPending).toBe('login')
      await vi.advanceTimersByTimeAsync(30000)
      expect(bridge.accountPool.getAccount(slot.accountId)?.status).toBe('ready')
      expect(fresh).not.toHaveBeenCalled()
      expect([...new Set(actions)]).toEqual(['probe_auth'])
      expect(actions.length).toBeLessThanOrEqual(11)
    } finally { bridge.dispose(); vi.useRealTimers() }
  })

  it('keeps an explicit signed-out reading even if an older idle check finishes late', async () => {
    vi.useFakeTimers()
    const { bridge, internals, add } = draftPool()
    const slot = add('changed', false)
    const auth = { url: slot.view.webContents.getURL(), hasComposer: true, signedOut: false, authenticated: false }
    let finish!: (value: object) => void
    const waiting = new Promise<object>(resolve => { finish = resolve })
    let reads = 0
    internals.sendPreloadCommand = async () => ++reads === 4 ? waiting : { ok: true, auth: { ...auth, signedOut: reads > 4 } }
    try {
      await bridge.transport.checkAccountAuth(slot.accountId)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(reads).toBe(4)
      await bridge.transport.checkAccountAuth(slot.accountId)
      finish({ ok: true, auth: { ...auth, authenticated: true } })
      await vi.advanceTimersByTimeAsync(120_000)
      const account = bridge.accountPool.getAccount(slot.accountId)
      expect(account?.status).toBe('unauthenticated')
      expect(account?.webPending).toBeUndefined()
      expect(reads).toBe(5)
    } finally { bridge.dispose(); vi.useRealTimers() }
  })

  it.each(['stale finish', 'slow tail', 'different chat', 'guest', 'closed', 'deadline', 'cancelled'] as const)(
    'never hands out the previous account page as a restored conversation: %s', async scenario => {
      vi.useFakeTimers()
      const { bridge, add, internals } = draftPool()
      const slot = add('startup-probe', false)
      const host = slot.view.webContents
      const original = host.getURL()
      let href = original
      const abort = new AbortController()
      const target = 'abcd9876'
      const loading = vi.fn(async () => {
        // The previous homepage's load finishes after the next navigation starts.
        // Its completion must not be mistaken for the requested conversation.
        if (scenario === 'slow tail') await new Promise<void>(() => {})
      })
      const stop = vi.fn()
      const wc = Object.assign(new EventEmitter(), host, {
        isLoading: () => true, loadURL: loading, getURL: () => href, stop
      })
      slot.view.webContents = wc
      Object.assign(slot, { ownerAgentId: 'probe' })
      bridge.accountPool.updateAccountAuth(slot.accountId, true)
      const reads: string[] = []
      internals.sendPreloadCommand = async (_s, req) => {
        reads.push(req.action)
        return { ok: true, auth: {authenticated: true, hasComposer: true, url: href} }
      }
      let settled = false
      const request = bridge.transport.acquireSession({
        preferredAccountId: slot.accountId, ownerAgentId: 'primary', conversationId: 'restore',
        resumeChatId: target, signal: abort.signal
      }).finally(() => { settled = true })
      const check = request.catch(e => e as Error)
      try {
        await vi.advanceTimersByTimeAsync(15)
        expect(loading).toHaveBeenCalledExactlyOnceWith(original + '/' + target)
        expect(settled).toBe(false)
        expect(stop).not.toHaveBeenCalled()
        if (scenario === 'cancelled') abort.abort()
        else if (scenario === 'closed') wc.emit('destroyed')
        else if (scenario !== 'deadline') {
          href = scenario === 'different chat' ? original + '/other123'
            : scenario === 'guest' ? 'https://accounts.google.com/signin' : original + '/' + target
          wc.emit('did-navigate', {}, href)
          wc.emit('dom-ready')
        }
        await vi.advanceTimersByTimeAsync(scenario === 'deadline' ? 45_000 : 100)
        expect(settled).toBe(true)
        if (scenario === 'stale finish' || scenario === 'slow tail') {
          expect(await request).toMatchObject({ slotId: slot.slotId, geminiChatId: target })
        } else {
          expect(await check).toBeInstanceOf(Error)
          expect(slot.leaseOwner).toBeUndefined()
        }
        expect(wc.listenerCount('dom-ready') + wc.listenerCount('did-navigate') + wc.listenerCount('destroyed')).toBe(0)
        expect(reads).toEqual(['probe_auth'])
        expect(loading).toHaveBeenCalledTimes(1)
      } finally { abort.abort(); bridge.dispose(); vi.useRealTimers() }
    }
  )

  it("starts a view's next page load only after the one before it has finished", async () => {
    const bridge = createGeminiBridgeSuite({ mockMode: true })
    const transport = bridge.transport as unknown as TransportInternals
    const fake = fakeView()

    // Two model syncs at start-up (React's development mode runs it twice) both load the page
    const first = transport.navigateViewSafely(fake.view, 'https://gemini.google.com/app')
    const second = transport.navigateViewSafely(fake.view, 'https://gemini.google.com/app')
    await settle()
    expect(fake.calls).toHaveLength(1)

    fake.finishNext()
    await first
    await settle()
    expect(fake.calls).toHaveLength(2)
    fake.finishNext()
    await second
    expect(fake.overlapped()).toBe(false)
    bridge.dispose()
  })

  it('shares one model sync, and one login check, among requests made while it runs', async () => {
    const bridge = createGeminiBridgeSuite({ mockMode: true })
    const account = bridge.accountPool.listAccounts()[0]!

    const sync = bridge.transport.discoverAccountModels(account.id)
    expect(bridge.transport.discoverAccountModels(account.id)).toBe(sync)
    const check = bridge.transport.checkAccountAuth(account.id)
    expect(bridge.transport.checkAccountAuth(account.id)).toBe(check)

    expect((await sync).length).toBeGreaterThan(0)
    expect((await check).authenticated).toBe(true)
    // Done: the next request runs anew
    const again = bridge.transport.checkAccountAuth(account.id)
    expect(again).not.toBe(check)
    await again
    bridge.dispose()
  })
})

describe('parked renderer bootstrap', () => {
  const home = 'https://gemini.google.com/app'
  const chat = home + '/abc12345'
  const make = () => {
    let url = ''
    const loadURL = vi.fn(async (address: string) => { url = address })
    const capturePage = vi.fn(async () => {})
    const surface = {
      getBounds: vi.fn(() => ({ x: -24000, y: 0, width: 440, height: 760 })),
      webContents: {
        getURL: () => url, isDestroyed: vi.fn(() => false), isBeingCaptured: vi.fn(() => false),
        loadURL, capturePage
      }
    }
    const renderer = new ParkedRenderer()
    const view = surface as unknown as WebContentsView
    const go = (address: string) => { url = address }
    const probe = (address: string) => ({
      requestId: 'probe', ok: true,
      auth: { authenticated: true, signedOut: false, hasComposer: true, framePending: true, url: address }
    })
    return { go, loadURL, capturePage, view, surface, probe, renderer }
  }

  it.each(['stalled home', 'already painted', 'bound chat', 'unprepared', 'visible', 'sign-out', 'already signed in',
    'no response', 'destroyed', 'url changed', 'capture busy'] as const)(
    'requests no page pixels for a cold account probe and never treats paint as proof: %s', async scenario => {
      const { go, loadURL, capturePage, view, surface, probe, renderer } = make()
      const address = scenario === 'bound chat' ? chat : home
      const result = probe(address)
      result.auth.authenticated = scenario === 'already signed in'
      result.auth.signedOut = scenario === 'sign-out'
      if (scenario === 'already painted') result.auth.framePending = false
      if (scenario === 'no response') result.ok = false
      if (scenario !== 'unprepared') await renderer.prepare(view)
      go(scenario === 'url changed' ? chat : address)
      if (scenario === 'visible') surface.getBounds.mockReturnValue({ x: 0, y: 0, width: 1280, height: 840 })
      if (scenario === 'destroyed') surface.webContents.isDestroyed.mockReturnValue(true)
      if (scenario === 'capture busy') surface.webContents.isBeingCaptured.mockReturnValue(true)
      const initial = JSON.stringify(result)
      await Promise.all([renderer.afterColdHomeProbe(view, result), renderer.afterColdHomeProbe(view, result)])
      expect(capturePage.mock.calls).toEqual(scenario === 'stalled home'
        ? [[{ x: -8192, y: -8192, width: 1, height: 1 }, { stayHidden: true }]] : [])
      expect(JSON.stringify(result)).toEqual(initial)
      expect(loadURL.mock.calls.length).toBe(scenario === 'unprepared' ? 0 : 1)
    }
  )

  it.each([home, chat])('primes only empty parked views and requests no page pixels, once: %s', async address => {
    const { go, view, loadURL, capturePage, renderer, probe } = make()
    await renderer.prepare(view)
    go(address)
    await renderer.prepare(view)
    expect(loadURL.mock.calls).toEqual([['data:text/html,']])
    await Promise.all([renderer.afterProbe(view, probe(address)), renderer.afterProbe(view, probe(address))])
    expect(capturePage.mock.calls).toEqual([[{ x: -8192, y: -8192, width: 1, height: 1 }, { stayHidden: true }]])
    expect(loadURL).toHaveBeenCalledTimes(1)
  })

  it('re-arms a parked document on full navigation only, still requiring its own verification', async () => {
    const { go, view, capturePage, renderer, probe } = make()
    await renderer.prepare(view)
    go(home)
    await renderer.afterProbe(view, probe(home))
    expect(renderer.needsProbe(view)).toBe(false)
    go(chat)
    await renderer.afterProbe(view, probe(chat))
    expect(capturePage).toHaveBeenCalledTimes(1)
    renderer.didNavigate(view, chat)
    expect(renderer.needsProbe(view)).toBe(true)
    await renderer.afterProbe(view, probe(home))
    await renderer.afterProbe(view, { ...probe(chat), ok: false })
    expect(capturePage).toHaveBeenCalledTimes(1)
    await renderer.afterProbe(view, probe(chat))
    await renderer.afterProbe(view, probe(chat))
    expect(capturePage).toHaveBeenCalledTimes(2)
    renderer.didNavigate(view, 'https://accounts.google.com/')
    expect(renderer.needsProbe(view)).toBe(false)
  })

  it.each(['no preparation', 'existing page', 'visible', 'user opened', 'other host', 'different chat',
    'guest', 'not ready', 'no proof', 'already active', 'draft', 'destroyed', 'recording'] as const)(
    'does not request rendering for %s', async scenario => {
      const { go, view, loadURL, capturePage, renderer, probe, surface } = make()
      const onScreen = { x: -439, y: 0, width: 440, height: 760 }
      if (scenario === 'existing page') go(home)
      if (scenario === 'visible') surface.getBounds.mockReturnValue(onScreen)
      if (scenario !== 'no preparation') await renderer.prepare(view)
      if (['existing page', 'visible', 'no preparation'].includes(scenario)) expect(loadURL).not.toHaveBeenCalled()
      const address = scenario === 'other host' ? 'https://other.test/app' : chat
      go(scenario === 'different chat' ? home : address)
      if (scenario === 'user opened') surface.getBounds.mockReturnValue(onScreen)
      if (scenario === 'destroyed') surface.webContents.isDestroyed.mockReturnValue(true)
      if (scenario === 'recording') surface.webContents.isBeingCaptured.mockReturnValue(true)
      const res = probe(address)
      if (scenario === 'already active') res.auth.framePending = false
      if (scenario === 'draft') res.ok = false
      if (scenario === 'guest') res.auth.signedOut = true
      if (scenario === 'not ready') res.auth.authenticated = false
      await renderer.afterProbe(view, scenario === 'no proof' ? { ok: true, requestId: 'no-auth' } : res)
      expect(capturePage).not.toHaveBeenCalled()
    })

  it.each(['timeout', 'failure'] as const)('leaves model preflight intact on compositor %s', async reason => {
    vi.useFakeTimers()
    const { renderer, view, go, probe, loadURL, capturePage } = make()
    try {
      await renderer.prepare(view)
      go(chat)
      if (reason === 'timeout') capturePage.mockImplementation(() => new Promise<void>(() => {}))
      else capturePage.mockRejectedValue(new Error('No surface'))
      const result = probe(chat)
      const task = renderer.afterProbe(view, result)
      await vi.advanceTimersByTimeAsync(651)
      await expect(task).resolves.toBeUndefined()
      await renderer.afterProbe(view, result)
      expect(capturePage).toHaveBeenCalledTimes(1)
      expect(loadURL).toHaveBeenCalledTimes(1)
      expect(result).toEqual(probe(chat))
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
})
