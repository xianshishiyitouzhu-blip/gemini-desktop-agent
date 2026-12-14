import { create } from 'zustand'
import { DEFAULT_WEB_MODEL, MESSAGE_PAGE_SIZE } from '@shared/index'
import { RECHECK_AFTER_IDLE_MS } from '@shared/webAccount'
import type {
  ActivitySnapshot,
  ComputerState,
  AgentStreamEvent,
  AntiBanPolicyConfig,
  ArtifactComment,
  ArtifactCommentIntent,
  ArtifactRecord,
  AttachmentPayload,
  BackgroundTaskInfo,
  BoardMessageRecord,
  ChatMessageRecord,
  ChecklistStep,
  ConversationMergeResult,
  ConversationSummary,
  MessageMention,
  MessageSearchHit,
  DiscoveredWebModel,
  FileSnapshotRecord,
  GeminiModelTier,
  GoogleAccountProfile,
  LiveSlotDescriptor,
  McpServerStatus,
  MemoryEntry,
  MemoryScope,
  MemorySettings,
  NotificationSettings,
  RunOutcome,
  ApprovalDecision,
  AutoCheckSettings,
  TaskBudget,
  ExecutionPolicySettings,
  PendingApprovalRequest,
  PendingQuestionRequest,
  RuleSummary,
  ScheduleJobInfo,
  SkillSummary,
  SlashCommandMode,
  SnapshotRollbackResult,
  SubagentInstanceRecord,
  SwarmSessionState,
  WorkspaceCheckDescription
} from '@shared/index'
import { getAgentApi } from '@renderer/lib/ipcClient'
import { describeUntrusted, summarizeUntrusted } from '@renderer/lib/workspaceTrust'
import {
  applyAppearance,
  readLocalJson,
  readSkinPrefs,
  readThemePreference,
  resolveTheme,
  writeLocalJson,
  writeSkinPrefs,
  writeThemePreference,
  type ResolvedTheme,
  type SkinId,
  type SkinPrefs,
  type ThemePreference
} from '@renderer/lib/theme'
import { getSkinMeta, modeLabel, planSkinPick } from '@renderer/lib/skins'
import { projectFolderOf, shownFolderOf } from '@renderer/lib/branches'
import { normalizePath } from '@renderer/lib/format'

const ISOLATE_NEW_KEY = 'gda.isolateNewConversation'

export type InspectorTabKey = 'artifacts' | 'swarm' | 'snapshots' | 'tasks' | 'live' | 'computer'
export type EcosystemTabKey = 'mcp' | 'skills' | 'rules'
export type SettingsSectionKey =
  | 'general'
  | 'accounts'
  | 'policy'
  | 'execution'
  | 'checks'
  | 'memory'
  | 'notifications'
  | 'mcp'
  | 'skills'
  | 'rules'
  | 'shortcuts'

export const MODE_CYCLE: SlashCommandMode[] = ['normal', 'plan', 'swarm', 'goal']

/** A comment being written on an artifact, before it is sent */
export interface DraftArtifactComment extends ArtifactComment {
  id: string
}

/** The screenshot the user is drawing marks on */
export interface ImageAnnotationTarget {
  filePath: string
  /** Replace this pending composer attachment with the marked copy */
  replacesAttachment?: boolean
}

const PINNED_STORAGE_KEY = 'gda.pinnedConversations'
const COLLAPSED_GROUPS_STORAGE_KEY = 'gda.collapsedWorkspaceGroups'
const SIDEBAR_STORAGE_KEY = 'gda.sidebarCollapsed'
const SHOW_AGENT_WEB_KEY = 'gda.showAgentWeb'
const INSPECTOR_WIDTH_STORAGE_KEY = 'gda.inspectorWidth'
const KEPT_HUNKS_STORAGE_KEY = 'gda.keptHunks'
const MAX_KEPT_HUNKS = 3000

/** Key of one hunk of a recorded change, for the hunks the user chose to keep */
export function hunkKey(snapshotId: string, hunkIndex: number): string {
  return `${snapshotId}#${hunkIndex}`
}

/** Live tokens of mounted popovers/menus that must not be covered by the native Live Web view. */
const overlayTokens = new Set<string>()
// One opportunity per foreground user request. Scheduled and background runs never arm it.
let receiptFor: string | undefined
let navigationSequence = 0
const lastConversationKey = 'gda.lastConversation'

type ComposerBuffer = {
  composerDraft: string
  composerMentions: MessageMention[]
  pendingAttachments: AttachmentPayload[]
}

function emptyComposer(): ComposerBuffer {
  return { composerDraft: '', composerMentions: [], pendingAttachments: [] }
}

/** Compare the runtime's absolute Windows paths before releasing the first task to a copy. */
function requireBranchCopy(conv: ConversationSummary, owner: string, project: string): void {
  const key = (path?: string) => normalizePath(path).replace(/\/+$/, '').toLowerCase()
  const base = key(conv.isolation?.baseWorkspacePath)
  const copy = key(conv.workspacePath)
  if (!owner || conv.id !== owner || conv.scratch || conv.mode === 'chat' ||
      !base || base !== key(project) || !copy || copy === base) {
    throw new Error('没有确认工作区已切换到副本，未发送。')
  }
}

/** Drafts and local file references must never travel with a navigation. Keep them in RAM only. */
function switchComposer(prev: AgentWorkbenchState, nextId: string): Partial<AgentWorkbenchState> {
  const oldId = prev.activeConversationId
  if (oldId === nextId) return {}
  const draftsByConv = { ...prev.draftsByConv }
  if (oldId && (prev.composerDraft || prev.pendingAttachments.length)) {
    draftsByConv[oldId] = {
      composerDraft: prev.composerDraft, composerMentions: prev.composerMentions,
      pendingAttachments: prev.pendingAttachments
    }
  }
  const buffer = draftsByConv[nextId] ?? emptyComposer()
  delete draftsByConv[nextId]
  return { ...buffer, draftsByConv }
}

type CustomizationsResult = Awaited<ReturnType<ReturnType<typeof getAgentApi>["getCustomizations"]>>
/** Workspaces whose skipped hooks / MCP configs were already pointed out this session. */
const warnedUntrustedConfigs = new Set<string>()

export interface CaptchaAlertItem {
  id: string
  accountId: string
  accountLabel: string
  message: string
  createdAt: string
}

export interface ToastNotice {
  id: string
  kind: 'info' | 'success' | 'warning' | 'error'
  text: string
}

/** An undo the main process refused to do without asking: it would overwrite what came after. */
export interface RollbackConflictPrompt {
  snapshotId: string
  filePath: string
  reason: NonNullable<SnapshotRollbackResult['conflict']>
  /** Forcing deletes the file (the undone change had created it) */
  forceDeletesFile: boolean
}

function fileNameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || filePath
}

/** A run that ended during this session, for the task overview and the sidebar */
export interface RecentRunRecord {
  conversationId: string
  outcome: Exclude<RunOutcome, 'stopped'>
  /** Final reply (finished) or why it paused (paused) */
  summary?: string
  error?: string
  endedAt: number
  /** The user has looked at the conversation since it ended */
  seen: boolean
}

const MAX_RECENT_RUNS = 30

/** True while the user is looking at the app window */
function windowInView(): boolean {
  if (typeof document === 'undefined') return true
  return !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus())
}

export interface UnreadArtifactNotice {
  id: string
  title: string
  requestFeedback: boolean
}

export interface AgentWorkbenchState {
  initialized: boolean
  loadingDetail: boolean

  // Workspace & Conversation List
  /** The project folder of the active conversation (for one in a branch of its own: the folder it was cut from) */
  workspacePath: string
  /** Start new conversations in a branch of their own (a Git worktree, or a copy without Git) */
  isolateNewConversation: boolean
  preparingBranchIds: string[]
  checkingModelIds: string[]
  /** A transient pre-submit check for this conversation, never a web receipt. */
  preflightByConv: Record<string, string>
  /** A picker choice is persisted by the runtime only on the next send. */
  draftModelsByConv: Partial<Record<string, GeminiModelTier>>
  currentMode: SlashCommandMode
  currentModel: GeminiModelTier
  conversations: ConversationSummary[]
  activeConversationId: string | null
  activeConversation: ConversationSummary | null

  // Active Conversation Detail
  messages: ChatMessageRecord[]
  hasEarlierMessages: boolean
  previousUserMessage?: ChatMessageRecord
  artifacts: ArtifactRecord[]
  selectedArtifactId: string | null
  unreadArtifactNotice: UnreadArtifactNotice | null
  snapshots: FileSnapshotRecord[]
  /** An undo that would overwrite later changes, waiting for the user to confirm or cancel */
  rollbackConflict: RollbackConflictPrompt | null
  /** Hunks of the agent's changes the user reviewed and kept (see hunkKey) */
  keptHunks: Record<string, true>
  /** Comments being written on each artifact, by artifact id */
  artifactComments: Record<string, DraftArtifactComment[]>
  imageAnnotation: ImageAnnotationTarget | null
  tasks: BackgroundTaskInfo[]
  schedules: ScheduleJobInfo[]
  subagents: SubagentInstanceRecord[]
  swarm: SwarmSessionState | null
  pendingQuestion: PendingQuestionRequest | null
  /** Tool calls waiting for the user's approval, by conversation (all conversations, not just the open one) */
  pendingApprovalsByConv: Record<string, PendingApprovalRequest[]>
  /** Questions the agent waits on, by conversation (all conversations) */
  questionsByConv: Record<string, PendingQuestionRequest>
  /** Runs that ended during this session, newest first */
  recentRuns: RecentRunRecord[]
  /** Background commands and scheduled prompts of every conversation (task overview) */
  allTasks: BackgroundTaskInfo[]
  allSchedules: ScheduleJobInfo[]
  overviewOpen: boolean
  notificationSettings: NotificationSettings | null
  executionPolicy: ExecutionPolicySettings | null
  autoCheckSettings: AutoCheckSettings | null
  /** All remembered lessons (loaded by the Memory settings page) */
  memories: MemoryEntry[] | null
  memorySettings: MemorySettings | null
  /** How the automatic check works for the current workspace (settings page) */
  workspaceCheck: WorkspaceCheckDescription | null

  // Run state per conversation
  runningByConv: Record<string, boolean>
  runErrorByConv: Record<string, string | undefined>
  budgetByConv: Record<string, TaskBudget | undefined>
  runStartedAtByConv: Record<string, number | undefined>

  // Composer state
  draftsByConv: Record<string, ComposerBuffer>
  composerDraft: string
  /** What the user picked from the @ menu for the message being written */
  composerMentions: MessageMention[]
  /** Bumped to move the focus into the composer (the caret goes to the end) */
  composerFocusTick: number
  /** A message to scroll to and flash once the conversation shows it (search results) */
  jumpToMessageId: string | null
  pendingAttachments: AttachmentPayload[]
  attachmentPreviewByPath: Record<string, string>

  // Multi-Account Anti-Ban Pool & Live Drawer
  accounts: GoogleAccountProfile[]
  checkingLoginIds: string[]
  antiBanPolicy: AntiBanPolicyConfig
  liveSlots: LiveSlotDescriptor[]
  captchaAlerts: CaptchaAlertItem[]
  liveTargetAccountId?: string
  liveTargetSlotId?: string
  discoveredModels: DiscoveredWebModel[]
  syncingModels: boolean

  // Customizations (~/.gemini/config + workspace)
  mcpServers: McpServerStatus[]
  skills: SkillSummary[]
  rules: RuleSummary[]
  /** Workspace hooks / MCP config files skipped because the workspace is not trusted. */
  untrustedWorkspaceConfigs: string[]

  // Layout, Native Overlay Guard & Dialogs
  sidebarCollapsed: boolean
  showAgentWeb: boolean
  setShowAgentWeb: (enabled: boolean) => void
  inspectorOpen: boolean
  inspectorWidth: number
  computer: ComputerState | null
  inspectorTab: InspectorTabKey
  isResizingInspector: boolean
  floatingOverlayOpen: boolean
  settingsOpen: boolean
  settingsSection: SettingsSectionKey
  paletteOpen: boolean
  toasts: ToastNotice[]

  // Appearance & per-viewer conveniences
  themePref: ThemePreference
  resolvedTheme: ResolvedTheme
  /** The style kept for each mode */
  skinPrefs: SkinPrefs
  /** The style showing now: skinPrefs[resolvedTheme] */
  resolvedSkin: SkinId
  pinnedConversationIds: string[]
  collapsedWorkspaceGroups: Record<string, boolean>

  // Actions
  bootstrap: () => Promise<() => void>
  pushToast: (kind: ToastNotice['kind'], text: string) => void
  dismissToast: (id: string) => void

