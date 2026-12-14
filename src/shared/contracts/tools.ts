import type { ApprovalDecision, ToolApprovalAsk } from './policy'
import type { AttachmentPayload, GeminiModelTier } from './transport'

export type StepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'

export interface ChecklistStep {
  title: string
  status: StepStatus
}

export interface ArtifactMetadata {
  Summary: string
  UserFacing: boolean
  RequestFeedback: boolean
}

export interface ArtifactRecord {
  id: string
  conversationId: string
  filePath: string
  title: string
  summary: string
  userFacing: boolean
  requestFeedback: boolean
  approved?: boolean
  content: string
  updatedAt: string
}

export interface QuestionItem {
  question: string
  options: string[]
  is_multi_select?: boolean
}

export interface PendingQuestionRequest {
  requestId: string
  conversationId: string
  callId: string
  questions: QuestionItem[]
  createdAt: string
}

export interface FileSnapshotRecord {
  id: string
  conversationId: string
  turnIndex: number
  toolCallId: string
  filePath: string
  existedBefore: boolean
  beforeSha256: string | null
  afterSha256: string | null
  unifiedDiff: string
  createdAt: string
}

/** `toolCallId` of the snapshot that records an undo: the prefix plus the undone snapshot's id. */
export const SNAPSHOT_UNDO_PREFIX = 'undo:'
/** `toolCallId` of the snapshot that records undoing one hunk of a change: prefix, snapshot id, `#`, hunk index. */
export const SNAPSHOT_HUNK_UNDO_PREFIX = 'undo-hunk:'

export function hunkUndoToolCallId(snapshotId: string, hunkIndex: number): string {
  return `${SNAPSHOT_HUNK_UNDO_PREFIX}${snapshotId}#${hunkIndex}`
}

export function parseHunkUndo(toolCallId: string): { snapshotId: string; hunkIndex: number } | null {
  if (!toolCallId.startsWith(SNAPSHOT_HUNK_UNDO_PREFIX)) return null
  const rest = toolCallId.slice(SNAPSHOT_HUNK_UNDO_PREFIX.length)
  const at = rest.lastIndexOf('#')
  const hunkIndex = Number(rest.slice(at + 1))
  if (at <= 0 || !Number.isInteger(hunkIndex) || hunkIndex < 0) return null
  return { snapshotId: rest.slice(0, at), hunkIndex }
}

/** A snapshot the user made by undoing (a whole change, or one hunk of it), not an edit of the agent. */
export function isUndoSnapshot(snapshot: Pick<FileSnapshotRecord, 'toolCallId'>): boolean {
  return (
    snapshot.toolCallId.startsWith(SNAPSHOT_UNDO_PREFIX) || snapshot.toolCallId.startsWith(SNAPSHOT_HUNK_UNDO_PREFIX)
  )
}

/**
 * What of a change is undone right now: the whole of it, or some of its hunks (by index). An undo
 * that was itself undone no longer counts.
 */
export function undoneHunksOf(
  snapshotId: string,
  snapshots: Array<Pick<FileSnapshotRecord, 'id' | 'toolCallId'>>
): { all: boolean; hunks: Set<number> } {
  const undoneIds = new Set<string>()
  for (const s of snapshots) {
    if (s.toolCallId.startsWith(SNAPSHOT_UNDO_PREFIX)) undoneIds.add(s.toolCallId.slice(SNAPSHOT_UNDO_PREFIX.length))
  }
  let all = false
  const hunks = new Set<number>()
  for (const s of snapshots) {
    if (undoneIds.has(s.id)) continue
    if (s.toolCallId === `${SNAPSHOT_UNDO_PREFIX}${snapshotId}`) all = true
    const hunk = parseHunkUndo(s.toolCallId)
    if (hunk?.snapshotId === snapshotId) hunks.add(hunk.hunkIndex)
  }
  return { all, hunks }
}

/** What undoing one recorded file change did. */
export interface SnapshotRollbackResult {
  /**
   * - reverted: the change was taken out of the file (the undo is itself recorded as a snapshot).
   * - already-reverted: the file already reads as it did before the change; nothing was written.
   * - conflict: the file changed afterwards in a way that cannot be told apart from this change;
   *   nothing was written. Calling again with `force` restores the pre-change version anyway.
   */
  status: 'reverted' | 'already-reverted' | 'conflict'
  filePath: string
  /** reverted: the file had later edits (the user's or the agent's) and they were kept. */
  keptLaterEdits?: boolean
  /** conflict: what happened to the file after the change. */
  conflict?: 'modified' | 'deleted' | 'not-text'
  /** conflict: forcing would delete the file, because the change created it. */
  forceDeletesFile?: boolean
  /** reverted: the snapshot recording this undo, which can be undone in turn. */
  undoSnapshotId?: string
  /** Files written or deleted. */
  restoredFiles: string[]
}

