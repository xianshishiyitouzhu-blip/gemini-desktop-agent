import type { ComputerRequest, ComputerState, ComputerWindow } from './computer'
import type { AntiBanPolicyConfig, GoogleAccountProfile } from './accounts'
import type { BoardMessageRecord, SwarmSessionState } from './swarm'
import type {
  ApprovalDecision,
  ExecutionPolicySettings,
  PendingApprovalRequest,
  SandboxCleanupResult,
  SandboxStatus
} from './policy'
import type { AutoCheckCardInfo, AutoCheckSettings, TaskBudget, WorkspaceCheckDescription } from './checks'
import type { RunReportInfo } from './reports'
import type { ArtifactComment, ArtifactCommentIntent } from './comments'
import type { MemoryEntry, MemoryScope, MemorySettings } from './memory'
import type { ActivitySnapshot, NotificationSettings, RunOutcome } from './activity'
import type {
  ArtifactRecord,
  BackgroundTaskInfo,
  ChecklistStep,
  FileSnapshotRecord,
  McpServerStatus,
  PendingQuestionRequest,
  RuleSummary,
  ScheduleJobInfo,
  SkillSummary,
  SnapshotRollbackResult,
  SubagentInstanceRecord
} from './tools'
import type {
  AttachmentPayload,
  DiscoveredWebModel,
  GeminiModelTier,
  WebModelCheck,
  LiveSlotDescriptor
} from './transport'

export const STREAM_EVENT_CHANNEL = 'gda:stream-event' as const

export const IPC_CHANNELS = {
  computer: 'gda:computer',
  // Workspace & Conversations
  listConversations: 'gda:listConversations',
  createConversation: 'gda:createConversation',
  selectWorkspaceFolder: 'gda:selectWorkspaceFolder',
  getConversationDetail: 'gda:getConversationDetail',
  getMessagePage: 'gda:getMessagePage',
  deleteConversation: 'gda:deleteConversation',
  setConversationMode: 'gda:setConversationMode',
  startConversationBranch: 'gda:startConversationBranch',
  searchMessages: 'gda:searchMessages',
  setConversationFolders: 'gda:setConversationFolders',
  listMentionCandidates: 'gda:listMentionCandidates',
  previewConversationMerge: 'gda:previewConversationMerge',
  mergeConversationBranch: 'gda:mergeConversationBranch',
  discardConversationBranch: 'gda:discardConversationBranch',

  // Prompting & Flow Control
  sendUserMessage: 'gda:sendUserMessage',
  abortConversation: 'gda:abortConversation',
  compactConversation: 'gda:compactConversation',
  answerQuestion: 'gda:answerQuestion',
  respondToApproval: 'gda:respondToApproval',
  getExecutionPolicy: 'gda:getExecutionPolicy',
  updateExecutionPolicy: 'gda:updateExecutionPolicy',
  getSandboxStatus: 'gda:getSandboxStatus',
  cleanupSandbox: 'gda:cleanupSandbox',
  getAutoCheckSettings: 'gda:getAutoCheckSettings',
  updateAutoCheckSettings: 'gda:updateAutoCheckSettings',
  describeWorkspaceCheck: 'gda:describeWorkspaceCheck',
  approveArtifactPlan: 'gda:approveArtifactPlan',
  commentOnArtifact: 'gda:commentOnArtifact',
  listMemories: 'gda:listMemories',
  addMemory: 'gda:addMemory',
  updateMemory: 'gda:updateMemory',
  deleteMemory: 'gda:deleteMemory',
  getMemorySettings: 'gda:getMemorySettings',
  updateMemorySettings: 'gda:updateMemorySettings',

  // Task overview & system notifications
  getActivityOverview: 'gda:getActivityOverview',
  getNotificationSettings: 'gda:getNotificationSettings',
  updateNotificationSettings: 'gda:updateNotificationSettings',
  testNotification: 'gda:testNotification',

  // File Snapshots & Rollback
  rollbackToSnapshot: 'gda:rollbackToSnapshot',
  revertSnapshotHunk: 'gda:revertSnapshotHunk',

  // Background Tasks & Schedules
  killTask: 'gda:killTask',
  sendTaskInput: 'gda:sendTaskInput',
  cancelSchedule: 'gda:cancelSchedule',

  // Multi-Account Anti-Ban Pool & Live Gemini Drawer
  listAccounts: 'gda:listAccounts',
  addAccount: 'gda:addAccount',
  removeAccount: 'gda:removeAccount',
  verifyAccountLogin: 'gda:verifyAccountLogin',
  loginWithSystemBrowser: 'gda:loginWithSystemBrowser',
  resetAccountSession: 'gda:resetAccountSession',
  discoverWebModels: 'gda:discoverWebModels',
  verifyWebModel: 'gda:verifyWebModel',
  updateAntiBanPolicy: 'gda:updateAntiBanPolicy',
  toggleLiveDrawer: 'gda:toggleLiveDrawer',

  // Customizations: MCP, Skills, Rules
  getCustomizations: 'gda:getCustomizations',
  toggleMcpServer: 'gda:toggleMcpServer',
  activateMcpServerNow: 'gda:activateMcpServerNow',

  // Browser Agent, Clipboard & Workspace Binding
  updateConversationWorkspace: 'gda:updateConversationWorkspace',
  saveClipboardImage: 'gda:saveClipboardImage',
  pickAttachmentFiles: 'gda:pickAttachmentFiles',
  openExternalPath: 'gda:openExternalPath',

  // Window chrome (title-bar overlay colours follow the renderer theme)
  setTitleBarOverlay: 'gda:setTitleBarOverlay',

  // Stream Event Push Channel
  streamEvent: STREAM_EVENT_CHANNEL
} as const

