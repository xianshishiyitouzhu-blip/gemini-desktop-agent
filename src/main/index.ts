import { version as desktopVersion } from '../../package.json'
import { CARE_ACTIONS, prepareProfile, profileCommand, ProfileError } from './db/profileCare'
import { basename, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Notification, shell } from 'electron'
import {
  COMPUTER_PAUSE_KEY,
  type ComputerRequest,
  IPC_CHANNELS,
  STREAM_EVENT_CHANNEL,
  cleanArtifactComments,
  type AntiBanPolicyConfig,
  type ApprovalDecision,
  type AttachmentPayload,
  type MessageMention,
  type AutoCheckSettings,
  type ExecutionPolicySettings,
  type GeminiModelTier,
  type GoogleAccountProfile,
  type NotificationDraft,
  type SlashCommandMode
} from '@shared/index'
import { createGeminiBridgeSuite, type GeminiBridgeSuite } from './bridge'
import { DesktopAgentRuntime, SqliteStore } from './runtime'
import { isAppNavigationUrl, isLaunchableFile } from './runtime/linkSafety'
import { RunNotifier } from './runtime/notifier'

// Give this distribution its own Chromium profile and singleton lock. A
// developer's generic Electron window must not inherit another app's login.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const profile = join(app.getPath('appData'), 'GeminiDesktopAgent')
  mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv'
}

function guessMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

let mainWindow: BrowserWindow | null = null
let bridgeSuite: GeminiBridgeSuite | null = null
let runtime: DesktopAgentRuntime | null = null
let isQuitting = false
const careSwitch = process.argv.find(arg => arg.startsWith('--gda-profile='))?.slice('--gda-profile='.length)
const maintenance = CARE_ACTIONS.find(action => action === careSwitch)
const stateDirectory = () => process.env.GDA_USER_DATA_DIR?.trim() || join(app.getPath('userData'), 'agent-data')
const isSmokeTest = process.argv.includes('--smoke-test') || process.env.GDA_SMOKE_TEST === '1'

/** Recent system notifications: one that is garbage-collected no longer reports clicks */
const liveNotifications: Notification[] = []
const MAX_LIVE_NOTIFICATIONS = 20

/**
 * Height of the native caption buttons (min/max/close). The top bars under them are 40px tall with
 * a 1px line in their last row; buttons 1px shorter leave that line running to the window's edge.
 */
const TITLE_BAR_OVERLAY_HEIGHT = 39

