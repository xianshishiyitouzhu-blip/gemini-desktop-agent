import { randomUUID } from 'node:crypto'
import { DEFAULT_WEB_MODEL, parseModelSpec, type WebModelCheck } from '@shared/index'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type {
  AgentStreamEvent,
  AntiBanPolicyConfig,
  AttachmentPayload,
  ConversationIsolation,
  ConversationMergeResult,
  MentionCandidate,
  MessageMention,
  MessageSearchHit,
  ConversationSummary,
  DesktopAgentRendererApi,
  DiscoveredWebModel,
  GeminiModelTier,
  GoogleAccountProfile,
  IBrowserController,
  IGeminiTransport,
  LiveSlotDescriptor,
  McpServerStatus,
  RuleSummary,
  SkillSummary,
  SlashCommandMode,
  SnapshotRollbackResult
} from '@shared/index'
import type {
  ActivitySnapshot,
  ApprovalDecision,
  ArtifactComment,
  ArtifactCommentIntent,
  AutoCheckSettings,
  TaskBudget,
  MessageCursor,
  MessagePage,
  MemoryEntry,
  MemoryScope,
  MemorySettings,
  NotificationSettings,
  ExecutionPolicySettings,
  PendingApprovalRequest,
  SandboxCleanupResult,
  SandboxStatus,
  WorkspaceCheckDescription
} from '@shared/index'
import { isUndoSnapshot } from '@shared/index'
import { SqliteStore } from '../db/sqliteStore'
import { CustomizationLoader } from '../mcp/customizationLoader'
import type { ComputerRequest, ComputerWindow } from '@shared/index'
import { ComputerController } from '../computer/computerController'
import { WindowsDriver, type WindowDriver } from '../computer/windowsDriver'
import { CommandSandbox } from '../sandbox/commandSandbox'
import { McpHostManager } from '../mcp/mcpHostManager'
import { SwarmRuntimeService } from '../swarm/swarmRuntimeService'
import { GitWorktreeManager } from '../swarm/worktreeManager'
import { createBrowserTools } from '../tools/browserTools'
import { createFlowControlTools } from '../tools/flowTools'
import { createFileSystemTools } from '../tools/fsTools'
import { ToolRegistry } from '../tools/registry'
import {
  ScheduleManager,
  createScheduleAndWorkflowTools
} from '../tools/scheduleAndWorkflowTools'
import { createSearchTools } from '../tools/searchTools'
import { createMemoryTools } from '../tools/memoryTools'
import { MemoryManager } from './memory'
import { SnapshotManager } from '../tools/snapshotManager'
import { createSubagentTools } from '../tools/subagentTools'
import { TerminalTaskManager, createTerminalTools } from '../tools/terminalTaskEngine'
import { createWebAndSkillTools } from '../tools/webAndSkillTools'
import { AgentOrchestrator } from './agentOrchestrator'
import { postSystemNotice } from './autoCheck'
import { describeMentions, listMentionCandidates, searchSnippet } from './mentions'
import { ContextCompactor } from './contextCompactor'
import { isPathInside, isWorkspaceTrusted } from './executionPolicy'

export interface AccountPoolExternalAdapter {
  listAccounts?: () => GoogleAccountProfile[]
  addAccount?: (label: string) => Promise<GoogleAccountProfile> | GoogleAccountProfile
  removeAccount?: (accountId: string) => Promise<void> | void
  syncPolicy?: (policy: AntiBanPolicyConfig) => Promise<void> | void
}

export interface DesktopAgentRuntimeOptions {
  windowDriver?: WindowDriver
  computerShortcut?: (enabled: boolean) => boolean
  dataDir: string
  defaultWorkspacePath?: string
  dbPath?: string
  customHomeDir?: string
  transport: IGeminiTransport
  browserController: IBrowserController
  accountPoolAdapter?: AccountPoolExternalAdapter
  /** Delay before resending a turn that never reached Gemini (default 3000ms) */
  transportRetryDelayMs?: number
  /** Model turns per agent run before the run pauses itself (default 60) */
  maxReactIterationsPerRun?: number
  /** Time to await asynchronous checks inline before pausing until the result arrives. */
  verificationWaitMs?: number
  /** Time limits of automatic checks (defaults: 60s before an edit, 3 min after a run) */
  autoCheckBaselineTimeoutMs?: number
  autoCheckTimeoutMs?: number
  /** Wait after a checked page loads before reading its errors (default 1.5s) */
  pageCheckSettleMs?: number
}

export type CoreManagedRendererMethods = Omit<
  DesktopAgentRendererApi,
  'selectWorkspaceFolder' | 'pickAttachmentFiles' | 'openExternalPath' | 'onStreamEvent' | 'testNotification'
>

export class DesktopAgentRuntime implements CoreManagedRendererMethods {
  public readonly dataDir: string
  public readonly defaultWorkspacePath: string
  public readonly store: SqliteStore
  public readonly snapshotManager: SnapshotManager
  public readonly taskManager: TerminalTaskManager
  public readonly computerController: ComputerController
  public readonly commandSandbox: CommandSandbox
  public readonly scheduleManager: ScheduleManager
  public readonly customizationLoader: CustomizationLoader
  public readonly mcpHostManager: McpHostManager
  public readonly worktreeManager: GitWorktreeManager
  public readonly swarmService: SwarmRuntimeService
  public readonly compactor: ContextCompactor
  public readonly toolRegistry: ToolRegistry
  public readonly orchestrator: AgentOrchestrator
  public readonly memory: MemoryManager

  private readonly eventBus = new EventEmitter()
  private readonly branchStarts = new Map<string, Promise<ConversationSummary>>()
  private readonly transport: IGeminiTransport
  private readonly browserController: IBrowserController
  private readonly accountPoolAdapter?: AccountPoolExternalAdapter

