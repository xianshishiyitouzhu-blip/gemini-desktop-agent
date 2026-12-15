export type ThinkingEffortLevel = 'low' | 'medium' | 'high'

export type OfficialModelPresetId =
  | '4-carbon'
  | '4-neon'
  | '4-hydrogen'
  | 'auto'
  | 'gemini-4-carbon'
  | 'gemini-4-neon'
  | 'gemini-4-hydrogen'
  | 'gemini-pro'
  | 'gemini-thinking'
  | 'gemini-flash'

/**
 * Supports Gemini 4 web official models ('4-carbon@high', '4-neon@medium', '4-hydrogen@low', 'auto')
 * as well as dynamically discovered web menu models ('web:...@high').
 */
export type GeminiModelTier = string
/** Used only when there is no saved/explicit choice. Never silently change an existing selection. */
export const DEFAULT_WEB_MODEL: GeminiModelTier = '4-hydrogen@low'

export interface DiscoveredWebModel {
  /** Spec identifier prefixed with `web:`, e.g. `web:4 Carbon` */
  id: string
  /** Primary title shown in Gemini Web menu (e.g. 'Code & complex work') */
  title: string
  /** Subtitle / model family shown in Gemini Web menu (e.g. '4 Carbon') */
  subtitle?: string
  /** Whether currently active in the probed slot */
  isSelected?: boolean
  /** Whether this model supports the Thinking level selector */
  supportsThinking: boolean
}

export interface OfficialModelCatalogEntry {
  id: '4-carbon' | '4-neon' | '4-hydrogen' | 'auto'
  /** Primary task label from Gemini Web UI, e.g. 'Code & complex work' */
  taskTitle: string
  /** Official model name from Gemini Web UI, e.g. '4 Carbon' */
  modelName: string
  /** Short header label used in Gemini Web top-left pill, e.g. 'Carbon' */
  pillName: string
  defaultEffort: ThinkingEffortLevel
  supportsThinking: boolean
}

/**
 * Exact 3 native Thinking levels from Gemini Web's model picker menu.
 */
export const THINKING_EFFORT_OPTIONS: Array<{
  value: ThinkingEffortLevel
  label: string
  subtitle: string
}> = [
  {
    value: 'low',
    label: 'Low',
    subtitle: 'Fast and efficient'
  },
  {
    value: 'medium',
    label: 'Medium',
    subtitle: 'Balanced depth'
  },
  {
    value: 'high',
    label: 'High',
    subtitle: 'Extra thorough'
  }
]

/**
 * Exact 4 official models from Gemini Web's model picker menu.
 */
export const OFFICIAL_MODEL_CATALOG: OfficialModelCatalogEntry[] = [
  {
    id: 'auto',
    taskTitle: 'Auto',
    modelName: 'Adapts to your needs',
    pillName: 'Auto',
    defaultEffort: 'high',
    supportsThinking: false
  },
  {
    id: '4-hydrogen',
    taskTitle: 'Everyday help',
    modelName: '4 Hydrogen',
    pillName: 'Hydrogen',
    defaultEffort: 'medium',
    supportsThinking: true
  },
  {
    id: '4-neon',
    taskTitle: 'Deeper analysis',
    modelName: '4 Neon',
    pillName: 'Neon',
    defaultEffort: 'high',
    supportsThinking: true
  },
  {
    id: '4-carbon',
    taskTitle: 'Code & complex work',
    modelName: '4 Carbon',
    pillName: 'Carbon',
    defaultEffort: 'high',
    supportsThinking: true
  }
]

const LEGACY_BASE_ALIASES: Record<string, '4-carbon' | '4-neon' | '4-hydrogen' | 'auto'> = {
  'gemini-4-carbon': '4-carbon',
  'gemini-2.5-pro': '4-carbon',
  'gemini-pro': '4-carbon',
  'gemini-4-neon': '4-neon',
  'gemini-deep-research': '4-neon',
  'gemini-4-hydrogen': '4-hydrogen',
  'gemini-2.5-flash-thinking': '4-hydrogen',
  'gemini-2.5-flash': '4-hydrogen',
  'gemini-thinking': '4-carbon',
  'gemini-flash': '4-hydrogen'
}

function normalizeEffort(raw?: string): ThinkingEffortLevel {
  const clean = (raw ?? '').trim().toLowerCase()
  if (clean === 'low' || clean === 'minimal' || clean === 'concise') return 'low'
  if (clean === 'medium' || clean === 'med') return 'medium'
  return 'high'
}

export interface ParsedModelSpec {
  raw: string
  baseModel: string
  effort: ThinkingEffortLevel
  hasExplicitEffort: boolean
  isWebDynamic: boolean
  webExactTitle?: string
  displayName: string
  pillLabel: string
  effortLabel: string
  supportsThinking: boolean
  fullDisplayLabel: string
}