  // Layout & Dialog Actions
  setSidebarCollapsed: (collapsed: boolean) => void
  setInspectorOpen: (open: boolean) => void
  setInspectorWidth: (width: number) => void
  setInspectorTab: (tab: InspectorTabKey) => void
  toggleInspectorTab: (tab: InspectorTabKey) => void
  setIsResizingInspector: (resizing: boolean) => void
  /** Registers a mounted popover; returns a release function. Hides the native Live Web view meanwhile. */
  acquireOverlay: () => () => void
  setFloatingOverlayOpen: (open: boolean) => void
  setSelectedArtifactId: (artifactId: string | null) => void
  openArtifactInInspector: (artifactId: string) => void
  dismissArtifactNotice: () => void
  openSettings: (section?: SettingsSectionKey) => void
  closeSettings: () => void
  setSettingsSection: (section: SettingsSectionKey) => void
  setAccountModalOpen: (open: boolean) => void
  openEcosystemModal: (tab?: EcosystemTabKey) => void
  closeEcosystemModal: () => void
  setPaletteOpen: (open: boolean) => void

  // Appearance & Sidebar Conveniences
  setThemePref: (pref: ThemePreference) => void
  syncSystemTheme: () => void
  /**
   * Remembers `skin` as the style for `mode` and shows it when that mode is showing (a fixed
   * theme flips to `mode`). While following the system, a pick for the other mode waits for
   * Windows to switch, unless `applyNow` (the command palette) asks to show it at once.
   */
  pickSkin: (mode: ResolvedTheme, skin: SkinId, opts?: { applyNow?: boolean }) => void
  togglePinConversation: (conversationId: string) => void
  toggleWorkspaceGroup: (groupKey: string) => void

  // Workspace & Conversation Actions
  selectWorkspace: () => Promise<void>
  setMode: (mode: SlashCommandMode) => void
  cycleMode: () => void
  setModel: (model: GeminiModelTier) => void
  verifySelectedWebModel: () => Promise<void>
  createNewConversation: (opts?: {
    title?: string
    mode?: SlashCommandMode
    model?: GeminiModelTier
    workspacePath?: string
    isolated?: boolean
    scratch?: boolean
  }) => Promise<ConversationSummary>
  setIsolateNewConversation: (on: boolean) => void
  /** Picks a folder and adds it to the active conversation's folders (a new conversation if none) */
  addConversationFolder: () => Promise<void>
  removeConversationFolder: (folder: string) => Promise<void>
  /** What merging the active conversation's branch would change (null: it failed, told in a toast) */
  previewBranchMerge: () => Promise<ConversationMergeResult | null>
  mergeBranch: () => Promise<ConversationMergeResult | null>
  discardBranch: () => Promise<boolean>
  selectConversation: (conversationId: string) => Promise<void>
  removeConversation: (conversationId: string) => Promise<void>

  // Composer & Execution Actions
  setComposerDraft: (draft: string) => void
  addComposerMention: (mention: MessageMention) => void
  /** Adds a passage as a quote (> lines) to the message being written */
  quoteIntoComposer: (text: string) => void
  searchMessages: (query: string) => Promise<MessageSearchHit[]>
  /** Opens a conversation at one of its messages */
  jumpToMessage: (conversationId: string, messageId: string) => Promise<void>
  clearJumpToMessage: () => void
  pickAttachments: () => Promise<void>
  addAttachments: (items: AttachmentPayload[], previews?: Record<string, string>) => void
  pasteClipboardImages: (
    items: Array<{ dataUrl: string; suggestedName?: string }>
  ) => Promise<AttachmentPayload[]>
  removeAttachment: (filePath: string) => void
  clearAttachments: () => void
  sendMessage: (overrideText?: string) => Promise<void>
  retryLastMessage: () => Promise<void>
  clearRunError: (conversationId?: string) => void
  abortCurrentConversation: () => Promise<void>
  /** Stops the run of any conversation (the task overview's Stop) */
  stopConversation: (conversationId: string) => Promise<void>
  compactCurrentConversation: () => Promise<void>
  submitQuestionAnswer: (requestId: string, answers: Record<string, string>) => Promise<void>
  respondToApproval: (request: PendingApprovalRequest, decision: ApprovalDecision) => Promise<void>
  loadExecutionPolicy: () => Promise<void>
  patchExecutionPolicy: (patch: Partial<ExecutionPolicySettings>) => Promise<void>
  loadAutoCheckSettings: () => Promise<void>
  patchAutoCheckSettings: (patch: Partial<AutoCheckSettings>) => Promise<void>
  loadMemories: () => Promise<void>
  addMemory: (scope: MemoryScope, content: string, workspacePath?: string) => Promise<boolean>
  updateMemory: (id: string, content: string) => Promise<boolean>
  deleteMemory: (id: string) => Promise<void>
  patchMemorySettings: (patch: Partial<MemorySettings>) => Promise<void>
  openOverview: () => void
  closeOverview: () => void
  /** Reloads what runs and waits in every conversation from the main process */
  refreshActivity: () => Promise<void>
  applyActivity: (activity: ActivitySnapshot) => void
  /** Marks the conversation's ended run as looked at */
  markRunSeen: (conversationId: string) => void
  clearRecentRuns: () => void
  loadNotificationSettings: () => Promise<void>
  patchNotificationSettings: (patch: Partial<NotificationSettings>) => Promise<void>
  testNotification: () => Promise<void>
  loadWorkspaceCheck: (workspacePath: string) => Promise<void>
  /** Sets (or with null, clears) the user's own check command for a workspace folder */
  setWorkspaceCheckCommand: (workspacePath: string, command: string | null) => Promise<void>
  approveArtifact: (artifactId: string, feedback?: string) => Promise<void>
  addArtifactComment: (artifactId: string, comment: ArtifactComment) => void
  updateArtifactComment: (artifactId: string, commentId: string, text: string) => void
  removeArtifactComment: (artifactId: string, commentId: string) => void
  /** Sends the comments to the agent and clears them; true when sent */
  sendArtifactComments: (artifactId: string, intent: ArtifactCommentIntent) => Promise<boolean>
  openImageAnnotator: (target: ImageAnnotationTarget) => void
  closeImageAnnotator: () => void
  /** Saves the marked screenshot; sends it with the notes now, or puts both into the composer */
  submitAnnotatedImage: (opts: { dataUrl: string; text: string; send: boolean }) => Promise<void>

  // Snapshots, Tasks & Schedules
  /** Undoes one recorded file change; asks first (rollbackConflict) when it would overwrite later edits */
  rollbackSnapshot: (snapshotId: string, options?: { force?: boolean }) => Promise<void>
  dismissRollbackConflict: () => void
  /** Undoes one hunk of a recorded change; the rest of the change stays */
  revertHunk: (snapshotId: string, hunkIndex: number) => Promise<void>
  /** Marks hunks as reviewed and kept, or with `kept: false` takes the mark back */
  markHunksKept: (snapshotId: string, hunkIndexes: number[], kept?: boolean) => void
  killBackgroundTask: (taskId: string) => Promise<void>
  sendInputToTask: (taskId: string, input: string) => Promise<void>
  cancelScheduledJob: (jobId: string) => Promise<void>

  // Multi-Account & Live Gemini View Actions
  refreshAccounts: () => Promise<void>
  createAccount: (label: string) => Promise<GoogleAccountProfile | null>
  deleteAccount: (accountId: string) => Promise<void>
  recheckOnResume: (inactiveMs: number) => Promise<void>
  checkAccountLogin: (accountId: string, silent?: boolean) => Promise<GoogleAccountProfile | null>
  loginAccountViaSystemBrowser: (accountId: string) => Promise<GoogleAccountProfile | null>
  resetAccountCookies: (accountId: string) => Promise<GoogleAccountProfile | null>
  syncWebModels: (accountId?: string, silent?: boolean) => Promise<DiscoveredWebModel[]>
  patchAntiBanPolicy: (patch: Partial<AntiBanPolicyConfig>) => Promise<void>
  setLiveTarget: (opts: { accountId?: string; slotId?: string }) => void
  openLiveViewForTarget: (opts?: { accountId?: string; slotId?: string }) => void
  dismissCaptchaAlert: (alertId: string) => void

  // Customizations Actions
  refreshCustomizations: () => Promise<void>
  applyCustomizations: (customs: CustomizationsResult) => void
  trustWorkspace: (workspacePath: string) => Promise<void>
  setMcpServerToggle: (name: string, enabled: boolean, pinnedActive?: boolean) => Promise<void>
  triggerMcpActivateNow: (name: string) => Promise<void>
  openFileExternal: (filePath: string, line?: number) => Promise<void>

  // Stream Event Reducer
  handleStreamEvent: (event: AgentStreamEvent) => void
}

const DEFAULT_POLICY: AntiBanPolicyConfig = {
  minInterTurnDelayMs: 1400,
  maxInterTurnDelayMs: 3800,
  maxConcurrentPerAccount: 2,
  autoPauseOnCaptcha: true,
  sanitizeUserAgent: true
}

function upsertById<T>(list: T[], item: T, getKey: (v: T) => string, prepend = false): T[] {
  const key = getKey(item)
  const idx = list.findIndex((x) => getKey(x) === key)
  if (idx === -1) {
    return prepend ? [item, ...list] : [...list, item]
  }
  const next = list.slice()
  next[idx] = item
  return next
}

function extractFolderLabel(folderPath: string): string {
  const parts = folderPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] || folderPath
}

/** A background job or delayed receipt must not take over the current workbench. */
function canRevealTurn(state: AgentWorkbenchState, id: string): boolean {
  return state.activeConversationId === id && !!state.runningByConv[id] && !state.loadingDetail &&
    (state.currentMode === 'chat' || state.showAgentWeb) &&
    !state.inspectorOpen && !state.floatingOverlayOpen && !state.settingsOpen && !state.paletteOpen &&
    !state.pendingQuestion && !state.pendingApprovalsByConv[id]?.length &&
    (typeof document === 'undefined' || document.visibilityState !== 'hidden')
}

function webAccountForDraft(state: AgentWorkbenchState): GoogleAccountProfile | undefined {
  const { accounts, activeConversation } = state
  const pinned = activeConversation?.geminiChatId ? activeConversation.activeAccountId : undefined
  if (pinned) return accounts.find(a => a.id === pinned)
  return accounts.find(a => a.status === 'ready') ?? accounts.find(a => a.status === 'unauthenticated') ?? accounts[0]
}

/** Do not consume a draft, start a local tool/hook or queue a replay while the web account is
 * unavailable. The main process checks the actual page again even if the cached status is ready. */
function needsWebLogin(state: AgentWorkbenchState): boolean {
  const { activeConversation } = state
  const pinned = activeConversation?.geminiChatId && activeConversation.activeAccountId
  const account = webAccountForDraft(state)
  if (!account) {
    if (!state.initialized) return false
    state.openSettings('accounts')
    state.pushToast('warning', pinned ? '原对话绑定的账号不存在，未改用其他账号。' : '请先添加 Google 账号。')
    return true
  }
  if (state.checkingLoginIds.includes(account.id)) {
    state.pushToast('info', '正在核对网页登录状态，消息已保留。请在就绪后再发送。')
    return true
  }
  if (account.status === 'ready') return false
  if (account.status === 'disabled' || account.status === 'rate_limited') {
    state.pushToast('warning', account.status === 'disabled' ? '此账号已停用，未发送。' : '账号仍在冷却，未发送。请稍后再试。')
    return true
  }
  state.openLiveViewForTarget({ accountId: account.id })
  if (account.webPending === 'controls') {
    state.pushToast('info', '网页模型菜单还在加载。草稿已保留，请等账号就绪后再发送。')
    return true
  }
  if (account.webPending === 'login') {
    state.pushToast('info', '网页登录状态待核对。请等页面加载完成后点「检测」，草稿已保留，不会自动发送。')
    return true
  }
  state.pushToast('warning', '消息未发送。请在实况 Web 登录或完成验证，点击「检测」后再发送。')
  return true
}