export type IpcChannelKey = keyof typeof IPC_CHANNELS
export type IpcChannelValue = (typeof IPC_CHANNELS)[IpcChannelKey]

/** 'chat' is creation-only. Its Gemini thread must never carry Agent instructions or tools. */
export type SlashCommandMode = 'normal' | 'swarm' | 'goal' | 'plan' | 'chat'

export interface ConversationSummary {
  id: string
  title: string
  workspacePath: string
  model: GeminiModelTier
  mode: SlashCommandMode
  activeAccountId?: string
  geminiChatId?: string
  focusText?: string
  steps: ChecklistStep[]
  swarmId?: string
  /** Set when the conversation works in a branch of its own instead of the folder itself */
  isolation?: ConversationIsolation
  /** More folders the agent may work in besides workspacePath (absolute paths) */
  extraFolders?: string[]
  /** No folder of the user's: workspacePath is a scratch folder in the app's data */
  scratch?: boolean
  createdAt: string
  updatedAt: string
}

/**
 * A conversation started in a branch of its own (a Git worktree of the folder, or a copy of a
 * folder without Git): its workspacePath is that branch's folder, and the user merges it back
 */
export interface ConversationIsolation {
  /** The folder it was cut from, where its changes are merged */
  baseWorkspacePath: string
  /** Its Git branch; absent when the folder has no Git and the conversation works on a copy */
  branchName?: string
  createdAt: string
  /** When its changes were last merged into baseWorkspacePath */
  mergedAt?: string
}

/** What merging a conversation's branch would do (dryRun) or did */
export interface ConversationMergeResult {
  ok: boolean
  dryRun: boolean
  changedFiles: Array<{ status: 'added' | 'modified' | 'deleted'; relativePath: string }>
  /** Files left alone because the base folder changed them too (or could not be written) */
  conflicts: string[]
  message: string
}

/**
 * Something the user named with @ in a message. Files and folders are given relative to the
 * conversation's folder; the agent gets their content (or listing) with the message.
 */
export type MessageMention =
  | { kind: 'file' | 'folder'; path: string; label: string }
  | { kind: 'conversation'; conversationId: string; label: string }

/** A file or folder the @ menu offers: its path relative to the folder searched, with / */
export interface MentionCandidate {
  kind: 'file' | 'folder'
  path: string
}

/** A past message whose text matched a search */
export interface MessageSearchHit {
  conversationId: string
  messageId: string
  role: 'user' | 'assistant'
  /** The text around the match, on one line */
  snippet: string
  createdAt: string
}