export function parseModelSpec(spec?: string | null): ParsedModelSpec {
  const raw = (spec ?? '').trim() || DEFAULT_WEB_MODEL
  let basePart = raw
  let explicitEffortRaw: string | undefined

  const atIdx = raw.lastIndexOf('@')
  if (atIdx > 0) {
    explicitEffortRaw = raw.slice(atIdx + 1)
    basePart = raw.slice(0, atIdx)
  }

  const canonicalBase = LEGACY_BASE_ALIASES[basePart] ?? basePart
  const effort = normalizeEffort(explicitEffortRaw)
  const effortMeta = THINKING_EFFORT_OPTIONS.find((e) => e.value === effort)!

  if (canonicalBase.startsWith('web:')) {
    const exactTitle = canonicalBase.slice(4).trim() || '4 Carbon'
    const isAuto = /^auto$/i.test(exactTitle)
    return {
      raw,
      baseModel: `web:${exactTitle}`,
      effort,
      hasExplicitEffort: Boolean(explicitEffortRaw),
      isWebDynamic: true,
      webExactTitle: exactTitle,
      displayName: exactTitle,
      pillLabel: isAuto ? 'Auto' : `${exactTitle} ${effortMeta.label}`,
      effortLabel: effortMeta.label,
      supportsThinking: !isAuto,
      fullDisplayLabel: isAuto ? 'Auto' : `${exactTitle} (${effortMeta.label})`
    }
  }

  const catalogMatch =
    OFFICIAL_MODEL_CATALOG.find((c) => c.id === canonicalBase) ?? OFFICIAL_MODEL_CATALOG[3]!
  const finalEffort = explicitEffortRaw ? effort : catalogMatch.defaultEffort
  const finalEffortMeta = THINKING_EFFORT_OPTIONS.find((e) => e.value === finalEffort)!

  const isAuto = catalogMatch.id === 'auto'
  return {
    raw,
    baseModel: catalogMatch.id,
    effort: finalEffort,
    hasExplicitEffort: Boolean(explicitEffortRaw),
    isWebDynamic: false,
    displayName: isAuto ? 'Auto' : catalogMatch.modelName,
    pillLabel: isAuto ? 'Auto' : `${catalogMatch.pillName} ${finalEffortMeta.label}`,
    effortLabel: finalEffortMeta.label,
    supportsThinking: catalogMatch.supportsThinking,
    fullDisplayLabel: isAuto ? 'Auto' : `${catalogMatch.modelName} (${finalEffortMeta.label})`
  }
}

export function formatModelSpec(
  baseModel: string,
  effort: ThinkingEffortLevel = 'high'
): GeminiModelTier {
  const cleanBase = baseModel.includes('@') ? parseModelSpec(baseModel).baseModel : baseModel.trim()
  if (cleanBase === 'auto') return 'auto'
  return `${cleanBase || '4-carbon'}@${effort}`
}

export interface AttachmentPayload {
  filePath: string
  mimeType: string
  displayName: string
}

export type TransportErrorCode =
  | 'AUTH_REQUIRED'
  | 'CAPTCHA_BLOCKED'
  | 'RATE_LIMITED'
  | 'CONTENT_FILTERED'
  | 'NETWORK_ERROR'
  | 'DOM_CHANGED'
  | 'ABORTED'

export type RawStreamChunk =
  | { type: 'session_bound'; accountId: string; geminiChatId: string; chatUrl: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'text_delta'; delta: string }
  /** A new full answer supersedes the provisional text, including provisional tool markup. */
  | { type: 'text_replace'; text: string }
  | { type: 'image_generated'; filePath: string; mimeType: string; alt?: string }
  | { type: 'turn_complete'; finishReason: 'stop' | 'interrupted' | 'max_tokens' }
  | {
      type: 'error'
      code: TransportErrorCode
      message: string
      accountId?: string
      recoverable: boolean
      /**
       * Whether the prompt reached the model's chat history: `false` = failed before submission
       * (safe to resend as-is), `true` = the model saw it and the reply was cut off,
       * `undefined` = unknown (e.g. submission ack timed out, or the server rejected the request).
       */
      delivered?: boolean
      /** Only a confirmed, standalone web-service retry message. Never authorizes resending. */
      retrySuggested?: boolean
      /** Exact new prompt in the bound chat; the client stopped this still-empty generation. */
      confirmedStall?: true
    }

