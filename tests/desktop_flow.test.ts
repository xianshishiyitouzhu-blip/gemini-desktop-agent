import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAgentApi } from '@renderer/lib/ipcClient'
import { useAgentStore as store } from '@renderer/store/useAgentStore'
import { DEFAULT_WEB_MODEL, type ConversationSummary, type ChatMessageRecord } from '@shared/index'
import { diffWebReply, splitWebReply } from '@shared/webReply'

const api = getAgentApi()
const state = () => store.getState()
const item = { displayName: 'test.txt', filePath: 'folder/test.txt', mimeType: 'text/plain' }
const profile = { id: 'first', label: 'first', partition: 'one', activeSlots: 0,
  maxConcurrency: 1, totalTurns: 0, createdAt: '2026-01-01' }
const mention = { kind: 'file', path: 'test.txt', label: 'test.txt' } as const
const convo = (id: string, mode: 'normal' | 'chat' = 'chat'): ConversationSummary => ({
  id, mode, model: DEFAULT_WEB_MODEL, title: id, workspacePath: mode === 'chat' ? 'scratch' : 'project',
  scratch: mode === 'chat', steps: [], createdAt: '2026-01-01', updatedAt: '2026-01-01'
})
const detail = (id: string) => ({
  conversation: convo(id, id === 'work' ? 'normal' : 'chat'), messages: [], artifacts: [],
  snapshots: [], tasks: [], schedules: [], subagents: []
})
const branch = (): ConversationSummary => ({
  ...convo('work', 'normal'), workspacePath: 'copy',
  isolation: { baseWorkspacePath: 'project', createdAt: '2026-01-01' }
})
const msg = (id: string, content: string, role: ChatMessageRecord['role'] = 'user'): ChatMessageRecord => ({
  id, conversationId: 'one', role, agentName: role, content, createdAt: '2026-01-01', turnIndex: 1
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

describe('Desktop chat and agent editor boundaries', () => {
  beforeEach(() => {
    store.setState(store.getInitialState(), true)
    store.setState({ pushToast: vi.fn() })
    vi.spyOn(api, 'getConversationDetail').mockImplementation(async id => detail(id))
    vi.spyOn(api, 'sendUserMessage').mockResolvedValue(undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    store.setState(store.getInitialState(), true)
  })

  it('opens a folderless chat without forwarding an Agent draft, mentions or attachments', async () => {
    expect(state().currentModel).toBe('4-hydrogen@low')
    await state().selectConversation('work')
    state().setComposerDraft('read @test.txt')
    state().addAttachments([item])
    store.setState({ composerMentions: [mention] })
    const create = vi.spyOn(api, 'createConversation').mockResolvedValue(convo('one'))
    await state().createNewConversation({ mode: 'chat', workspacePath: 'project', isolated: true })
    const args = create.mock.calls[0]![0]
    expect(args.mode).toBe('chat')
    expect(args.scratch).toBe(true)
    expect(args.workspacePath).toBeUndefined()
    expect(args.isolated).toBeUndefined()
    expect(state()).toMatchObject({ currentMode: 'chat', workspacePath: '', composerDraft: '', pendingAttachments: [], composerMentions: [] })
    state().setComposerDraft('another thought')
    await state().selectConversation('work')
    expect(state()).toMatchObject({ composerDraft: 'read @test.txt', pendingAttachments: [item], composerMentions: [mention] })
    await state().selectConversation('one')
    expect(state()).toMatchObject({ composerDraft: 'another thought', pendingAttachments: [], composerMentions: [] })
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it.each(['/mcp', '/skills', '/compact', '/plan @test.txt', '/swarm @test.txt'])('posts %s literally and only once in chat', async input => {
    await state().selectConversation('one')
    store.setState({ composerMentions: [mention] })
    state().setComposerDraft(input)
    await Promise.all([state().sendMessage(), state().sendMessage(input)])
    expect(api.sendUserMessage).toHaveBeenCalledExactlyOnceWith({
      text: input, model: DEFAULT_WEB_MODEL, conversationId: 'one', attachments: undefined
    })
    expect(state().currentMode).toBe('chat')
  })

  it('does not attach late file chooser or clipboard results to a different conversation', async () => {
    await state().selectConversation('work')
    const pick = deferred<typeof item[]>()
    const save = deferred<typeof item>()
    vi.spyOn(api, 'pickAttachmentFiles').mockReturnValueOnce(pick.promise)
    vi.spyOn(api, 'saveClipboardImage').mockReturnValueOnce(save.promise)
    const chooser = state().pickAttachments()
    const paste = state().pasteClipboardImages([{ dataUrl: 'data:image/png;base64,AA==' }])
    await state().selectConversation('one')
    pick.resolve([item])
    save.resolve(item)
    await Promise.all([chooser, paste])
    expect(state().pendingAttachments).toEqual([])
  })

  it('ignores a slow earlier navigation, forbids sending while loading, preserves original draft', async () => {
    await state().selectConversation('work')
    state().setComposerDraft('only in work')
    const first = deferred<ReturnType<typeof detail>>()
    vi.mocked(api.getConversationDetail).mockReturnValueOnce(first.promise)
    const pending = state().selectConversation('one')
    await state().sendMessage()
    await state().selectConversation('two')
    state().setComposerDraft('newer')
    first.resolve(detail('one'))
    await pending
    expect(state()).toMatchObject({ activeConversationId: 'two', loadingDetail: false, composerDraft: 'newer' })
    await state().selectConversation('work')
    expect(state().composerDraft).toBe('only in work')
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('opens one branch and sends one message with the chosen model even if Enter is pressed twice', async () => {
    await state().selectConversation('work')
    store.setState({ isolateNewConversation: true })
    state().setModel('4-neon@high')
    state().setComposerDraft('work in the copy')
    const pending = deferred<ConversationSummary>()
    const start = vi.spyOn(api, 'startConversationBranch').mockReturnValue(pending.promise)
    const first = state().sendMessage()
    const second = state().sendMessage()
    expect(start).toHaveBeenCalledTimes(1)
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    // This metadata update comes from the runtime before the IPC promise resolves.
    state().handleStreamEvent({ type: 'conversation:updated', conversation: branch() })
    await state().sendMessage()
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    pending.resolve(branch())
    await Promise.all([first, second])
    expect(api.sendUserMessage).toHaveBeenCalledTimes(1)
    expect(api.sendUserMessage).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: 'work', text: 'work in the copy', model: '4-neon@high'
    }))
    expect(state()).toMatchObject({ preparingBranchIds: [], composerDraft: '', currentModel: '4-neon@high' })
  })

  it('leaves the draft and attachments in place when branch setup fails or returns the original folder', async () => {
    await state().selectConversation('work')
    store.setState({ isolateNewConversation: true })
    state().setComposerDraft('only in my branch')
    state().addAttachments([item])
    const start = vi.spyOn(api, 'startConversationBranch')
      .mockRejectedValueOnce(new Error('copy failed'))
      .mockResolvedValueOnce(convo('work', 'normal'))
      .mockResolvedValueOnce({ ...branch(), id: 'other' })
      .mockResolvedValueOnce({ ...branch(), workspacePath: 'project' })
      .mockResolvedValueOnce({ ...branch(), workspacePath: 'PROJECT/' })
      .mockResolvedValueOnce({ ...branch(), isolation: { ...branch().isolation!, baseWorkspacePath: 'elsewhere' } })
    for (let i = 0; i < 6; i++) {
      await state().sendMessage()
      expect(api.sendUserMessage).not.toHaveBeenCalled()
      expect(state()).toMatchObject({
        preparingBranchIds: [], composerDraft: 'only in my branch', pendingAttachments: [item]
      })
    }
    expect(start).toHaveBeenCalledTimes(6)
  })

  it('never falls back to the original folder when creating the first conversation with isolation requested', async () => {
    store.setState({ workspacePath: 'project', isolateNewConversation: true })
    state().setComposerDraft('copy only')
    vi.spyOn(api, 'createConversation').mockResolvedValueOnce(convo('work', 'normal'))
    await state().sendMessage()
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    expect(state().composerDraft).toBe('copy only')
  })

  it('preserves the slash command when the runtime reports branch creation with the old mode', async () => {
    await state().selectConversation('work')
    store.setState({ isolateNewConversation: true })
    state().setComposerDraft('/plan review')
    vi.spyOn(api, 'startConversationBranch').mockImplementationOnce(async () => {
      state().handleStreamEvent({ type: 'conversation:updated', conversation: branch() })
      return branch()
    })
    await state().sendMessage()
    expect(api.sendUserMessage).toHaveBeenCalledWith(expect.objectContaining({ text: '/plan review' }))
    expect(state().currentMode).toBe('plan')
  })

  it('does not post if another conversation was opened while a branch was being prepared', async () => {
    await state().selectConversation('work')
    store.setState({ isolateNewConversation: true })
    state().setComposerDraft('wait for me')
    const pending = deferred<ConversationSummary>()
    vi.spyOn(api, 'startConversationBranch').mockReturnValueOnce(pending.promise)
    const send = state().sendMessage()
    await state().selectConversation('two')
    await state().selectConversation('work')
    pending.resolve(branch())
    await send
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ preparingBranchIds: [], composerDraft: 'wait for me' })
  })

  it('does not submit an old draft after the user edited it while waiting for a copy', async () => {
    await state().selectConversation('work')
    store.setState({ isolateNewConversation: true })
    state().setComposerDraft('old task')
    const pending = deferred<ConversationSummary>()
    vi.spyOn(api, 'startConversationBranch').mockReturnValueOnce(pending.promise)
    const send = state().sendMessage()
    state().setComposerDraft('new task')
    pending.resolve(branch())
    await send
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ preparingBranchIds: [], composerDraft: 'new task' })
  })

  it('holds the unsent model choice through folder updates and navigation, until the runtime confirms it', async () => {
    await state().selectConversation('work')
    state().setModel('4-neon@high')
    state().handleStreamEvent({ type: 'conversation:updated', conversation: convo('work', 'normal') })
    expect(state().currentModel).toBe('4-neon@high')
    await state().selectConversation('two')
    expect(state().currentModel).toBe(DEFAULT_WEB_MODEL)
    await state().selectConversation('work')
    expect(state().currentModel).toBe('4-neon@high')
    state().handleStreamEvent({ type: 'conversation:updated', conversation: { ...convo('work', 'normal'), model: '4-neon@high' } })
    state().handleStreamEvent({ type: 'conversation:updated', conversation: convo('work', 'normal') })
    expect(state().currentModel).toBe(DEFAULT_WEB_MODEL)
  })

  it('does not submit, duplicate or mark an unsent draft failed during a manual web model check', async () => {
    await state().selectConversation('one')
    state().setComposerDraft('not a model check')
    const pending = deferred<Awaited<ReturnType<typeof api.verifyWebModel>>>()
    const verify = vi.spyOn(api, 'verifyWebModel').mockReturnValue(pending.promise)
    const first = state().verifySelectedWebModel()
    const second = state().verifySelectedWebModel()
    await state().sendMessage()
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    expect(verify).toHaveBeenCalledTimes(1)
    expect(state().runErrorByConv.one).toBeUndefined()
    pending.resolve({ model: 'Hydrogen', effort: 'low', effortVerified: true })
    await Promise.all([first, second])
    expect(state()).toMatchObject({ checkingModelIds: [], composerDraft: 'not a model check' })
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    await state().sendMessage()
    expect(api.sendUserMessage).toHaveBeenCalledTimes(1)
  })

  it('releases a failed model check without posting and ignores a stale result after navigation', async () => {
    await state().selectConversation('one')
    const pending = deferred<Awaited<ReturnType<typeof api.verifyWebModel>>>()
    vi.spyOn(api, 'verifyWebModel').mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('not ready'))
    const first = state().verifySelectedWebModel()
    await state().selectConversation('two')
    pending.resolve({ model: 'Hydrogen', effort: 'low', effortVerified: true })
    await first
    expect(state().pushToast).not.toHaveBeenCalled()
    await state().verifySelectedWebModel()
    expect(state().checkingModelIds).toEqual([])
    expect(state().pushToast).toHaveBeenCalledWith('error', 'not ready')
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('does not retry the previous successful instruction if a new IPC request fails before persistence', async () => {
    await state().selectConversation('one')
    store.setState({ messages: [msg('prior', 'do not replay me')] })
    state().setComposerDraft('keep my draft')
    state().addAttachments([item])
    vi.mocked(api.sendUserMessage).mockRejectedValueOnce(new Error('IPC disconnected'))
    await state().sendMessage()
    expect(state()).toMatchObject({ composerDraft: 'keep my draft', pendingAttachments: [item] })
    await state().retryLastMessage()
    expect(api.sendUserMessage).toHaveBeenCalledTimes(1)
  })

  it('does not reattach a stale file after a new message has already been typed', async () => {
    await state().selectConversation('one')
    state().setComposerDraft('old')
    state().addAttachments([item])
    const ipc = deferred<void>()
    vi.mocked(api.sendUserMessage).mockReturnValueOnce(ipc.promise)
    const send = state().sendMessage()
    state().setComposerDraft('intended for someone else')
    ipc.reject(new Error('IPC disconnected'))
    await send
    expect(state()).toMatchObject({ composerDraft: 'intended for someone else', pendingAttachments: [] })
  })

  it('does not post the initial draft if the user edits it while the first conversation is created', async () => {
    const create = deferred<ConversationSummary>()
    vi.spyOn(api, 'createConversation').mockReturnValueOnce(create.promise)
    state().setComposerDraft('initial')
    const pending = state().sendMessage()
    state().setComposerDraft('newer draft')
    create.resolve(convo('work', 'normal'))
    await pending
    expect(state().composerDraft).toBe('newer draft')
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('starts an untouched first draft in normal mode', async () => {
    vi.spyOn(api, 'createConversation').mockResolvedValue(convo('work', 'normal'))
    state().setComposerDraft('describe the folder')
    await state().sendMessage()
    expect(api.sendUserMessage).toHaveBeenCalledExactlyOnceWith({
      text: 'describe the folder', model: DEFAULT_WEB_MODEL, conversationId: 'work', attachments: undefined
    })
  })

  it.each(['normal','goal','chat','opt-out','overlay','other-panel','closed','other-conversation','other-slot','already-bound'] as const)(
    'reveals only the current first Agent web slot and respects user choices: %s', async scenario => {
      vi.spyOn(api, 'toggleLiveDrawer').mockResolvedValue(undefined)
      await state().selectConversation(scenario === 'chat' ? 'one' : 'work')
      if (scenario === 'opt-out') state().setShowAgentWeb(false)
      if (scenario === 'other-panel') store.setState({ inspectorOpen: true, inspectorTab: 'artifacts' })
      state().setComposerDraft(scenario === 'goal' ? '/goal fix this' : 'fix this')
      await state().sendMessage()
      const id = state().activeConversationId!
      if (scenario === 'overlay') store.setState({ floatingOverlayOpen: true })
      if (scenario === 'closed') state().setInspectorOpen(false)
      const event = {
        type: 'accounts:updated' as const, accounts: [{ ...profile, status: 'ready' as const }],
        slots: [{
          slotId: 'actual', accountId: profile.id, accountLabel: 'test', busy: false,
          ownerAgentId: scenario === 'other-slot' ? 'model-check' : 'primary',
          conversationId: scenario === 'other-conversation' ? 'older' : id,
          geminiChatId: scenario === 'already-bound' ? 'oldChat' : undefined, chatUrl: 'https://gemini.google.com/app'
        }]
      }
      state().handleStreamEvent(event)
      if (scenario === 'normal' || scenario === 'goal') {
        expect(state()).toMatchObject({ inspectorOpen: true, inspectorTab: 'live', liveTargetSlotId: 'actual' })
        state().setInspectorOpen(false)
        state().handleStreamEvent(event)
        state().handleStreamEvent({ type: 'web:slow-receipt', slotId: 'actual', accountId: profile.id, conversationId: id })
        expect(state().inspectorOpen).toBe(false)
      } else {
        expect(state().inspectorOpen).toBe(scenario === 'other-panel')
        expect(state().liveTargetSlotId).not.toBe('actual')
      }
      expect(api.sendUserMessage).toHaveBeenCalledOnce()
    }
  )

  it('scopes the slow pre-submit indicator, preserves a newer check and never opens or resends', async () => {
    await state().selectConversation('work')
    state().setComposerDraft('still mine')
    const before = state().inspectorOpen
    const notify = (checkId: string, waiting: boolean, conversationId = 'work') =>
      state().handleStreamEvent({ type: 'web:preflight', conversationId, checkId, waiting })
    notify('old', true)
    expect(state().preflightByConv.work).toBeUndefined()
    store.setState({ checkingModelIds: ['work'] })
    notify('manual', true)
    expect(state().preflightByConv.work).toBe('manual')
    store.setState({ checkingModelIds: [], runningByConv: { work: true } })
    notify('new', true)
    notify('manual', false)
    notify('elsewhere', true, 'other')
    expect(state().preflightByConv).toEqual({ work: 'new' })
    notify('new', false)
    expect(state().preflightByConv).toEqual({})
    expect(state().inspectorOpen).toBe(before)
    expect(state().composerDraft).toBe('still mine')
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('revalidates only after a long absence and never consumes a draft on a stale ready badge', async () => {
    const ready = { ...profile, status: 'ready' as const }
    const guest = { ...profile, status: 'unauthenticated' as const }
    store.setState({ initialized: true, accounts: [ready] })
    const pending = deferred<typeof guest>()
    const check = vi.spyOn(api, 'verifyAccountLogin').mockReturnValueOnce(pending.promise)
    await state().recheckOnResume(3_000)
    expect(check).not.toHaveBeenCalled()
    state().setComposerDraft('/goal keep this change')
    const wait = state().recheckOnResume(30 * 60_000)
    await state().recheckOnResume(30 * 60_000)
    expect(check).toHaveBeenCalledExactlyOnceWith(profile.id)
    await state().sendMessage()
    expect(state().composerDraft).toBe('/goal keep this change')
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    expect(state().pushToast).toHaveBeenCalledWith('info', expect.stringContaining('正在核对'))
    pending.resolve(guest)
    await wait
    expect(state()).toMatchObject({ checkingLoginIds: [], accounts: [guest], composerDraft: '/goal keep this change' })
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('does not probe running, disabled, cooling, challenge or signed-out accounts on window focus', async () => {
    const check = vi.spyOn(api, 'verifyAccountLogin')
    for (const status of ['unauthenticated','disabled','rate_limited','captcha_required'] as const) {
      store.setState({ initialized: true, accounts: [{ ...profile, status }] })
      await state().recheckOnResume(600_000)
    }
    store.setState({ accounts: [{ ...profile, status: 'ready', activeSlots: 1 }] })
    await state().recheckOnResume(600_000)
    store.setState({ accounts: [{ ...profile, status: 'ready' }], runningByConv: { other: true } })
    await state().recheckOnResume(600_000)
    expect(check).not.toHaveBeenCalled()
  })

  it('distinguishes a pending startup login check from a signed-out page, without queuing a draft', async () => {
    const ready = { ...profile, status: 'ready' as const }
    store.setState({ initialized: true, accounts: [{ ...profile, status: 'unauthenticated' }] })
    const probe = deferred<typeof ready>()
    const check = vi.spyOn(api, 'verifyAccountLogin').mockReturnValueOnce(probe.promise)
    const pending = state().checkAccountLogin(profile.id, true)
    expect(state().checkingLoginIds).toEqual([profile.id])
    await state().checkAccountLogin(profile.id)
    expect(check).toHaveBeenCalledExactlyOnceWith(profile.id)
    state().setComposerDraft('not queued')
    await state().sendMessage()
    expect(state()).toMatchObject({ inspectorOpen: false, composerDraft: 'not queued' })
    expect(state().pushToast).toHaveBeenCalledWith('info', expect.stringContaining('正在核对'))
    probe.resolve(ready)
    await pending
    expect(state()).toMatchObject({ checkingLoginIds: [], accounts: [ready], composerDraft: 'not queued' })
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('clears pending login on failure and never recreates a removed account on late completion', async () => {
    store.setState({ accounts: [{ ...profile, status: 'unauthenticated' }] })
    const check = vi.spyOn(api, 'verifyAccountLogin').mockRejectedValueOnce(new Error('offline'))
    await state().checkAccountLogin(profile.id, true)
    expect(state().checkingLoginIds).toEqual([])
    expect(state().pushToast).not.toHaveBeenCalled()
    check.mockResolvedValueOnce({ ...profile, status: 'ready' })
    const pending = state().checkAccountLogin(profile.id, true)
    store.setState({ accounts: [] })
    await pending
    expect(state()).toMatchObject({ checkingLoginIds: [], accounts: [] })
  })

  it('separates slow startup from confirmed logout and never releases the draft on late login', async () => {
    await state().selectConversation('one')
    store.setState({ initialized: true, accounts: [{ ...profile, status: 'unauthenticated', webPending: 'login' }] })
    state().setComposerDraft('hold until I press send')
    state().addAttachments([item])
    await state().sendMessage()
    expect(state().pushToast).toHaveBeenCalledWith('info', expect.stringContaining('待核对'))
    state().handleStreamEvent({ type: 'accounts:updated', slots: [],
      accounts: [{ ...profile, status: 'unauthenticated', webPending: 'controls' }] })
    await state().sendMessage()
    expect(state().pushToast).toHaveBeenCalledWith('info', expect.stringContaining('模型菜单'))
    state().handleStreamEvent({ type: 'accounts:updated', accounts: [{ ...profile, status: 'ready' }], slots: [] })
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    expect(state()).toMatchObject({ composerDraft: 'hold until I press send', pendingAttachments: [item] })
    await state().sendMessage()
    expect(api.sendUserMessage).toHaveBeenCalledTimes(1)
  })

  it('opens Live Web and leaves drafts and files alone when the only page is signed out', async () => {
    store.setState({ initialized: true, accounts: [{ ...profile, status: 'unauthenticated' }] })
    const create = vi.spyOn(api, 'createConversation')
    state().setComposerDraft('/plan read the document')
    state().addAttachments([item])
    await state().sendMessage()
    expect(state()).toMatchObject({ inspectorOpen: true, inspectorTab: 'live', currentMode: 'normal',
      composerDraft: '/plan read the document', pendingAttachments: [item], liveTargetAccountId: 'first' })
    expect(create).not.toHaveBeenCalled()
    state().handleStreamEvent({ type: 'accounts:updated', accounts: [{ ...profile, status: 'ready' }], slots: [] })
    expect(api.sendUserMessage).not.toHaveBeenCalled()
    expect(state().pendingAttachments).toEqual([item])
  })

  it('never uses another ready account for a bound conversation or its retry', async () => {
    await state().selectConversation('one')
    const target = { ...convo('one'), activeAccountId: 'first', geminiChatId: 'abcd1234' }
    store.setState({ initialized: true, activeConversation: target, messages: [msg('a', 'last')],
      accounts: [{ ...profile, status: 'unauthenticated' }, { ...profile, id: 'second', status: 'ready' }]
    })
    state().setComposerDraft('private follow-up')
    await state().sendMessage()
    await state().retryLastMessage()
    expect(state()).toMatchObject({ composerDraft: 'private follow-up', liveTargetAccountId: 'first', inspectorTab: 'live' })
    store.setState({ accounts: [{ ...profile, id: 'second', status: 'ready' }] })
    await state().sendMessage()
    expect(state().settingsOpen).toBe(true)
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('restores failed drafts to their own tab, not the newly selected conversation', async () => {
    await state().selectConversation('one')
    state().setComposerDraft('old')
    state().addAttachments([item])
    const ipc = deferred<void>()
    vi.mocked(api.sendUserMessage).mockReturnValueOnce(ipc.promise)
    const send = state().sendMessage()
    await state().selectConversation('work')
    state().setComposerDraft('work in progress')
    ipc.reject(new Error('IPC disconnected'))
    await send
    expect(state()).toMatchObject({ composerDraft: 'work in progress', pendingAttachments: [] })
    await state().selectConversation('one')
    expect(state()).toMatchObject({ composerDraft: 'old', pendingAttachments: [item] })
  })

  it('never repeats an unconfirmed request and never sends just because a different model is selected', async () => {
    await state().selectConversation('one')
    store.setState({ messages: [msg('user', 'do not replay me')], runErrorByConv: { one: '[DELIVERY_UNCONFIRMED] timeout' } })
    state().setModel('4-neon@high')
    await state().retryLastMessage()
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })

  it('replaces the temporary reply in place and keeps Gemini suggestions inert', async () => {
    await state().selectConversation('one')
    state().handleStreamEvent({ type: 'message:delta', messageId: 'a', conversationId: 'one', agentName: 'assistant', field: 'content', delta: '正在分析' })
    const answer = '743\n\n<FollowUp label="再算一次" query="do not execute this" />'
    expect(diffWebReply('正在分析', answer)).toEqual({ type: 'text_replace', text: answer })
    state().handleStreamEvent({ type: 'message:replaced', message: msg('a', answer, 'assistant') })
    expect(state().messages).toHaveLength(1)
    expect(splitWebReply(state().messages[0]!.content)).toEqual({ answer: '743', suggestions: ['再算一次'] })
    expect(state().composerDraft).toBe('')
    expect(api.sendUserMessage).not.toHaveBeenCalled()
  })
})