  constructor(opts: DesktopAgentRuntimeOptions) {
    this.dataDir = resolve(opts.dataDir)
    mkdirSync(this.dataDir, { recursive: true })
    this.defaultWorkspacePath = resolve(opts.defaultWorkspacePath ?? process.cwd())
    this.transport = opts.transport
    this.browserController = opts.browserController
    this.accountPoolAdapter = opts.accountPoolAdapter
    this.eventBus.setMaxListeners(100)

    const dbPath = opts.dbPath ?? join(this.dataDir, 'gda_state.sqlite')
    this.store = new SqliteStore(dbPath)

    this.snapshotManager = new SnapshotManager(this.store, this.dataDir, (snapshot) => {
      this.emitStreamEvent({ type: 'snapshot:created', snapshot })
    })

    // The loader is created just below; the sandbox reads its home folder only when a command runs
    this.commandSandbox = new CommandSandbox({
      dataDir: this.dataDir,
      homeDir: () => this.customizationLoader.homeDir,
      settings: () => this.store.getExecutionPolicy()
    })

    this.taskManager = new TerminalTaskManager(
      this.dataDir,
      (task) => {
        this.emitStreamEvent({ type: 'task:updated', task })
      },
      this.commandSandbox,
      // What the sandbox found around a command (a new .git, and what in it was turned off)
      (conversationId, text) => {
        if (!this.store.getConversation(conversationId)) return
        postSystemNotice({ store: this.store, emitEvent: (evt) => this.emitStreamEvent(evt) }, conversationId, text)
      }
    )

    this.customizationLoader = new CustomizationLoader(opts.customHomeDir)

    this.mcpHostManager = new McpHostManager(
      this.store,
      this.customizationLoader,
      this.dataDir,
      (servers) => {
        this.emitStreamEvent({ type: 'mcp:updated', servers })
      }
    )

    this.worktreeManager = new GitWorktreeManager(this.dataDir)

    // Workspace hooks.json / MCP configs start programs on their own: only trusted workspaces (and
    // swarm worktrees cut from them) may contribute them.
    this.customizationLoader.setWorkspaceTrustResolver((workspacePath) => {
      const trusted = this.store.getExecutionPolicy().trustedWorkspaces
      if (isWorkspaceTrusted(workspacePath, trusted)) return true
      const origin = this.worktreeManager.findOriginWorkspace(workspacePath)
      return origin ? isWorkspaceTrusted(origin, trusted) : false
    })

    this.swarmService = new SwarmRuntimeService(this.store, this.worktreeManager, {
      onSwarmUpdated: (swarm) => {
        this.emitStreamEvent({ type: 'swarm:updated', swarm })
      },
      onBoardMessage: (message) => {
        this.emitStreamEvent({ type: 'swarm:message', message })
      }
    })

    this.compactor = new ContextCompactor(this.store, this.dataDir)
    this.toolRegistry = new ToolRegistry()

    this.scheduleManager = new ScheduleManager(
      this.store,
      (job) => {
        this.emitStreamEvent({ type: 'schedule:updated', job })
      },
      (conversationId, ownerAgent, systemPrompt) => {
        this.orchestrator.handleReactiveWakeup(conversationId, ownerAgent, systemPrompt)
      }
    )

    this.memory = new MemoryManager({
      store: this.store,
      emitEvent: (evt) => this.emitStreamEvent(evt),
      projectOf: (workspacePath) => this.worktreeManager.findOriginWorkspace(workspacePath) ?? workspacePath
    })
    // Conversations working in a branch of their own take the trust and memories of their folder
    for (const conv of this.store.listConversations()) {
      if (conv.isolation) this.worktreeManager.rememberOrigin(conv.workspacePath, conv.isolation.baseWorkspacePath)
    }

    this.computerController = new ComputerController(
      opts.windowDriver ?? new WindowsDriver(),
      (state) => this.emitStreamEvent({ type: 'computer:changed', state }),
      (id) => this.store.getConversation(id)?.mode === 'normal',
      opts.computerShortcut,
      (id) => { void this.orchestrator.abortConversation(id).catch(() => {}) }
    )

    this.orchestrator = new AgentOrchestrator({
      computerController: this.computerController,
      listCurrentAccounts: () => this.accountPoolAdapter?.listAccounts?.() ?? this.store.listAccounts(),
      dataDir: this.dataDir,
      store: this.store,
      transport: this.transport,
      browserController: this.browserController,
      toolRegistry: this.toolRegistry,
      customizationLoader: this.customizationLoader,
      mcpHostManager: this.mcpHostManager,
      taskManager: this.taskManager,
      scheduleManager: this.scheduleManager,
      worktreeManager: this.worktreeManager,
      swarmService: this.swarmService,
      compactor: this.compactor,
      emitEvent: (evt) => this.emitStreamEvent(evt),
      transportRetryDelayMs: opts.transportRetryDelayMs,
      maxReactIterationsPerRun: opts.maxReactIterationsPerRun,
      verificationWaitMs: opts.verificationWaitMs,
      autoCheckBaselineTimeoutMs: opts.autoCheckBaselineTimeoutMs,
      autoCheckTimeoutMs: opts.autoCheckTimeoutMs,
      snapshotManager: this.snapshotManager,
      pageCheckSettleMs: opts.pageCheckSettleMs,
      memory: this.memory,
      commandSandbox: this.commandSandbox
    })

    this.registerAllTools()
    this.scheduleManager.restoreActiveSchedules()

    // Ensure at least one default Google Account profile exists for zero-config startup
    if (this.store.listAccounts().length === 0 && !this.accountPoolAdapter?.listAccounts?.().length) {
      const defaultId = 'default'
      this.store.upsertAccount({
        id: defaultId,
        label: 'Primary Google Account',
        partition: `persist:gemini-acct-${defaultId}`,
        status: 'unauthenticated',
        activeSlots: 0,
        maxConcurrency: this.store.getAntiBanPolicy().maxConcurrentPerAccount,
        totalTurns: 0,
        createdAt: new Date().toISOString()
      })
    }
  }

  private registerAllTools(): void {
    this.toolRegistry.registerBuiltin(this.computerController.tool())
    this.toolRegistry.registerBuiltins(
      createFileSystemTools({
        store: this.store,
        snapshotManager: this.snapshotManager,
        onArtifactUpserted: (artifact) => {
          this.emitStreamEvent({ type: 'artifact:upserted', artifact })
        }
      })
    )

    this.toolRegistry.registerBuiltins(createSearchTools())
    this.toolRegistry.registerBuiltins(
      createMemoryTools({
        store: this.store,
        memory: this.memory,
        onAgentChanged: (conversationId) => this.orchestrator.noteAgentChangedMemory(conversationId)
      })
    )
    this.toolRegistry.registerBuiltins(
      createWebAndSkillTools({ customizationLoader: this.customizationLoader })
    )
    this.toolRegistry.registerBuiltins(createTerminalTools(this.taskManager))

    this.toolRegistry.registerBuiltins(
      createFlowControlTools({
        store: this.store,
        onFocusUpdated: (conversationId, focusText) => {
          this.emitStreamEvent({ type: 'focus:updated', conversationId, focusText })
        },
        onStepsUpdated: (conversationId, steps) => {
          this.emitStreamEvent({ type: 'steps:updated', conversationId, steps })
        }
      })
    )

    this.toolRegistry.registerBuiltins(
      createScheduleAndWorkflowTools({
        scheduleManager: this.scheduleManager,
        taskManager: this.taskManager,
        dataDir: this.dataDir
      })
    )

    this.toolRegistry.registerBuiltins(createBrowserTools(this.browserController, this.dataDir))

    this.toolRegistry.registerBuiltins(
      createSubagentTools({
        store: this.store,
        delegate: this.orchestrator
      })
    )

    this.toolRegistry.registerBuiltins(this.swarmService.createSwarmTools())
    this.toolRegistry.registerBuiltins(this.mcpHostManager.createMcpBridgeBuiltinTools())

    this.toolRegistry.setDynamicMcpToolsProvider(() =>
      this.mcpHostManager.getConnectedMcpTools()
    )
  }