function focusMainWindow(): void {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/** Shows a system notification; clicking it brings the window up on the conversation */
function showSystemNotification(draft: NotificationDraft): Promise<{ shown: boolean; reason?: string }> {
  if (!Notification.isSupported()) {
    return Promise.resolve({ shown: false, reason: '这台电脑不支持系统通知。' })
  }
  const note = new Notification({ title: draft.title, body: draft.body })
  liveNotifications.push(note)
  if (liveNotifications.length > MAX_LIVE_NOTIFICATIONS) liveNotifications.shift()
  note.on('click', () => {
    focusMainWindow()
    if (draft.conversationId) {
      runtime?.emitStreamEvent({ type: 'notification:clicked', conversationId: draft.conversationId })
    }
  })
  // The taskbar button blinks until the window comes to the front
  const win = mainWindow
  if (draft.kind !== 'test' && win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true)
  return new Promise((resolveShown) => {
    const timer = setTimeout(() => resolveShown({ shown: true }), 3000)
    note.once('show', () => {
      clearTimeout(timer)
      resolveShown({ shown: true })
    })
    note.once('failed', (_event, error) => {
      clearTimeout(timer)
      console.warn('[Notify] the system refused a notification:', error)
      resolveShown({ shown: false, reason: String(error || '系统没有显示这条通知。') })
    })
    note.show()
  })
}

function bootstrapCoreServices(): {
  bridge: GeminiBridgeSuite
  agentRuntime: DesktopAgentRuntime
} {
  const dataDir = stateDirectory()
  const dbPath = join(dataDir, 'gda_state.sqlite')

  // Bootstrap initial persisted accounts & policy from SQLite then close bootstrap connection
  const bootStore = new SqliteStore(dbPath)
  // Last session's 'ready' was a point-in-time observation, not a startup credential.
  const initialAccounts = bootStore.listAccounts().map((a) =>
    process.env.GDA_MOCK_TRANSPORT !== '1' && a.status === 'ready'
      ? { ...a, status: 'unauthenticated' as const, webPending: 'login' as const } : a)
  const initialPolicy = bootStore.getAntiBanPolicy()
  bootStore.close()

  const runtimeHolder: { current: DesktopAgentRuntime | null } = { current: null }

  const bridge = createGeminiBridgeSuite({
    onWebPreflight: info => {
      runtimeHolder.current?.emitStreamEvent({ type: 'web:preflight', ...info })
    },
    onSlowReceipt: (info) => {
      if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) return
      runtimeHolder.current?.emitStreamEvent({ type: 'web:slow-receipt', ...info })
    },
    getHostWindow: () => mainWindow,
    mockMode: process.env.GDA_MOCK_TRANSPORT === '1',
    persistence: {
      loadAccounts: () => initialAccounts,
      loadPolicy: () => initialPolicy,
      saveAccount: (acct: GoogleAccountProfile) => {
        runtimeHolder.current?.store.upsertAccount(acct)
      },
      deleteAccount: (accountId: string) => {
        runtimeHolder.current?.store.deleteAccount(accountId)
      },
      savePolicy: (policy: AntiBanPolicyConfig) => {
        runtimeHolder.current?.store.updateAntiBanPolicy(policy)
      }
    },
    callbacks: {
      onAccountsChanged: (accounts) => {
        if (!runtimeHolder.current) return
        runtimeHolder.current.emitStreamEvent({
          type: 'accounts:updated',
          accounts,
          slots: bridge.transport.listLiveSlots()
        })
      },
      onCaptchaAlert: (alert) => {
        if (!runtimeHolder.current) return
        runtimeHolder.current.emitStreamEvent({
          type: 'captcha:alert',
          accountId: alert.accountId,
          accountLabel: alert.accountLabel,
          message: alert.message
        })
      }
    }
  })

  bridge.sessionFactory.applyGlobalUserAgentFallback()

  const agentRuntime = new DesktopAgentRuntime({
    dataDir,
    dbPath,
    ...(isSmokeTest && process.env.GDA_MOCK_TRANSPORT === '1' ? { customHomeDir: join(dataDir, 'test-home') } : {}),
    defaultWorkspacePath: process.env.GDA_DEFAULT_WORKSPACE || process.cwd(),
    transport: bridge.transport,
    browserController: bridge.browserController,
    computerShortcut: (enabled) => {
      try {
        if (!enabled) {
          globalShortcut.unregister(COMPUTER_PAUSE_KEY)
          return false
        }
        return globalShortcut.register(COMPUTER_PAUSE_KEY, () => {
          const rt = runtimeHolder.current
          const id = rt?.computerController.owner
          if (rt && id) void rt.computer({ action: 'pause', conversationId: id }).catch(() => {})
        })
      } catch { return false }
    },
    accountPoolAdapter: {
      listAccounts: () => bridge.accountPool.listAccounts(),
      addAccount: (label: string) => bridge.accountPool.addAccount(label),
      removeAccount: (accountId: string) => bridge.accountPool.removeAccount(accountId),
      syncPolicy: (policy: AntiBanPolicyConfig) => {
        bridge.accountPool.updatePolicy(policy)
      }
    }
  })

  runtimeHolder.current = agentRuntime

  // Ensure initial default account created by MultiAccountPoolManager is persisted in SQLite
  for (const acct of bridge.accountPool.listAccounts()) {
    agentRuntime.store.upsertAccount(acct)
  }

  agentRuntime.subscribeStreamEvents((event) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(STREAM_EVENT_CHANNEL, event)
    }
  })

  // Runs that end or wait for the user while the window is in the background raise a notification
  const notifier = new RunNotifier({
    conversationTitle: (id) => agentRuntime.store.getConversation(id)?.title ?? null,
    getSettings: () => agentRuntime.store.getNotificationSettings(),
    isWindowFocused: () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
    show: (draft) => void showSystemNotification(draft)
  })
  agentRuntime.subscribeStreamEvents((event) => {
    try {
      notifier.handle(event)
    } catch (err) {
      console.warn('[Notify] could not notify:', err)
    }
  })

  return { bridge, agentRuntime }
}