export interface ToolCallViewRecord {
  callId: string
  name: string
  argsJson: string
  status: 'running' | 'done' | 'error'
  summaryText?: string
  outputPreview?: string
  diffPatch?: {
    filePath: string
    unifiedDiff: string
    snapshotId: string
  }
  /** Issued by the local task manager path only; not accepted from model output. */
  goalTest?: { taskId: string; cwd: string; scope: string }
  /** A setup probe is not a passed check. Do not replay it or use it in the test ledger. */
  goalNodeVersion?: { taskId: string; cwd: string; version: string }
  /** Parser-only receipt for a solitary file call discarded before any tool ran. */
  goalRejectedEdit?: 'unresolved_slot'
  /** Set on the card of an automatic check (name AUTO_CHECK_CARD_NAME) */
  autoCheck?: AutoCheckCardInfo
  /** Set on the report shown when a run ends (name RUN_REPORT_CARD_NAME) */
  runReport?: RunReportInfo
  /** Images the tool produced (screenshots), absolute paths */
  images?: string[]
  startedAt: string
  completedAt?: string
}

export interface ChatMessageRecord {
  id: string
  conversationId: string
  agentName: string
  role: 'user' | 'assistant' | 'system'
  thinkingText?: string
  content: string
  attachments?: AttachmentPayload[]
  toolCalls?: ToolCallViewRecord[]
  turnIndex: number
  createdAt: string
}

export const MESSAGE_PAGE_SIZE = 80
export interface MessageCursor {
  id: string
  direction: 'older' | 'newer' | 'around'
}
export interface MessagePage {
  messages: ChatMessageRecord[]
  hasEarlier: boolean
  hasLater: boolean
}

export type AgentStreamEvent =
  | { type: 'run:budget'; conversationId: string; budget: TaskBudget }
  | { type: 'computer:changed'; state: ComputerState | null }
  | { type: 'conversation:updated'; conversation: ConversationSummary }
  | { type: 'message:created'; message: ChatMessageRecord }
  | { type: 'message:replaced'; message: ChatMessageRecord }
  | {
      type: 'message:delta'
      conversationId: string
      messageId: string
      agentName: string
      field: 'thinking' | 'content'
      delta: string
    }
  | {
      type: 'tool:updated'
      conversationId: string
      messageId: string
      toolCall: ToolCallViewRecord
    }
  | { type: 'focus:updated'; conversationId: string; focusText: string }
  | { type: 'steps:updated'; conversationId: string; steps: ChecklistStep[] }
  | { type: 'question:requested'; request: PendingQuestionRequest }
  | { type: 'question:resolved'; requestId: string }
  | { type: 'approval:requested'; request: PendingApprovalRequest }
  | { type: 'approval:resolved'; conversationId: string; requestId: string }
  | { type: 'artifact:upserted'; artifact: ArtifactRecord }
  /** Remembered lessons were added, changed or removed */
  | { type: 'memory:changed' }
  | { type: 'snapshot:created'; snapshot: FileSnapshotRecord }
  | { type: 'task:updated'; task: BackgroundTaskInfo }
  | { type: 'schedule:updated'; job: ScheduleJobInfo }
  | { type: 'subagent:updated'; subagent: SubagentInstanceRecord }
  | { type: 'swarm:updated'; swarm: SwarmSessionState }
  | { type: 'swarm:message'; message: BoardMessageRecord }
  | { type: 'web:preflight'; conversationId: string; checkId: string; waiting: boolean }
  | { type: 'web:slow-receipt'; accountId: string; slotId: string; conversationId: string }
  | { type: 'accounts:updated'; accounts: GoogleAccountProfile[]; slots: LiveSlotDescriptor[] }
  | { type: 'models:discovered'; models: DiscoveredWebModel[] }
  | { type: 'mcp:updated'; servers: McpServerStatus[] }
  | {
      type: 'captcha:alert'
      accountId: string
      accountLabel: string
      message: string
    }
  | {
      type: 'run:status'
      conversationId: string
      running: boolean
      error?: string
      /** Set when the conversation's run is over and nothing else of it is still running */
      outcome?: RunOutcome
      /** The final reply (finished) or why it paused (paused), as sent with `outcome` */
      summary?: string
    }
  /** The user clicked a system notification about this conversation */
  | { type: 'notification:clicked'; conversationId: string }