  public emitStreamEvent(event: AgentStreamEvent): void {
    this.eventBus.emit('stream-event', event)
    if (event.type === 'accounts:updated') {
      for (const profile of event.accounts) {
        if (profile.status === 'ready' && !profile.webPending) this.orchestrator?.onGoalAccountReady(profile.id)
      }
    }
  }

  public subscribeStreamEvents(listener: (event: AgentStreamEvent) => void): () => void {
    this.eventBus.on('stream-event', listener)
    return () => {
      this.eventBus.off('stream-event', listener)
    }
  }

  // ============================================================================
  // Workspace & Conversations API
  // ============================================================================

  public async listConversations(): Promise<ConversationSummary[]> {
    return this.store.listConversations()
  }

  public async createConversation(opts: {
    workspacePath?: string
    title?: string
    model?: GeminiModelTier
    mode?: SlashCommandMode
    isolated?: boolean
    /** No folder of the user's: the conversation works in a scratch folder of its own */
    scratch?: boolean
  }): Promise<ConversationSummary> {
    const id = `conv_${randomUUID().slice(0, 12)}`
    let ws = resolve(opts.workspacePath || this.defaultWorkspacePath)
    let isolation: ConversationIsolation | undefined
    const scratch = opts.mode === 'chat' || opts.scratch
    if (scratch) {
      ws = this.scratchFolderOf(id)
      mkdirSync(ws, { recursive: true })
    } else if (opts.isolated) {
      const branch = await this.allocateBranch(id, ws)
      isolation = branch.isolation
      ws = branch.workspacePath
    }
    const created = this.store.createConversation({
      id,
      title: opts.title?.trim() || 'New Conversation',
      workspacePath: ws,
      model: opts.model ?? DEFAULT_WEB_MODEL,
      mode: opts.mode ?? 'normal',
      isolation,
      ...(scratch ? { scratch: true } : {})
    })

    if (opts.mode === 'swarm') {
      this.swarmService.ensureSwarmForConversation({
        conversationId: id,
        title: created.summary.title,
        workspacePath: ws,
        coordinatorModel: created.summary.model
      })
    }

    const latest = this.store.getConversation(id)!
    this.emitStreamEvent({ type: 'conversation:updated', conversation: latest })
    return latest
  }

  public async getMessagePage(conversationId: string, cursor: MessageCursor): Promise<MessagePage> {
    return this.store.messagePage(conversationId, cursor)
  }

  public async getConversationDetail(conversationId: string): Promise<{
    conversation: ConversationSummary
    messages: ChatMessageRecord[]
    hasEarlierMessages: boolean
    previousUserMessage?: ChatMessageRecord
    artifacts: ReturnType<SqliteStore['listArtifacts']>
    snapshots: ReturnType<SqliteStore['listSnapshots']>
    tasks: ReturnType<TerminalTaskManager['listTasks']>
    schedules: ReturnType<SqliteStore['listSchedules']>
    subagents: ReturnType<SqliteStore['listSubagents']>
    swarm?: ReturnType<SqliteStore['getSwarmSessionState']> extends infer T
      ? Exclude<T, null>
      : never
    budget?: TaskBudget
    pendingQuestion?: ReturnType<AgentOrchestrator['getPendingQuestionForConversation']>
    pendingApprovals?: PendingApprovalRequest[]
  }> {
    const conv = this.store.getConversation(conversationId)
    if (!conv) {
      throw new Error(`Conversation "${conversationId}" not found.`)
    }
    const swarm = conv.swarmId
      ? (this.store.getSwarmSessionState(conv.swarmId) ?? undefined)
      : undefined

    const page = this.store.messagePage(conversationId)
    return {
      conversation: conv,
      messages: page.messages,
      hasEarlierMessages: page.hasEarlier,
      previousUserMessage: page.hasEarlier && !page.messages.some(m => m.role === 'user')
        ? this.store.lastUserMessage(conversationId) : undefined,
      artifacts: this.store.listArtifacts(conversationId),
      snapshots: this.store.listSnapshots(conversationId),
      tasks: this.taskManager.listTasks(conversationId),
      schedules: this.store.listSchedules(conversationId),
      subagents: this.store.listSubagents(conversationId),
      swarm,
      budget: this.orchestrator.getTaskBudget(conversationId),
      pendingQuestion: this.orchestrator.getPendingQuestionForConversation(conversationId),
      pendingApprovals: this.orchestrator.listPendingApprovals(conversationId)
    }
  }

  /** A Git worktree on a branch of its own for a conversation, or a copy of a folder without Git */
  private async allocateBranch(
    conversationId: string,
    baseWorkspacePath: string
  ): Promise<{ workspacePath: string; isolation: ConversationIsolation }> {
    const base = resolve(baseWorkspacePath)
    let isFolder = false
    try {
      isFolder = statSync(base).isDirectory()
    } catch {
      // missing
    }
    if (!isFolder) throw new Error(`找不到这个文件夹，没法开独立分支：${base}`)
    const scope = conversationId.replace(/^conv_/, '')
    const allocated = await this.worktreeManager.allocateWorkspace({
      baseWorkspacePath: base,
      scopeId: scope,
      agentName: 'chat',
      mode: 'branch',
      branchName: `gda-chat/${scope}`
    })
    return {
      workspacePath: allocated.effectiveWorkspacePath,
      isolation: {
        baseWorkspacePath: base,
        createdAt: new Date().toISOString(),
        ...(allocated.branchName ? { branchName: allocated.branchName } : {})
      }
    }
  }

  private requireBranchReady(conversationId: string): void {
    if (this.branchStarts.has(conversationId)) throw new Error('正在准备独立分支，请稍后再试。')
  }

  /** The destination is deterministic: two concurrent allocations could replace the same copy. */
  public startConversationBranch(conversationId: string): Promise<ConversationSummary> {
    const existing = this.branchStarts.get(conversationId)
    if (existing) return existing
    const pending = this.startConversationBranchNow(conversationId)
      .finally(() => this.branchStarts.delete(conversationId))
    this.branchStarts.set(conversationId, pending)
    return pending
  }