function registerIpcHandlers(
  agentRuntime: DesktopAgentRuntime,
  bridge: GeminiBridgeSuite
): void {
  ipcMain.handle(IPC_CHANNELS.computer, (event, request: ComputerRequest) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('只允许从工作台启用电脑操作。')
    }
    return agentRuntime.computer(request)
  })

  // Workspace & Conversations
  ipcMain.handle(IPC_CHANNELS.listConversations, () => agentRuntime.listConversations())

  ipcMain.handle(
    IPC_CHANNELS.createConversation,
    (
      _e,
      opts: {
        workspacePath?: string
        title?: string
        model?: GeminiModelTier
        mode?: SlashCommandMode
        isolated?: boolean
        scratch?: boolean
      }
    ) => agentRuntime.createConversation(opts ?? {})
  )

  ipcMain.handle(IPC_CHANNELS.setConversationFolders, (_e, conversationId: string, folders: string[]) =>
    agentRuntime.setConversationFolders(String(conversationId), Array.isArray(folders) ? folders.map(String) : [])
  )
  ipcMain.handle(IPC_CHANNELS.searchMessages, (_e, query: string) => agentRuntime.searchMessages(String(query ?? '')))
  ipcMain.handle(IPC_CHANNELS.listMentionCandidates, (_e, workspacePath: string, query: string) =>
    agentRuntime.listMentionCandidates(String(workspacePath ?? ''), String(query ?? ''))
  )
  ipcMain.handle(IPC_CHANNELS.startConversationBranch, (_e, conversationId: string) =>
    agentRuntime.startConversationBranch(String(conversationId))
  )
  ipcMain.handle(IPC_CHANNELS.previewConversationMerge, (_e, conversationId: string) =>
    agentRuntime.previewConversationMerge(String(conversationId))
  )
  ipcMain.handle(IPC_CHANNELS.mergeConversationBranch, (_e, conversationId: string) =>
    agentRuntime.mergeConversationBranch(String(conversationId))
  )
  ipcMain.handle(IPC_CHANNELS.discardConversationBranch, (_e, conversationId: string) =>
    agentRuntime.discardConversationBranch(String(conversationId))
  )

  ipcMain.handle(IPC_CHANNELS.selectWorkspaceFolder, async () => {
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
          title: '选择工作区项目文件夹',
          properties: ['openDirectory', 'createDirectory']
        })
      : await dialog.showOpenDialog({
          title: '选择工作区项目文件夹',
          properties: ['openDirectory', 'createDirectory']
        })
    if (res.canceled || res.filePaths.length === 0) return null
    return res.filePaths[0] ?? null
  })

  ipcMain.handle(IPC_CHANNELS.getMessagePage, (_e, conversationId: string, cursor) =>
    agentRuntime.getMessagePage(conversationId, cursor)
  )
  ipcMain.handle(IPC_CHANNELS.getConversationDetail, (_e, conversationId: string) =>
    agentRuntime.getConversationDetail(conversationId)
  )

  ipcMain.handle(IPC_CHANNELS.deleteConversation, (_e, conversationId: string) =>
    agentRuntime.deleteConversation(conversationId)
  )

  ipcMain.handle(IPC_CHANNELS.setConversationMode, (_e, conversationId: unknown, mode: unknown) => {
    const allowed: SlashCommandMode[] = ['normal', 'plan', 'swarm', 'goal']
    if (!allowed.includes(mode as SlashCommandMode)) throw new Error(`Unknown mode "${String(mode)}".`)
    return agentRuntime.setConversationMode(String(conversationId ?? ''), mode as SlashCommandMode)
  })

  // Prompting & Flow Control
  ipcMain.handle(
    IPC_CHANNELS.sendUserMessage,
    (
      _e,
      opts: {
        conversationId: string
        text: string
        attachments?: AttachmentPayload[]
        model?: GeminiModelTier
        mentions?: MessageMention[]
      }
    ) => agentRuntime.sendUserMessage(opts)
  )

  ipcMain.handle(IPC_CHANNELS.abortConversation, (_e, conversationId: string) =>
    agentRuntime.abortConversation(conversationId)
  )

  ipcMain.handle(IPC_CHANNELS.compactConversation, (_e, conversationId: string) =>
    agentRuntime.compactConversation(conversationId)
  )

  ipcMain.handle(
    IPC_CHANNELS.answerQuestion,
    (_e, requestId: string, answers: Record<string, string>) =>
      agentRuntime.answerQuestion(requestId, answers)
  )

  ipcMain.handle(
    IPC_CHANNELS.respondToApproval,
    (_e, requestId: string, decision: ApprovalDecision) =>
      agentRuntime.respondToApproval(requestId, decision)
  )

  ipcMain.handle(IPC_CHANNELS.getExecutionPolicy, () => agentRuntime.getExecutionPolicy())

  ipcMain.handle(
    IPC_CHANNELS.updateExecutionPolicy,
    (_e, patch: Partial<ExecutionPolicySettings>) => agentRuntime.updateExecutionPolicy(patch)
  )

  ipcMain.handle(IPC_CHANNELS.getSandboxStatus, () => agentRuntime.getSandboxStatus())

  ipcMain.handle(IPC_CHANNELS.cleanupSandbox, () => agentRuntime.cleanupSandbox())

  ipcMain.handle(IPC_CHANNELS.getAutoCheckSettings, () => agentRuntime.getAutoCheckSettings())

  ipcMain.handle(
    IPC_CHANNELS.updateAutoCheckSettings,
    (_e, patch: Partial<AutoCheckSettings>) => agentRuntime.updateAutoCheckSettings(patch)
  )

  ipcMain.handle(IPC_CHANNELS.describeWorkspaceCheck, (_e, workspacePath: unknown) =>
    agentRuntime.describeWorkspaceCheck(String(workspacePath ?? ''))
  )

  ipcMain.handle(
    IPC_CHANNELS.approveArtifactPlan,
    (_e, artifactId: string, feedback?: string) =>
      agentRuntime.approveArtifactPlan(artifactId, feedback)
  )

  ipcMain.handle(IPC_CHANNELS.listMemories, () => agentRuntime.listMemories())
  ipcMain.handle(IPC_CHANNELS.addMemory, (_e, input: unknown) => {
    const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
    return agentRuntime.addMemory({
      scope: raw.scope === 'global' ? 'global' : 'workspace',
      workspacePath: typeof raw.workspacePath === 'string' ? raw.workspacePath : undefined,
      content: String(raw.content ?? '')
    })
  })
  ipcMain.handle(IPC_CHANNELS.updateMemory, (_e, id: unknown, content: unknown) =>
    agentRuntime.updateMemory(String(id ?? ''), String(content ?? ''))
  )
  ipcMain.handle(IPC_CHANNELS.deleteMemory, (_e, id: unknown) => agentRuntime.deleteMemory(String(id ?? '')))
  ipcMain.handle(IPC_CHANNELS.getMemorySettings, () => agentRuntime.getMemorySettings())

  // Task overview & system notifications
  ipcMain.handle(IPC_CHANNELS.getActivityOverview, () => agentRuntime.getActivityOverview())
  ipcMain.handle(IPC_CHANNELS.getNotificationSettings, () => agentRuntime.getNotificationSettings())
  ipcMain.handle(IPC_CHANNELS.updateNotificationSettings, (_e, patch: unknown) => {
    const raw = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
    return agentRuntime.updateNotificationSettings({
      ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
      ...(typeof raw.whenFocused === 'boolean' ? { whenFocused: raw.whenFocused } : {})
    })
  })
  ipcMain.handle(IPC_CHANNELS.testNotification, () =>
    showSystemNotification({
      kind: 'test',
      conversationId: null,
      title: 'Gemini Desktop Agent',
      body: '这是一条测试通知。Agent 做完、出错或等你处理时，会像这样提醒你。'
    })
  )
  ipcMain.handle(IPC_CHANNELS.updateMemorySettings, (_e, patch: unknown) => {
    const raw = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
    return agentRuntime.updateMemorySettings({
      ...(typeof raw.useInPrompt === 'boolean' ? { useInPrompt: raw.useInPrompt } : {}),
      ...(typeof raw.agentCanRemember === 'boolean' ? { agentCanRemember: raw.agentCanRemember } : {})
    })
  })

  ipcMain.handle(IPC_CHANNELS.commentOnArtifact, (_e, artifactId: unknown, comments: unknown, intent: unknown) =>
    agentRuntime.commentOnArtifact(
      String(artifactId ?? ''),
      cleanArtifactComments(comments),
      intent === 'revise' ? 'revise' : 'act'
    )
  )

  // File Snapshots & Rollback
  ipcMain.handle(IPC_CHANNELS.revertSnapshotHunk, (_e, snapshotId: unknown, hunkIndex: unknown) => {
    const index = Number(hunkIndex)
    if (!Number.isInteger(index) || index < 0) throw new Error('Invalid hunk index.')
    return agentRuntime.revertSnapshotHunk(String(snapshotId ?? ''), index)
  })
  ipcMain.handle(IPC_CHANNELS.rollbackToSnapshot, (_e, snapshotId: string, options?: { force?: unknown }) =>
    agentRuntime.rollbackToSnapshot(snapshotId, { force: options?.force === true })
  )

  // Background Tasks & Schedules
  ipcMain.handle(IPC_CHANNELS.killTask, (_e, taskId: string) => agentRuntime.killTask(taskId))

  ipcMain.handle(IPC_CHANNELS.sendTaskInput, (_e, taskId: string, input: string) =>
    agentRuntime.sendTaskInput(taskId, input)
  )

  ipcMain.handle(IPC_CHANNELS.cancelSchedule, (_e, jobId: string) =>
    agentRuntime.cancelSchedule(jobId)
  )

  // Multi-Account Anti-Ban Pool & Live Gemini Drawer
  ipcMain.handle(IPC_CHANNELS.listAccounts, () => agentRuntime.listAccounts())

  ipcMain.handle(IPC_CHANNELS.addAccount, (_e, label: string) => agentRuntime.addAccount(label))

  ipcMain.handle(IPC_CHANNELS.removeAccount, (_e, accountId: string) =>
    agentRuntime.removeAccount(accountId)
  )

  ipcMain.handle(IPC_CHANNELS.verifyAccountLogin, async (_e, accountId: string) => {
    // Login checks are read-only. Opening the model menu here races with first send.
    if (bridge.accountPool.getAccount(accountId)?.status === 'captcha_required') {
      await bridge.transport.recheckVisibleChallenge(accountId)
    }
    return agentRuntime.verifyAccountLogin(accountId)
  })

  ipcMain.handle(IPC_CHANNELS.loginWithSystemBrowser, async (_e, accountId: string) => {
    return agentRuntime.loginWithSystemBrowser(accountId)
  })

  ipcMain.handle(IPC_CHANNELS.resetAccountSession, async (_e, accountId: string) => {
    const updated = await agentRuntime.resetAccountSession(accountId)
    bridge.accountPool.updateAccountAuth(accountId, false, updated.email)
    return bridge.accountPool.getAccount(accountId) ?? updated
  })

  ipcMain.handle(IPC_CHANNELS.discoverWebModels, (_e, accountId?: string) =>
    agentRuntime.discoverWebModels(accountId)
  )
  ipcMain.handle(IPC_CHANNELS.verifyWebModel, (event, conversationId: string, model: string) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('只能在工作台核对网页模型。')
    }
    return agentRuntime.verifyWebModel(conversationId, model)
  })

  ipcMain.handle(
    IPC_CHANNELS.updateAntiBanPolicy,
    (_e, patch: Partial<AntiBanPolicyConfig>) => agentRuntime.updateAntiBanPolicy(patch)
  )

  ipcMain.handle(
    IPC_CHANNELS.toggleLiveDrawer,
    (
      _e,
      opts: {
        visible: boolean
        accountId?: string
        slotId?: string
        bounds?: { x: number; y: number; width: number; height: number }
      }
    ) => agentRuntime.toggleLiveDrawer(opts)
  )

  // Customizations: MCP, Skills, Rules (~/.gemini/config bidirectional sync)
  ipcMain.handle(IPC_CHANNELS.getCustomizations, (_e, workspacePath?: string) =>
    agentRuntime.getCustomizations(workspacePath)
  )

  ipcMain.handle(
    IPC_CHANNELS.toggleMcpServer,
    (_e, name: string, enabled: boolean, pinnedActive?: boolean) =>
      agentRuntime.toggleMcpServer(name, enabled, pinnedActive)
  )

  ipcMain.handle(IPC_CHANNELS.activateMcpServerNow, (_e, name: string) =>
    agentRuntime.activateMcpServerNow(name)
  )

  // Workspace Binding & Clipboard Image Upload
  ipcMain.handle(
    IPC_CHANNELS.updateConversationWorkspace,
    (_e, conversationId: string, workspacePath: string) =>
      agentRuntime.updateConversationWorkspace(conversationId, workspacePath)
  )

  ipcMain.handle(
    IPC_CHANNELS.saveClipboardImage,
    (_e, dataUrl: string, suggestedName?: string) =>
      agentRuntime.saveClipboardImage(dataUrl, suggestedName)
  )

  // Browser Agent & File Picker
  ipcMain.handle(IPC_CHANNELS.pickAttachmentFiles, async (): Promise<AttachmentPayload[]> => {
    const res = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
          title: '选择附件（支持图片、PDF、代码与文本文件）',
          properties: ['openFile', 'multiSelections']
        })
      : await dialog.showOpenDialog({
          title: '选择附件（支持图片、PDF、代码与文本文件）',
          properties: ['openFile', 'multiSelections']
        })

    if (res.canceled || res.filePaths.length === 0) return []
    return res.filePaths.map((fp) => ({
      filePath: fp,
      mimeType: guessMimeType(fp),
      displayName: basename(fp)
    }))
  })

  ipcMain.handle(IPC_CHANNELS.openExternalPath, async (_e, rawTarget: string, _line?: number) => {
    if (!rawTarget || typeof rawTarget !== 'string') return
    if (/^https?:\/\//i.test(rawTarget) || /^mailto:/i.test(rawTarget)) {
      await shell.openExternal(rawTarget)
      return
    }
    let localPath = rawTarget
    if (rawTarget.startsWith('file://')) {
      try {
        const cleanUrl = rawTarget.split('#')[0]!
        localPath = fileURLToPath(cleanUrl)
      } catch {
        localPath = rawTarget.replace(/^file:\/\/\/?/, '').split('#')[0]!
      }
    }
    // Network paths make Windows connect to that host and offer the user's credentials
    if (/^(?:\\\\|\/\/)/.test(localPath)) return
    const resolved = resolve(localPath)
    if (!existsSync(resolved)) return
    // A link in model output must not be a one-click way to run a program or script the approval
    // rules never saw: show those in Explorer instead of opening them.
    if (isLaunchableFile(resolved)) {
      shell.showItemInFolder(resolved)
      return
    }
    await shell.openPath(resolved)
  })

  // Window chrome: keep the native caption buttons in step with the renderer's light/dark theme
  ipcMain.handle(
    IPC_CHANNELS.setTitleBarOverlay,
    (e, opts: { color?: string; symbolColor?: string }) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      if (!win || win.isDestroyed()) return
      const color = typeof opts?.color === 'string' ? opts.color : undefined
      const symbolColor = typeof opts?.symbolColor === 'string' ? opts.symbolColor : undefined
      try {
        if (typeof win.setTitleBarOverlay === 'function') {
          win.setTitleBarOverlay({ color, symbolColor, height: TITLE_BAR_OVERLAY_HEIGHT })
        }
        if (color) win.setBackgroundColor(color)
      } catch {
        // Title-bar overlay is unavailable on this platform/frame configuration
      }
    }
  )
}