export interface SessionCreateOptions {
  /** Only a primary /goal may wait through a cold, initially absent model header. */
  waitForGoalPicker?: boolean
  /** Stop waiting for a bound webpage if the local actor has been stopped. */
  signal?: AbortSignal
  /** Keep the account across compaction even when the new chat has no id yet. */
  strictAccount?: boolean
  preferredAccountId?: string
  resumeChatId?: string
  model?: GeminiModelTier
  gemId?: string
  ownerAgentId: string
  conversationId: string
}

export interface WebModelCheck {
  model: string
  effortVerified: boolean
  effort?: ThinkingEffortLevel
}

export interface LiveSlotDescriptor {
  slotId: string
  /** Last successful pre-submit model readback, not a guess about the current page. */
  modelCheck?: WebModelCheck
  accountId: string
  accountLabel: string
  ownerAgentId: string
  conversationId: string
  geminiChatId?: string
  chatUrl: string
  busy: boolean
}

export interface IGeminiTransport {
  readonly kind: 'electron-webview'
  checkAccountAuth(accountId: string): Promise<{ authenticated: boolean; email?: string }>
  /** Passive recovery only: a loading shell isn't a ready editor. */
  confirmGoalAccount?(accountId: string, current: () => boolean): Promise<boolean>
  discoverAccountModels?(accountId?: string): Promise<DiscoveredWebModel[]>
  verifySessionModel?(slotId: string): Promise<WebModelCheck>
  loginWithSystemBrowser?(
    accountId: string
  ): Promise<{ authenticated: boolean; email?: string; importedCount: number }>
  resetAccountSession?(accountId: string): Promise<void>
  openLiveDrawer(opts: {
    accountId?: string
    slotId?: string
    visible: boolean
    bounds?: { x: number; y: number; width: number; height: number }
  }): Promise<void>
  listLiveSlots(): LiveSlotDescriptor[]
  acquireSession(
    opts: SessionCreateOptions
  ): Promise<{ slotId: string; accountId: string; geminiChatId?: string }>
  sendTurn(
    slotId: string,
    input: { text: string; attachments?: AttachmentPayload[] },
    signal?: AbortSignal
  ): AsyncIterable<RawStreamChunk>
  releaseSession(slotId: string, keepRemoteChat?: boolean): Promise<void>
}

export interface BrowserActionSnapshot {
  url: string
  title: string
  interactiveElements: Array<{
    refId: string
    tag: string
    role?: string
    text: string
    selector: string
  }>
  textExcerpt: string
  captchaDetected: boolean
  /** Console errors and failed loads since the page was opened (newest last) */
  consoleErrors?: string[]
}

/** One tab of a controlled browser session */
export interface BrowserTabInfo {
  index: number
  url: string
  title: string
  active: boolean
}

export interface BrowserRecordingResult {
  savedPath: string
  frames: number
  seconds: number
  truncated: boolean
}

export interface IBrowserController {
  navigate(sessionId: string, url: string): Promise<BrowserActionSnapshot>
  snapshot(sessionId: string): Promise<BrowserActionSnapshot>
  click(sessionId: string, selectorOrRef: string): Promise<BrowserActionSnapshot>
  fill(sessionId: string, selectorOrRef: string, value: string): Promise<BrowserActionSnapshot>
  scroll(sessionId: string, direction: 'up' | 'down', pixels?: number): Promise<BrowserActionSnapshot>
  captureScreenshot(sessionId: string, savePath: string): Promise<{ savedPath: string }>
  closeSession(sessionId: string): Promise<void>
  /** Presses a key or key combination (e.g. "Enter", "Control+A"), first focusing an element if given */
  pressKey?(sessionId: string, key: string, selectorOrRef?: string): Promise<BrowserActionSnapshot>
  /** Moves the mouse over an element (menus and tooltips that open on hover) */
  hover?(sessionId: string, selectorOrRef: string): Promise<BrowserActionSnapshot>
  listTabs?(sessionId: string): Promise<BrowserTabInfo[]>
  /** Opens a new tab (with a URL, or blank) and makes it the active one */
  newTab?(sessionId: string, url?: string): Promise<BrowserActionSnapshot>
  switchTab?(sessionId: string, index: number): Promise<BrowserActionSnapshot>
  closeTab?(sessionId: string, index: number): Promise<BrowserTabInfo[]>
  /**
   * Shows the active tab to the user in a window of its own (to sign in, or pass a human check
   * themselves) and waits until they close it; the page as it is then
   */
  showForUser?(sessionId: string, opts: { message: string; signal?: AbortSignal; timeoutMs?: number }): Promise<BrowserActionSnapshot>
  isRecording?(sessionId: string): boolean
  startRecording?(sessionId: string): Promise<void>
  /** Saves the replay (an animated PNG); null when nothing was recording */
  stopRecording?(sessionId: string, savePath: string): Promise<BrowserRecordingResult | null>
}
