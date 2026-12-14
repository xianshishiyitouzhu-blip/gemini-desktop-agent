import type {
  AntiBanPolicyConfig,
  AttachmentPayload,
  AutoCheckSettings,
  DesktopAgentRendererApi,
  ExecutionPolicySettings,
  MemoryEntry,
  MemorySettings,
  NotificationSettings
} from '@shared/index'
import { DEFAULT_WEB_MODEL } from '@shared/index'
import { DEFAULT_EXECUTION_POLICY } from '@shared/contracts/policy'
import { DEFAULT_AUTO_CHECK_SETTINGS } from '@shared/contracts/checks'
import { DEFAULT_MEMORY_SETTINGS, checkMemoryContent } from '@shared/contracts/memory'
import { DEFAULT_NOTIFICATION_SETTINGS } from '@shared/contracts/activity'

const DEFAULT_POLICY: AntiBanPolicyConfig = {
  minInterTurnDelayMs: 1400,
  maxInterTurnDelayMs: 3800,
  maxConcurrentPerAccount: 2,
  autoPauseOnCaptcha: true,
  sanitizeUserAgent: true
}

const EXTENSION_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.js': 'text/plain',
  '.jsx': 'text/plain',
  '.py': 'text/plain',
  '.go': 'text/plain',
  '.rs': 'text/plain',
  '.html': 'text/html',
  '.css': 'text/css',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml'
}

export function inferMimeTypeFromFileName(nameOrPath: string, fallbackType?: string): string {
  if (fallbackType && fallbackType.trim().length > 0) {
    return fallbackType.trim()
  }
  const clean = nameOrPath.replace(/\\/g, '/').toLowerCase()
  const dotIdx = clean.lastIndexOf('.')
  if (dotIdx >= 0) {
    const ext = clean.slice(dotIdx)
    if (EXTENSION_MIME_MAP[ext]) {
      return EXTENSION_MIME_MAP[ext]!
    }
  }
  return 'application/octet-stream'
}

export function resolveDroppedFilePath(file: File): string {
  if (typeof window !== 'undefined' && window.agentFileUtils?.getPathForFile) {
    const p = window.agentFileUtils.getPathForFile(file)
    if (p) return p
  }
  const legacyPath = (file as File & { path?: string })?.path
  return typeof legacyPath === 'string' ? legacyPath : ''
}

export function resolveAttachmentImageSrc(
  att: AttachmentPayload,
  inMemoryPreviews?: Record<string, string>
): string | null {
  if (!att.mimeType.startsWith('image/')) return null
  const mem = inMemoryPreviews?.[att.filePath]
  if (mem) return mem
  if (att.filePath.startsWith('data:image/') || /^https?:\/\//i.test(att.filePath)) {
    return att.filePath
  }
  if (typeof window !== 'undefined' && window.agentFileUtils?.getImagePreviewDataUrl) {
    return window.agentFileUtils.getImagePreviewDataUrl(att.filePath)
  }
  return null
}