async function createMainWindow(bridge: GeminiBridgeSuite): Promise<BrowserWindow> {
  const preloadCandidates = [
    join(__dirname, '../preload/uiPreload.cjs'),
    join(__dirname, '../preload/uiPreload.js')
  ]
  const preloadPath = preloadCandidates.find((p) => existsSync(p)) ?? preloadCandidates[0]!
  if (!existsSync(preloadPath)) throw new Error('客户端预加载文件缺失，请通过 start-agent.bat 重新构建。')

  const reopeningGoal = !isSmokeTest && process.argv.includes('--gda-resume-goal')
  const win = new BrowserWindow({
    width: 1520,
    height: 940,
    minWidth: 1080,
    minHeight: 680,
    show: !isSmokeTest && !reopeningGoal,
    backgroundColor: '#262624',
    title: 'Gemini Desktop Agent',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#262624',
      symbolColor: '#c2c0b6',
      height: TITLE_BAR_OVERLAY_HEIGHT
    },
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  bridge.transport.setHostWindow(win)
  bridge.browserController.setHostWindow(win)
  // A renderer may invoke IPC before loadFile resolves. Make this the event target first.
  mainWindow = win

  const revokeWindow = (): void => {
    const owner = runtime?.computerController.owner
    if (mainWindow === win && owner) void runtime?.abortConversation(owner).catch(() => {})
  }
  win.webContents.on('did-start-loading', revokeWindow)
  win.webContents.on('render-process-gone', revokeWindow)
  win.once('closed', () => {
    if (mainWindow !== win) return
    revokeWindow()
    mainWindow = null
    bridge.transport.setHostWindow(null)
    bridge.browserController.setHostWindow(null)
    // Hidden offscreen BrowserWindows count towards window-all-closed. Only
    // quitting through the normal cleanup path disposes them and the profile.
    if (!isSmokeTest) requestDesktopQuit()
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  // The app window only ever shows the app: a stray link or injected script must not replace it
  // with a remote page that would then inherit the preload API.
  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  win.webContents.on('will-navigate', (event, url) => {
    if (isAppNavigationUrl(url, devServerUrl)) return
    event.preventDefault()
    if (/^https?:\/\//i.test(url) || /^mailto:/i.test(url)) void shell.openExternal(url)
  })
  win.webContents.on('will-redirect', (event, url) => {
    if (isAppNavigationUrl(url, devServerUrl)) return
    event.preventDefault()
  })
  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    await win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    await win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  if (reopeningGoal && !win.isDestroyed()) win.showInactive()
  win.on('focus', () => win.flashFrame(false))

  return win
}

async function runSmokeCheckAndExit(
  win: BrowserWindow,
  agentRuntime: DesktopAgentRuntime
): Promise<void> {
  try {
    const auditArg = process.argv.find((a) => a.startsWith('--ui-audit-dir='))
    const auditDir = auditArg ? auditArg.slice('--ui-audit-dir='.length) : ''

    const customizations = await agentRuntime.getCustomizations(process.cwd())
    const accountsInfo = await agentRuntime.listAccounts()
    const conv = await agentRuntime.createConversation({
      title: '示例项目 · 工作台检查',
      workspacePath: process.cwd()
    })

    // Wait for the local workbench and any configured integrations to hydrate.
    await new Promise((r) => setTimeout(r, 1200))

    const uiHasApi = await win.webContents.executeJavaScript(
      'Boolean(window.agentApi && typeof window.agentApi.listConversations === "function" && typeof window.agentApi.computer === "function")'
    )
    if (!uiHasApi) throw new Error('Desktop preload bridge did not initialize')
    const uiReady = await win.webContents.executeJavaScript(
      'Boolean(document.querySelector("textarea") && document.querySelector(".gda-send"))'
    )
    if (!uiReady) throw new Error('Desktop composer did not mount')

    let liveAuthCheck: unknown = null
    let liveDiscoveredModels: unknown = null

    if (auditDir) {
      mkdirSync(auditDir, { recursive: true })
      // 1. Capture Main Workbench + Model Selector Open
      await win.webContents.executeJavaScript(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const modelBtn = btns.find(b => /Carbon|Neon|Hydrogen|Auto/i.test(b.textContent || '') && /High|Medium|Low|Auto/i.test(b.textContent || ''));
        if (modelBtn) modelBtn.click();
      })()`)
      await new Promise((r) => setTimeout(r, 350))
      const img1 = await win.webContents.capturePage()
      writeFileSync(join(auditDir, '1_workbench_and_model_picker.png'), img1.toPNG())

      // 2. Capture Account Pool Modal
      await win.webContents.executeJavaScript(`(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const btns = Array.from(document.querySelectorAll('header button'));
        const acctBtn = btns.find(b => /账号|Account|Ready|未登录/i.test(b.textContent || ''));
        if (acctBtn) acctBtn.click();
      })()`)
      await new Promise((r) => setTimeout(r, 350))
      const img2 = await win.webContents.capturePage()
      writeFileSync(join(auditDir, '2_account_pool_modal.png'), img2.toPNG())

      // 3. Capture Ecosystem Center Modal
      await win.webContents.executeJavaScript(`(() => {
        const allBtns = Array.from(document.querySelectorAll('button'));
        const closeBtn = allBtns.find(b => b.closest('.fixed') && b.querySelector('svg'));
        if (closeBtn) closeBtn.click();
      })()`)
      await new Promise((r) => setTimeout(r, 200))
      await win.webContents.executeJavaScript(`(() => {
        const allBtns = Array.from(document.querySelectorAll('button'));
        const ecoBtn = allBtns.find(b => /MCP|生态|Skills/i.test(b.textContent || ''));
        if (ecoBtn) ecoBtn.click();
      })()`)
      await new Promise((r) => setTimeout(r, 350))
      const img3 = await win.webContents.capturePage()
      writeFileSync(join(auditDir, '3_ecosystem_mcp_skills.png'), img3.toPNG())

      // 4. Probe real signed-in Google account on live gemini.google.com if cookies exist
      const defaultAcct = accountsInfo.accounts[0]
      if (defaultAcct) {
        liveAuthCheck = await agentRuntime.verifyAccountLogin(defaultAcct.id).catch((e) => ({
          err: String(e)
        }))
        liveDiscoveredModels = await agentRuntime
          .discoverWebModels(defaultAcct.id)
          .catch((e) => ({ err: String(e) }))
      }
    }

    console.log(
      JSON.stringify({
        smokeOk: true,
        uiHasApi,
        uiReady,
        conversationId: conv.id,
        accountsCount: accountsInfo.accounts.length,
        inheritedMcpCount: customizations.mcpServers.length,
        inheritedSkillsCount: customizations.skills.length,
        inheritedRulesCount: customizations.rules.length,
        liveAuthCheck,
        liveDiscoveredModels
      })
    )
    await agentRuntime.deleteConversation(conv.id)
    app.exit(0)
  } catch (err) {
    console.error('SMOKE_TEST_FAILED:', err)
    app.exit(1)
  }
}

async function startDesktop(): Promise<void> {
  await app.whenReady()
  // Names the app in Windows notifications (and groups its windows on the taskbar)
  if (process.platform === 'win32') app.setAppUserModelId('Gemini Desktop Agent')
  if (careSwitch !== undefined) {
    if (!maintenance || (['restore-latest', 'restore-previous', 'rollback-interrupted'].includes(maintenance) &&
        !process.argv.includes('--confirm'))) {
      console.error('PROFILE_CONFIRMATION_REQUIRED')
      app.exit(2)
      return
    }
    app.exit(await profileCommand(stateDirectory(), maintenance, desktopVersion))
    return
  }
  await prepareProfile(stateDirectory(), desktopVersion)
  const services = bootstrapCoreServices()
  bridgeSuite = services.bridge
  runtime = services.agentRuntime

  registerIpcHandlers(runtime, bridgeSuite)
  const win = await createMainWindow(bridgeSuite)
  if (win.isDestroyed() || isQuitting) return

  if (isSmokeTest) {
    await runSmokeCheckAndExit(win, runtime)
    return
  }

  // Never schedule work from the constructor, smoke checks, or a second desktop.
  // The window and WebView host must exist before checking the original session.
  if (process.env.GDA_MOCK_TRANSPORT !== '1') {
    void runtime.orchestrator.resumeInterruptedGoals().catch(() => console.warn('[Goal] 启动续做未完成，已保留手动检查点。'))
  }

  app.on('activate', async () => {
    if (!mainWindow && bridgeSuite && !isQuitting) {
      await createMainWindow(bridgeSuite)
    }
  })
}

// One owner per Chromium profile. In particular a second double-click must not boot a second
// scheduler, attach to the same Gemini page, or open the same SQLite database.
if (!app.requestSingleInstanceLock()) {
  if (careSwitch !== undefined) console.error('PROFILE_BUSY Close the desktop application before running maintenance.')
  app.exit(careSwitch !== undefined ? 2 : isSmokeTest ? 1 : 0)
} else {
  app.on('second-instance', (_event, args) => {
    if (args.includes('--gda-resume-goal') || args.some(arg => arg.startsWith('--gda-profile='))) return
    const win = mainWindow
    if (!win || win.isDestroyed() || isQuitting || isSmokeTest) return
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    win.focus()
  })
  void startDesktop().catch(async (err: unknown) => {
    if (isQuitting) return // window closed during the initial navigation
    console.error('DESKTOP_START_FAILED:', err instanceof ProfileError ? err.message : 'INITIALIZATION_ERROR')
    if (!isSmokeTest && careSwitch === undefined) {
      const diagnostic = existsSync(join(__dirname, '../../../Start.cmd'))
        ? 'Start.cmd --diagnose' : 'node scripts/desktop-session.cjs --diagnose'
      const detail = err instanceof ProfileError ? (
        err.code === 'busy' ? '资料库正被占用。请关闭其他实例后重试。' :
        err.code === 'corrupt' ? '资料库未通过完整性检查，已保留原文件。' :
        err.code === 'interrupted' ? '资料恢复曾意外中断，请先执行 --rollback-interrupted --confirm。' :
        err.code === 'backup' ? '升级前备份失败。请检查磁盘空间和目录权限。' :
        '未能安全打开资料库，已停止初始化。'
      ) : '初始化失败。请确认已解压完整文件，并关闭其他实例。'
      dialog.showErrorBox('Gemini Desktop Agent 启动失败', detail + '\n在程序目录运行：' + diagnostic)
    }
    await runtime?.shutdown().catch(() => {})
    bridgeSuite?.dispose()
    app.exit(1)
  })
}

function requestDesktopQuit(): void {
  if (process.platform !== 'darwin' && !isQuitting) app.quit()
}

app.on('window-all-closed', requestDesktopQuit)

app.on('before-quit', (event) => {
  event.preventDefault()
  if (isQuitting) return
  isQuitting = true

  void (async () => {
    try {
      await runtime?.shutdown()
    } catch (err) {
      console.error('Shutdown cleanup warning:', err)
    } finally {
      try {
        await bridgeSuite?.transport.flushProfileWrites()
      } finally {
        try { bridgeSuite?.dispose() } finally { app.exit(0) }
      }
    }
  })()
})