export interface DesktopAgentRendererApi {
  computer(request: ComputerRequest): Promise<ComputerWindow[]>
  // Workspace & Conversations
  listConversations(): Promise<ConversationSummary[]>
  createConversation(opts: {
    workspacePath?: string
    title?: string
    model?: GeminiModelTier
    mode?: SlashCommandMode
    /** Work in a branch of its own (a Git worktree, or a copy without Git) of workspacePath */
    isolated?: boolean
    /** No folder of the user's: work in a scratch folder of the conversation's own */
    scratch?: boolean
  }): Promise<ConversationSummary>
  selectWorkspaceFolder(): Promise<string | null>
  getMessagePage(conversationId: string, cursor: MessageCursor): Promise<MessagePage>
  getConversationDetail(conversationId: string): Promise<{
    conversation: ConversationSummary
    messages: ChatMessageRecord[]
    hasEarlierMessages?: boolean
    previousUserMessage?: ChatMessageRecord
    artifacts: ArtifactRecord[]
    snapshots: FileSnapshotRecord[]
    tasks: BackgroundTaskInfo[]
    schedules: ScheduleJobInfo[]
    subagents: SubagentInstanceRecord[]
    swarm?: SwarmSessionState
    budget?: TaskBudget
    pendingQuestion?: PendingQuestionRequest
    pendingApprovals?: PendingApprovalRequest[]
  }>
  deleteConversation(conversationId: string): Promise<void>
  /** Switches the mode of an existing conversation; the agent follows it from its next step */
  setConversationMode(conversationId: string, mode: SlashCommandMode): Promise<ConversationSummary>
  /** Moves a conversation that has not started yet into a branch of its own */
  startConversationBranch(conversationId: string): Promise<ConversationSummary>
  /** The folders a conversation works in besides its own (replaces the list) */
  setConversationFolders(conversationId: string, folders: string[]): Promise<ConversationSummary>
  /** Past messages (the user's and the agent's) whose text contains the query, newest first */
  searchMessages(query: string): Promise<MessageSearchHit[]>
  /** Files and folders of a folder whose path contains the query, for the @ menu */
  listMentionCandidates(workspacePath: string, query: string): Promise<MentionCandidate[]>
  /** What merging a conversation's own branch into its folder would change */
  previewConversationMerge(conversationId: string): Promise<ConversationMergeResult>
  /** Merges a conversation's own branch into its folder; the conversation keeps its branch */
  mergeConversationBranch(conversationId: string): Promise<{ result: ConversationMergeResult; conversation: ConversationSummary }>
  /** Throws a conversation's own branch away; the conversation goes on in the folder itself */
  discardConversationBranch(conversationId: string): Promise<ConversationSummary>

  // Prompting & Flow Control
  sendUserMessage(opts: {
    conversationId: string
    text: string
    attachments?: AttachmentPayload[]
    model?: GeminiModelTier
    /** What the user named with @: the agent gets it with the message */
    mentions?: MessageMention[]
  }): Promise<void>
  abortConversation(conversationId: string): Promise<void>
  compactConversation(conversationId: string): Promise<void>
  answerQuestion(requestId: string, answers: Record<string, string>): Promise<void>
  respondToApproval(requestId: string, decision: ApprovalDecision): Promise<void>
  getExecutionPolicy(): Promise<ExecutionPolicySettings>
  updateExecutionPolicy(patch: Partial<ExecutionPolicySettings>): Promise<ExecutionPolicySettings>
  /** Where the command sandbox stands: supported here, and which folders it may change */
  getSandboxStatus(): Promise<SandboxStatus>
  /** Removes the sandbox's permissions from every folder it was given */
  cleanupSandbox(): Promise<SandboxCleanupResult>
  getAutoCheckSettings(): Promise<AutoCheckSettings>
  updateAutoCheckSettings(patch: Partial<AutoCheckSettings>): Promise<AutoCheckSettings>
  /** What check runs for a workspace after the agent edits code, and whether it runs on its own */
  describeWorkspaceCheck(workspacePath: string): Promise<WorkspaceCheckDescription>
  approveArtifactPlan(artifactId: string, feedback?: string): Promise<void>
  /** Sends the user's comments on a plan or report to the agent (revise: rewrite the plan first) */
  commentOnArtifact(artifactId: string, comments: ArtifactComment[], intent: ArtifactCommentIntent): Promise<void>