  private async startConversationBranchNow(conversationId: string): Promise<ConversationSummary> {
    const conv = this.store.getConversation(conversationId)
    if (!conv) throw new Error(`Conversation "${conversationId}" not found.`)
    if (conv.mode === 'chat') throw new Error('普通聊天不使用工作区，请新建 Agent 任务。')
    if (conv.isolation) return conv
    if (this.store.countMessages(conversationId) > 0 || this.orchestrator.isConversationRunning(conversationId)) {
      throw new Error('这个对话已经开始了，只有新对话能开在独立分支里。')
    }
    const branch = await this.allocateBranch(conversationId, conv.workspacePath)
    const updated = this.store.updateConversation(conversationId, {
      workspacePath: branch.workspacePath,
      isolation: branch.isolation
    })
    if (!updated) throw new Error(`Conversation "${conversationId}" not found.`)
    this.emitStreamEvent({ type: 'conversation:updated', conversation: updated })
    return updated
  }

  /** A conversation that works in a branch of its own, or an error saying it does not */
  private requireIsolated(conversationId: string): ConversationSummary & { isolation: ConversationIsolation } {
    const conv = this.store.getConversation(conversationId)
    if (!conv) throw new Error(`Conversation "${conversationId}" not found.`)
    if (!conv.isolation) throw new Error('这个对话没有独立分支。')
    return conv as ConversationSummary & { isolation: ConversationIsolation }
  }

  private async mergeBranch(
    conv: ConversationSummary & { isolation: ConversationIsolation },
    dryRun: boolean
  ): Promise<ConversationMergeResult> {
    const res = await this.worktreeManager.mergeWorkspaceToBase({
      baseWorkspacePath: conv.isolation.baseWorkspacePath,
      effectiveWorkspacePath: conv.workspacePath,
      branchName: conv.isolation.branchName,
      workerName: conv.title || 'conversation',
      dryRun
    })
    return {
      ok: res.ok,
      dryRun: res.dryRun,
      changedFiles: res.changedFiles.map((f) => ({ status: f.status, relativePath: f.relativePath })),
      conflicts: res.conflicts,
      message: res.message
    }
  }

  /**
   * Whether the branch holds changes its folder does not have: every changed file is compared with
   * the folder's copy, so work merged before (by git merge or by copying) does not count
   */
  private async branchHasUnmergedWork(conv: ConversationSummary & { isolation: ConversationIsolation }): Promise<boolean> {
    if (!existsSync(conv.workspacePath)) return false
    const preview = await this.mergeBranch(conv, true)
    for (const change of preview.changedFiles) {
      const inBranch = join(conv.workspacePath, change.relativePath)
      const inBase = join(conv.isolation.baseWorkspacePath, change.relativePath)
      if (change.status === 'deleted') {
        if (existsSync(inBase)) return true
        continue
      }
      try {
        const [a, b] = await Promise.all([readFile(inBranch), readFile(inBase)])
        if (!a.equals(b)) return true
      } catch {
        return true
      }
    }
    return false
  }

  public async previewConversationMerge(conversationId: string): Promise<ConversationMergeResult> {
    return this.mergeBranch(this.requireIsolated(conversationId), true)
  }

  public async mergeConversationBranch(
    conversationId: string
  ): Promise<{ result: ConversationMergeResult; conversation: ConversationSummary }> {
    const conv = this.requireIsolated(conversationId)
    if (this.orchestrator.isConversationRunning(conversationId)) {
      throw new Error('这个对话还在运行，等它停下再合并。')
    }
    const result = await this.mergeBranch(conv, false)
    let latest = conv as ConversationSummary
    if (result.changedFiles.length > 0) {
      latest =
        this.store.updateConversation(conversationId, {
          isolation: { ...conv.isolation, mergedAt: new Date().toISOString() }
        }) ?? latest
      this.orchestrator.queueLeadNotice(
        conversationId,
        `[Branch Merged] The user merged the changes of this conversation's branch into ${conv.isolation.baseWorkspacePath}${
          result.conflicts.length > 0 ? `, except these files, which were changed there too: ${result.conflicts.join(', ')}` : ''
        }. You keep working in the branch.`
      )
      this.emitStreamEvent({ type: 'conversation:updated', conversation: latest })
    }
    return { result, conversation: latest }
  }

  public async discardConversationBranch(conversationId: string): Promise<ConversationSummary> {
    const conv = this.requireIsolated(conversationId)
    if (this.orchestrator.isConversationRunning(conversationId)) {
      throw new Error('这个对话还在运行，等它停下再丢弃分支。')
    }
    await this.removeBranch(conv)
    const base = conv.isolation.baseWorkspacePath
    const updated = this.store.updateConversation(conversationId, { workspacePath: base, isolation: null })
    if (!updated) throw new Error(`Conversation "${conversationId}" not found.`)
    this.orchestrator.notifyWorkspaceSwitched(conversationId, base)
    this.orchestrator.queueLeadNotice(
      conversationId,
      `[Branch Discarded] The user threw this conversation's branch away, with every change in it. You now work in ${base} itself.`
    )
    this.emitStreamEvent({ type: 'conversation:updated', conversation: updated })
    return updated
  }

  /** Ends what still runs in the branch's folder, then removes the folder and the branch */
  private async removeBranch(conv: ConversationSummary & { isolation: ConversationIsolation }): Promise<void> {
    for (const task of this.taskManager.listTasks(conv.id)) {
      if (task.status === 'running') await this.taskManager.killTask(task.taskId).catch(() => {})
    }
    await this.worktreeManager.cleanupWorkspace({
      baseWorkspacePath: conv.isolation.baseWorkspacePath,
      effectiveWorkspacePath: conv.workspacePath,
      mode: 'branch'
    })
    if (conv.isolation.branchName) {
      await this.worktreeManager.deleteOwnBranch(conv.isolation.baseWorkspacePath, conv.isolation.branchName)
    }
  }

  public async deleteConversation(conversationId: string): Promise<void> {
    this.requireBranchReady(conversationId)
    const isolated = this.store.getConversation(conversationId)?.isolation
      ? this.requireIsolated(conversationId)
      : undefined
    await this.abortConversation(conversationId)
    for (const sched of this.store.listSchedules(conversationId)) {
      if (sched.status === 'active') {
        this.scheduleManager.cancelSchedule(sched.jobId)
      }
    }
    for (const task of this.taskManager.listTasks(conversationId)) {
      if (task.status === 'running') {
        await this.taskManager.killTask(task.taskId)
      }
    }
    // Its own branch goes with it, unless it holds work the folder does not have yet: that stays
    // (the Git branch in the folder's repository, or the copy in the app's data folder)
    if (isolated && !(await this.branchHasUnmergedWork(isolated).catch(() => true))) {
      await this.removeBranch(isolated).catch((err) => console.warn('[Branch] could not remove:', err))
    }
    this.store.deleteConversation(conversationId)
    this.orchestrator.forgetConversation(conversationId)
    // A conversation without a folder of the user's: its scratch folder goes with it
    const scratch = this.scratchFolderOf(conversationId)
    if (existsSync(scratch)) {
      await rm(scratch, { recursive: true, force: true }).catch((err) => console.warn('[Scratch] could not remove:', err))
    }
  }