export const useAgentStore = create<AgentWorkbenchState>((set, get) => ({
  initialized: false,
  loadingDetail: false,

  workspacePath: '',
  isolateNewConversation: readLocalJson<boolean>(ISOLATE_NEW_KEY, false) === true,
  preparingBranchIds: [],
  checkingModelIds: [],
  preflightByConv: {},
  draftModelsByConv: {},
  currentMode: 'normal',
  currentModel: DEFAULT_WEB_MODEL,
  conversations: [],
  activeConversationId: null,
  activeConversation: null,

  messages: [],
  hasEarlierMessages: false,
  previousUserMessage: undefined,
  artifacts: [],
  selectedArtifactId: null,
  unreadArtifactNotice: null,
  snapshots: [],
  rollbackConflict: null,
  keptHunks: Object.fromEntries(
    readLocalJson<string[]>(KEPT_HUNKS_STORAGE_KEY, []).map((key) => [key, true as const])
  ),
  artifactComments: {},
  imageAnnotation: null,
  tasks: [],
  schedules: [],
  subagents: [],
  swarm: null,
  pendingQuestion: null,
  pendingApprovalsByConv: {},
  questionsByConv: {},
  recentRuns: [],
  allTasks: [],
  allSchedules: [],
  overviewOpen: false,
  notificationSettings: null,
  executionPolicy: null,
  autoCheckSettings: null,
  memories: null,
  memorySettings: null,
  workspaceCheck: null,

  runningByConv: {},
  runErrorByConv: {},
  budgetByConv: {},
  runStartedAtByConv: {},

  draftsByConv: {},
  composerDraft: '',
  composerMentions: [],
  composerFocusTick: 0,
  jumpToMessageId: null,
  pendingAttachments: [],
  attachmentPreviewByPath: {},

  accounts: [],
  checkingLoginIds: [],
  antiBanPolicy: DEFAULT_POLICY,
  liveSlots: [],
  captchaAlerts: [],
  liveTargetAccountId: undefined,
  liveTargetSlotId: undefined,
  discoveredModels: [],
  syncingModels: false,

  mcpServers: [],
  skills: [],
  rules: [],
  untrustedWorkspaceConfigs: [],

  sidebarCollapsed: readLocalJson<boolean>(SIDEBAR_STORAGE_KEY, false),
  showAgentWeb: readLocalJson<boolean>(SHOW_AGENT_WEB_KEY, true) === true,
  setShowAgentWeb: (showAgentWeb) => {
    writeLocalJson(SHOW_AGENT_WEB_KEY, showAgentWeb)
    set({ showAgentWeb })
  },
  inspectorOpen: false,
  inspectorWidth: readLocalJson<number>(INSPECTOR_WIDTH_STORAGE_KEY, 440),
  computer: null,
  inspectorTab: 'artifacts',
  isResizingInspector: false,
  floatingOverlayOpen: false,
  settingsOpen: false,
  settingsSection: 'general',
  paletteOpen: false,
  toasts: [],

  themePref: readThemePreference(),
  resolvedTheme: resolveTheme(readThemePreference()),
  skinPrefs: readSkinPrefs(),
  resolvedSkin: readSkinPrefs()[resolveTheme(readThemePreference())],
  pinnedConversationIds: readLocalJson<string[]>(PINNED_STORAGE_KEY, []),
  collapsedWorkspaceGroups: readLocalJson<Record<string, boolean>>(
    COLLAPSED_GROUPS_STORAGE_KEY,
    {}
  ),

  pushToast: (kind, text) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    set((state) => ({
      toasts: [...state.toasts.slice(-4), { id, kind, text }]
    }))
    setTimeout(() => {
      set((state) => ({
        toasts: state.toasts.filter((t) => t.id !== id)
      }))
    }, 4200)
  },

  dismissToast: (id) => {
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id)
    }))
  },

  bootstrap: async () => {
    const api = getAgentApi()
    applyAppearance(get().resolvedTheme, get().resolvedSkin)
    const unsubscribe = api.onStreamEvent((event) => {
      get().handleStreamEvent(event)
    })

    try {
      const [conversations, accountBundle, customizations] = await Promise.all([
        api.listConversations().catch(() => []),
        api.listAccounts().catch(() => ({
          accounts: [],
          policy: DEFAULT_POLICY,
          slots: []
        })),
        api.getCustomizations().catch(() => ({
          mcpServers: [],
          skills: [],
          rules: []
        }))
      ])

      const defaultAccountId = accountBundle.accounts[0]?.id

      set({
        initialized: true,
        conversations,
        accounts: accountBundle.accounts,
        antiBanPolicy: accountBundle.policy,
        liveSlots: accountBundle.slots,
        liveTargetAccountId: defaultAccountId,
      })
      get().applyCustomizations(customizations)
      // Runs and waiting questions survive a reload of the window
      await get().refreshActivity()

      if (conversations.length > 0 && !get().activeConversationId && !get().loadingDetail) {
        const lastId = readLocalJson<string>(lastConversationKey, '')
        await get().selectConversation(conversations.find(c => c.id === lastId)?.id ?? conversations[0]!.id)
      }

      // Recheck the active profile without touching the model menu, navigating an existing
      // sign-in screen or trusting last session's status. The pool publishes accounts:updated.
      const accountId = get().activeConversation?.activeAccountId ?? defaultAccountId
      const profile = accountBundle.accounts.find(a => a.id === accountId)
      if (profile?.status === 'unauthenticated' || profile?.status === 'ready') {
        void get().checkAccountLogin(profile.id, true)
      }
    } catch (err) {
      set({ initialized: true })
      get().pushToast('error', `初始化工作台失败: ${err instanceof Error ? err.message : String(err)}`)
    }

    return () => {
      unsubscribe()
      void api.toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  },

  setSidebarCollapsed: (collapsed) => {
    writeLocalJson(SIDEBAR_STORAGE_KEY, collapsed)
    set({ sidebarCollapsed: collapsed })
  },

  setInspectorOpen: (open) => {
    if (!open) receiptFor = undefined
    const curTab = get().inspectorTab
    set((prev) => ({
      inspectorOpen: open,
      unreadArtifactNotice: open && curTab === 'artifacts' ? null : prev.unreadArtifactNotice
    }))
    if (!open) {
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  },

  setInspectorWidth: (width) => {
    const maxAllowed =
      typeof window !== 'undefined' ? Math.max(420, Math.min(920, window.innerWidth - 420)) : 860
    const clamped = Math.max(340, Math.min(maxAllowed, Math.round(width)))
    writeLocalJson(INSPECTOR_WIDTH_STORAGE_KEY, clamped)
    set({ inspectorWidth: clamped })
  },

  toggleInspectorTab: (tab) => {
    const { inspectorOpen, inspectorTab } = get()
    if (inspectorOpen && inspectorTab === tab) {
      get().setInspectorOpen(false)
    } else {
      get().setInspectorTab(tab)
    }
  },

  setInspectorTab: (tab) => {
    const prev = get().inspectorTab
    set((state) => ({
      inspectorTab: tab,
      inspectorOpen: true,
      unreadArtifactNotice: tab === 'artifacts' ? null : state.unreadArtifactNotice
    }))
    if (prev === 'live' && tab !== 'live') {
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  },

  setIsResizingInspector: (resizing) => {
    if (get().isResizingInspector === resizing) return
    set({ isResizingInspector: resizing })
    if (resizing && get().inspectorOpen && get().inspectorTab === 'live') {
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  },

  acquireOverlay: () => {
    const token = `ov-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    overlayTokens.add(token)
    if (!get().floatingOverlayOpen) {
      set({ floatingOverlayOpen: true })
      if (get().inspectorOpen && get().inspectorTab === 'live') {
        void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
      }
    }
    return () => {
      if (!overlayTokens.delete(token)) return
      if (overlayTokens.size === 0 && get().floatingOverlayOpen) {
        set({ floatingOverlayOpen: false })
      }
    }
  },

  setFloatingOverlayOpen: (open) => {
    if (!open) {
      overlayTokens.clear()
      if (get().floatingOverlayOpen) set({ floatingOverlayOpen: false })
      return
    }
    if (get().floatingOverlayOpen) return
    set({ floatingOverlayOpen: true })
    if (get().inspectorOpen && get().inspectorTab === 'live') {
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  },

  setSelectedArtifactId: (artifactId) => set({ selectedArtifactId: artifactId }),

  openArtifactInInspector: (artifactId) => {
    const prevTab = get().inspectorTab
    set({
      inspectorOpen: true,
      inspectorTab: 'artifacts',
      selectedArtifactId: artifactId,
      unreadArtifactNotice: null
    })
    if (prevTab === 'live') {
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  },

  dismissArtifactNotice: () => set({ unreadArtifactNotice: null }),

  openSettings: (section) => {
    void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    set((prev) => ({
      settingsOpen: true,
      paletteOpen: false,
      settingsSection: section ?? prev.settingsSection
    }))
    if (section === 'accounts' || section === 'policy') {
      void get().refreshAccounts().catch(() => {})
    }
    if (section === 'mcp' || section === 'skills' || section === 'rules') {
      void get().refreshCustomizations().catch(() => {})
    }
  },

  closeSettings: () => set({ settingsOpen: false }),

  setSettingsSection: (section) => {
    set({ settingsSection: section })
    if (section === 'accounts' || section === 'policy') {
      void get().refreshAccounts().catch(() => {})
    }
  },

  setAccountModalOpen: (open) => {
    if (open) {
      get().openSettings('accounts')
    } else {
      set({ settingsOpen: false })
    }
  },

  openEcosystemModal: (tab = 'mcp') => {
    get().openSettings(tab)
  },

  closeEcosystemModal: () => set({ settingsOpen: false }),

  setPaletteOpen: (open) => {
    if (open) {
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
    set({ paletteOpen: open })
  },

  setThemePref: (pref) => {
    writeThemePreference(pref)
    const resolved = resolveTheme(pref)
    const skin = get().skinPrefs[resolved]
    applyAppearance(resolved, skin)
    set({ themePref: pref, resolvedTheme: resolved, resolvedSkin: skin })
  },

  syncSystemTheme: () => {
    if (get().themePref !== 'system') return
    const resolved = resolveTheme('system')
    if (resolved === get().resolvedTheme) return
    const skin = get().skinPrefs[resolved]
    applyAppearance(resolved, skin)
    set({ resolvedTheme: resolved, resolvedSkin: skin })
  },

  pickSkin: (mode, skin, opts) => {
    const s = get()
    const next = planSkinPick(
      { themePref: s.themePref, resolvedTheme: s.resolvedTheme, skinPrefs: s.skinPrefs },
      mode,
      skin,
      Boolean(opts?.applyNow)
    )
    writeSkinPrefs(next.skinPrefs)
    if (next.themePref !== s.themePref) writeThemePreference(next.themePref)
    applyAppearance(next.resolvedTheme, next.resolvedSkin)
    set({
      themePref: next.themePref,
      resolvedTheme: next.resolvedTheme,
      skinPrefs: next.skinPrefs,
      resolvedSkin: next.resolvedSkin
    })
    const name = getSkinMeta(mode, skin).fullName
    if (next.notice === 'deferred') {
      get().pushToast('info', `已选「${name}」：Windows 切到${modeLabel(mode)}模式时自动换上`)
    } else if (next.notice === 'unfollowed') {
      get().pushToast('info', `已换成「${name}」，主题改为固定${modeLabel(mode)}，不再跟随系统`)
    }
  },

  togglePinConversation: (conversationId) => {
    set((prev) => {
      const exists = prev.pinnedConversationIds.includes(conversationId)
      const next = exists
        ? prev.pinnedConversationIds.filter((id) => id !== conversationId)
        : [conversationId, ...prev.pinnedConversationIds]
      writeLocalJson(PINNED_STORAGE_KEY, next)
      return { pinnedConversationIds: next }
    })
  },

  toggleWorkspaceGroup: (groupKey) => {
    set((prev) => {
      const next = { ...prev.collapsedWorkspaceGroups, [groupKey]: !prev.collapsedWorkspaceGroups[groupKey] }
      writeLocalJson(COLLAPSED_GROUPS_STORAGE_KEY, next)
      return { collapsedWorkspaceGroups: next }
    })
  },

  selectWorkspace: async () => {
    if (get().currentMode === 'chat') {
      get().pushToast('info', '普通聊天不会读取工作区。需要操作文件请新建 Agent 任务。')
      return
    }
    const api = getAgentApi()
    const ownerId = get().activeConversationId
    const picked = await api.selectWorkspaceFolder()
    if (!picked || get().activeConversationId !== ownerId || get().loadingDetail) return

    const activeId = get().activeConversationId
    try {
      if (activeId) {
        const updatedConv = await api.updateConversationWorkspace(activeId, picked)
        set((prev) => ({
          workspacePath: prev.activeConversationId === updatedConv.id ? projectFolderOf(updatedConv) || picked : prev.workspacePath,
          conversations: upsertById(prev.conversations, updatedConv, (c) => c.id, true),
          activeConversation:
            prev.activeConversationId === updatedConv.id ? updatedConv : prev.activeConversation
        }))
      } else {
        const folderName = extractFolderLabel(picked)
        await get().createNewConversation({
          title: `工作区 · ${folderName}`,
          workspacePath: picked
        })
      }
    } catch (err) {
      get().pushToast(
        'error',
        `同步会话工作区失败: ${err instanceof Error ? err.message : String(err)}`
      )
    }

    if (get().workspacePath !== picked) return
    const customs = await api.getCustomizations(picked).catch(() => null)
    if (customs && get().workspacePath === picked) get().applyCustomizations(customs)

    get().pushToast(
      'success',
      activeId ? `已切换工作区并同步至当前会话: ${picked}` : `已绑定工作区并创建会话: ${picked}`
    )
  },

  setMode: (mode) => {
    const before = get().currentMode
    if (before === 'chat' || mode === 'chat') {
      if (mode !== before) void get().createNewConversation({ mode })
      return
    }
    const convId = get().activeConversationId
    set((prev) => ({
      currentMode: mode,
      activeConversation: prev.activeConversation ? { ...prev.activeConversation, mode } : null
    }))
    // An open conversation switches too: the agent follows the new mode from its next step
    if (!convId || before === mode) return
    void getAgentApi()
      .setConversationMode(convId, mode)
      .then((conv) => {
        set((prev) => ({
          conversations: upsertById(prev.conversations, conv, (c) => c.id),
          ...(prev.activeConversationId === conv.id
            ? { activeConversation: conv, currentMode: conv.mode }
            : {})
        }))
      })
      .catch((err) => {
        if (get().activeConversationId === convId) {
          set((prev) => ({
            currentMode: before,
            activeConversation: prev.activeConversation ? { ...prev.activeConversation, mode: before } : null
          }))
        }
        get().pushToast('error', `切换模式失败: ${err instanceof Error ? err.message : String(err)}`)
      })
  },

  cycleMode: () => {
    const cur = get().currentMode
    if (cur === 'chat') return
    const idx = MODE_CYCLE.indexOf(cur)
    const next = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length] ?? 'normal'
    get().setMode(next)
  },

  setModel: (model) =>
    set((prev) => ({
      currentModel: model,
      draftModelsByConv: prev.activeConversationId
        ? { ...prev.draftModelsByConv, [prev.activeConversationId]: model }
        : prev.draftModelsByConv,
      activeConversation: prev.activeConversation
        ? { ...prev.activeConversation, model }
        : null
    })),

  verifySelectedWebModel: async () => {
    const { activeConversationId, currentModel, currentMode, loadingDetail } = get()
    if (loadingDetail) return
    let owner: string | undefined
    try {
      const id = activeConversationId ?? (await get().createNewConversation({ mode: currentMode })).id
      const state = get()
      if (state.activeConversationId !== id || state.currentModel !== currentModel || state.loadingDetail ||
          state.runningByConv[id] || state.checkingModelIds.includes(id) || state.preparingBranchIds.includes(id)) return
      owner = id
      set(prev => ({ checkingModelIds: [...prev.checkingModelIds, id] }))
      const check = await getAgentApi().verifyWebModel(id, currentModel)
      if (get().activeConversationId !== id || get().currentModel !== currentModel) return
      const level = check.effort ? ' · ' + { high: '高', medium: '中', low: '低' }[check.effort] : ''
      get().pushToast('success', '网页已确认 ' + check.model + level + '，没有发送消息。')
    } catch (err) {
      if (owner && (get().activeConversationId !== owner || get().currentModel !== currentModel)) return
      const msg = err instanceof Error ? err.message : String(err)
      get().pushToast('error', msg.replace(/^.*?(?:Error: |MODEL_UNAVAILABLE: )/, ''))
    } finally {
      if (owner) set(prev => ({ checkingModelIds: prev.checkingModelIds.filter(id => id !== owner) }))
    }
  },

  createNewConversation: async (opts) => {
    receiptFor = undefined
    const api = getAgentApi()
    const state = get()
    const seq = ++navigationSequence
    const mode = opts?.mode ?? (state.currentMode === 'chat' ? 'normal' : state.currentMode)
    const effectiveWorkspace = mode === 'chat' ? undefined : opts?.workspacePath || state.workspacePath || undefined
    const scratch = !effectiveWorkspace || opts?.scratch
    set({ loadingDetail: true })
    const created = await api.createConversation({
      workspacePath: effectiveWorkspace,
      title: opts?.title,
      model: opts?.model ?? state.currentModel,
      mode,
      ...(opts?.isolated && !scratch ? { isolated: true } : {}),
      ...(scratch ? { scratch: true } : {})
    }).catch((err) => {
      if (seq === navigationSequence) set({ loadingDetail: false })
      throw err
    })
    if (seq !== navigationSequence) return created
    writeLocalJson(lastConversationKey, created.id)
    set((prev) => ({
      ...(!prev.activeConversationId && prev.currentMode === mode ? {} : switchComposer(prev, created.id)),
      loadingDetail: false,
      conversations: upsertById(prev.conversations, created, (c) => c.id, true),
      activeConversationId: created.id,
      activeConversation: created,
      currentMode: created.mode,
      currentModel: created.model,
      workspacePath: shownFolderOf(created, prev.workspacePath),
      messages: [],
      hasEarlierMessages: false,
      previousUserMessage: undefined,
      artifacts: [],
      selectedArtifactId: null,
      unreadArtifactNotice: null,
      snapshots: [],
      tasks: [],
      schedules: [],
      subagents: [],
      swarm: null,
      pendingQuestion: null
    }))
    return created
  },

  addConversationFolder: async () => {
    const api = getAgentApi()
    const picked = await api.selectWorkspaceFolder()
    if (!picked) return
    try {
      const conv = get().activeConversation ?? (await get().createNewConversation({}))
      const updated = await api.setConversationFolders(conv.id, [...(conv.extraFolders ?? []), picked])
      set((prev) => ({
        conversations: upsertById(prev.conversations, updated, (c) => c.id, true),
        activeConversation: prev.activeConversationId === updated.id ? updated : prev.activeConversation
      }))
      if ((updated.extraFolders?.length ?? 0) > (conv.extraFolders?.length ?? 0)) {
        get().pushToast('success', `这个对话也能用「${picked}」了`)
      } else {
        get().pushToast('info', '这个文件夹已经在对话里了（或就在主文件夹里面）')
      }
    } catch (err) {
      get().pushToast('error', `添加文件夹失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  removeConversationFolder: async (folder) => {
    const conv = get().activeConversation
    if (!conv) return
    try {
      const updated = await getAgentApi().setConversationFolders(
        conv.id,
        (conv.extraFolders ?? []).filter((f) => f !== folder)
      )
      set((prev) => ({
        conversations: upsertById(prev.conversations, updated, (c) => c.id, true),
        activeConversation: prev.activeConversationId === updated.id ? updated : prev.activeConversation
      }))
    } catch (err) {
      get().pushToast('error', `移除文件夹失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  setIsolateNewConversation: (on) => {
    writeLocalJson(ISOLATE_NEW_KEY, on)
    set({ isolateNewConversation: on })
  },

  previewBranchMerge: async () => {
    const id = get().activeConversationId
    if (!id) return null
    try {
      return await getAgentApi().previewConversationMerge(id)
    } catch (err) {
      get().pushToast('error', `查看分支改动失败: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  },

  mergeBranch: async () => {
    const id = get().activeConversationId
    if (!id) return null
    try {
      const { result, conversation } = await getAgentApi().mergeConversationBranch(id)
      set((prev) => ({
        conversations: upsertById(prev.conversations, conversation, (c) => c.id, true),
        activeConversation: prev.activeConversationId === conversation.id ? conversation : prev.activeConversation
      }))
      if (result.changedFiles.length === 0) get().pushToast('info', '分支里没有要合并的改动')
      else if (result.ok) get().pushToast('success', `已把 ${result.changedFiles.length} 个文件合并回主文件夹`)
      else get().pushToast('error', `有 ${result.conflicts.length} 个文件两边都改了，没有合并：${result.conflicts.slice(0, 3).join('、')}`)
      return result
    } catch (err) {
      get().pushToast('error', `合并失败: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  },

  discardBranch: async () => {
    const id = get().activeConversationId
    if (!id) return false
    try {
      const conversation = await getAgentApi().discardConversationBranch(id)
      set((prev) => ({
        conversations: upsertById(prev.conversations, conversation, (c) => c.id, true),
        activeConversation: prev.activeConversationId === conversation.id ? conversation : prev.activeConversation,
        workspacePath: projectFolderOf(conversation) || prev.workspacePath
      }))
      get().pushToast('success', '已丢弃独立分支，这个对话接下来直接在主文件夹里做')
      return true
    } catch (err) {
      get().pushToast('error', `丢弃分支失败: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  },

  selectConversation: async (conversationId) => {
    receiptFor = undefined
    const api = getAgentApi()
    const seq = ++navigationSequence
    set({ loadingDetail: true, unreadArtifactNotice: null })
    try {
      const detail = await api.getConversationDetail(conversationId)
      if (seq !== navigationSequence) return
      if (conversationId !== detail.conversation.id) throw new Error('会话标识不匹配，已保留当前对话。')
      get().markRunSeen(conversationId)
      writeLocalJson(lastConversationKey, conversationId)
      const pendingPlan = detail.artifacts.find((a) => a.requestFeedback && !a.approved)
      const latestArtifact = pendingPlan ?? detail.artifacts[detail.artifacts.length - 1] ?? null

      set((prev) => ({
        ...switchComposer(prev, conversationId),
        loadingDetail: false,
        activeConversationId: detail.conversation.id,
        activeConversation: detail.conversation,
        conversations: upsertById(prev.conversations, detail.conversation, (c) => c.id),
        workspacePath: shownFolderOf(detail.conversation, prev.workspacePath),
        currentMode: detail.conversation.mode,
        currentModel: prev.draftModelsByConv[conversationId] ?? detail.conversation.model,
        messages: detail.messages,
        hasEarlierMessages: !!detail.hasEarlierMessages,
        previousUserMessage: detail.previousUserMessage,
        budgetByConv: { ...prev.budgetByConv, [conversationId]: detail.budget },
        artifacts: detail.artifacts,
        selectedArtifactId: latestArtifact?.id ?? null,
        unreadArtifactNotice: null,
        snapshots: detail.snapshots,
        tasks: detail.tasks,
        schedules: detail.schedules,
        subagents: detail.subagents,
        swarm: detail.swarm ?? null,
        pendingQuestion: detail.pendingQuestion ?? null,
        pendingApprovalsByConv: {
          ...prev.pendingApprovalsByConv,
          [detail.conversation.id]: detail.pendingApprovals ?? []
        }
      }))

      if (detail.conversation.workspacePath && detail.conversation.mode !== 'chat') {
        void api
          .getCustomizations(detail.conversation.workspacePath)
          .then((customs) => { if (seq === navigationSequence) get().applyCustomizations(customs) })
          .catch(() => {})
      }
    } catch (err) {
      if (seq !== navigationSequence) return
      set({ loadingDetail: false })
      get().pushToast('error', `加载会话详情失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  removeConversation: async (conversationId) => {
    const api = getAgentApi()
    await api.deleteConversation(conversationId)
    const remaining = get().conversations.filter((c) => c.id !== conversationId)
    const wasActive = get().activeConversationId === conversationId
    if (get().pinnedConversationIds.includes(conversationId)) {
      get().togglePinConversation(conversationId)
    }

    set((prev) => {
      const { [conversationId]: _dropped, ...otherApprovals } = prev.pendingApprovalsByConv
      const { [conversationId]: _question, ...otherQuestions } = prev.questionsByConv
      const { [conversationId]: _draft, ...draftsByConv } = prev.draftsByConv
      const { [conversationId]: _model, ...draftModelsByConv } = prev.draftModelsByConv
      return {
        draftsByConv,
        draftModelsByConv,
        pendingApprovalsByConv: otherApprovals,
        questionsByConv: otherQuestions,
        recentRuns: prev.recentRuns.filter((r) => r.conversationId !== conversationId),
        allTasks: prev.allTasks.filter((t) => t.conversationId !== conversationId),
        allSchedules: prev.allSchedules.filter((j) => j.conversationId !== conversationId)
      }
    })
    set({
      conversations: remaining,
      ...(wasActive
        ? {
            activeConversationId: null,
            activeConversation: null,
            ...emptyComposer(),
            currentMode: 'normal' as const,
            messages: [],
            hasEarlierMessages: false,
            previousUserMessage: undefined,
            artifacts: [],
            selectedArtifactId: null,
            unreadArtifactNotice: null,
            snapshots: [],
            tasks: [],
            schedules: [],
            subagents: [],
            swarm: null,
            pendingQuestion: null
          }
        : {})
    })

    if (wasActive && remaining.length > 0) {
      await get().selectConversation(remaining[0]!.id)
    }
  },

  setComposerDraft: (draft) =>
    set((prev) => ({
      composerDraft: draft,
      // A mention whose @name was deleted from the text no longer goes with the message
      composerMentions:
        prev.composerMentions.length > 0 ? prev.composerMentions.filter((m) => draft.includes(`@${m.label}`)) : prev.composerMentions
    })),

  addComposerMention: (mention) =>
    set((prev) => {
      const key = (m: MessageMention) => (m.kind === 'conversation' ? `c:${m.conversationId}` : `${m.kind}:${m.path}`)
      if (prev.composerMentions.some((m) => key(m) === key(mention))) return prev
      return { composerMentions: [...prev.composerMentions, mention] }
    }),

  quoteIntoComposer: (text) => {
    const lines = text.replace(/\r\n?/g, '\n').trim().split('\n')
    if (!lines.join('').trim()) return
    const quoted = lines.map((line) => (line.trim() ? `> ${line}` : '>')).join('\n')
    set((prev) => {
      const before = prev.composerDraft.trimEnd()
      return {
        composerDraft: `${before}${before ? '\n\n' : ''}${quoted}\n\n`,
        composerFocusTick: prev.composerFocusTick + 1
      }
    })
  },

  searchMessages: async (query) => {
    try {
      return await getAgentApi().searchMessages(query)
    } catch {
      return []
    }
  },

  jumpToMessage: async (conversationId, messageId) => {
    if (get().activeConversationId !== conversationId) await get().selectConversation(conversationId)
    if (get().activeConversationId === conversationId && !get().loadingDetail) set({ jumpToMessageId: messageId })
  },

  clearJumpToMessage: () => set({ jumpToMessageId: null }),

  addAttachments: (items, previews) => {
    if (!items || items.length === 0) return
    set((state) => {
      const existingPaths = new Set(state.pendingAttachments.map((a) => a.filePath))
      const fresh = items.filter((item) => item.filePath && !existingPaths.has(item.filePath))
      const nextPreviews = previews
        ? { ...state.attachmentPreviewByPath, ...previews }
        : state.attachmentPreviewByPath
      if (fresh.length === 0 && !previews) return state
      return {
        pendingAttachments: [...state.pendingAttachments, ...fresh],
        attachmentPreviewByPath: nextPreviews
      }
    })
  },

  pasteClipboardImages: async (items) => {
    if (!items || items.length === 0) return []
    const ownerId = get().activeConversationId
    const api = getAgentApi()
    const savedList: AttachmentPayload[] = []
    const previewMap: Record<string, string> = {}

    for (const item of items) {
      try {
        const saved = await api.saveClipboardImage(item.dataUrl, item.suggestedName)
        savedList.push(saved)
        previewMap[saved.filePath] = item.dataUrl
      } catch (err) {
        get().pushToast(
          'error',
          `保存剪贴板图片失败: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    if (savedList.length > 0 && get().activeConversationId === ownerId) {
      get().addAttachments(savedList, previewMap)
    }
    return savedList
  },

  pickAttachments: async () => {
    const ownerId = get().activeConversationId
    const picked = await getAgentApi().pickAttachmentFiles()
    if (!picked || picked.length === 0 || ownerId !== get().activeConversationId) return
    get().addAttachments(picked)
  },

  removeAttachment: (filePath) => {
    set((state) => ({
      pendingAttachments: state.pendingAttachments.filter((a) => a.filePath !== filePath)
    }))
  },

  clearAttachments: () => set({ pendingAttachments: [] }),

  clearRunError: (conversationId) => {
    const targetId = conversationId ?? get().activeConversationId
    if (!targetId) return
    set((prev) => ({
      runErrorByConv: {
        ...prev.runErrorByConv,
        [targetId]: undefined
      }
    }))
  },

  sendMessage: async (overrideText) => {
    const state = get()
    if (state.loadingDetail) return
    if (state.activeConversationId && (state.preparingBranchIds.includes(state.activeConversationId) ||
        state.checkingModelIds.includes(state.activeConversationId))) return
    const chat = state.currentMode === 'chat'
    if (chat && state.activeConversationId && state.runningByConv[state.activeConversationId]) return
    const rawText = (overrideText ?? state.composerDraft).trim()
    const attachments = state.pendingAttachments

    if (!rawText && attachments.length === 0) return

    // Direct UI slash shortcuts when typed alone
    const commandText = chat ? '' : rawText
    if (commandText === '/mcp' && attachments.length === 0) {
      set({ composerDraft: '' })
      get().openEcosystemModal('mcp')
      return
    }
    if (commandText === '/skills' && attachments.length === 0) {
      set({ composerDraft: '' })
      get().openEcosystemModal('skills')
      return
    }
    if (commandText === '/compact' && attachments.length === 0) {
      set({ composerDraft: '' })
      await get().compactCurrentConversation()
      return
    }

    if (needsWebLogin(state)) return

    // Detect mode prefix if user explicitly typed /swarm, /goal, or /plan
    let inferredMode: SlashCommandMode = state.currentMode
    if (commandText.startsWith('/swarm ') || commandText === '/swarm') {
      inferredMode = 'swarm'
      set({ currentMode: 'swarm' })
    } else if (commandText.startsWith('/goal ') || commandText === '/goal') {
      inferredMode = 'goal'
      set({ currentMode: 'goal' })
    } else if (commandText.startsWith('/plan ') || commandText === '/plan') {
      inferredMode = 'plan'
      set({ currentMode: 'plan' })
    }

    const effectiveText =
      rawText || (attachments.length > 0 ? '请结合所附文件/图片内容进行分析与处理。' : '')

    let targetConvId = state.activeConversationId
    if (!targetConvId) {
      const fallbackTitle =
        rawText.slice(0, 42) ||
        (attachments[0] ? `附件 · ${attachments[0].displayName}` : '多模态对话')
      let created: ConversationSummary
      try {
        created = await get().createNewConversation({
          title: fallbackTitle,
          mode: inferredMode,
          model: state.currentModel,
          workspacePath: state.workspacePath || undefined,
          isolated: state.isolateNewConversation
        })
        if (!chat && state.isolateNewConversation && state.workspacePath) {
          requireBranchCopy(created, created.id, state.workspacePath)
        }
      } catch (err) {
        get().pushToast('error', `新建会话失败: ${err instanceof Error ? err.message : String(err)}`)
        return
      }
      targetConvId = created.id
    } else if (
      !chat && state.isolateNewConversation && !state.activeConversation?.scratch &&
      state.messages.length === 0 &&
      state.activeConversation?.id === targetConvId &&
      !state.activeConversation.isolation
    ) {
      // A conversation made empty (Ctrl+N) starts in its own branch with its first message
      const id = targetConvId
      const seq = navigationSequence
      set(prev => ({ preparingBranchIds: [...prev.preparingBranchIds, id] }))
      try {
        const moved = await getAgentApi().startConversationBranch(id)
        requireBranchCopy(moved, id, state.activeConversation.workspacePath)
        set((prev) => ({
          activeConversation: prev.activeConversationId === moved.id ? moved : prev.activeConversation,
          conversations: upsertById(prev.conversations, moved, (c) => c.id, true)
        }))
        if (seq !== navigationSequence) return
      } catch (err) {
        get().pushToast('error', `开独立分支失败: ${err instanceof Error ? err.message : String(err)}`)
        return
      } finally {
        set(prev => ({ preparingBranchIds: prev.preparingBranchIds.filter(other => other !== id) }))
      }
    }

    const ready = get()
    if (ready.activeConversationId !== targetConvId || ready.loadingDetail) return
    if (ready.checkingModelIds.includes(targetConvId)) return
    // First-send setup may wait for a new conversation or an isolated branch. The user can
    // still edit text, remove attachments or change models while the operation is pending.
    if (ready.composerDraft !== state.composerDraft || ready.pendingAttachments !== attachments ||
      ready.currentModel !== state.currentModel || ready.currentMode !== inferredMode) {
      ready.pushToast('info', '准备期间输入或模型有变动，未发送。请确认后再发送。')
      return
    }
    const prevMessageCount = get().messages.length

    // Mentions picked from the @ menu whose @name is still in the text
    const mentions = chat ? [] : state.composerMentions.filter((m) => rawText.includes(`@${m.label}`))
    set({
      composerDraft: '',
      composerMentions: [],
      pendingAttachments: [],
      runningByConv: { ...get().runningByConv, [targetConvId]: true },
      runErrorByConv: { ...get().runErrorByConv, [targetConvId]: undefined },
      runStartedAtByConv: { ...get().runStartedAtByConv, [targetConvId]: Date.now() }
    })

    try {
      receiptFor = get().inspectorOpen ? undefined : targetConvId
      await getAgentApi().sendUserMessage({
        conversationId: targetConvId,
        text: effectiveText,
        attachments: attachments.length > 0 ? attachments : undefined,
        model: state.currentModel,
        ...(mentions.length > 0 ? { mentions } : {})
      })
    } catch (err) {
      if (receiptFor === targetConvId) receiptFor = undefined
      const active = get().activeConversationId === targetConvId
      const noNewMessagePersisted = active && get().messages.length === prevMessageCount
      const editor = get()
      const restore = noNewMessagePersisted && !editor.composerDraft &&
        !editor.pendingAttachments.length && !editor.composerMentions.length
      const failed = { composerDraft: rawText, composerMentions: mentions, pendingAttachments: attachments }
      set((prev) => ({
        ...(!active && !prev.draftsByConv[targetConvId!] && prev.conversations.some(c => c.id === targetConvId) ? {
          draftsByConv: {
            ...prev.draftsByConv,
            [targetConvId!]: failed
          }
        } : {}),
        // Never merge a failed message's files with text the user has since entered.
        ...(restore ? failed : {}),
        runningByConv: { ...prev.runningByConv, [targetConvId!]: false },
        runErrorByConv: {
          ...prev.runErrorByConv,
          // An IPC failure does not tell us whether persistence or delivery happened. The
          // last stored user message could be an unrelated, previously completed task.
          [targetConvId!]: '[DELIVERY_UNCONFIRMED] ' + (err instanceof Error ? err.message : String(err))
        }
      }))
      get().pushToast('error', `发送消息失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  retryLastMessage: async () => {
    const state = get()
    if (state.loadingDetail) return
    const convId = state.activeConversationId
    if (!convId) return
    if (state.runErrorByConv[convId]?.startsWith('[DELIVERY_UNCONFIRMED]')) return
    if (state.preparingBranchIds.includes(convId) || state.checkingModelIds.includes(convId)) return
    if (state.runningByConv[convId]) return
    if (needsWebLogin(state)) return

    const lastUserMsg = [...state.messages].reverse().find((m) => m.role === 'user') ?? state.previousUserMessage
    if (!lastUserMsg) {
      if (state.composerDraft.trim() || state.pendingAttachments.length > 0) {
        await get().sendMessage()
      }
      return
    }

    set((prev) => ({
      runningByConv: { ...prev.runningByConv, [convId]: true },
      runErrorByConv: { ...prev.runErrorByConv, [convId]: undefined },
      runStartedAtByConv: { ...prev.runStartedAtByConv, [convId]: Date.now() }
    }))

    try {
      receiptFor = get().inspectorOpen ? undefined : convId
      await getAgentApi().sendUserMessage({
        conversationId: convId,
        text: lastUserMsg.content || '请继续完成上述任务。',
        attachments:
          lastUserMsg.attachments && lastUserMsg.attachments.length > 0
            ? lastUserMsg.attachments
            : undefined,
        model: get().currentModel
      })
      get().pushToast('info', '已重新发送上一条指令')
    } catch (err) {
      if (receiptFor === convId) receiptFor = undefined
      set((prev) => ({
        runningByConv: { ...prev.runningByConv, [convId]: false },
        runErrorByConv: {
          ...prev.runErrorByConv,
          [convId]: '[DELIVERY_UNCONFIRMED] ' + (err instanceof Error ? err.message : String(err))
        }
      }))
      get().pushToast('error', `重试失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  abortCurrentConversation: async () => {
    const convId = get().activeConversationId
    if (!convId) return
    await get().stopConversation(convId)
    get().pushToast('warning', '已发送中止信号，停止当前执行流')
  },

  stopConversation: async (conversationId) => {
    await getAgentApi().abortConversation(conversationId)
    set((prev) => ({
      runningByConv: { ...prev.runningByConv, [conversationId]: false },
      runStartedAtByConv: { ...prev.runStartedAtByConv, [conversationId]: undefined }
    }))
  },

  compactCurrentConversation: async () => {
    if (get().currentMode === 'chat') {
      get().pushToast('info', '普通聊天不压缩上下文，需要新的网页会话请点「新建聊天」。')
      return
    }
    const convId = get().activeConversationId
    if (!convId) {
      get().pushToast('info', '请先选择或创建一个活跃会话后再执行 /compact')
      return
    }
    try {
      await getAgentApi().compactConversation(convId)
      get().pushToast('success', '已提交上下文压缩 (/compact)')
    } catch (err) {
      get().pushToast('error', `压缩失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  submitQuestionAnswer: async (requestId, answers) => {
    try {
      await getAgentApi().answerQuestion(requestId, answers)
      set((state) => ({
        pendingQuestion:
          state.pendingQuestion?.requestId === requestId ? null : state.pendingQuestion
      }))
      get().pushToast('success', '已提交问题答复，Agent 继续执行')
    } catch (err) {
      get().pushToast('error', `提交答复失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  respondToApproval: async (request, decision) => {
    // Hide the card right away; the main process confirms with approval:resolved
    set((state) => ({
      pendingApprovalsByConv: {
        ...state.pendingApprovalsByConv,
        [request.conversationId]: (state.pendingApprovalsByConv[request.conversationId] ?? []).filter(
          (r) => r.requestId !== request.requestId
        )
      }
    }))
    try {
      await getAgentApi().respondToApproval(request.requestId, decision)
    } catch (err) {
      get().pushToast('error', `提交审批失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  loadExecutionPolicy: async () => {
    try {
      const policy = await getAgentApi().getExecutionPolicy()
      set({ executionPolicy: policy })
    } catch (err) {
      get().pushToast('error', `读取执行权限设置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  patchExecutionPolicy: async (patch) => {
    try {
      const policy = await getAgentApi().updateExecutionPolicy(patch)
      set({ executionPolicy: policy })
    } catch (err) {
      get().pushToast('error', `保存执行权限设置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  loadAutoCheckSettings: async () => {
    try {
      set({ autoCheckSettings: await getAgentApi().getAutoCheckSettings() })
    } catch (err) {
      get().pushToast('error', `读取自动检查设置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  patchAutoCheckSettings: async (patch) => {
    try {
      set({ autoCheckSettings: await getAgentApi().updateAutoCheckSettings(patch) })
    } catch (err) {
      get().pushToast('error', `保存自动检查设置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  loadMemories: async () => {
    try {
      const api = getAgentApi()
      const [memories, memorySettings] = await Promise.all([api.listMemories(), api.getMemorySettings()])
      set({ memories, memorySettings })
    } catch (err) {
      get().pushToast('error', `读取记忆失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  addMemory: async (scope, content, workspacePath) => {
    try {
      await getAgentApi().addMemory({ scope, content, workspacePath: workspacePath ?? (get().workspacePath || undefined) })
      await get().loadMemories()
      return true
    } catch (err) {
      get().pushToast('error', `没能记下: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  },

  updateMemory: async (id, content) => {
    try {
      await getAgentApi().updateMemory(id, content)
      await get().loadMemories()
      return true
    } catch (err) {
      get().pushToast('error', `保存失败: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  },

  deleteMemory: async (id) => {
    try {
      await getAgentApi().deleteMemory(id)
      await get().loadMemories()
    } catch (err) {
      get().pushToast('error', `删除失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  patchMemorySettings: async (patch) => {
    try {
      set({ memorySettings: await getAgentApi().updateMemorySettings(patch) })
    } catch (err) {
      get().pushToast('error', `保存记忆设置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  openOverview: () => {
    void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    set({ overviewOpen: true, paletteOpen: false })
    void get().refreshActivity()
  },

  closeOverview: () => set({ overviewOpen: false }),

  refreshActivity: async () => {
    try {
      get().applyActivity(await getAgentApi().getActivityOverview())
    } catch {
      // The overview keeps what the live events told it
    }
  },

  applyActivity: (activity) => {
    set((prev) => {
      const runningByConv: Record<string, boolean> = {}
      const runStartedAtByConv: Record<string, number | undefined> = {}
      for (const run of activity.running) {
        runningByConv[run.conversationId] = true
        runStartedAtByConv[run.conversationId] = run.startedAt
      }
      const pendingApprovalsByConv: Record<string, PendingApprovalRequest[]> = {}
      for (const req of activity.approvals) {
        ;(pendingApprovalsByConv[req.conversationId] ??= []).push(req)
      }
      const questionsByConv: Record<string, PendingQuestionRequest> = {}
      for (const q of activity.questions) questionsByConv[q.conversationId] = q
      const activeId = prev.activeConversationId
      return {
        runningByConv,
        runStartedAtByConv,
        pendingApprovalsByConv,
        questionsByConv,
        pendingQuestion: activeId ? (questionsByConv[activeId] ?? null) : prev.pendingQuestion,
        allTasks: activity.tasks,
        allSchedules: activity.schedules
      }
    })
  },

  markRunSeen: (conversationId) => {
    if (!get().recentRuns.some((r) => r.conversationId === conversationId && !r.seen)) return
    set((prev) => ({
      recentRuns: prev.recentRuns.map((r) => (r.conversationId === conversationId ? { ...r, seen: true } : r))
    }))
  },

  clearRecentRuns: () => set({ recentRuns: [] }),

  loadNotificationSettings: async () => {
    try {
      set({ notificationSettings: await getAgentApi().getNotificationSettings() })
    } catch (err) {
      get().pushToast('error', `读取通知设置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  patchNotificationSettings: async (patch) => {
    try {
      set({ notificationSettings: await getAgentApi().updateNotificationSettings(patch) })
    } catch (err) {
      get().pushToast('error', `保存通知设置失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  testNotification: async () => {
    try {
      const res = await getAgentApi().testNotification()
      if (res.shown) {
        get().pushToast('success', '已发出一条测试通知。没看到的话，去 Windows 设置 → 系统 → 通知 里允许本应用。')
      } else {
        get().pushToast('warning', `没能显示通知：${res.reason ?? '系统拒绝了'}`)
      }
    } catch (err) {
      get().pushToast('error', `测试通知失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  loadWorkspaceCheck: async (workspacePath) => {
    if (!workspacePath) {
      set({ workspaceCheck: null })
      return
    }
    try {
      set({ workspaceCheck: await getAgentApi().describeWorkspaceCheck(workspacePath) })
    } catch (err) {
      set({ workspaceCheck: null })
      get().pushToast('error', `读取检查命令失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  setWorkspaceCheckCommand: async (workspacePath, command) => {
    if (!workspacePath) return
    let settings = get().autoCheckSettings
    if (!settings) {
      await get().loadAutoCheckSettings()
      settings = get().autoCheckSettings
      if (!settings) return
    }
    // One entry per folder; Windows paths compare without case
    const folderKey = (p: string): string => {
      const normalized = p.replace(/\\/g, '/').replace(/\/+$/, '')
      return /^[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized
    }
    const target = folderKey(workspacePath)
    const customCommands = Object.fromEntries(
      Object.entries(settings.customCommands).filter(([folder]) => folderKey(folder) !== target)
    )
    const trimmed = command?.trim()
    if (trimmed) customCommands[workspacePath] = trimmed
    await get().patchAutoCheckSettings({ customCommands })
    await get().loadWorkspaceCheck(workspacePath)
  },

  approveArtifact: async (artifactId, feedback) => {
    try {
      await getAgentApi().approveArtifactPlan(artifactId, feedback)
      set((state) => ({
        artifacts: state.artifacts.map((a) =>
          a.id === artifactId ? { ...a, approved: true } : a
        )
      }))
      get().pushToast('success', '已批准实施方案，Agent 开始执行计划')
    } catch (err) {
      get().pushToast('error', `批准方案失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  addArtifactComment: (artifactId, comment) => {
    const text = comment.text.trim()
    if (!text) return
    const draft: DraftArtifactComment = {
      id: `cmt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      text,
      ...(comment.quote?.trim() ? { quote: comment.quote.trim() } : {})
    }
    set((state) => ({
      artifactComments: {
        ...state.artifactComments,
        [artifactId]: [...(state.artifactComments[artifactId] ?? []), draft]
      }
    }))
  },

  updateArtifactComment: (artifactId, commentId, text) => {
    set((state) => ({
      artifactComments: {
        ...state.artifactComments,
        [artifactId]: (state.artifactComments[artifactId] ?? []).map((c) =>
          c.id === commentId ? { ...c, text } : c
        )
      }
    }))
  },

  removeArtifactComment: (artifactId, commentId) => {
    set((state) => ({
      artifactComments: {
        ...state.artifactComments,
        [artifactId]: (state.artifactComments[artifactId] ?? []).filter((c) => c.id !== commentId)
      }
    }))
  },

  sendArtifactComments: async (artifactId, intent) => {
    const comments = (get().artifactComments[artifactId] ?? []).filter((c) => c.text.trim())
    if (comments.length === 0) return false
    try {
      await getAgentApi().commentOnArtifact(
        artifactId,
        comments.map(({ quote, text }) => ({ text, ...(quote ? { quote } : {}) })),
        intent
      )
      set((state) => ({ artifactComments: { ...state.artifactComments, [artifactId]: [] } }))
      get().pushToast(
        'success',
        intent === 'revise' ? `已把 ${comments.length} 条批注交给 Agent，它会先改计划` : `已把 ${comments.length} 条批注交给 Agent`
      )
      return true
    } catch (err) {
      get().pushToast('error', `发送批注失败: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  },

  openImageAnnotator: (target) => set({ imageAnnotation: target }),
  closeImageAnnotator: () => set({ imageAnnotation: null }),

  submitAnnotatedImage: async ({ dataUrl, text, send }) => {
    const target = get().imageAnnotation
    const api = getAgentApi()
    let saved: AttachmentPayload
    try {
      saved = await api.saveClipboardImage(dataUrl, `marked_${Date.now()}.png`)
    } catch (err) {
      get().pushToast('error', `保存标记后的截图失败: ${err instanceof Error ? err.message : String(err)}`)
      return
    }
    set((state) => ({
      imageAnnotation: null,
      attachmentPreviewByPath: { ...state.attachmentPreviewByPath, [saved.filePath]: dataUrl }
    }))
    const convId = get().activeConversationId
    if (send && convId) {
      set((prev) => ({
        runningByConv: { ...prev.runningByConv, [convId]: true },
        runErrorByConv: { ...prev.runErrorByConv, [convId]: undefined },
        runStartedAtByConv: { ...prev.runStartedAtByConv, [convId]: Date.now() }
      }))
      try {
        await api.sendUserMessage({ conversationId: convId, text, attachments: [saved], model: get().currentModel })
        return
      } catch (err) {
        set((prev) => ({ runningByConv: { ...prev.runningByConv, [convId]: false } }))
        get().pushToast('error', `发送失败，已放进输入框: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Into the composer: replaces the unmarked copy when it came from there
    if (target?.replacesAttachment) get().removeAttachment(target.filePath)
    get().addAttachments([saved])
    set((state) => ({
      composerDraft: state.composerDraft.trim() ? `${state.composerDraft.trimEnd()}\n\n${text}` : text
    }))
    if (!send) get().pushToast('info', '已放进输入框，可以补充后再发送')
  },

  rollbackSnapshot: async (snapshotId, options) => {
    try {
      const res = await getAgentApi().rollbackToSnapshot(snapshotId, options)
      const name = fileNameOf(res.filePath)
      if (res.status === 'conflict') {
        set({
          rollbackConflict: {
            snapshotId,
            filePath: res.filePath,
            reason: res.conflict ?? 'modified',
            forceDeletesFile: Boolean(res.forceDeletesFile)
          }
        })
        return
      }
      set({ rollbackConflict: null })
      if (res.status === 'already-reverted') {
        get().pushToast('info', `${name} 已经是这处修改之前的样子，没有再改动`)
      } else if (res.keptLaterEdits) {
        get().pushToast('success', `已撤销 ${name} 里的这处修改，之后的其他改动都保留了`)
      } else {
        get().pushToast('success', `已撤销 ${name} 里的这处修改`)
      }
    } catch (err) {
      set({ rollbackConflict: null })
      get().pushToast('error', `撤销失败：${err instanceof Error ? err.message : String(err)}`)
    }
  },

  dismissRollbackConflict: () => set({ rollbackConflict: null }),

  revertHunk: async (snapshotId, hunkIndex) => {
    try {
      const res = await getAgentApi().revertSnapshotHunk(snapshotId, hunkIndex)
      const name = fileNameOf(res.filePath)
      if (res.status === 'reverted') {
        get().markHunksKept(snapshotId, [hunkIndex], false)
        get().pushToast('success', `已撤销 ${name} 里的这一块，其余改动都保留了。需要的话可在「文件变更」里恢复`)
      } else if (res.status === 'already-reverted') {
        get().pushToast('info', `${name} 里这一块已经是改之前的样子了`)
      } else if (res.conflict === 'deleted') {
        get().pushToast('warning', `${name} 已经被删除了，没法只撤销这一块`)
      } else if (res.conflict === 'not-text') {
        get().pushToast('warning', `${name} 现在不是文本文件，没法只撤销这一块`)
      } else {
        get().pushToast('warning', `${name} 里这一块之后又被改过，没法单独撤销。可以撤销整处修改，或者直接告诉 Agent 怎么改`)
      }
    } catch (err) {
      get().pushToast('error', `撤销这一块失败：${err instanceof Error ? err.message : String(err)}`)
    }
  },

  markHunksKept: (snapshotId, hunkIndexes, kept = true) => {
    set((prev) => {
      const next = { ...prev.keptHunks }
      for (const index of hunkIndexes) {
        const key = hunkKey(snapshotId, index)
        if (kept) next[key] = true
        else delete next[key]
      }
      // Oldest marks go first once there are many: insertion order is kept by objects
      const keys = Object.keys(next).slice(-MAX_KEPT_HUNKS)
      writeLocalJson(KEPT_HUNKS_STORAGE_KEY, keys)
      return { keptHunks: Object.fromEntries(keys.map((key) => [key, true as const])) }
    })
  },

  killBackgroundTask: async (taskId) => {
    try {
      await getAgentApi().killTask(taskId)
      get().pushToast('warning', `已终止后台任务 ${taskId}`)
    } catch (err) {
      get().pushToast('error', `终止任务失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  sendInputToTask: async (taskId, input) => {
    try {
      await getAgentApi().sendTaskInput(taskId, input)
      get().pushToast('info', `已向任务 ${taskId} 发送标准输入`)
    } catch (err) {
      get().pushToast('error', `发送输入失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  cancelScheduledJob: async (jobId) => {
    try {
      await getAgentApi().cancelSchedule(jobId)
      get().pushToast('info', `已取消定时任务 ${jobId}`)
    } catch (err) {
      get().pushToast('error', `取消调度失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  refreshAccounts: async () => {
    const bundle = await getAgentApi().listAccounts()
    set((prev) => ({
      accounts: bundle.accounts,
      antiBanPolicy: bundle.policy,
      liveSlots: bundle.slots,
      liveTargetAccountId: prev.liveTargetAccountId ?? bundle.accounts[0]?.id
    }))
  },

  createAccount: async (label) => {
    const trimmed = label.trim()
    if (!trimmed) return null
    try {
      const acct = await getAgentApi().addAccount(trimmed)
      set((prev) => ({
        accounts: upsertById(prev.accounts, acct, (a) => a.id),
        liveTargetAccountId: acct.id
      }))
      get().pushToast('success', `已创建隔离账号槽位「${acct.label}」，可在实况视图登录 Google`)
      return acct
    } catch (err) {
      get().pushToast('error', `新增账号失败: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  },

  deleteAccount: async (accountId) => {
    try {
      await getAgentApi().removeAccount(accountId)
      set((prev) => {
        const remaining = prev.accounts.filter((a) => a.id !== accountId)
        return {
          accounts: remaining,
          liveTargetAccountId:
            prev.liveTargetAccountId === accountId ? remaining[0]?.id : prev.liveTargetAccountId,
          captchaAlerts: prev.captchaAlerts.filter((c) => c.accountId !== accountId)
        }
      })
      get().pushToast('info', '已从账号池移除该账号配置')
    } catch (err) {
      get().pushToast('error', `移除账号失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  recheckOnResume: async (inactiveMs) => {
    if (!Number.isFinite(inactiveMs) || inactiveMs < RECHECK_AFTER_IDLE_MS) return
    const s = get()
    if (!s.initialized || s.loadingDetail || s.checkingLoginIds.length || s.checkingModelIds.length ||
        Object.values(s.runningByConv).some(Boolean)) return
    const profile = webAccountForDraft(s)
    // No background login attempts, periodic polling, or probe of a leased chat.
    if (profile?.status !== 'ready' || profile.activeSlots > 0 ||
        s.liveSlots.some(slot => slot.accountId === profile.id && slot.busy)) return
    await s.checkAccountLogin(profile.id, true)
  },

  checkAccountLogin: async (accountId, silent = false) => {
    if (get().checkingLoginIds.includes(accountId)) return null
    set(prev => ({ checkingLoginIds: [...prev.checkingLoginIds, accountId] }))
    try {
      const updated = await getAgentApi().verifyAccountLogin(accountId)
      // An account removed while its slow page loads must not reappear.
      if (!get().accounts.some(a => a.id === accountId)) return null
      set((prev) => ({
        accounts: upsertById(prev.accounts, updated, (a) => a.id),
        captchaAlerts:
          updated.status === 'ready'
            ? prev.captchaAlerts.filter((c) => c.accountId !== accountId)
            : prev.captchaAlerts
      }))
      if (!silent) get().pushToast(
        updated.status === 'ready' ? 'success' : 'warning',
        updated.status === 'ready'
          ? `账号「${updated.label}」登录态正常，请以网页头像确认身份。`
          : updated.webPending === 'controls' ? '已识别账号，正在等待网页模型菜单加载。'
          : updated.webPending === 'login' ? '网页还未显示账号状态。页面加载后可再次检测，不必重置账号。'
          : updated.status === 'unauthenticated' ? '网页显示未登录，请在实况 Web 中登录后再点「检测」。'
            : `账号「${updated.label}」当前状态: ${updated.status}`
      )
      return updated
    } catch (err) {
      if (!silent) get().pushToast('error', `检测登录态失败: ${err instanceof Error ? err.message : String(err)}`)
      return null
    } finally {
      set(prev => ({ checkingLoginIds: prev.checkingLoginIds.filter(id => id !== accountId) }))
    }
  },

  loginAccountViaSystemBrowser: async (accountId) => {
    try {
      get().pushToast(
        'info',
        '已启动本机系统 Chrome 登录窗口，请在弹出的浏览器中完成登录，进入 Gemini 页面后将自动导入会话'
      )
      const updated = await getAgentApi().loginWithSystemBrowser(accountId)
      set((prev) => ({
        accounts: upsertById(prev.accounts, updated, (a) => a.id),
        captchaAlerts:
          updated.status === 'ready'
            ? prev.captchaAlerts.filter((c) => c.accountId !== accountId)
            : prev.captchaAlerts
      }))
      get().pushToast(
        updated.status === 'ready' ? 'success' : 'warning',
        updated.status === 'ready'
          ? `系统 Chrome 登录并同步成功！账号「${updated.label}」已就绪`
          : `会话已同步，当前状态: ${updated.status}`
      )
      return updated
    } catch (err) {
      get().pushToast(
        'error',
        `系统浏览器登录失败: ${err instanceof Error ? err.message : String(err)}`
      )
      return null
    }
  },

  resetAccountCookies: async (accountId) => {
    try {
      const updated = await getAgentApi().resetAccountSession(accountId)
      set((prev) => ({
        accounts: upsertById(prev.accounts, updated, (a) => a.id)
      }))
      get().pushToast('info', `已清空账号「${updated.label}」的旧会话缓存`)
      return updated
    } catch (err) {
      get().pushToast('error', `重置会话失败: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  },

  syncWebModels: async (accountId, silent = false) => {
    set({ syncingModels: true })
    try {
      const list = await getAgentApi().discoverWebModels(accountId)
      if (list.length > 0) {
        set({ discoveredModels: list })
        if (!silent) {
          get().pushToast('success', `已从网页端同步 ${list.length} 个官方可用模型`)
        }
      } else if (!silent) {
        get().pushToast('warning', '暂未读取到网页端模型菜单（请确保账号已登录并进入 Gemini 主页）')
      }
      return list
    } catch (err) {
      if (!silent) {
        get().pushToast('error', `同步官方模型失败: ${err instanceof Error ? err.message : String(err)}`)
      }
      return []
    } finally {
      set({ syncingModels: false })
    }
  },

  patchAntiBanPolicy: async (patch) => {
    try {
      const updated = await getAgentApi().updateAntiBanPolicy(patch)
      set({ antiBanPolicy: updated })
      get().pushToast('success', '已更新防封号拟人节律策略')
    } catch (err) {
      get().pushToast('error', `保存策略失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  setLiveTarget: ({ accountId, slotId }) => {
    set({
      liveTargetAccountId: accountId,
      liveTargetSlotId: slotId
    })
  },

  openLiveViewForTarget: (opts) => {
    overlayTokens.clear()
    set((prev) => ({
      settingsOpen: false,
      paletteOpen: false,
      floatingOverlayOpen: false,
      inspectorOpen: true,
      inspectorTab: 'live',
      liveTargetAccountId: opts?.accountId ??
        prev.accounts.find(a => a.id === prev.activeConversation?.activeAccountId)?.id ??
        prev.liveTargetAccountId ?? prev.accounts[0]?.id,
      liveTargetSlotId: opts?.slotId
    }))
  },

  dismissCaptchaAlert: (alertId) => {
    set((prev) => ({
      captchaAlerts: prev.captchaAlerts.filter((a) => a.id !== alertId)
    }))
  },

  refreshCustomizations: async () => {
    const customs = await getAgentApi().getCustomizations(get().workspacePath || undefined)
    get().applyCustomizations(customs)
  },

  applyCustomizations: (customs) => {
    const untrusted = customs.untrustedWorkspaceConfigs ?? []
    set({
      mcpServers: customs.mcpServers,
      skills: customs.skills,
      rules: customs.rules,
      untrustedWorkspaceConfigs: untrusted
    })
    const key = untrusted.join("|")
    // Hooks and MCP servers are worth a toast; rules and skills get the banner above the composer
    const runsPrograms = summarizeUntrusted(untrusted)
    if (runsPrograms.hooks + runsPrograms.mcp > 0 && !warnedUntrustedConfigs.has(key)) {
      warnedUntrustedConfigs.add(key)
      get().pushToast(
        'warning',
        `这个项目自带${describeUntrusted(untrusted)}，还没有加载（项目还没被信任）。确认是你自己的项目后，点输入框上方的「信任这个项目」`
      )
    }
  },

  trustWorkspace: async (workspacePath) => {
    const target = workspacePath.trim()
    if (!target) return
    let policy = get().executionPolicy
    if (!policy) {
      await get().loadExecutionPolicy()
      policy = get().executionPolicy
    }
    if (!policy) return
    if (!policy.trustedWorkspaces.some((w) => w.toLowerCase() === target.toLowerCase())) {
      await get().patchExecutionPolicy({ trustedWorkspaces: [...policy.trustedWorkspaces, target] })
    }
    await get().refreshCustomizations()
  },

  setMcpServerToggle: async (name, enabled, pinnedActive) => {
    try {
      const servers = await getAgentApi().toggleMcpServer(name, enabled, pinnedActive)
      set({ mcpServers: servers })
      get().pushToast('success', `MCP 服务 ${name} 配置已同步`)
    } catch (err) {
      get().pushToast('error', `更新 MCP 失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  triggerMcpActivateNow: async (name) => {
    try {
      const updated = await getAgentApi().activateMcpServerNow(name)
      set((prev) => ({
        mcpServers: upsertById(prev.mcpServers, updated, (s) => s.name)
      }))
      get().pushToast(
        updated.connected ? 'success' : 'warning',
        updated.connected
          ? `已激活连接 ${name}（加载 ${updated.toolCount} 个工具）`
          : `${name} 未就绪: ${updated.lastError ?? '连接失败'}`
      )
    } catch (err) {
      get().pushToast('error', `激活 MCP 失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  openFileExternal: async (filePath, line) => {
    try {
      await getAgentApi().openExternalPath(filePath, line)
    } catch (err) {
      get().pushToast('error', `无法打开路径: ${err instanceof Error ? err.message : String(err)}`)
    }
  },

  handleStreamEvent: (event) => {
    switch (event.type) {
      case 'web:preflight': {
        const { conversationId: id, checkId, waiting } = event
        set(prev => {
          if (waiting && !prev.runningByConv[id] && !prev.checkingModelIds.includes(id)) return prev
          if (!waiting && prev.preflightByConv[id] !== checkId) return prev
          const preflightByConv = { ...prev.preflightByConv }
          if (waiting) preflightByConv[id] = checkId
          else delete preflightByConv[id]
          return { preflightByConv }
        })
        break
      }
      case 'web:slow-receipt': {
        if (receiptFor !== event.conversationId) break
        receiptFor = undefined
        // A parked page may not paint its new response until the native view is visible.
        // Do not switch away from another conversation, an open inspector or a modal.
        const state = get()
        if (!canRevealTurn(state, event.conversationId)) break
        set({ inspectorOpen: true, inspectorTab: 'live', liveTargetAccountId: event.accountId,
          liveTargetSlotId: event.slotId })
        get().pushToast('info', '正在等待网页回执，已展开实况 Web。未重复发送。')
        break
      }
      case 'computer:changed': {
        const { state } = event
        if (state && (state.conversationId !== get().activeConversationId || get().currentMode !== 'normal')) {
          void getAgentApi().computer({ action: 'stop', conversationId: state.conversationId }).catch(() => {})
          break
        }
        set({ computer: state })
        break
      }
      case 'conversation:updated': {
        const conv = event.conversation
        set((prev) => {
          const isCurrent = prev.activeConversationId === conv.id
          const draftModel = prev.draftModelsByConv[conv.id]
          let draftModelsByConv = prev.draftModelsByConv
          if (draftModel === conv.model) {
            draftModelsByConv = { ...draftModelsByConv }
            delete draftModelsByConv[conv.id]
          }
          return {
            draftModelsByConv,
            conversations: upsertById(prev.conversations, conv, (c) => c.id, true),
            activeConversation: isCurrent ? conv : prev.activeConversation,
            workspacePath: isCurrent ? shownFolderOf(conv, prev.workspacePath) : prev.workspacePath,
            currentMode: isCurrent && !prev.preparingBranchIds.includes(conv.id) ? conv.mode : prev.currentMode,
            currentModel: isCurrent ? draftModel ?? conv.model : prev.currentModel
          }
        })
        break
      }

      case 'message:replaced':
      case 'message:created': {
        const msg = event.message
        set((prev) => {
          if (prev.activeConversationId !== msg.conversationId) return prev
          if (event.type === 'message:replaced' && prev.hasEarlierMessages && !prev.messages.some(m => m.id === msg.id)) return prev
          const messages = upsertById(prev.messages, msg, (m) => m.id)
          if (messages.length <= MESSAGE_PAGE_SIZE * 2) return { messages }
          return {
            messages: messages.slice(-MESSAGE_PAGE_SIZE),
            hasEarlierMessages: true,
            previousUserMessage: messages.slice(0, -MESSAGE_PAGE_SIZE).reverse().find(m => m.role === 'user') ?? prev.previousUserMessage
          }
        })
        break
      }

      case 'message:delta': {
        set((prev) => {
          if (prev.activeConversationId !== event.conversationId) return prev
          const idx = prev.messages.findIndex((m) => m.id === event.messageId)
          if (idx === -1) {
            const placeholder: ChatMessageRecord = {
              id: event.messageId,
              conversationId: event.conversationId,
              agentName: event.agentName,
              role: 'assistant',
              thinkingText: event.field === 'thinking' ? event.delta : '',
              content: event.field === 'content' ? event.delta : '',
              turnIndex: prev.messages.length,
              createdAt: new Date().toISOString()
            }
            return { messages: [...prev.messages, placeholder] }
          }
          const target = prev.messages[idx]!
          const patched: ChatMessageRecord =
            event.field === 'thinking'
              ? { ...target, thinkingText: (target.thinkingText ?? '') + event.delta }
              : { ...target, content: target.content + event.delta }
          const next = prev.messages.slice()
          next[idx] = patched
          return { messages: next }
        })
        break
      }

      case 'tool:updated': {
        set((prev) => {
          if (prev.activeConversationId !== event.conversationId) return prev
          const idx = prev.messages.findIndex((m) => m.id === event.messageId)
          if (idx === -1) return prev
          const target = prev.messages[idx]!
          const updatedCalls = upsertById(
            target.toolCalls ?? [],
            event.toolCall,
            (tc) => tc.callId
          )
          const next = prev.messages.slice()
          next[idx] = { ...target, toolCalls: updatedCalls }
          return { messages: next }
        })
        break
      }

      case 'focus:updated': {
        set((prev) => {
          const updatedList = prev.conversations.map((c) =>
            c.id === event.conversationId ? { ...c, focusText: event.focusText } : c
          )
          const isCurrent = prev.activeConversationId === event.conversationId
          return {
            conversations: updatedList,
            activeConversation:
              isCurrent && prev.activeConversation
                ? { ...prev.activeConversation, focusText: event.focusText }
                : prev.activeConversation
          }
        })
        break
      }

      case 'steps:updated': {
        set((prev) => {
          const stepsCopy: ChecklistStep[] = event.steps
          const updatedList = prev.conversations.map((c) =>
            c.id === event.conversationId ? { ...c, steps: stepsCopy } : c
          )
          const isCurrent = prev.activeConversationId === event.conversationId
          return {
            conversations: updatedList,
            activeConversation:
              isCurrent && prev.activeConversation
                ? { ...prev.activeConversation, steps: stepsCopy }
                : prev.activeConversation
          }
        })
        break
      }

      case 'question:requested': {
        const req = event.request
        set((prev) => ({
          questionsByConv: { ...prev.questionsByConv, [req.conversationId]: req },
          ...(prev.activeConversationId === req.conversationId ? { pendingQuestion: req } : {})
        }))
        if (get().activeConversationId !== req.conversationId) {
          const title = get().conversations.find((c) => c.id === req.conversationId)?.title ?? '另一个会话'
          get().pushToast('warning', `「${title}」的 Agent 在问你问题`)
        }
        break
      }

      case 'question:resolved': {
        set((prev) => {
          const entry = Object.entries(prev.questionsByConv).find(([, q]) => q.requestId === event.requestId)
          let questionsByConv = prev.questionsByConv
          if (entry) {
            const { [entry[0]]: _resolved, ...rest } = prev.questionsByConv
            questionsByConv = rest
          }
          return {
            questionsByConv,
            pendingQuestion: prev.pendingQuestion?.requestId === event.requestId ? null : prev.pendingQuestion
          }
        })
        break
      }

      case 'notification:clicked': {
        const s = get()
        if (s.settingsOpen) s.closeSettings()
        if (s.paletteOpen) s.setPaletteOpen(false)
        set({ overviewOpen: false })
        if (s.conversations.some((c) => c.id === event.conversationId)) {
          if (s.activeConversationId !== event.conversationId) void s.selectConversation(event.conversationId)
          else s.markRunSeen(event.conversationId)
        }
        break
      }

      case 'approval:requested': {
        const req = event.request
        set((prev) => ({
          pendingApprovalsByConv: {
            ...prev.pendingApprovalsByConv,
            [req.conversationId]: upsertById(
              prev.pendingApprovalsByConv[req.conversationId] ?? [],
              req,
              (r) => r.requestId
            )
          }
        }))
        if (get().activeConversationId !== req.conversationId) {
          const title =
            get().conversations.find((c) => c.id === req.conversationId)?.title ?? '另一个会话'
          get().pushToast('warning', `「${title}」有操作在等你批准`)
        }
        break
      }

      case 'approval:resolved': {
        set((prev) => ({
          pendingApprovalsByConv: {
            ...prev.pendingApprovalsByConv,
            [event.conversationId]: (prev.pendingApprovalsByConv[event.conversationId] ?? []).filter(
              (r) => r.requestId !== event.requestId
            )
          }
        }))
        break
      }

      case 'memory:changed': {
        // Only the settings page shows memories; it loaded them when it opened
        if (get().memories !== null) void get().loadMemories()
        break
      }

      case 'artifact:upserted': {
        set((prev) => {
          if (prev.activeConversationId !== event.artifact.conversationId) return prev
          const nextArtifacts = upsertById(prev.artifacts, event.artifact, (a) => a.id)
          const needsApproval = Boolean(event.artifact.requestFeedback && !event.artifact.approved)
          const shouldSwitchTab = needsApproval && prev.inspectorTab !== 'live' && prev.inspectorTab !== 'computer'
          const nextInspectorOpen = needsApproval ? true : prev.inspectorOpen
          const nextInspectorTab = shouldSwitchTab ? 'artifacts' : prev.inspectorTab

          const isViewingArtifacts = nextInspectorOpen && nextInspectorTab === 'artifacts'
          const currentSelected = prev.artifacts.find((a) => a.id === prev.selectedArtifactId)
          const currentHasUnapprovedPlan = Boolean(
            currentSelected?.requestFeedback && !currentSelected?.approved
          )

          const nextSelectedId =
            needsApproval || !prev.selectedArtifactId || !currentHasUnapprovedPlan
              ? event.artifact.id
              : prev.selectedArtifactId

          return {
            artifacts: nextArtifacts,
            selectedArtifactId: nextSelectedId,
            inspectorOpen: nextInspectorOpen,
            inspectorTab: nextInspectorTab,
            unreadArtifactNotice: isViewingArtifacts
              ? null
              : {
                  id: event.artifact.id,
                  title: event.artifact.title || '新生成 Artifact 工件',
                  requestFeedback: needsApproval
                }
          }
        })
        break
      }

      case 'snapshot:created': {
        set((prev) => {
          if (prev.activeConversationId !== event.snapshot.conversationId) return prev
          return {
            snapshots: upsertById(prev.snapshots, event.snapshot, (s) => s.id, true)
          }
        })
        break
      }

      case 'task:updated': {
        set((prev) => ({
          allTasks: upsertById(prev.allTasks, event.task, (t) => t.taskId, true),
          ...(prev.activeConversationId === event.task.conversationId
            ? { tasks: upsertById(prev.tasks, event.task, (t) => t.taskId, true) }
            : {})
        }))
        break
      }

      case 'schedule:updated': {
        set((prev) => ({
          allSchedules: upsertById(prev.allSchedules, event.job, (j) => j.jobId, true),
          ...(prev.activeConversationId === event.job.conversationId
            ? { schedules: upsertById(prev.schedules, event.job, (j) => j.jobId, true) }
            : {})
        }))
        break
      }

      case 'subagent:updated': {
        set((prev) => {
          if (prev.activeConversationId !== event.subagent.parentConversationId) return prev
          return {
            subagents: upsertById(prev.subagents, event.subagent, (s) => s.subagentId)
          }
        })
        break
      }

      case 'swarm:updated': {
        set((prev) => {
          if (prev.activeConversationId !== event.swarm.conversationId) return prev
          return { swarm: event.swarm }
        })
        break
      }

      case 'swarm:message': {
        set((prev) => {
          if (!prev.swarm || prev.swarm.swarmId !== event.message.swarmId) return prev
          const mergedMessages: BoardMessageRecord[] = upsertById(
            prev.swarm.recentMessages,
            event.message,
            (m) => `${m.swarmId}:${m.seq}`
          ).sort((a, b) => a.seq - b.seq)

          return {
            swarm: {
              ...prev.swarm,
              headSeq: Math.max(prev.swarm.headSeq, event.message.seq),
              recentMessages: mergedMessages
            }
          }
        })
        break
      }

      case 'accounts:updated': {
        // acquireWebSession broadcasts the real slot *before* the first turn.
        // Mount it before editing instead of waiting for a stalled first click.
        // Don't show a stale slot, a model check, a login probe or another chat.
        const state = get()
        const id = receiptFor
        const candidates = id && (state.currentMode === 'normal' || state.currentMode === 'goal') &&
          !state.activeConversation?.geminiChatId && canRevealTurn(state, id)
          ? event.slots.filter(s => s.ownerAgentId === 'primary' && s.conversationId === id &&
            !s.geminiChatId && event.accounts.some(a => a.id === s.accountId && a.status === 'ready'))
          : []
        const target = candidates.length === 1 ? candidates[0] : undefined
        if (target) receiptFor = undefined
        set((prev) => ({
          accounts: event.accounts,
          liveSlots: event.slots,
          liveTargetAccountId: target?.accountId ?? prev.liveTargetAccountId ?? event.accounts[0]?.id,
          ...(target ? { inspectorOpen: true, inspectorTab: 'live' as const, liveTargetSlotId: target.slotId } : {})
        }))
        break
      }

      case 'models:discovered': {
        set({ discoveredModels: event.models })
        break
      }

      case 'mcp:updated': {
        set({ mcpServers: event.servers })
        break
      }

      case 'captcha:alert': {
        const alertItem: CaptchaAlertItem = {
          id: `captcha-${event.accountId}-${Date.now()}`,
          accountId: event.accountId,
          accountLabel: event.accountLabel,
          message: event.message,
          createdAt: new Date().toISOString()
        }
        set((prev) => {
          const filtered = prev.captchaAlerts.filter((a) => a.accountId !== event.accountId)
          return {
            captchaAlerts: [alertItem, ...filtered]
          }
        })
        break
      }

      case 'run:budget': {
        set((prev) => ({ budgetByConv: { ...prev.budgetByConv, [event.conversationId]: event.budget } }))
        break
      }
      case 'run:status': {
        if (!event.running && event.conversationId === receiptFor) receiptFor = undefined
        set((prev) => ({
          runningByConv: { ...prev.runningByConv, [event.conversationId]: event.running },
          runErrorByConv: { ...prev.runErrorByConv, [event.conversationId]: event.error },
          runStartedAtByConv: {
            ...prev.runStartedAtByConv,
            [event.conversationId]: event.running
              ? (prev.runStartedAtByConv[event.conversationId] ?? Date.now())
              : undefined
          }
        }))
        if (event.error) {
          get().pushToast('error', event.error)
        }
        if (event.outcome && event.outcome !== 'stopped') {
          const ended: RecentRunRecord = {
            conversationId: event.conversationId,
            outcome: event.outcome,
            summary: event.summary,
            error: event.error,
            endedAt: Date.now(),
            seen: get().activeConversationId === event.conversationId && windowInView()
          }
          set((prev) => ({
            recentRuns: [ended, ...prev.recentRuns.filter((r) => r.conversationId !== ended.conversationId)].slice(
              0,
              MAX_RECENT_RUNS
            )
          }))
          if (get().activeConversationId !== event.conversationId && event.outcome !== 'failed') {
            const title = get().conversations.find((c) => c.id === event.conversationId)?.title ?? '另一个会话'
            if (event.outcome === 'finished') get().pushToast('success', `「${title}」做完了`)
            else get().pushToast('warning', `「${title}」停下来了，等你决定怎么继续`)
          }
        }
        break
      }
    }
  }
}))

// A window grant must never follow the user into another chat or agent mode.
useAgentStore.subscribe((state, prev) => {
  const owner = prev.computer?.conversationId
  if (owner && state.computer && (state.activeConversationId !== owner || state.currentMode !== 'normal')) {
    useAgentStore.setState({ computer: null })
    void getAgentApi().computer({ action: 'stop', conversationId: owner })
      .catch(() => state.pushToast('error', '停止电脑操作失败，请关闭工作台。'))
  }
})
