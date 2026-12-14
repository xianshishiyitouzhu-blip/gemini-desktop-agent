import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import {
  contextBridge,
  ipcRenderer,
  nativeImage,
  webUtils,
  type IpcRendererEvent
} from 'electron'
import {
  IPC_CHANNELS,
  STREAM_EVENT_CHANNEL,
  type AgentStreamEvent,
  type AntiBanPolicyConfig,
  type ApprovalDecision,
  type ArtifactComment,
  type ArtifactCommentIntent,
  type MemoryScope,
  type MemorySettings,
  type NotificationSettings,
  type AttachmentPayload,
  type MessageMention,
  type DesktopAgentRendererApi,
  type AutoCheckSettings,
  type ExecutionPolicySettings,
  type GeminiModelTier,
  type IpcChannelKey,
  type IpcChannelValue,
  type SlashCommandMode
} from '@shared/index'

export { IPC_CHANNELS, STREAM_EVENT_CHANNEL }
export type { IpcChannelKey, IpcChannelValue }

export interface AgentRendererFileUtils {
  getPathForFile(file: File): string
  getImagePreviewDataUrl(filePath: string): string | null
  /** The whole image (scaled down to maxWidth when wider), for drawing marks on it */
  getImageDataUrl(filePath: string, maxWidth?: number): string | null
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon'
}

const previewCache = new Map<string, string>()
const MAX_PREVIEW_CACHE_ENTRIES = 80
const MAX_RAW_IMAGE_BYTES = 10 * 1024 * 1024
/** A browser recording (an animated PNG) is shown as it is, so it plays */
const MAX_ANIMATED_PNG_BYTES = 30 * 1024 * 1024

function isAnimatedPng(filePath: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const head = Buffer.alloc(1024)
    const n = readSync(fd, head, 0, head.length, 0)
    const text = head.subarray(0, n).toString('latin1')
    const actl = text.indexOf('acTL')
    const idat = text.indexOf('IDAT')
    return actl > 0 && (idat < 0 || actl < idat)
  } catch {
    return false
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function rememberPreview(filePath: string, dataUrl: string): string {
  if (previewCache.has(filePath)) {
    previewCache.delete(filePath)
  } else if (previewCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldestKey = previewCache.keys().next().value
    if (oldestKey) previewCache.delete(oldestKey)
  }
  previewCache.set(filePath, dataUrl)
  return dataUrl
}

export const agentFileUtils: AgentRendererFileUtils = {
  getPathForFile: (file: File): string => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        const resolved = webUtils.getPathForFile(file)
        if (resolved) return resolved
      }
    } catch {
      // Fall back to legacy File.path when running in older / mocked contexts
    }
    const legacyPath = (file as File & { path?: string })?.path
    return typeof legacyPath === 'string' ? legacyPath : ''
  },

  getImagePreviewDataUrl: (filePath: string): string | null => {
    if (!filePath) return null
    if (filePath.startsWith('data:image/')) return filePath

    const cached = previewCache.get(filePath)
    if (cached) return cached

    try {
      if (!existsSync(filePath)) return null
      const ext = extname(filePath).toLowerCase()
      const mime = IMAGE_MIME_BY_EXT[ext]
      if (!mime) return null

      // An animated PNG (browser recording) goes as it is: scaling would keep only its first frame
      if (ext === '.png' && isAnimatedPng(filePath)) {
        const st = statSync(filePath)
        if (st.size > MAX_ANIMATED_PNG_BYTES) return null
        return rememberPreview(filePath, `data:image/png;base64,${readFileSync(filePath).toString('base64')}`)
      }

      // SVG & animated GIF preserve best fidelity via direct base64 encoding
      if (ext !== '.svg' && ext !== '.gif' && nativeImage?.createFromPath) {
        const img = nativeImage.createFromPath(filePath)
        if (!img.isEmpty()) {
          const size = img.getSize()
          const resized =
            size.width > 280 ? img.resize({ width: 280, quality: 'good' }) : img
          return rememberPreview(filePath, resized.toDataURL())
        }
      }

      const st = statSync(filePath)
      if (!st.isFile() || st.size <= 0 || st.size > MAX_RAW_IMAGE_BYTES) {
        return null
      }
      const buf = readFileSync(filePath)
      return rememberPreview(filePath, `data:${mime};base64,${buf.toString('base64')}`)
    } catch {
      return null
    }
  },

  getImageDataUrl: (filePath: string, maxWidth = 2400): string | null => {
    if (!filePath) return null
    if (filePath.startsWith('data:image/')) return filePath
    try {
      if (!existsSync(filePath)) return null
      const ext = extname(filePath).toLowerCase()
      const mime = IMAGE_MIME_BY_EXT[ext]
      if (!mime || ext === '.svg') return null
      if (ext !== '.gif' && nativeImage?.createFromPath) {
        const img = nativeImage.createFromPath(filePath)
        if (!img.isEmpty()) {
          const size = img.getSize()
          const fitted = size.width > maxWidth ? img.resize({ width: maxWidth, quality: 'best' }) : img
          return fitted.toDataURL()
        }
      }
      const st = statSync(filePath)
      if (!st.isFile() || st.size <= 0 || st.size > MAX_RAW_IMAGE_BYTES) return null
      return `data:${mime};base64,${readFileSync(filePath).toString('base64')}`
    } catch {
      return null
    }
  }
}