  /** Where a conversation without a folder of the user's works (in the app's data) */
  private scratchFolderOf(conversationId: string): string {
    return join(this.dataDir, 'scratch', conversationId.replace(/[^A-Za-z0-9_-]/g, '_'))
  }

  /**
   * Sets the folders a conversation works in besides its own: they must exist; the conversation's
   * own folder, folders inside it and repeats are left out. The agent is told at its next turn.
   */
  public async setConversationFolders(conversationId: string, folders: string[]): Promise<ConversationSummary> {
    const conv = this.store.getConversation(conversationId)
    if (!conv) throw new Error(`Conversation "${conversationId}" not found.`)
    if (conv.mode === 'chat') throw new Error('普通聊天不使用工作区，请新建 Agent 任务。')
    const own = resolve(conv.workspacePath)
    const key = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
    const picked: string[] = []
    for (const raw of folders) {
      const text = String(raw ?? '').trim()
      if (!text) continue
      const dir = resolve(text)
      let isFolder = false
      try {
        isFolder = statSync(dir).isDirectory()
      } catch {
        // missing
      }
      if (!isFolder) throw new Error(`找不到这个文件夹：${dir}`)
      if (isPathInside(dir, own)) continue
      if (picked.some((p) => key(p) === key(dir))) continue
      picked.push(dir)
    }
    if (picked.length > 8) throw new Error('一个对话最多再加 8 个文件夹。')
    const before = conv.extraFolders ?? []
    const same = before.length === picked.length && before.every((p, i) => key(p) === key(picked[i]!))
    if (same) return conv
    const updated = this.store.updateConversation(conversationId, { extraFolders: picked.length > 0 ? picked : null })
    if (!updated) throw new Error(`Conversation "${conversationId}" not found.`)
    this.orchestrator.queueLeadNotice(
      conversationId,
      picked.length > 0
        ? `[Folders Updated] The user changed the folders of this conversation. Besides the workspace root you also work in: ${picked.join(', ')}. File tools may change files there; commands in the command sandbox may only change the workspace root (run one outside the sandbox when it must change files in these folders).`
        : `[Folders Updated] The user removed the extra folders of this conversation: work only in the workspace root now.`
    )
    this.emitStreamEvent({ type: 'conversation:updated', conversation: updated })
    return updated
  }

  public async updateConversationWorkspace(
    conversationId: string,
    workspacePath: string
  ): Promise<ConversationSummary> {
    this.requireBranchReady(conversationId)
    const existing = this.store.getConversation(conversationId)
    if (!existing) {
      throw new Error(`Conversation "${conversationId}" not found.`)
    }
    if (existing.mode === 'chat') throw new Error('普通聊天不使用工作区，请新建 Agent 任务。')
    if (this.computerController.owner === conversationId) await this.abortConversation(conversationId)
    const rawTrimmed = workspacePath.trim()
    if (!rawTrimmed) {
      throw new Error('workspacePath cannot be empty.')
    }
    if (existing.isolation) {
      throw new Error('这个对话在独立分支里，先合并或丢弃分支，再换文件夹。')
    }

    let resolvedWs = resolve(rawTrimmed)
    if (existsSync(resolvedWs)) {
      try {
        const st = statSync(resolvedWs)
        if (st.isFile()) {
          resolvedWs = dirname(resolvedWs)
        }
      } catch {
        // keep resolvedWs
      }
    }

    const updated = this.store.updateConversation(conversationId, {
      workspacePath: resolvedWs,
      // A folder of the user's now: no longer a conversation without one
      ...(existing.scratch ? { scratch: false } : {}),
      // An extra folder that is now the conversation's own (or inside it) is no longer extra
      ...(existing.extraFolders?.some((f) => isPathInside(f, resolvedWs))
        ? { extraFolders: existing.extraFolders.filter((f) => !isPathInside(f, resolvedWs)) }
        : {})
    })
    if (!updated) {
      throw new Error(`Failed to update workspace for conversation "${conversationId}".`)
    }

    // Sync any swarm members in `inherit` workspace mode (including coordinator) to the new workspace root
    if (updated.swarmId) {
      const members = this.store.listSwarmMembers(updated.swarmId)
      let swarmChanged = false
      for (const mem of members) {
        if (mem.workspaceMode === 'inherit' && mem.effectiveWorkspacePath !== resolvedWs) {
          this.store.upsertSwarmMember({
            ...mem,
            effectiveWorkspacePath: resolvedWs
          })
          swarmChanged = true
        }
      }
      if (swarmChanged) {
        const latestSwarm = this.store.getSwarmSessionState(updated.swarmId)
        if (latestSwarm) {
          this.emitStreamEvent({ type: 'swarm:updated', swarm: latestSwarm })
        }
      }
    }

    if (existing.workspacePath !== resolvedWs) {
      this.orchestrator.notifyWorkspaceSwitched(conversationId, resolvedWs)
      void this.mcpHostManager.refreshConfigs(resolvedWs).catch(() => {})
    }

    this.emitStreamEvent({ type: 'conversation:updated', conversation: updated })
    return updated
  }

  public async saveClipboardImage(
    dataUrl: string,
    suggestedName?: string
  ): Promise<AttachmentPayload> {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(dataUrl)
    if (!match) {
      throw new Error('Invalid image data URL from clipboard.')
    }
    const mimeType = match[1]!
    const b64 = match[2]!
    const subType = mimeType.split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'
    const ext = `.${subType.replace(/[^a-z0-9]/gi, '') || 'png'}`
    const uploadDir = join(this.dataDir, 'clipboard-uploads')
    mkdirSync(uploadDir, { recursive: true })
    const cleanName =
      suggestedName?.trim().replace(/[^a-zA-Z0-9._-]/g, '_') ||
      `clipboard_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`
    const finalName = cleanName.endsWith(ext) ? cleanName : `${cleanName}${ext}`
    const filePath = join(uploadDir, finalName)
    writeFileSync(filePath, Buffer.from(b64, 'base64'))
    return {
      filePath,
      mimeType,
      displayName: finalName
    }
  }

  // ============================================================================
  // Prompting & Flow Control API
  // ============================================================================