  // Remembered lessons
  listMemories(): Promise<MemoryEntry[]>
  /** Adds the user's own lesson; workspace memories belong to `workspacePath` */
  addMemory(input: { scope: MemoryScope; workspacePath?: string; content: string }): Promise<MemoryEntry>
  updateMemory(id: string, content: string): Promise<MemoryEntry>
  deleteMemory(id: string): Promise<void>
  getMemorySettings(): Promise<MemorySettings>
  updateMemorySettings(patch: Partial<MemorySettings>): Promise<MemorySettings>

  // Task overview & system notifications
  /** What is running or waiting for the user in every conversation */
  getActivityOverview(): Promise<ActivitySnapshot>
  getNotificationSettings(): Promise<NotificationSettings>
  updateNotificationSettings(patch: Partial<NotificationSettings>): Promise<NotificationSettings>
  /** Shows a sample system notification; `shown` is false when the system refused it */
  testNotification(): Promise<{ shown: boolean; reason?: string }>

  // File Snapshots & Rollback
  /** Undoes one recorded file change; see SnapshotRollbackResult for what comes back. */
  rollbackToSnapshot(snapshotId: string, options?: { force?: boolean }): Promise<SnapshotRollbackResult>
  /** Undoes one hunk (an `@@` block of its diff, from 0) of a recorded change; the rest stays */
  revertSnapshotHunk(snapshotId: string, hunkIndex: number): Promise<SnapshotRollbackResult>

  // Background Tasks & Schedules
  killTask(taskId: string): Promise<void>
  sendTaskInput(taskId: string, input: string): Promise<void>
  cancelSchedule(jobId: string): Promise<void>

  // Multi-Account Anti-Ban Pool & Live Gemini Drawer
  listAccounts(): Promise<{
    accounts: GoogleAccountProfile[]
    policy: AntiBanPolicyConfig
    slots: LiveSlotDescriptor[]
  }>
  addAccount(label: string): Promise<GoogleAccountProfile>
  removeAccount(accountId: string): Promise<void>
  verifyAccountLogin(accountId: string): Promise<GoogleAccountProfile>
  loginWithSystemBrowser(accountId: string): Promise<GoogleAccountProfile>
  resetAccountSession(accountId: string): Promise<GoogleAccountProfile>
  discoverWebModels(accountId?: string): Promise<DiscoveredWebModel[]>
  verifyWebModel(conversationId: string, model: GeminiModelTier): Promise<WebModelCheck>
  updateAntiBanPolicy(patch: Partial<AntiBanPolicyConfig>): Promise<AntiBanPolicyConfig>
  toggleLiveDrawer(opts: {
    visible: boolean
    accountId?: string
    slotId?: string
    bounds?: { x: number; y: number; width: number; height: number }
  }): Promise<void>

  // Customizations: MCP, Skills, Rules (~/.gemini/config bidirectional sync)
  getCustomizations(workspacePath?: string): Promise<{
    mcpServers: McpServerStatus[]
    skills: SkillSummary[]
    rules: RuleSummary[]
    /** Workspace hooks / MCP config files skipped because the workspace is not trusted. */
    untrustedWorkspaceConfigs?: string[]
  }>
  toggleMcpServer(name: string, enabled: boolean, pinnedActive?: boolean): Promise<McpServerStatus[]>
  activateMcpServerNow(name: string): Promise<McpServerStatus>

  // Browser Agent, Clipboard & Workspace Binding
  updateConversationWorkspace(
    conversationId: string,
    workspacePath: string
  ): Promise<ConversationSummary>
  saveClipboardImage(dataUrl: string, suggestedName?: string): Promise<AttachmentPayload>
  pickAttachmentFiles(): Promise<AttachmentPayload[]>
  openExternalPath(filePath: string, line?: number): Promise<void>

  // Window chrome: recolour the native Windows caption buttons to match the UI theme
  setTitleBarOverlay?(opts: { color: string; symbolColor: string }): Promise<void>

  // Event Stream Subscription
  onStreamEvent(listener: (event: AgentStreamEvent) => void): () => void
}