export const agentApi: DesktopAgentRendererApi = {
  computer: (request) => ipcRenderer.invoke(IPC_CHANNELS.computer, request),
  // Workspace & Conversations
  listConversations: () => ipcRenderer.invoke(IPC_CHANNELS.listConversations),

  createConversation: (opts: {
    workspacePath?: string
    title?: string
    model?: GeminiModelTier
    mode?: SlashCommandMode
    isolated?: boolean
    scratch?: boolean
  }) => ipcRenderer.invoke(IPC_CHANNELS.createConversation, opts),

  selectWorkspaceFolder: () => ipcRenderer.invoke(IPC_CHANNELS.selectWorkspaceFolder),

  getMessagePage: (conversationId, cursor) => ipcRenderer.invoke(IPC_CHANNELS.getMessagePage, conversationId, cursor),
  getConversationDetail: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.getConversationDetail, conversationId),

  deleteConversation: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.deleteConversation, conversationId),

  setConversationMode: (conversationId: string, mode: SlashCommandMode) =>
    ipcRenderer.invoke(IPC_CHANNELS.setConversationMode, conversationId, mode),

  searchMessages: (query: string) => ipcRenderer.invoke(IPC_CHANNELS.searchMessages, query),

  setConversationFolders: (conversationId: string, folders: string[]) =>
    ipcRenderer.invoke(IPC_CHANNELS.setConversationFolders, conversationId, folders),

  listMentionCandidates: (workspacePath: string, query: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.listMentionCandidates, workspacePath, query),

  startConversationBranch: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.startConversationBranch, conversationId),

  previewConversationMerge: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.previewConversationMerge, conversationId),

  mergeConversationBranch: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.mergeConversationBranch, conversationId),

  discardConversationBranch: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.discardConversationBranch, conversationId),

  // Prompting & Flow Control
  sendUserMessage: (opts: {
    conversationId: string
    text: string
    attachments?: AttachmentPayload[]
    model?: GeminiModelTier
    mentions?: MessageMention[]
  }) => ipcRenderer.invoke(IPC_CHANNELS.sendUserMessage, opts),

  abortConversation: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.abortConversation, conversationId),

  compactConversation: (conversationId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.compactConversation, conversationId),

  answerQuestion: (requestId: string, answers: Record<string, string>) =>
    ipcRenderer.invoke(IPC_CHANNELS.answerQuestion, requestId, answers),

  respondToApproval: (requestId: string, decision: ApprovalDecision) =>
    ipcRenderer.invoke(IPC_CHANNELS.respondToApproval, requestId, decision),

  getExecutionPolicy: () => ipcRenderer.invoke(IPC_CHANNELS.getExecutionPolicy),

  updateExecutionPolicy: (patch: Partial<ExecutionPolicySettings>) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateExecutionPolicy, patch),

  getSandboxStatus: () => ipcRenderer.invoke(IPC_CHANNELS.getSandboxStatus),

  cleanupSandbox: () => ipcRenderer.invoke(IPC_CHANNELS.cleanupSandbox),

  getAutoCheckSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getAutoCheckSettings),

  updateAutoCheckSettings: (patch: Partial<AutoCheckSettings>) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateAutoCheckSettings, patch),

  describeWorkspaceCheck: (workspacePath: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.describeWorkspaceCheck, workspacePath),

  approveArtifactPlan: (artifactId: string, feedback?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.approveArtifactPlan, artifactId, feedback),
  commentOnArtifact: (artifactId: string, comments: ArtifactComment[], intent: ArtifactCommentIntent) =>
    ipcRenderer.invoke(IPC_CHANNELS.commentOnArtifact, artifactId, comments, intent),
  listMemories: () => ipcRenderer.invoke(IPC_CHANNELS.listMemories),
  addMemory: (input: { scope: MemoryScope; workspacePath?: string; content: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.addMemory, input),
  updateMemory: (id: string, content: string) => ipcRenderer.invoke(IPC_CHANNELS.updateMemory, id, content),
  deleteMemory: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.deleteMemory, id),
  getMemorySettings: () => ipcRenderer.invoke(IPC_CHANNELS.getMemorySettings),
  updateMemorySettings: (patch: Partial<MemorySettings>) => ipcRenderer.invoke(IPC_CHANNELS.updateMemorySettings, patch),
  getActivityOverview: () => ipcRenderer.invoke(IPC_CHANNELS.getActivityOverview),
  getNotificationSettings: () => ipcRenderer.invoke(IPC_CHANNELS.getNotificationSettings),
  updateNotificationSettings: (patch: Partial<NotificationSettings>) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateNotificationSettings, patch),
  testNotification: () => ipcRenderer.invoke(IPC_CHANNELS.testNotification),

  // File Snapshots & Rollback
  rollbackToSnapshot: (snapshotId: string, options?: { force?: boolean }) =>
    ipcRenderer.invoke(IPC_CHANNELS.rollbackToSnapshot, snapshotId, options),
  revertSnapshotHunk: (snapshotId: string, hunkIndex: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.revertSnapshotHunk, snapshotId, hunkIndex),

  // Background Tasks & Schedules
  killTask: (taskId: string) => ipcRenderer.invoke(IPC_CHANNELS.killTask, taskId),

  sendTaskInput: (taskId: string, input: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.sendTaskInput, taskId, input),

  cancelSchedule: (jobId: string) => ipcRenderer.invoke(IPC_CHANNELS.cancelSchedule, jobId),

  // Multi-Account Anti-Ban Pool & Live Gemini Drawer
  listAccounts: () => ipcRenderer.invoke(IPC_CHANNELS.listAccounts),

  addAccount: (label: string) => ipcRenderer.invoke(IPC_CHANNELS.addAccount, label),

  removeAccount: (accountId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.removeAccount, accountId),

  verifyAccountLogin: (accountId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.verifyAccountLogin, accountId),

  loginWithSystemBrowser: (accountId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.loginWithSystemBrowser, accountId),

  resetAccountSession: (accountId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.resetAccountSession, accountId),

  discoverWebModels: (accountId?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.discoverWebModels, accountId),
  verifyWebModel: (conversationId: string, model: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.verifyWebModel, conversationId, model),

  updateAntiBanPolicy: (patch: Partial<AntiBanPolicyConfig>) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateAntiBanPolicy, patch),

  toggleLiveDrawer: (opts: {
    visible: boolean
    accountId?: string
    slotId?: string
    bounds?: { x: number; y: number; width: number; height: number }
  }) => ipcRenderer.invoke(IPC_CHANNELS.toggleLiveDrawer, opts),

  // Customizations: MCP, Skills, Rules (~/.gemini/config bidirectional sync)
  getCustomizations: (workspacePath?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.getCustomizations, workspacePath),

  toggleMcpServer: (name: string, enabled: boolean, pinnedActive?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.toggleMcpServer, name, enabled, pinnedActive),

  activateMcpServerNow: (name: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.activateMcpServerNow, name),

  // Browser Agent, Clipboard & Workspace Binding
  updateConversationWorkspace: (conversationId: string, workspacePath: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.updateConversationWorkspace, conversationId, workspacePath),

  saveClipboardImage: (dataUrl: string, suggestedName?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.saveClipboardImage, dataUrl, suggestedName),

  pickAttachmentFiles: () => ipcRenderer.invoke(IPC_CHANNELS.pickAttachmentFiles),

  openExternalPath: (filePath: string, line?: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.openExternalPath, filePath, line),

  setTitleBarOverlay: (opts: { color: string; symbolColor: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.setTitleBarOverlay, opts),

  // Event Stream Subscription
  onStreamEvent: (listener: (event: AgentStreamEvent) => void) => {
    const wrapped = (_event: IpcRendererEvent, payload: AgentStreamEvent): void => {
      listener(payload)
    }
    ipcRenderer.on(IPC_CHANNELS.streamEvent, wrapped)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.streamEvent, wrapped)
    }
  }
}

// Guard exposure so main process can safely import { IPC_CHANNELS } from '../preload/uiPreload'
if (typeof process !== 'undefined' && process.type === 'renderer') {
  if (process.contextIsolated && contextBridge?.exposeInMainWorld) {
    contextBridge.exposeInMainWorld('agentApi', agentApi)
    contextBridge.exposeInMainWorld('agentFileUtils', agentFileUtils)
  } else if (typeof window !== 'undefined') {
    const win = window as unknown as {
      agentApi: DesktopAgentRendererApi
      agentFileUtils: AgentRendererFileUtils
    }
    win.agentApi = agentApi
    win.agentFileUtils = agentFileUtils
  }
}