  public async sendUserMessage(opts: {
    conversationId: string
    text: string
    attachments?: AttachmentPayload[]
    model?: GeminiModelTier
    mentions?: MessageMention[]
  }): Promise<void> {
    const { mentions, ...message } = opts
    this.requireBranchReady(opts.conversationId)
    if (this.modelChecks.has(opts.conversationId)) throw new Error('正在核对模型，请稍后再发。')
    if (mentions && mentions.length > 0) {
      const conv = this.store.getConversation(opts.conversationId)
      if (!conv) throw new Error(`Conversation "${opts.conversationId}" not found.`)
      if (conv.mode === 'chat') throw new Error('普通聊天不展开本地引用，请直接输入文字或添加附件。')
      const notice = await describeMentions(
        {
          workspacePath: conv.workspacePath,
          conversationTitle: (id) => this.store.getConversation(id)?.title ?? null,
          listMessages: (id) => this.store.listMessages(id)
        },
        mentions
      )
      if (notice) this.orchestrator.queueLeadNotice(opts.conversationId, notice)
    }
    await this.orchestrator.sendUserMessage(message)
  }

  /** Past messages whose text contains the query, newest first (for the search in the palette) */
  public async searchMessages(query: string): Promise<MessageSearchHit[]> {
    const q = query.trim()
    if (q.length < 1) return []
    return this.store.searchMessages(q, 60).map((m) => ({
      conversationId: m.conversationId,
      messageId: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      snippet: searchSnippet(m.content, q),
      createdAt: m.createdAt
    }))
  }

  /** Files and folders for the @ menu (no folder: the default one new conversations get) */
  public async listMentionCandidates(workspacePath: string, query: string): Promise<MentionCandidate[]> {
    return listMentionCandidates(workspacePath.trim() || this.defaultWorkspacePath, query)
  }

  public async computer(request: ComputerRequest): Promise<ComputerWindow[]> {
    if ((request.action === 'start' || request.action === 'resume') &&
        this.orchestrator.listActivity().running.some((item) => item.conversationId === request.conversationId)) {
      throw new Error('请等当前任务结束后再启用电脑操作。')
    }
    const interrupt = (request.action === 'stop' || request.action === 'pause') &&
      request.conversationId === this.computerController.owner
    const result = this.computerController.control(request)
    if (interrupt) await this.orchestrator.abortConversation(request.conversationId)
    return result
  }

  public async abortConversation(conversationId: string): Promise<void> {
    this.computerController.stop(conversationId)
    await this.orchestrator.abortConversation(conversationId)
  }

  public async compactConversation(conversationId: string): Promise<void> {
    await this.orchestrator.compactConversation(conversationId)
  }

  public async answerQuestion(
    requestId: string,
    answers: Record<string, string>
  ): Promise<void> {
    await this.orchestrator.answerQuestion(requestId, answers)
  }

  public async approveArtifactPlan(artifactId: string, feedback?: string): Promise<void> {
    await this.orchestrator.approveArtifactPlan(artifactId, feedback)
  }

  public async commentOnArtifact(
    artifactId: string,
    comments: ArtifactComment[],
    intent: ArtifactCommentIntent
  ): Promise<void> {
    await this.orchestrator.commentOnArtifact(artifactId, comments, intent)
  }

  public async respondToApproval(requestId: string, decision: ApprovalDecision): Promise<void> {
    await this.orchestrator.respondToApproval(requestId, decision)
  }

  public async getExecutionPolicy(): Promise<ExecutionPolicySettings> {
    return this.store.getExecutionPolicy()
  }

  public async updateExecutionPolicy(
    patch: Partial<ExecutionPolicySettings>
  ): Promise<ExecutionPolicySettings> {
    const before = this.store.getExecutionPolicy().trustedWorkspaces
    const next = this.store.updateExecutionPolicy(patch)
    // A check that could not run (asked first, or stopped by the sandbox) may run now
    this.orchestrator.onAutoCheckSettingsChanged()
    // Servers started from a workspace that just lost trust stop now, not at the next restart
    const revoked = before.filter((root) => !isWorkspaceTrusted(root, next.trustedWorkspaces))
    if (revoked.length > 0) {
      await this.mcpHostManager
        .disconnectServersFromSources(
          (sourcePath) =>
            revoked.some((root) => isPathInside(sourcePath, root)) &&
            !this.customizationLoader.isWorkspaceTrusted(sourcePath)
        )
        .catch(() => [])
    }
    return next
  }

  public async getSandboxStatus(): Promise<SandboxStatus> {
    return this.commandSandbox.status()
  }

  public async cleanupSandbox(): Promise<SandboxCleanupResult> {
    return this.commandSandbox.cleanup()
  }

  public async getAutoCheckSettings(): Promise<AutoCheckSettings> {
    return this.store.getAutoCheckSettings()
  }

  public async updateAutoCheckSettings(patch: Partial<AutoCheckSettings>): Promise<AutoCheckSettings> {
    const next = this.store.updateAutoCheckSettings(patch)
    this.orchestrator.onAutoCheckSettingsChanged()
    return next
  }

  public async describeWorkspaceCheck(workspacePath: string): Promise<WorkspaceCheckDescription> {
    return this.orchestrator.describeWorkspaceCheck(workspacePath)
  }

  // ============================================================================
  // Remembered lessons
  // ============================================================================

  public async listMemories(): Promise<MemoryEntry[]> {
    return this.memory.listAll()
  }

  public async addMemory(input: { scope: MemoryScope; workspacePath?: string; content: string }): Promise<MemoryEntry> {
    const scope: MemoryScope = input.scope === 'global' ? 'global' : 'workspace'
    const workspacePath = input.workspacePath?.trim() || this.defaultWorkspacePath
    const outcome = this.memory.remember({ workspacePath, scope, content: input.content, source: 'user' })
    if (outcome.status === 'rejected') throw new Error(outcome.reason)
    return outcome.entry
  }

  public async updateMemory(id: string, content: string): Promise<MemoryEntry> {
    return this.memory.update(id, content)
  }

  public async deleteMemory(id: string): Promise<void> {
    this.memory.forget(id)
  }

  public async getMemorySettings(): Promise<MemorySettings> {
    return this.store.getMemorySettings()
  }

  public async updateMemorySettings(patch: Partial<MemorySettings>): Promise<MemorySettings> {
    const next = this.store.updateMemorySettings(patch)
    this.emitStreamEvent({ type: 'memory:changed' })
    return next
  }

  /** Switches an existing conversation's mode (fast / plan / swarm / goal) */
  public async setConversationMode(conversationId: string, mode: SlashCommandMode): Promise<ConversationSummary> {
    if (mode !== 'normal' && this.computerController.owner === conversationId) await this.abortConversation(conversationId)
    return this.orchestrator.setConversationMode(conversationId, mode)
  }

  // ============================================================================
  // Task Overview & Notifications API
  // ============================================================================