/** The whole image, for drawing marks on it (pasted images keep their in-memory copy). */
export function resolveFullImageSrc(filePath: string, inMemoryPreviews?: Record<string, string>): string | null {
  if (filePath.startsWith('data:image/') || /^https?:\/\//i.test(filePath)) return filePath
  if (typeof window !== 'undefined' && window.agentFileUtils?.getImageDataUrl) {
    const full = window.agentFileUtils.getImageDataUrl(filePath)
    if (full) return full
  }
  return inMemoryPreviews?.[filePath] ?? null
}

/**
 * Fallback no-op bridge used only when opening the renderer in a standalone browser tab
 * outside Electron during UI preview. Inside Electron, `window.agentApi` is always injected
 * by `src/preload/uiPreload.ts`.
 */
let previewExecutionPolicy: ExecutionPolicySettings = { ...DEFAULT_EXECUTION_POLICY }
let previewAutoCheck: AutoCheckSettings = { ...DEFAULT_AUTO_CHECK_SETTINGS, customCommands: {} }
let previewMemories: MemoryEntry[] = []
let previewMemorySettings: MemorySettings = { ...DEFAULT_MEMORY_SETTINGS }
let previewNotificationSettings: NotificationSettings = { ...DEFAULT_NOTIFICATION_SETTINGS }

const fallbackBrowserBridge: DesktopAgentRendererApi = {
  computer: async () => { throw new Error('请在 Windows 桌面客户端使用电脑操作。') },
  listConversations: async () => [],
  createConversation: async (opts) => {
    const now = new Date().toISOString()
    return {
      id: `conv-${Date.now()}`,
      title: opts.title ?? '新建会话',
      workspacePath: opts.workspacePath ?? '',
      model: opts.model ?? DEFAULT_WEB_MODEL,
      mode: opts.mode ?? 'normal',
      scratch: opts.mode === 'chat' || opts.scratch,
      steps: [],
      createdAt: now,
      updatedAt: now
    }
  },
  selectWorkspaceFolder: async () => null,
  getMessagePage: async () => ({ messages: [], hasEarlier: false, hasLater: false }),
  getConversationDetail: async (conversationId) => {
    const now = new Date().toISOString()
    return {
      conversation: {
        id: conversationId,
        title: '本地预览会话',
        workspacePath: '',
        model: '4-carbon@high',
        mode: 'normal',
        steps: [],
        createdAt: now,
        updatedAt: now
      },
      messages: [],
      artifacts: [],
      snapshots: [],
      tasks: [],
      schedules: [],
      subagents: []
    }
  },
  deleteConversation: async () => {},
  searchMessages: async () => [],
  setConversationFolders: async () => {
    throw new Error('预览模式下不能加文件夹')
  },
  listMentionCandidates: async () => [],
  startConversationBranch: async () => {
    throw new Error('预览模式下不能开独立分支')
  },
  previewConversationMerge: async () => ({
    ok: true,
    dryRun: true,
    changedFiles: [
      { status: 'modified', relativePath: 'src/App.tsx' },
      { status: 'added', relativePath: 'src/lib/newHelper.ts' }
    ],
    conflicts: [],
    message: 'Preview: 2 file(s) changed.'
  }),
  mergeConversationBranch: async () => {
    throw new Error('预览模式下不能合并')
  },
  discardConversationBranch: async () => {
    throw new Error('预览模式下不能丢弃分支')
  },
  setConversationMode: async (conversationId, mode) => {
    const now = new Date().toISOString()
    return {
      id: conversationId,
      title: '本地预览会话',
      workspacePath: '',
      model: '4-carbon@high',
      mode,
      steps: [],
      createdAt: now,
      updatedAt: now
    }
  },
  sendUserMessage: async () => {},
  abortConversation: async () => {},
  compactConversation: async () => {},
  answerQuestion: async () => {},
  respondToApproval: async () => {},
  getExecutionPolicy: async () => ({ ...previewExecutionPolicy }),
  updateExecutionPolicy: async (patch) => {
    previewExecutionPolicy = { ...previewExecutionPolicy, ...patch }
    return { ...previewExecutionPolicy }
  },
  getSandboxStatus: async () => ({ supported: true, grantedFolders: [] }),
  cleanupSandbox: async () => ({ cleaned: 0, failed: [] }),
  getAutoCheckSettings: async () => ({ ...previewAutoCheck }),
  updateAutoCheckSettings: async (patch) => {
    previewAutoCheck = { ...previewAutoCheck, ...patch }
    return { ...previewAutoCheck }
  },
  describeWorkspaceCheck: async (workspacePath) => {
    const custom = Object.entries(previewAutoCheck.customCommands).find(
      ([folder]) => folder.toLowerCase() === workspacePath.toLowerCase()
    )?.[1]
    const command = custom ?? 'pnpm run typecheck'
    const allowed = previewExecutionPolicy.commandAllowList.some((p) =>
      command.toLowerCase().startsWith(p.trim().toLowerCase())
    )
    const strict = previewExecutionPolicy.approvalMode === 'strict' && !allowed
    return {
      workspacePath,
      command,
      label: custom ? '自定义检查' : '类型检查',
      source: custom ? 'custom' : 'detected',
      detectedCommand: 'pnpm run typecheck',
      detectedLabel: '类型检查',
      runsWithoutAsking: !strict,
      blockedReason: strict ? '严格模式：运行命令前需要确认' : undefined,
      allowListHint: strict ? command : undefined
    }
  },
  approveArtifactPlan: async () => {},
  commentOnArtifact: async () => {},
  listMemories: async () => previewMemories.map((m) => ({ ...m })),
  addMemory: async (input) => {
    const problem = checkMemoryContent(input.content, 'zh')
    if (problem) throw new Error(problem)
    const now = new Date().toISOString()
    const entry: MemoryEntry = {
      id: `mem_${Math.random().toString(36).slice(2, 10)}`,
      scope: input.scope,
      workspacePath: input.scope === 'workspace' ? input.workspacePath ?? null : null,
      content: input.content.trim(),
      source: 'user',
      createdAt: now,
      updatedAt: now
    }
    previewMemories = [...previewMemories, entry]
    return entry
  },
  updateMemory: async (id, content) => {
    const problem = checkMemoryContent(content, 'zh')
    if (problem) throw new Error(problem)
    const at = previewMemories.findIndex((m) => m.id === id)
    if (at < 0) throw new Error('这条记忆已经不存在了')
    const updated = { ...previewMemories[at]!, content: content.trim(), source: 'user' as const, updatedAt: new Date().toISOString() }
    previewMemories = previewMemories.map((m) => (m.id === id ? updated : m))
    return updated
  },
  deleteMemory: async (id) => {
    previewMemories = previewMemories.filter((m) => m.id !== id)
  },
  getMemorySettings: async () => ({ ...previewMemorySettings }),
  updateMemorySettings: async (patch) => {
    previewMemorySettings = { ...previewMemorySettings, ...patch }
    return { ...previewMemorySettings }
  },
  getActivityOverview: async () => ({ running: [], approvals: [], questions: [], tasks: [], schedules: [] }),
  getNotificationSettings: async () => ({ ...previewNotificationSettings }),
  updateNotificationSettings: async (patch) => {
    previewNotificationSettings = { ...previewNotificationSettings, ...patch }
    return { ...previewNotificationSettings }
  },
  testNotification: async () => ({ shown: false, reason: '浏览器预览里没有系统通知。' }),
  rollbackToSnapshot: async () => ({ status: 'already-reverted', filePath: '', restoredFiles: [] }),
  revertSnapshotHunk: async () => ({ status: 'reverted', filePath: '', restoredFiles: [] }),
  killTask: async () => {},
  sendTaskInput: async () => {},
  cancelSchedule: async () => {},
  listAccounts: async () => ({
    accounts: [],
    policy: DEFAULT_POLICY,
    slots: []
  }),
  addAccount: async (label) => ({
    id: `acct-${Date.now()}`,
    label,
    partition: `persist:gemini-acct-${Date.now()}`,
    status: 'unauthenticated',
    activeSlots: 0,
    maxConcurrency: 2,
    totalTurns: 0,
    createdAt: new Date().toISOString()
  }),
  removeAccount: async () => {},
  verifyAccountLogin: async (accountId) => ({
    id: accountId,
    label: accountId,
    partition: `persist:gemini-acct-${accountId}`,
    status: 'unauthenticated',
    activeSlots: 0,
    maxConcurrency: 2,
    totalTurns: 0,
    createdAt: new Date().toISOString()
  }),
  loginWithSystemBrowser: async (accountId) => ({
    id: accountId,
    label: accountId,
    partition: `persist:gemini-acct-${accountId}`,
    status: 'ready',
    activeSlots: 0,
    maxConcurrency: 2,
    totalTurns: 0,
    createdAt: new Date().toISOString()
  }),
  resetAccountSession: async (accountId) => ({
    id: accountId,
    label: accountId,
    partition: `persist:gemini-acct-${accountId}`,
    status: 'unauthenticated',
    activeSlots: 0,
    maxConcurrency: 2,
    totalTurns: 0,
    createdAt: new Date().toISOString()
  }),
  discoverWebModels: async () => [],
  verifyWebModel: async () => { throw new Error('请在桌面端核对网页模型。') },
  updateAntiBanPolicy: async (patch) => ({ ...DEFAULT_POLICY, ...patch }),
  toggleLiveDrawer: async () => {},
  getCustomizations: async () => ({
    mcpServers: [],
    skills: [],
    rules: []
  }),
  toggleMcpServer: async () => [],
  activateMcpServerNow: async (name) => ({
    name,
    sourcePath: '',
    transport: 'stdio',
    enabled: true,
    pinnedActive: false,
    connected: false,
    toolCount: 0,
    tools: []
  }),
  updateConversationWorkspace: async (conversationId, workspacePath) => {
    const now = new Date().toISOString()
    return {
      id: conversationId,
      title: '本地预览会话',
      workspacePath,
      model: '4-carbon@high',
      mode: 'normal',
      steps: [],
      createdAt: now,
      updatedAt: now
    }
  },
  saveClipboardImage: async (dataUrl, suggestedName) => {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/i.exec(dataUrl)
    const mimeType = match?.[1] ?? 'image/png'
    const ext = mimeType.split('/')[1]?.replace('jpeg', 'jpg') || 'png'
    const displayName = suggestedName?.trim() || `clipboard_${Date.now()}.${ext}`
    return {
      filePath: dataUrl,
      mimeType,
      displayName
    }
  },
  pickAttachmentFiles: async () => [],
  openExternalPath: async () => {},
  setTitleBarOverlay: async () => {},
  onStreamEvent: () => () => {}
}

export function getAgentApi(): DesktopAgentRendererApi {
  if (typeof window !== 'undefined' && window.agentApi) {
    return window.agentApi
  }
  return fallbackBrowserBridge
}