export interface BackgroundTaskInfo {
  taskId: string
  conversationId: string
  ownerAgent: string
  commandLine: string
  toolSummary: string
  cwd: string
  pid?: number
  isDaemon: boolean
  status: 'running' | 'completed' | 'failed' | 'killed'
  exitCode: number | null
  startedAt: string
  completedAt?: string
  recentOutput: string
  logFilePath: string
  /** Ran in the command sandbox (Windows): it could change files only inside the workspace. */
  sandboxed?: boolean
}

export interface ScheduleJobInfo {
  jobId: string
  conversationId: string
  ownerAgent: string
  kind: 'timer' | 'cron'
  durationSeconds?: number
  cronExpression?: string
  prompt: string
  isDaemon: boolean
  timerCondition?: string
  status: 'active' | 'completed' | 'cancelled'
  iterations: number
  maxIterations?: number
  createdAt: string
  nextFireAt?: string
}

export interface SubagentDefinitionRecord {
  name: string
  description: string
  systemPrompt: string
  enableWriteTools: boolean
  enableMCPTools: boolean
  enableSubagentTools: boolean
  builtIn?: boolean
}

export interface SubagentInstanceRecord {
  subagentId: string
  parentConversationId: string
  typeName: string
  role: string
  model: GeminiModelTier
  workspaceMode: 'inherit' | 'share' | 'branch'
  effectiveWorkspacePath: string
  status: 'working' | 'idle' | 'failed' | 'killed'
  accountId?: string
  geminiChatId?: string
  createdAt: string
}

export interface McpServerStatus {
  name: string
  sourcePath: string
  transport: 'stdio' | 'sse' | 'streamable-http'
  command?: string
  args?: string[]
  url?: string
  enabled: boolean
  pinnedActive: boolean
  connected: boolean
  toolCount: number
  tools: Array<{ name: string; description: string }>
  lastError?: string
}

export interface SkillSummary {
  name: string
  description: string
  skillFilePath: string
  scope: 'workspace' | 'global' | 'agents-global' | 'builtin'
}

export interface RuleSummary {
  id: string
  filePath: string
  scope: 'workspace' | 'global'
  alwaysOn: boolean
  contentPreview: string
}

export interface ToolExecutionContext {
  conversationId: string
  turnIndex: number
  callId: string
  agentName: string
  workspaceRoot: string
  artifactDir: string
  abortSignal: AbortSignal
  emitProgress: (patch: { title?: string; streamingLog?: string }) => void
  notifyReactiveWakeup: (targetConversationId: string, targetAgentName: string, systemMessage: string) => void
  requestUserQuestions: (questions: QuestionItem[], callId: string) => Promise<Record<string, string>>
  /** Asks the user while the call runs (e.g. to leave the command sandbox) and waits for the answer. */
  requestApproval?: (ask: ToolApprovalAsk) => Promise<ApprovalDecision>
}

export interface ToolResultPayload {
  ok: boolean
  outputText: string
  attachments?: AttachmentPayload[]
  uiMeta?: {
    diffPatch?: {
      filePath: string
      unifiedDiff: string
      snapshotId: string
    }
    artifact?: ArtifactRecord
    taskId?: string
    checklistSteps?: ChecklistStep[]
    focusText?: string
    suspendAgentLoop?: boolean
    /** Browser tools: the page the controlled browser shows after the call */
    browserPage?: { url: string; title: string; consoleErrors: string[] }
    /** Images shown to the user on the tool's card but not sent to the model (a browser recording) */
    userImages?: string[]
  }
}

/** The change a file-writing call would make, computed without making it (approval previews). */
export interface ToolChangePreview {
  filePath: string
  unifiedDiff: string
}

export interface RegisteredTool<TArgs = Record<string, unknown>> {
  name: string
  source: 'builtin' | `mcp:${string}`
  tier: 'core' | 'lazy'
  description: string
  parametersJsonSchema: Record<string, unknown>
  execute: (args: TArgs, ctx: ToolExecutionContext) => Promise<ToolResultPayload>
  /** Optional dry run for approval cards: what the call would change, without changing it. */
  previewChange?: (args: TArgs, ctx: ToolExecutionContext) => Promise<ToolChangePreview | null>
}

export interface ParsedToolInvocation {
  callId: string
  name: string
  arguments: Record<string, unknown>
}