  /** What is running or waiting for the user in every conversation */
  public async getActivityOverview(): Promise<ActivitySnapshot> {
    const known = new Set(this.store.listConversations().map((c) => c.id))
    const live = this.orchestrator.listActivity()
    return {
      running: live.running.filter((r) => known.has(r.conversationId)),
      approvals: live.approvals.filter((r) => known.has(r.conversationId)),
      questions: live.questions.filter((r) => known.has(r.conversationId)),
      tasks: this.taskManager.listTasks().filter((t) => known.has(t.conversationId)),
      schedules: this.store.listSchedules().filter((s) => known.has(s.conversationId))
    }
  }

  public async getNotificationSettings(): Promise<NotificationSettings> {
    return this.store.getNotificationSettings()
  }

  public async updateNotificationSettings(patch: Partial<NotificationSettings>): Promise<NotificationSettings> {
    return this.store.updateNotificationSettings(patch)
  }

  // ============================================================================
  // File Snapshots, Background Tasks & Schedules API
  // ============================================================================

  public async rollbackToSnapshot(
    snapshotId: string,
    options?: { force?: boolean }
  ): Promise<SnapshotRollbackResult> {
    const snap = this.store.getSnapshot(snapshotId)
    const result = await this.snapshotManager.rollbackToSnapshot(snapshotId, { force: options?.force === true })
    if (snap && result.status === 'reverted') {
      const file = this.describeFileForAgent(snap.conversationId, snap.filePath)
      this.orchestrator.queueLeadNotice(
        snap.conversationId,
        isUndoSnapshot(snap)
          ? `[User Restored] The user re-applied a change to ${file} that had been undone. The file now contains it again.`
          : `[User Reverted] The user undid your change to ${file}${
              result.keptLaterEdits ? ' (later edits to the file were kept)' : ''
            }. Do not redo it unless the user asks for it.`
      )
    }
    return result
  }

  /** Undoes one hunk of a recorded change; the rest of the change stays in the file */
  public async revertSnapshotHunk(snapshotId: string, hunkIndex: number): Promise<SnapshotRollbackResult> {
    const snap = this.store.getSnapshot(snapshotId)
    const result = await this.snapshotManager.revertHunk(snapshotId, hunkIndex)
    if (snap && result.status === 'reverted') {
      this.orchestrator.queueLeadNotice(
        snap.conversationId,
        `[User Reverted] The user undid one part (hunk ${hunkIndex + 1}) of your change to ${this.describeFileForAgent(
          snap.conversationId,
          snap.filePath
        )}; the rest of that change stays. Read the file before editing it again, and do not redo that part unless the user asks.`
      )
    }
    return result
  }

  /** A file as the agent knows it: relative to the conversation's workspace when inside it */
  private describeFileForAgent(conversationId: string, filePath: string): string {
    const ws = this.store.getConversation(conversationId)?.workspacePath
    const rel = ws ? relative(ws, filePath) : ''
    const shown = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : filePath
    return `"${shown.replace(/\\/g, '/')}"`
  }

  public async killTask(taskId: string): Promise<void> {
    await this.taskManager.killTask(taskId)
  }

  public async sendTaskInput(taskId: string, input: string): Promise<void> {
    await this.taskManager.sendTaskInput(taskId, input)
  }

  public async cancelSchedule(jobId: string): Promise<void> {
    this.scheduleManager.cancelSchedule(jobId)
  }

  // ============================================================================
  // Multi-Account Anti-Ban Pool & Live Gemini Drawer API
  // ============================================================================

  public async listAccounts(): Promise<{
    accounts: GoogleAccountProfile[]
    policy: AntiBanPolicyConfig
    slots: LiveSlotDescriptor[]
  }> {
    const externalList = this.accountPoolAdapter?.listAccounts?.()
    if (externalList && externalList.length > 0) {
      this.store.saveAllAccounts(externalList)
    }
    return {
      accounts: externalList ?? this.store.listAccounts(),
      policy: this.store.getAntiBanPolicy(),
      slots: this.transport.listLiveSlots()
    }
  }

  public async addAccount(label: string): Promise<GoogleAccountProfile> {
    const cleanLabel = label.trim() || `Google Account #${this.store.listAccounts().length + 1}`
    let created: GoogleAccountProfile
    if (this.accountPoolAdapter?.addAccount) {
      created = await this.accountPoolAdapter.addAccount(cleanLabel)
      this.store.upsertAccount(created)
    } else {
      const id = `acct_${randomUUID().slice(0, 8)}`
      created = this.store.upsertAccount({
        id,
        label: cleanLabel,
        partition: `persist:gemini-acct-${id}`,
        status: 'unauthenticated',
        activeSlots: 0,
        maxConcurrency: this.store.getAntiBanPolicy().maxConcurrentPerAccount,
        totalTurns: 0,
        createdAt: new Date().toISOString()
      })
    }

    const all = this.accountPoolAdapter?.listAccounts?.() ?? this.store.listAccounts()
    this.emitStreamEvent({
      type: 'accounts:updated',
      accounts: all,
      slots: this.transport.listLiveSlots()
    })
    return created
  }

  public async removeAccount(accountId: string): Promise<void> {
    if (this.accountPoolAdapter?.removeAccount) {
      await this.accountPoolAdapter.removeAccount(accountId)
    }
    this.store.deleteAccount(accountId)
    const all = this.accountPoolAdapter?.listAccounts?.() ?? this.store.listAccounts()
    this.emitStreamEvent({
      type: 'accounts:updated',
      accounts: all,
      slots: this.transport.listLiveSlots()
    })
  }

  public async verifyAccountLogin(accountId: string): Promise<GoogleAccountProfile> {
    const authRes = await this.transport.checkAccountAuth(accountId)
    // In the desktop app the live transport owns the pool and has already persisted + emitted
    // its effective status (e.g. a cooldown must not be overwritten by a successful login check).
    const pooled = this.accountPoolAdapter?.listAccounts?.().find(a => a.id === accountId)
    if (pooled) return pooled
    const existing = this.store.getAccount(accountId)
    const updated = this.store.upsertAccount({
      id: accountId,
      label: existing?.label ?? accountId,
      email: authRes.email ?? existing?.email,
      partition: existing?.partition ?? `persist:gemini-acct-${accountId}`,
      status: authRes.authenticated ? 'ready' : 'unauthenticated',
      activeSlots: existing?.activeSlots ?? 0,
      maxConcurrency:
        existing?.maxConcurrency ?? this.store.getAntiBanPolicy().maxConcurrentPerAccount,
      totalTurns: existing?.totalTurns ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      createdAt: existing?.createdAt ?? new Date().toISOString()
    })

    const all = this.accountPoolAdapter?.listAccounts?.() ?? this.store.listAccounts()
    this.emitStreamEvent({
      type: 'accounts:updated',
      accounts: all,
      slots: this.transport.listLiveSlots()
    })
    return updated
  }

  public async loginWithSystemBrowser(accountId: string): Promise<GoogleAccountProfile> {
    if (!this.transport.loginWithSystemBrowser) {
      throw new Error('Current transport does not support external browser session import.')
    }
    const res = await this.transport.loginWithSystemBrowser(accountId)
    const pooled = this.accountPoolAdapter?.listAccounts?.().find(a => a.id === accountId)
    if (pooled) return pooled
    const existing = this.store.getAccount(accountId)
    const updated = this.store.upsertAccount({
      id: accountId,
      label: existing?.label ?? accountId,
      email: res.email ?? existing?.email,
      partition: existing?.partition ?? `persist:gemini-acct-${accountId}`,
      status: res.authenticated ? 'ready' : 'unauthenticated',
      activeSlots: existing?.activeSlots ?? 0,
      maxConcurrency:
        existing?.maxConcurrency ?? this.store.getAntiBanPolicy().maxConcurrentPerAccount,
      totalTurns: existing?.totalTurns ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      createdAt: existing?.createdAt ?? new Date().toISOString()
    })

    const all = this.accountPoolAdapter?.listAccounts?.() ?? this.store.listAccounts()
    this.emitStreamEvent({
      type: 'accounts:updated',
      accounts: all,
      slots: this.transport.listLiveSlots()
    })
    return updated
  }

  public async resetAccountSession(accountId: string): Promise<GoogleAccountProfile> {
    if (this.transport.resetAccountSession) {
      await this.transport.resetAccountSession(accountId)
    }
    const existing = this.store.getAccount(accountId)
    const updated = this.store.upsertAccount({
      id: accountId,
      label: existing?.label ?? accountId,
      email: existing?.email,
      partition: existing?.partition ?? `persist:gemini-acct-${accountId}`,
      status: 'unauthenticated',
      activeSlots: 0,
      maxConcurrency:
        existing?.maxConcurrency ?? this.store.getAntiBanPolicy().maxConcurrentPerAccount,
      totalTurns: existing?.totalTurns ?? 0,
      lastUsedAt: existing?.lastUsedAt,
      createdAt: existing?.createdAt ?? new Date().toISOString()
    })

    const all = this.accountPoolAdapter?.listAccounts?.() ?? this.store.listAccounts()
    this.emitStreamEvent({
      type: 'accounts:updated',
      accounts: all,
      slots: this.transport.listLiveSlots()
    })
    return updated
  }

  private readonly modelChecks = new Set<string>()

  public async verifyWebModel(conversationId: string, model: GeminiModelTier): Promise<WebModelCheck> {
    this.requireBranchReady(conversationId)
    if (!this.transport.verifySessionModel) throw new Error('当前连接不支持网页档位核对。')
    const conv = this.store.getConversation(conversationId)
    if (!conv || !model || typeof model !== 'string' || model.length > 160) throw new Error('请先打开会话并选择模型。')
    if (this.modelChecks.has(conversationId) || this.orchestrator.isConversationRunning(conversationId)) {
      throw new Error('当前会话正忙，请稍后再核对。')
    }
    this.modelChecks.add(conversationId)
    let slotId: string | undefined
    try {
      const acquired = await this.transport.acquireSession({
        conversationId,
        ownerAgentId: 'model-check',
        preferredAccountId: conv.activeAccountId,
        resumeChatId: parseModelSpec(conv.model).baseModel === parseModelSpec(model).baseModel ? conv.geminiChatId : undefined,
        model
      })
      slotId = acquired.slotId
      return await this.transport.verifySessionModel(slotId)
    } finally {
      if (slotId) await this.transport.releaseSession(slotId, true).catch(() => {})
      this.modelChecks.delete(conversationId)
      this.emitStreamEvent({
        type: 'accounts:updated',
        accounts: this.accountPoolAdapter?.listAccounts?.() ?? this.store.listAccounts(),
        slots: this.transport.listLiveSlots()
      })
    }
  }

  public async discoverWebModels(accountId?: string): Promise<DiscoveredWebModel[]> {
    if (!this.transport.discoverAccountModels) return []
    const models = await this.transport.discoverAccountModels(accountId)
    if (models.length > 0) {
      this.emitStreamEvent({ type: 'models:discovered', models })
    }
    return models
  }

  public async updateAntiBanPolicy(
    patch: Partial<AntiBanPolicyConfig>
  ): Promise<AntiBanPolicyConfig> {
    const updated = this.store.updateAntiBanPolicy(patch)
    if (this.accountPoolAdapter?.syncPolicy) {
      await this.accountPoolAdapter.syncPolicy(updated)
    }
    return updated
  }

  public async toggleLiveDrawer(opts: {
    visible: boolean
    accountId?: string
    slotId?: string
    bounds?: { x: number; y: number; width: number; height: number }
  }): Promise<void> {
    await this.transport.openLiveDrawer(opts)
  }

  // ============================================================================
  // Customizations: MCP, Skills, Rules (~/.gemini/config bidirectional sync)
  // ============================================================================

  public async getCustomizations(workspacePath?: string): Promise<{
    mcpServers: McpServerStatus[]
    skills: SkillSummary[]
    rules: RuleSummary[]
    untrustedWorkspaceConfigs: string[]
  }> {
    const targetWs = workspacePath ? resolve(workspacePath) : this.defaultWorkspacePath
    const [mcpServers, skills, loadedRules] = await Promise.all([
      this.mcpHostManager.refreshConfigs(targetWs),
      this.customizationLoader.loadSkills(targetWs),
      this.customizationLoader.loadRules(targetWs)
    ])

    const rules: RuleSummary[] = loadedRules.map(({ fullContent: _f, ...summary }) => summary)
    const untrustedWorkspaceConfigs = this.customizationLoader.listUntrustedWorkspaceConfigFiles(targetWs)
    return { mcpServers, skills, rules, untrustedWorkspaceConfigs }
  }

  public async toggleMcpServer(
    name: string,
    enabled: boolean,
    pinnedActive?: boolean
  ): Promise<McpServerStatus[]> {
    return this.mcpHostManager.toggleServer(name, enabled, pinnedActive)
  }

  public async activateMcpServerNow(name: string): Promise<McpServerStatus> {
    return this.mcpHostManager.activateServer(name)
  }

  public async shutdown(): Promise<void> {
    this.scheduleManager.disposeAll()
    await this.computerController.dispose()
    this.swarmService.dispose()
    await this.orchestrator.dispose()
    await this.taskManager.killAllRunningTasks()
    await this.commandSandbox.releaseProfiles().catch(() => undefined)
    await this.mcpHostManager.disconnectAll()
    this.store.close()
  }
}

// Need ChatMessageRecord import for return type signature clarity
import type { ChatMessageRecord } from '@shared/index'
