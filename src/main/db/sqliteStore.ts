import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type {
  AccountHealthStatus,
  AntiBanPolicyConfig,
  ArtifactRecord,
  AttachmentPayload,
  BoardMessageRecord,
  ChatMessageRecord,
  MessageCursor,
  MessagePage,
  ChecklistStep,
  ConversationIsolation,
  ConversationSummary,
  FileSnapshotRecord,
  GeminiModelTier,
  GoogleAccountProfile,
  ScheduleJobInfo,
  SlashCommandMode,
  SubagentDefinitionRecord,
  SubagentInstanceRecord,
  SwarmMemberRecord,
  SwarmMemberState,
  SwarmOverviewPlan,
  SwarmSessionState,
  ToolCallViewRecord,
  WorkspaceIsolationMode
} from '@shared/index'
import {
  AUTO_CHECK_MAX_FIX_ROUNDS,
  MESSAGE_PAGE_SIZE,
  DEFAULT_AUTO_CHECK_SETTINGS,
  DEFAULT_EXECUTION_POLICY,
  DEFAULT_MEMORY_SETTINGS,
  DEFAULT_NOTIFICATION_SETTINGS,
  generateSessionNonce
} from '@shared/index'
import type {
  ApprovalMode,
  AutoCheckSettings,
  ExecutionPolicySettings,
  MemoryEntry,
  MemoryScope,
  MemorySettings,
  NotificationSettings
} from '@shared/index'

/** How a project folder is matched for its memories: absolute, no trailing slash, case-blind on Windows */
export function memoryWorkspaceKey(workspacePath: string): string {
  const abs = resolve(workspacePath).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) seen.add(trimmed)
  }
  return Array.from(seen)
}

function normalizeExecutionPolicy(
  raw: Partial<ExecutionPolicySettings> | undefined
): ExecutionPolicySettings {
  const modes: ApprovalMode[] = ['strict', 'auto', 'full']
  const mode = raw?.approvalMode
  return {
    approvalMode: mode && modes.includes(mode) ? mode : DEFAULT_EXECUTION_POLICY.approvalMode,
    commandAllowList: normalizeStringList(raw?.commandAllowList),
    commandDenyList: normalizeStringList(raw?.commandDenyList),
    trustedWorkspaces: normalizeStringList(raw?.trustedWorkspaces),
    sandboxCommands:
      typeof raw?.sandboxCommands === 'boolean' ? raw.sandboxCommands : DEFAULT_EXECUTION_POLICY.sandboxCommands,
    sandboxBypassCommands: normalizeStringList(raw?.sandboxBypassCommands)
  }
}

function normalizeAutoCheckSettings(raw: Partial<AutoCheckSettings> | undefined): AutoCheckSettings {
  const rounds = Number(raw?.maxFixRounds)
  const bounded = (value: unknown, max: number, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value))) : fallback
  const customCommands: Record<string, string> = {}
  if (raw?.customCommands && typeof raw.customCommands === 'object') {
    for (const [folder, command] of Object.entries(raw.customCommands)) {
      if (typeof command !== 'string') continue
      const path = folder.trim()
      const cmd = command.trim()
      if (path && cmd) customCommands[path] = cmd
    }
  }
  return {
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_AUTO_CHECK_SETTINGS.enabled,
    autoResumeGoals: typeof raw?.autoResumeGoals === 'boolean' ? raw.autoResumeGoals : DEFAULT_AUTO_CHECK_SETTINGS.autoResumeGoals,
    maxWebSends: bounded(raw?.maxWebSends, 60, 60),
    maxTaskMinutes: bounded(raw?.maxTaskMinutes, 720, 120),
    restartWindowHours: raw?.restartWindowHours === 4 || raw?.restartWindowHours === 12 ? raw.restartWindowHours : 1,
    maxFixRounds: Number.isFinite(rounds)
      ? Math.min(AUTO_CHECK_MAX_FIX_ROUNDS, Math.max(0, Math.floor(rounds)))
      : DEFAULT_AUTO_CHECK_SETTINGS.maxFixRounds,
    customCommands,
    pageCheck: typeof raw?.pageCheck === 'boolean' ? raw.pageCheck : DEFAULT_AUTO_CHECK_SETTINGS.pageCheck
  }
}

/** Conversation settings kept together in one JSON column (extras_json) */
export interface ConversationExtras {
  isolation?: ConversationIsolation
  /** More folders the conversation works in besides its own (absolute paths) */
  extraFolders?: string[]
  /** A conversation without a folder of the user's: it works in a scratch folder of the app's */
  scratch?: boolean
}

function parseConversationExtras(value: unknown): ConversationExtras {
  const parsed = safeJsonParse<unknown>(value, {})
  const raw = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  const extras: ConversationExtras = {}
  const iso = raw.isolation as Partial<ConversationIsolation> | undefined
  if (iso && typeof iso.baseWorkspacePath === 'string' && typeof iso.createdAt === 'string') {
    extras.isolation = {
      baseWorkspacePath: iso.baseWorkspacePath,
      createdAt: iso.createdAt,
      ...(typeof iso.branchName === 'string' ? { branchName: iso.branchName } : {}),
      ...(typeof iso.mergedAt === 'string' ? { mergedAt: iso.mergedAt } : {})
    }
  }
  if (Array.isArray(raw.extraFolders)) {
    const folders = raw.extraFolders.filter((f): f is string => typeof f === 'string' && f.length > 0)
    if (folders.length > 0) extras.extraFolders = folders
  }
  if (raw.scratch === true) extras.scratch = true
  return extras
}

/** The extras a conversation shows (summary fields) */
function extrasForSummary(extras: ConversationExtras): Partial<ConversationSummary> {
  return {
    ...(extras.isolation ? { isolation: extras.isolation } : {}),
    ...(extras.extraFolders?.length ? { extraFolders: extras.extraFolders } : {}),
    ...(extras.scratch ? { scratch: true } : {})
  }
}

export interface ConversationInternalState {
  summary: ConversationSummary
  extras: ConversationExtras
  sessionNonce: string
  turnCount: number
  cumulativeBytes: number
  goalVerificationAttempts: number
}

export interface McpServerPreference {
  name: string
  enabled: boolean
  pinnedActive: boolean
}

export const DEFAULT_ANTI_BAN_POLICY: AntiBanPolicyConfig = {
  minInterTurnDelayMs: 1800,
  maxInterTurnDelayMs: 4200,
  maxConcurrentPerAccount: 2,
  autoPauseOnCaptcha: true,
  sanitizeUserAgent: true
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function toSqlBool(val: boolean | undefined): number {
  return val ? 1 : 0
}

function fromSqlBool(val: unknown): boolean {
  return Number(val) === 1
}

export class SqliteStore {
  public readonly db: DatabaseSync
  public readonly dbPath: string

  constructor(dbPath: string) {
    this.dbPath = dbPath
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    try {
      this.initPragmasAndSchema()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private initPragmasAndSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
    `)
    // DDL, compatibility columns and default policy are all-or-nothing.
    this.transaction(() => this.installSchema())
  }

  private installSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        model TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'normal',
        active_account_id TEXT,
        gemini_chat_id TEXT,
        focus_text TEXT,
        steps_json TEXT NOT NULL DEFAULT '[]',
        swarm_id TEXT,
        session_nonce TEXT NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0,
        cumulative_bytes INTEGER NOT NULL DEFAULT 0,
        goal_verification_attempts INTEGER NOT NULL DEFAULT 0,
        extras_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_updated
        ON conversations(updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        role TEXT NOT NULL,
        thinking_text TEXT,
        content TEXT NOT NULL DEFAULT '',
        attachments_json TEXT,
        tool_calls_json TEXT,
        turn_index INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conv_order
        ON messages(conversation_id, turn_index ASC, created_at ASC);

      -- Only a pointer to the lead's last durable message. No extra copy of prompts,
      -- tool output, approvals, or short-lived computer screenshots.
      CREATE TABLE IF NOT EXISTS lead_checkpoints (
        conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        owner_pid INTEGER NOT NULL,
        goal_resume TEXT,
        announced INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        user_facing INTEGER NOT NULL DEFAULT 1,
        request_feedback INTEGER NOT NULL DEFAULT 0,
        approved INTEGER,
        content TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(conversation_id, file_path),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS file_snapshots (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        tool_call_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        existed_before INTEGER NOT NULL,
        before_sha256 TEXT,
        after_sha256 TEXT,
        unified_diff TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_conv
        ON file_snapshots(conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        email TEXT,
        partition TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'unauthenticated',
        active_slots INTEGER NOT NULL DEFAULT 0,
        max_concurrency INTEGER NOT NULL DEFAULT 2,
        cooldown_until INTEGER,
        total_turns INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS anti_ban_policy (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        min_inter_turn_delay_ms INTEGER NOT NULL,
        max_inter_turn_delay_ms INTEGER NOT NULL,
        max_concurrent_per_account INTEGER NOT NULL,
        auto_pause_on_captcha INTEGER NOT NULL,
        sanitize_user_agent INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS swarm_sessions (
        swarm_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        title TEXT NOT NULL,
        overview_plan_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS swarm_members (
        swarm_id TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        added_by TEXT NOT NULL,
        model TEXT NOT NULL,
        state TEXT NOT NULL,
        workspace_mode TEXT NOT NULL,
        effective_workspace_path TEXT NOT NULL,
        branch_name TEXT,
        account_id TEXT,
        gemini_chat_id TEXT,
        session_nonce TEXT NOT NULL,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        last_post_seq INTEGER,
        last_post_time TEXT,
        parked_options_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (swarm_id, name),
        FOREIGN KEY (swarm_id) REFERENCES swarm_sessions(swarm_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS swarm_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        swarm_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        text TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        kind TEXT NOT NULL DEFAULT 'post',
        created_at TEXT NOT NULL,
        FOREIGN KEY (swarm_id) REFERENCES swarm_sessions(swarm_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_swarm_messages_seq
        ON swarm_messages(swarm_id, seq ASC);

      CREATE TABLE IF NOT EXISTS subagent_definitions (
        conversation_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        enable_write_tools INTEGER NOT NULL DEFAULT 1,
        enable_mcp_tools INTEGER NOT NULL DEFAULT 1,
        enable_subagent_tools INTEGER NOT NULL DEFAULT 0,
        built_in INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (conversation_id, name),
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS subagents (
        subagent_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL,
        type_name TEXT NOT NULL,
        role TEXT NOT NULL,
        model TEXT NOT NULL,
        workspace_mode TEXT NOT NULL,
        effective_workspace_path TEXT NOT NULL,
        status TEXT NOT NULL,
        account_id TEXT,
        gemini_chat_id TEXT,
        session_nonce TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (parent_conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS schedules (
        job_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        owner_agent TEXT NOT NULL,
        kind TEXT NOT NULL,
        duration_seconds INTEGER,
        cron_expression TEXT,
        prompt TEXT NOT NULL,
        is_daemon INTEGER NOT NULL DEFAULT 0,
        timer_condition TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        iterations INTEGER NOT NULL DEFAULT 0,
        max_iterations INTEGER,
        created_at TEXT NOT NULL,
        next_fire_at TEXT,
        FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS mcp_preferences (
        name TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        pinned_active INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        workspace_key TEXT,
        workspace_path TEXT,
        content TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_workspace
        ON memories(workspace_key, created_at);
    `)
    this.addMissingColumns()

    // Ensure singleton anti_ban_policy row exists
    const existingPolicy = this.db
      .prepare('SELECT singleton_id FROM anti_ban_policy WHERE singleton_id = 1')
      .get()
    if (!existingPolicy) {
      this.db
        .prepare(
          `INSERT INTO anti_ban_policy (
            singleton_id, min_inter_turn_delay_ms, max_inter_turn_delay_ms,
            max_concurrent_per_account, auto_pause_on_captcha, sanitize_user_agent
          ) VALUES (1, ?, ?, ?, ?, ?)`
        )
        .run(
          DEFAULT_ANTI_BAN_POLICY.minInterTurnDelayMs,
          DEFAULT_ANTI_BAN_POLICY.maxInterTurnDelayMs,
          DEFAULT_ANTI_BAN_POLICY.maxConcurrentPerAccount,
          toSqlBool(DEFAULT_ANTI_BAN_POLICY.autoPauseOnCaptcha),
          toSqlBool(DEFAULT_ANTI_BAN_POLICY.sanitizeUserAgent)
        )
    }
  }

  /** Columns added after a table first shipped: databases made before then get them here */
  private addMissingColumns(): void {
    const added: Array<{ table: string; column: string; definition: string }> = [
      { table: 'conversations', column: 'extras_json', definition: "TEXT NOT NULL DEFAULT '{}'" },
      { table: 'lead_checkpoints', column: 'goal_resume', definition: 'TEXT' }
    ]
    for (const { table, column, definition } of added) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
      if (!columns.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
      }
    }
  }

  public transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // ignore rollback error if already rolled back
      }
      throw err
    }
  }

  public close(): void {
    this.db.close()
  }

  // ============================================================================
  // Conversations
  // ============================================================================

  public createConversation(input: {
    id: string
    title: string
    workspacePath: string
    model: GeminiModelTier
    mode?: SlashCommandMode
    sessionNonce?: string
    isolation?: ConversationIsolation
    extraFolders?: string[]
    scratch?: boolean
  }): ConversationInternalState {
    const now = new Date().toISOString()
    const nonce = input.sessionNonce ?? generateSessionNonce(6)
    const mode: SlashCommandMode = input.mode ?? 'normal'
    const extras: ConversationExtras = {
      ...(input.isolation ? { isolation: input.isolation } : {}),
      ...(input.extraFolders?.length ? { extraFolders: input.extraFolders } : {}),
      ...(input.scratch ? { scratch: true } : {})
    }

    this.db
      .prepare(
        `INSERT INTO conversations (
          id, title, workspace_path, model, mode, steps_json,
          session_nonce, turn_count, cumulative_bytes, goal_verification_attempts,
          extras_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, '[]', ?, 0, 0, 0, ?, ?, ?)`
      )
      .run(input.id, input.title, input.workspacePath, input.model, mode, nonce, JSON.stringify(extras), now, now)

    return this.getConversationInternal(input.id)!
  }

  public listConversations(): ConversationSummary[] {
    const rows = this.db
      .prepare('SELECT * FROM conversations ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>
    return rows.map((r) => this.mapConversationRow(r).summary)
  }

  public getConversation(id: string): ConversationSummary | null {
    return this.getConversationInternal(id)?.summary ?? null
  }

  public getConversationInternal(id: string): ConversationInternalState | null {
    const row = this.db
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapConversationRow(row)
  }

  public updateConversation(
    id: string,
    patch: Partial<{
      title: string
      workspacePath: string
      model: GeminiModelTier
      mode: SlashCommandMode
      activeAccountId: string | null
      geminiChatId: string | null
      focusText: string | null
      steps: ChecklistStep[]
      swarmId: string | null
      sessionNonce: string
      turnCount: number
      cumulativeBytes: number
      goalVerificationAttempts: number
      isolation: ConversationIsolation | null
      extraFolders: string[] | null
      scratch: boolean
    }>
  ): ConversationSummary | null {
    const current = this.getConversationInternal(id)
    if (!current) return null
    const now = new Date().toISOString()

    const sets: string[] = ['updated_at = ?']
    const vals: SQLInputValue[] = [now]

    if (patch.title !== undefined) {
      sets.push('title = ?')
      vals.push(patch.title)
    }
    if (patch.workspacePath !== undefined) {
      sets.push('workspace_path = ?')
      vals.push(patch.workspacePath)
    }
    if (patch.model !== undefined) {
      sets.push('model = ?')
      vals.push(patch.model)
    }
    if (patch.mode !== undefined) {
      sets.push('mode = ?')
      vals.push(patch.mode)
    }
    if (patch.activeAccountId !== undefined) {
      sets.push('active_account_id = ?')
      vals.push(patch.activeAccountId)
    }
    if (patch.geminiChatId !== undefined) {
      sets.push('gemini_chat_id = ?')
      vals.push(patch.geminiChatId)
    }
    if (patch.focusText !== undefined) {
      sets.push('focus_text = ?')
      vals.push(patch.focusText)
    }
    if (patch.steps !== undefined) {
      sets.push('steps_json = ?')
      vals.push(JSON.stringify(patch.steps))
    }
    if (patch.swarmId !== undefined) {
      sets.push('swarm_id = ?')
      vals.push(patch.swarmId)
    }
    if (patch.sessionNonce !== undefined) {
      sets.push('session_nonce = ?')
      vals.push(patch.sessionNonce)
    }
    if (patch.turnCount !== undefined) {
      sets.push('turn_count = ?')
      vals.push(patch.turnCount)
    }
    if (patch.cumulativeBytes !== undefined) {
      sets.push('cumulative_bytes = ?')
      vals.push(patch.cumulativeBytes)
    }
    if (patch.goalVerificationAttempts !== undefined) {
      sets.push('goal_verification_attempts = ?')
      vals.push(patch.goalVerificationAttempts)
    }
    if (patch.isolation !== undefined || patch.extraFolders !== undefined || patch.scratch !== undefined) {
      const extras: ConversationExtras = { ...current.extras }
      if (patch.isolation !== undefined) {
        if (patch.isolation) extras.isolation = patch.isolation
        else delete extras.isolation
      }
      if (patch.extraFolders !== undefined) {
        if (patch.extraFolders?.length) extras.extraFolders = patch.extraFolders
        else delete extras.extraFolders
      }
      if (patch.scratch !== undefined) {
        if (patch.scratch) extras.scratch = true
        else delete extras.scratch
      }
      sets.push('extras_json = ?')
      vals.push(JSON.stringify(extras))
    }

    vals.push(id)
    this.db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
    return this.getConversation(id)
  }

  public deleteConversation(id: string): void {
    this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id)
  }

  private mapConversationRow(row: Record<string, unknown>): ConversationInternalState {
    const extras = parseConversationExtras(row.extras_json)
    const summary: ConversationSummary = {
      id: String(row.id),
      title: String(row.title),
      workspacePath: String(row.workspace_path),
      model: String(row.model) as GeminiModelTier,
      mode: String(row.mode) as SlashCommandMode,
      activeAccountId: row.active_account_id ? String(row.active_account_id) : undefined,
      geminiChatId: row.gemini_chat_id ? String(row.gemini_chat_id) : undefined,
      focusText: row.focus_text ? String(row.focus_text) : undefined,
      steps: safeJsonParse<ChecklistStep[]>(row.steps_json, []),
      swarmId: row.swarm_id ? String(row.swarm_id) : undefined,
      ...extrasForSummary(extras),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }
    return {
      summary,
      extras,
      sessionNonce: String(row.session_nonce),
      turnCount: Number(row.turn_count ?? 0),
      cumulativeBytes: Number(row.cumulative_bytes ?? 0),
      goalVerificationAttempts: Number(row.goal_verification_attempts ?? 0)
    }
  }

  // ============================================================================
  // Messages
  // ============================================================================

  public trackLeadTurn(msg: ChatMessageRecord): void {
    this.db.prepare(
      `INSERT INTO lead_checkpoints (conversation_id, message_id, owner_pid) VALUES (?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET message_id = excluded.message_id,
         owner_pid = excluded.owner_pid, announced = 0, goal_resume = NULL`
    ).run(msg.conversationId, msg.id, process.pid)
  }

  /** Only the process holding this exact turn can arm or clear its one-shot restart ticket. */
  public setGoalRestartTicket(messageId: string, ticket: string | null): void {
    this.db.prepare('UPDATE lead_checkpoints SET goal_resume = ? WHERE message_id = ? AND owner_pid = ? AND announced = 0')
      .run(ticket, messageId, process.pid)
  }

  public clearLeadTurn(messageId: string): void {
    this.db.prepare('DELETE FROM lead_checkpoints WHERE message_id = ?').run(messageId)
  }

  /** Releasing a checkpoint never schedules work. Another open desktop must not claim a live turn. */
  public releaseLeadTurn(messageId: string): void {
    this.db.prepare('UPDATE lead_checkpoints SET owner_pid = 0, goal_resume = NULL WHERE message_id = ?').run(messageId)
  }

  public recoverLeadTurns(onRecovery: (message: ChatMessageRecord, firstNotice: boolean, ticket?: string) => void): void {
    this.transaction(() => {
      const rows = this.db.prepare('SELECT message_id, owner_pid, announced, goal_resume FROM lead_checkpoints').all()
      for (const row of rows) {
        const pid = Number(row.owner_pid)
        if (pid > 0) {
          // Signal 0 only checks liveness. Don't touch an active or inaccessible process.
          try { process.kill(pid, 0); continue } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ESRCH') continue
          }
        }
        const message = this.getMessage(String(row.message_id))
        if (!message) continue
        // Only a demonstrably dead owner can have left an armed ticket. Consume before
        // leaving this transaction; an app restart during recovery must not schedule it again.
        const ticket = pid > 0 && !row.announced && typeof row.goal_resume === 'string' ? row.goal_resume : undefined
        onRecovery(message, !row.announced, ticket)
        this.db.prepare('UPDATE lead_checkpoints SET announced = 1, owner_pid = 0, goal_resume = NULL WHERE message_id = ?').run(message.id)
      }
    })
  }

  public insertMessage(msg: ChatMessageRecord): ChatMessageRecord {
    this.db
      .prepare(
        `INSERT INTO messages (
          id, conversation_id, agent_name, role, thinking_text, content,
          attachments_json, tool_calls_json, turn_index, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        msg.id,
        msg.conversationId,
        msg.agentName,
        msg.role,
        msg.thinkingText ?? null,
        msg.content,
        msg.attachments ? JSON.stringify(msg.attachments) : null,
        msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
        msg.turnIndex,
        msg.createdAt
      )
    this.db
      .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), msg.conversationId)
    return msg
  }

  public updateMessage(
    messageId: string,
    patch: Partial<{
      thinkingText: string
      content: string
      toolCalls: ToolCallViewRecord[]
      attachments: AttachmentPayload[]
    }>
  ): ChatMessageRecord | null {
    const sets: string[] = []
    const vals: SQLInputValue[] = []

    if (patch.thinkingText !== undefined) {
      sets.push('thinking_text = ?')
      vals.push(patch.thinkingText)
    }
    if (patch.content !== undefined) {
      sets.push('content = ?')
      vals.push(patch.content)
    }
    if (patch.toolCalls !== undefined) {
      sets.push('tool_calls_json = ?')
      vals.push(JSON.stringify(patch.toolCalls))
    }
    if (patch.attachments !== undefined) {
      sets.push('attachments_json = ?')
      vals.push(JSON.stringify(patch.attachments))
    }

    if (sets.length > 0) {
      vals.push(messageId)
      this.db.prepare(`UPDATE messages SET ${sets.join(', ')} WHERE id = ?`).run(...vals)
    }
    return this.getMessage(messageId)
  }

  public getMessage(messageId: string): ChatMessageRecord | null {
    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(messageId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapMessageRow(row)
  }

  /** The user's and the agent's messages whose text contains the query, newest first */
  public searchMessages(query: string, limit: number): ChatMessageRecord[] {
    const needle = query.replace(/[!%_]/g, (c) => `!${c}`)
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE role IN ('user', 'assistant') AND content LIKE ? ESCAPE '!' ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .all(`%${needle}%`, limit) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapMessageRow(r))
  }

  public countMessages(conversationId: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ?').get(conversationId)!.n)
  }

  /** Only the requested slice crosses IPC. A cursor belongs to this conversation
   * and uses the full stable ordering, including tied turns and timestamps. */
  public messagePage(conversationId: string, cursor?: MessageCursor): MessagePage {
    const total = this.countMessages(conversationId)
    const last = Math.max(0, total - MESSAGE_PAGE_SIZE)
    let offset = last
    if (cursor !== undefined) {
      if (!cursor || typeof cursor.id !== 'string' || cursor.id.length > 256 ||
          !['older', 'newer', 'around'].includes(cursor.direction)) throw new Error('无效的消息位置。')
      const anchor = this.db.prepare('SELECT turn_index, created_at, rowid AS seq FROM messages WHERE id = ? AND conversation_id = ?')
        .get(cursor.id, conversationId)
      if (!anchor) throw new Error('找不到此对话中的消息。')
      const rank = this.db.prepare(
        'SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND (turn_index, created_at, rowid) < (?, ?, ?)'
      ).get(conversationId, anchor.turn_index, anchor.created_at, anchor.seq)!
      const at = cursor.direction === 'around' ? Math.floor(MESSAGE_PAGE_SIZE / 2)
        : cursor.direction === 'older' ? MESSAGE_PAGE_SIZE - 8 : 7
      offset = Math.max(0, Math.min(last, Number(rank.n) - at))
    }
    const rows = this.db.prepare(
      'SELECT * FROM messages WHERE conversation_id = ? ORDER BY turn_index, created_at, rowid LIMIT ? OFFSET ?'
    ).all(conversationId, MESSAGE_PAGE_SIZE, offset)
    return { messages: rows.map(r => this.mapMessageRow(r)), hasEarlier: offset > 0, hasLater: offset < last }
  }

  /** Retry and ArrowUp still refer to the actual last user request, even
   * following a very long autonomous run with no new user turns. */
  public lastUserMessage(id: string): ChatMessageRecord | undefined {
    const row = this.db.prepare(
      "SELECT * FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY turn_index DESC, created_at DESC, rowid DESC LIMIT 1"
    ).get(id)
    return row && this.mapMessageRow(row)
  }

  public listMessages(conversationId: string): ChatMessageRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM messages WHERE conversation_id = ? ORDER BY turn_index ASC, created_at ASC, rowid ASC'
      )
      .all(conversationId) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapMessageRow(r))
  }

  private mapMessageRow(row: Record<string, unknown>): ChatMessageRecord {
    const attachments = row.attachments_json
      ? safeJsonParse<AttachmentPayload[]>(row.attachments_json, [])
      : undefined
    const toolCalls = row.tool_calls_json
      ? safeJsonParse<ToolCallViewRecord[]>(row.tool_calls_json, [])
      : undefined

    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      agentName: String(row.agent_name),
      role: String(row.role) as 'user' | 'assistant' | 'system',
      thinkingText: row.thinking_text !== null && row.thinking_text !== undefined ? String(row.thinking_text) : undefined,
      content: String(row.content ?? ''),
      attachments,
      toolCalls,
      turnIndex: Number(row.turn_index ?? 0),
      createdAt: String(row.created_at)
    }
  }

  // ============================================================================
  // Artifacts
  // ============================================================================

  public upsertArtifact(artifact: ArtifactRecord): ArtifactRecord {
    const existing = this.db
      .prepare('SELECT id, approved FROM artifacts WHERE conversation_id = ? AND file_path = ?')
      .get(artifact.conversationId, artifact.filePath) as
      | { id: string; approved: number | null }
      | undefined

    const finalId = existing?.id ?? artifact.id
    const approvedVal =
      artifact.approved !== undefined
        ? toSqlBool(artifact.approved)
        : existing?.approved !== null && existing?.approved !== undefined
          ? existing.approved
          : null

    this.db
      .prepare(
        `INSERT INTO artifacts (
          id, conversation_id, file_path, title, summary,
          user_facing, request_feedback, approved, content, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id, file_path) DO UPDATE SET
          title = excluded.title,
          summary = excluded.summary,
          user_facing = excluded.user_facing,
          request_feedback = excluded.request_feedback,
          approved = excluded.approved,
          content = excluded.content,
          updated_at = excluded.updated_at`
      )
      .run(
        finalId,
        artifact.conversationId,
        artifact.filePath,
        artifact.title,
        artifact.summary,
        toSqlBool(artifact.userFacing),
        toSqlBool(artifact.requestFeedback),
        approvedVal,
        artifact.content,
        artifact.updatedAt
      )

    return this.getArtifactById(finalId)!
  }

  public getArtifactById(id: string): ArtifactRecord | null {
    const row = this.db
      .prepare('SELECT * FROM artifacts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapArtifactRow(row)
  }

  public markArtifactApproved(id: string, approved = true): ArtifactRecord | null {
    const now = new Date().toISOString()
    this.db
      .prepare('UPDATE artifacts SET approved = ?, updated_at = ? WHERE id = ?')
      .run(toSqlBool(approved), now, id)
    return this.getArtifactById(id)
  }

  public listArtifacts(conversationId: string): ArtifactRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE conversation_id = ? ORDER BY updated_at DESC')
      .all(conversationId) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapArtifactRow(r))
  }

  private mapArtifactRow(row: Record<string, unknown>): ArtifactRecord {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      filePath: String(row.file_path),
      title: String(row.title),
      summary: String(row.summary),
      userFacing: fromSqlBool(row.user_facing),
      requestFeedback: fromSqlBool(row.request_feedback),
      approved: row.approved !== null && row.approved !== undefined ? fromSqlBool(row.approved) : undefined,
      content: String(row.content),
      updatedAt: String(row.updated_at)
    }
  }

  // ============================================================================
  // File Snapshots
  // ============================================================================

  public insertSnapshot(snap: FileSnapshotRecord): FileSnapshotRecord {
    this.db
      .prepare(
        `INSERT INTO file_snapshots (
          id, conversation_id, turn_index, tool_call_id, file_path,
          existed_before, before_sha256, after_sha256, unified_diff, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        snap.id,
        snap.conversationId,
        snap.turnIndex,
        snap.toolCallId,
        snap.filePath,
        toSqlBool(snap.existedBefore),
        snap.beforeSha256,
        snap.afterSha256,
        snap.unifiedDiff,
        snap.createdAt
      )
    return snap
  }

  public getSnapshot(id: string): FileSnapshotRecord | null {
    const row = this.db
      .prepare('SELECT * FROM file_snapshots WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapSnapshotRow(row)
  }

  public listSnapshots(conversationId: string): FileSnapshotRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM file_snapshots WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC'
      )
      .all(conversationId) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapSnapshotRow(r))
  }

  private mapSnapshotRow(row: Record<string, unknown>): FileSnapshotRecord {
    return {
      id: String(row.id),
      conversationId: String(row.conversation_id),
      turnIndex: Number(row.turn_index),
      toolCallId: String(row.tool_call_id),
      filePath: String(row.file_path),
      existedBefore: fromSqlBool(row.existed_before),
      beforeSha256: row.before_sha256 ? String(row.before_sha256) : null,
      afterSha256: row.after_sha256 ? String(row.after_sha256) : null,
      unifiedDiff: String(row.unified_diff),
      createdAt: String(row.created_at)
    }
  }

  // ============================================================================
  // Accounts & Anti-Ban Policy
  // ============================================================================

  public listAccounts(): GoogleAccountProfile[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>
    return rows.map((r) => this.mapAccountRow(r))
  }

  public getAccount(id: string): GoogleAccountProfile | null {
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapAccountRow(row)
  }

  public upsertAccount(acct: GoogleAccountProfile): GoogleAccountProfile {
    this.db
      .prepare(
        `INSERT INTO accounts (
          id, label, email, partition, status, active_slots,
          max_concurrency, cooldown_until, total_turns, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          label = excluded.label,
          email = excluded.email,
          partition = excluded.partition,
          status = excluded.status,
          active_slots = excluded.active_slots,
          max_concurrency = excluded.max_concurrency,
          cooldown_until = excluded.cooldown_until,
          total_turns = excluded.total_turns,
          last_used_at = excluded.last_used_at`
      )
      .run(
        acct.id,
        acct.label,
        acct.email ?? null,
        acct.partition,
        acct.status,
        acct.activeSlots,
        acct.maxConcurrency,
        acct.cooldownUntil ?? null,
        acct.totalTurns,
        acct.lastUsedAt ?? null,
        acct.createdAt
      )
    return this.getAccount(acct.id)!
  }

  public saveAllAccounts(accounts: GoogleAccountProfile[]): void {
    this.transaction(() => {
      const keepIds = new Set(accounts.map((a) => a.id))
      const existing = this.listAccounts()
      for (const old of existing) {
        if (!keepIds.has(old.id)) {
          this.deleteAccount(old.id)
        }
      }
      for (const acct of accounts) {
        this.upsertAccount(acct)
      }
    })
  }

  public deleteAccount(id: string): void {
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
  }

  private mapAccountRow(row: Record<string, unknown>): GoogleAccountProfile {
    return {
      id: String(row.id),
      label: String(row.label),
      email: row.email ? String(row.email) : undefined,
      partition: String(row.partition),
      status: String(row.status) as AccountHealthStatus,
      activeSlots: Number(row.active_slots ?? 0),
      maxConcurrency: Number(row.max_concurrency ?? 2),
      cooldownUntil:
        row.cooldown_until !== null && row.cooldown_until !== undefined
          ? Number(row.cooldown_until)
          : undefined,
      totalTurns: Number(row.total_turns ?? 0),
      lastUsedAt: row.last_used_at ? String(row.last_used_at) : undefined,
      createdAt: String(row.created_at)
    }
  }

  public getAntiBanPolicy(): AntiBanPolicyConfig {
    const row = this.db
      .prepare('SELECT * FROM anti_ban_policy WHERE singleton_id = 1')
      .get() as Record<string, unknown> | undefined
    if (!row) return { ...DEFAULT_ANTI_BAN_POLICY }
    return {
      minInterTurnDelayMs: Number(row.min_inter_turn_delay_ms),
      maxInterTurnDelayMs: Number(row.max_inter_turn_delay_ms),
      maxConcurrentPerAccount: Number(row.max_concurrent_per_account),
      autoPauseOnCaptcha: fromSqlBool(row.auto_pause_on_captcha),
      sanitizeUserAgent: fromSqlBool(row.sanitize_user_agent)
    }
  }

  public updateAntiBanPolicy(patch: Partial<AntiBanPolicyConfig>): AntiBanPolicyConfig {
    const merged: AntiBanPolicyConfig = {
      ...this.getAntiBanPolicy(),
      ...patch
    }
    this.db
      .prepare(
        `UPDATE anti_ban_policy SET
          min_inter_turn_delay_ms = ?,
          max_inter_turn_delay_ms = ?,
          max_concurrent_per_account = ?,
          auto_pause_on_captcha = ?,
          sanitize_user_agent = ?
        WHERE singleton_id = 1`
      )
      .run(
        merged.minInterTurnDelayMs,
        merged.maxInterTurnDelayMs,
        merged.maxConcurrentPerAccount,
        toSqlBool(merged.autoPauseOnCaptcha),
        toSqlBool(merged.sanitizeUserAgent)
      )
    return merged
  }

  // ============================================================================
  // App settings (JSON values by key)
  // ============================================================================

  public getExecutionPolicy(): ExecutionPolicySettings {
    return normalizeExecutionPolicy(
      this.getSettingJson<Partial<ExecutionPolicySettings>>('execution_policy')
    )
  }

  public updateExecutionPolicy(patch: Partial<ExecutionPolicySettings>): ExecutionPolicySettings {
    const merged = normalizeExecutionPolicy({ ...this.getExecutionPolicy(), ...patch })
    this.setSettingJson('execution_policy', merged)
    return merged
  }

  public getAutoCheckSettings(): AutoCheckSettings {
    return normalizeAutoCheckSettings(this.getSettingJson<Partial<AutoCheckSettings>>('auto_check'))
  }

  /** `customCommands` in a patch replaces the whole map */
  public updateAutoCheckSettings(patch: Partial<AutoCheckSettings>): AutoCheckSettings {
    const merged = normalizeAutoCheckSettings({ ...this.getAutoCheckSettings(), ...patch })
    this.setSettingJson('auto_check', merged)
    return merged
  }

  public getMemorySettings(): MemorySettings {
    const raw = this.getSettingJson<Partial<MemorySettings>>('memory')
    return {
      useInPrompt: typeof raw?.useInPrompt === 'boolean' ? raw.useInPrompt : DEFAULT_MEMORY_SETTINGS.useInPrompt,
      agentCanRemember:
        typeof raw?.agentCanRemember === 'boolean' ? raw.agentCanRemember : DEFAULT_MEMORY_SETTINGS.agentCanRemember
    }
  }

  public updateMemorySettings(patch: Partial<MemorySettings>): MemorySettings {
    const current = this.getMemorySettings()
    const merged: MemorySettings = {
      useInPrompt: typeof patch.useInPrompt === 'boolean' ? patch.useInPrompt : current.useInPrompt,
      agentCanRemember: typeof patch.agentCanRemember === 'boolean' ? patch.agentCanRemember : current.agentCanRemember
    }
    this.setSettingJson('memory', merged)
    return merged
  }

  public getNotificationSettings(): NotificationSettings {
    const raw = this.getSettingJson<Partial<NotificationSettings>>('notifications')
    return {
      enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_NOTIFICATION_SETTINGS.enabled,
      whenFocused:
        typeof raw?.whenFocused === 'boolean' ? raw.whenFocused : DEFAULT_NOTIFICATION_SETTINGS.whenFocused
    }
  }

  public updateNotificationSettings(patch: Partial<NotificationSettings>): NotificationSettings {
    const current = this.getNotificationSettings()
    const merged: NotificationSettings = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      whenFocused: typeof patch.whenFocused === 'boolean' ? patch.whenFocused : current.whenFocused
    }
    this.setSettingJson('notifications', merged)
    return merged
  }

  // ============================================================================
  // Memories (lessons carried between conversations)
  // ============================================================================

  private mapMemoryRow(row: Record<string, unknown>): MemoryEntry {
    return {
      id: String(row.id),
      scope: row.scope === 'global' ? 'global' : 'workspace',
      workspacePath: typeof row.workspace_path === 'string' ? row.workspace_path : null,
      content: String(row.content ?? ''),
      source: row.source === 'user' ? 'user' : 'agent',
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    }
  }

  /** Every memory, oldest first. */
  public listAllMemories(): MemoryEntry[] {
    const rows = this.db.prepare('SELECT * FROM memories ORDER BY created_at ASC, id ASC').all() as Array<
      Record<string, unknown>
    >
    return rows.map((r) => this.mapMemoryRow(r))
  }

  /** The memories a conversation in this project folder starts with, oldest first. */
  public listMemoriesFor(workspacePath: string): { workspace: MemoryEntry[]; global: MemoryEntry[] } {
    const key = memoryWorkspaceKey(workspacePath)
    const rows = this.db
      .prepare(
        "SELECT * FROM memories WHERE scope = 'global' OR workspace_key = ? ORDER BY created_at ASC, id ASC"
      )
      .all(key) as Array<Record<string, unknown>>
    const all = rows.map((r) => this.mapMemoryRow(r))
    return { workspace: all.filter((m) => m.scope === 'workspace'), global: all.filter((m) => m.scope === 'global') }
  }

  public getMemoryById(id: string): MemoryEntry | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? this.mapMemoryRow(row) : null
  }

  public insertMemory(input: {
    id: string
    scope: MemoryScope
    workspacePath: string | null
    content: string
    source: MemoryEntry['source']
  }): MemoryEntry {
    const now = new Date().toISOString()
    const workspacePath = input.scope === 'workspace' && input.workspacePath ? resolve(input.workspacePath) : null
    this.db
      .prepare(
        `INSERT INTO memories (id, scope, workspace_key, workspace_path, content, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.scope,
        workspacePath ? memoryWorkspaceKey(workspacePath) : null,
        workspacePath,
        input.content,
        input.source,
        now,
        now
      )
    return this.getMemoryById(input.id)!
  }

  public updateMemoryContent(id: string, content: string, source?: MemoryEntry['source']): MemoryEntry | null {
    const now = new Date().toISOString()
    if (source) {
      this.db.prepare('UPDATE memories SET content = ?, source = ?, updated_at = ? WHERE id = ?').run(content, source, now, id)
    } else {
      this.db.prepare('UPDATE memories SET content = ?, updated_at = ? WHERE id = ?').run(content, now, id)
    }
    return this.getMemoryById(id)
  }

  public deleteMemory(id: string): boolean {
    const res = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  private getSettingJson<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value_json FROM app_settings WHERE key = ?').get(key) as
      | { value_json: string }
      | undefined
    if (!row) return undefined
    try {
      return JSON.parse(row.value_json) as T
    } catch {
      return undefined
    }
  }

  private setSettingJson(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .run(key, JSON.stringify(value), new Date().toISOString())
  }

  // ============================================================================
  // Swarm Sessions, Members & Message Board
  // ============================================================================

  public createSwarmSession(input: {
    swarmId: string
    conversationId: string
    title: string
  }): void {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO swarm_sessions (swarm_id, conversation_id, title, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(input.swarmId, input.conversationId, input.title, now, now)
  }

  public updateSwarmTitle(swarmId: string, title: string): void {
    this.db
      .prepare('UPDATE swarm_sessions SET title = ?, updated_at = ? WHERE swarm_id = ?')
      .run(title, new Date().toISOString(), swarmId)
  }

  public updateSwarmOverviewPlan(swarmId: string, plan: SwarmOverviewPlan | undefined): void {
    this.db
      .prepare('UPDATE swarm_sessions SET overview_plan_json = ?, updated_at = ? WHERE swarm_id = ?')
      .run(plan ? JSON.stringify(plan) : null, new Date().toISOString(), swarmId)
  }

  public upsertSwarmMember(
    member: SwarmMemberRecord & { sessionNonce?: string }
  ): SwarmMemberRecord & { sessionNonce: string } {
    const existing = this.db
      .prepare('SELECT session_nonce FROM swarm_members WHERE swarm_id = ? AND name = ?')
      .get(member.swarmId, member.name) as { session_nonce: string } | undefined

    const nonce = member.sessionNonce ?? existing?.session_nonce ?? generateSessionNonce(6)

    this.db
      .prepare(
        `INSERT INTO swarm_members (
          swarm_id, name, role, added_by, model, state, workspace_mode,
          effective_workspace_path, branch_name, account_id, gemini_chat_id,
          session_nonce, last_read_seq, last_post_seq, last_post_time,
          parked_options_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(swarm_id, name) DO UPDATE SET
          model = excluded.model,
          state = excluded.state,
          workspace_mode = excluded.workspace_mode,
          effective_workspace_path = excluded.effective_workspace_path,
          branch_name = excluded.branch_name,
          account_id = excluded.account_id,
          gemini_chat_id = excluded.gemini_chat_id,
          session_nonce = excluded.session_nonce,
          last_read_seq = excluded.last_read_seq,
          last_post_seq = excluded.last_post_seq,
          last_post_time = excluded.last_post_time,
          parked_options_json = excluded.parked_options_json`
      )
      .run(
        member.swarmId,
        member.name,
        member.role,
        member.addedBy,
        member.model,
        member.state,
        member.workspaceMode,
        member.effectiveWorkspacePath,
        member.branchName ?? null,
        member.accountId ?? null,
        member.geminiChatId ?? null,
        nonce,
        member.lastReadSeq,
        member.lastPostSeq ?? null,
        member.lastPostTime ?? null,
        member.parkedOptions ? JSON.stringify(member.parkedOptions) : null,
        member.createdAt
      )

    return this.getSwarmMember(member.swarmId, member.name)!
  }

  public getSwarmMember(
    swarmId: string,
    name: string
  ): (SwarmMemberRecord & { sessionNonce: string }) | null {
    const row = this.db
      .prepare('SELECT * FROM swarm_members WHERE swarm_id = ? AND name = ?')
      .get(swarmId, name) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapSwarmMemberRow(row)
  }

  public listSwarmMembers(
    swarmId: string
  ): Array<SwarmMemberRecord & { sessionNonce: string }> {
    const rows = this.db
      .prepare('SELECT * FROM swarm_members WHERE swarm_id = ? ORDER BY created_at ASC')
      .all(swarmId) as Array<Record<string, unknown>>
    return rows.map((r) => this.mapSwarmMemberRow(r))
  }

  private mapSwarmMemberRow(
    row: Record<string, unknown>
  ): SwarmMemberRecord & { sessionNonce: string } {
    return {
      swarmId: String(row.swarm_id),
      name: String(row.name),
      role: String(row.role) as 'coordinator' | 'worker',
      addedBy: String(row.added_by),
      model: String(row.model) as GeminiModelTier,
      state: String(row.state) as SwarmMemberState,
      workspaceMode: String(row.workspace_mode) as WorkspaceIsolationMode,
      effectiveWorkspacePath: String(row.effective_workspace_path),
      branchName: row.branch_name ? String(row.branch_name) : undefined,
      accountId: row.account_id ? String(row.account_id) : undefined,
      geminiChatId: row.gemini_chat_id ? String(row.gemini_chat_id) : undefined,
      sessionNonce: String(row.session_nonce),
      lastReadSeq: Number(row.last_read_seq ?? 0),
      lastPostSeq:
        row.last_post_seq !== null && row.last_post_seq !== undefined
          ? Number(row.last_post_seq)
          : undefined,
      lastPostTime: row.last_post_time ? String(row.last_post_time) : undefined,
      parkedOptions: row.parked_options_json
        ? safeJsonParse<{ since: number; mentionsOnly: boolean } | undefined>(
            row.parked_options_json,
            undefined
          )
        : undefined,
      createdAt: String(row.created_at)
    }
  }

  public appendBoardMessage(input: {
    swarmId: string
    agent: string
    text: string
    mentions: string[]
    kind: 'brief' | 'post' | 'system'
  }): BoardMessageRecord {
    const now = new Date().toISOString()
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO swarm_messages (swarm_id, agent, text, mentions_json, kind, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.swarmId,
          input.agent,
          input.text,
          JSON.stringify(input.mentions),
          input.kind,
          now
        )

      const seq = Number(res.lastInsertRowid)
      this.db
        .prepare(
          `UPDATE swarm_members
           SET last_post_seq = ?, last_post_time = ?
           WHERE swarm_id = ? AND name = ?`
        )
        .run(seq, now, input.swarmId, input.agent)

      this.db
        .prepare('UPDATE swarm_sessions SET updated_at = ? WHERE swarm_id = ?')
        .run(now, input.swarmId)

      return {
        seq,
        swarmId: input.swarmId,
        agent: input.agent,
        text: input.text,
        mentions: input.mentions,
        kind: input.kind,
        createdAt: now
      }
    })
  }

  public getSwarmHeadSeq(swarmId: string): number {
    const row = this.db
      .prepare('SELECT MAX(seq) AS head_seq FROM swarm_messages WHERE swarm_id = ?')
      .get(swarmId) as { head_seq: number | null } | undefined
    return Number(row?.head_seq ?? 0)
  }

  public readBoardMessages(opts: {
    swarmId: string
    since?: number
    limit?: number
    seqs?: number[]
  }): BoardMessageRecord[] {
    if (opts.seqs && opts.seqs.length > 0) {
      const placeholders = opts.seqs.map(() => '?').join(', ')
      const rows = this.db
        .prepare(
          `SELECT * FROM swarm_messages
           WHERE swarm_id = ? AND seq IN (${placeholders})
           ORDER BY seq ASC`
        )
        .all(opts.swarmId, ...opts.seqs) as Array<Record<string, unknown>>
      return rows.map((r) => this.mapBoardMessageRow(r))
    }

    const limit = Math.max(1, Math.min(opts.limit ?? 20, 200))
    if (opts.since !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT * FROM swarm_messages
           WHERE swarm_id = ? AND seq > ?
           ORDER BY seq ASC
           LIMIT ?`
        )
        .all(opts.swarmId, opts.since, limit) as Array<Record<string, unknown>>
      return rows.map((r) => this.mapBoardMessageRow(r))
    }

    const recentDesc = this.db
      .prepare(
        `SELECT * FROM swarm_messages
         WHERE swarm_id = ?
         ORDER BY seq DESC
         LIMIT ?`
      )
      .all(opts.swarmId, limit) as Array<Record<string, unknown>>
    return recentDesc.reverse().map((r) => this.mapBoardMessageRow(r))
  }

  public getSwarmSessionState(swarmId: string): SwarmSessionState | null {
    const sessRow = this.db
      .prepare('SELECT * FROM swarm_sessions WHERE swarm_id = ?')
      .get(swarmId) as Record<string, unknown> | undefined
    if (!sessRow) return null

    const membersWithNonce = this.listSwarmMembers(swarmId)
    const members: SwarmMemberRecord[] = membersWithNonce.map(({ sessionNonce: _n, ...rest }) => rest)
    const headSeq = this.getSwarmHeadSeq(swarmId)
    const recentMessages = this.readBoardMessages({ swarmId, limit: 100 })
    const overviewPlan = sessRow.overview_plan_json
      ? safeJsonParse<SwarmOverviewPlan | undefined>(sessRow.overview_plan_json, undefined)
      : undefined

    return {
      swarmId: String(sessRow.swarm_id),
      conversationId: String(sessRow.conversation_id),
      title: String(sessRow.title),
      headSeq,
      members,
      recentMessages,
      overviewPlan
    }
  }

  private mapBoardMessageRow(row: Record<string, unknown>): BoardMessageRecord {
    return {
      seq: Number(row.seq),
      swarmId: String(row.swarm_id),
      agent: String(row.agent),
      text: String(row.text),
      mentions: safeJsonParse<string[]>(row.mentions_json, []),
      kind: String(row.kind) as 'brief' | 'post' | 'system',
      createdAt: String(row.created_at)
    }
  }

  // ============================================================================
  // Subagent Definitions & Instances
  // ============================================================================

  public upsertSubagentDefinition(
    conversationId: string,
    def: SubagentDefinitionRecord
  ): SubagentDefinitionRecord {
    this.db
      .prepare(
        `INSERT INTO subagent_definitions (
          conversation_id, name, description, system_prompt,
          enable_write_tools, enable_mcp_tools, enable_subagent_tools, built_in
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id, name) DO UPDATE SET
          description = excluded.description,
          system_prompt = excluded.system_prompt,
          enable_write_tools = excluded.enable_write_tools,
          enable_mcp_tools = excluded.enable_mcp_tools,
          enable_subagent_tools = excluded.enable_subagent_tools,
          built_in = excluded.built_in`
      )
      .run(
        conversationId,
        def.name,
        def.description,
        def.systemPrompt,
        toSqlBool(def.enableWriteTools),
        toSqlBool(def.enableMCPTools),
        toSqlBool(def.enableSubagentTools),
        toSqlBool(def.builtIn)
      )
    return def
  }

  public listSubagentDefinitions(conversationId: string): SubagentDefinitionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM subagent_definitions WHERE conversation_id = ? ORDER BY name ASC')
      .all(conversationId) as Array<Record<string, unknown>>
    return rows.map((row) => ({
      name: String(row.name),
      description: String(row.description),
      systemPrompt: String(row.system_prompt),
      enableWriteTools: fromSqlBool(row.enable_write_tools),
      enableMCPTools: fromSqlBool(row.enable_mcp_tools),
      enableSubagentTools: fromSqlBool(row.enable_subagent_tools),
      builtIn: fromSqlBool(row.built_in)
    }))
  }

  public upsertSubagentInstance(
    inst: SubagentInstanceRecord & { sessionNonce?: string }
  ): SubagentInstanceRecord & { sessionNonce: string } {
    const existing = this.db
      .prepare('SELECT session_nonce FROM subagents WHERE subagent_id = ?')
      .get(inst.subagentId) as { session_nonce: string } | undefined

    const nonce = inst.sessionNonce ?? existing?.session_nonce ?? generateSessionNonce(6)

    this.db
      .prepare(
        `INSERT INTO subagents (
          subagent_id, parent_conversation_id, type_name, role, model,
          workspace_mode, effective_workspace_path, status, account_id,
          gemini_chat_id, session_nonce, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(subagent_id) DO UPDATE SET
          status = excluded.status,
          account_id = excluded.account_id,
          gemini_chat_id = excluded.gemini_chat_id,
          session_nonce = excluded.session_nonce`
      )
      .run(
        inst.subagentId,
        inst.parentConversationId,
        inst.typeName,
        inst.role,
        inst.model,
        inst.workspaceMode,
        inst.effectiveWorkspacePath,
        inst.status,
        inst.accountId ?? null,
        inst.geminiChatId ?? null,
        nonce,
        inst.createdAt
      )

    return this.getSubagentInstance(inst.subagentId)!
  }

  public getSubagentInstance(
    subagentId: string
  ): (SubagentInstanceRecord & { sessionNonce: string }) | null {
    const row = this.db
      .prepare('SELECT * FROM subagents WHERE subagent_id = ?')
      .get(subagentId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapSubagentRow(row)
  }

  public listSubagents(conversationId: string): SubagentInstanceRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM subagents WHERE parent_conversation_id = ? ORDER BY created_at ASC')
      .all(conversationId) as Array<Record<string, unknown>>
    return rows.map((r) => {
      const { sessionNonce: _n, ...pub } = this.mapSubagentRow(r)
      return pub
    })
  }

  private mapSubagentRow(
    row: Record<string, unknown>
  ): SubagentInstanceRecord & { sessionNonce: string } {
    return {
      subagentId: String(row.subagent_id),
      parentConversationId: String(row.parent_conversation_id),
      typeName: String(row.type_name),
      role: String(row.role),
      model: String(row.model) as GeminiModelTier,
      workspaceMode: String(row.workspace_mode) as 'inherit' | 'share' | 'branch',
      effectiveWorkspacePath: String(row.effective_workspace_path),
      status: String(row.status) as 'working' | 'idle' | 'failed' | 'killed',
      accountId: row.account_id ? String(row.account_id) : undefined,
      geminiChatId: row.gemini_chat_id ? String(row.gemini_chat_id) : undefined,
      sessionNonce: String(row.session_nonce),
      createdAt: String(row.created_at)
    }
  }

  // ============================================================================
  // Schedules
  // ============================================================================

  public upsertSchedule(job: ScheduleJobInfo): ScheduleJobInfo {
    this.db
      .prepare(
        `INSERT INTO schedules (
          job_id, conversation_id, owner_agent, kind, duration_seconds,
          cron_expression, prompt, is_daemon, timer_condition, status,
          iterations, max_iterations, created_at, next_fire_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(job_id) DO UPDATE SET
          status = excluded.status,
          iterations = excluded.iterations,
          next_fire_at = excluded.next_fire_at`
      )
      .run(
        job.jobId,
        job.conversationId,
        job.ownerAgent,
        job.kind,
        job.durationSeconds ?? null,
        job.cronExpression ?? null,
        job.prompt,
        toSqlBool(job.isDaemon),
        job.timerCondition ?? null,
        job.status,
        job.iterations,
        job.maxIterations ?? null,
        job.createdAt,
        job.nextFireAt ?? null
      )
    return this.getSchedule(job.jobId)!
  }

  public getSchedule(jobId: string): ScheduleJobInfo | null {
    const row = this.db
      .prepare('SELECT * FROM schedules WHERE job_id = ?')
      .get(jobId) as Record<string, unknown> | undefined
    if (!row) return null
    return this.mapScheduleRow(row)
  }

  public listSchedules(conversationId?: string): ScheduleJobInfo[] {
    const rows = conversationId
      ? (this.db
          .prepare('SELECT * FROM schedules WHERE conversation_id = ? ORDER BY created_at DESC')
          .all(conversationId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM schedules ORDER BY created_at DESC')
          .all() as Array<Record<string, unknown>>)
    return rows.map((r) => this.mapScheduleRow(r))
  }

  private mapScheduleRow(row: Record<string, unknown>): ScheduleJobInfo {
    return {
      jobId: String(row.job_id),
      conversationId: String(row.conversation_id),
      ownerAgent: String(row.owner_agent),
      kind: String(row.kind) as 'timer' | 'cron',
      durationSeconds:
        row.duration_seconds !== null && row.duration_seconds !== undefined
          ? Number(row.duration_seconds)
          : undefined,
      cronExpression: row.cron_expression ? String(row.cron_expression) : undefined,
      prompt: String(row.prompt),
      isDaemon: fromSqlBool(row.is_daemon),
      timerCondition: row.timer_condition ? String(row.timer_condition) : undefined,
      status: String(row.status) as 'active' | 'completed' | 'cancelled',
      iterations: Number(row.iterations ?? 0),
      maxIterations:
        row.max_iterations !== null && row.max_iterations !== undefined
          ? Number(row.max_iterations)
          : undefined,
      createdAt: String(row.created_at),
      nextFireAt: row.next_fire_at ? String(row.next_fire_at) : undefined
    }
  }

  // ============================================================================
  // MCP Server Preferences
  // ============================================================================

  public getMcpPreferences(): Map<string, McpServerPreference> {
    const rows = this.db
      .prepare('SELECT * FROM mcp_preferences')
      .all() as Array<Record<string, unknown>>
    const map = new Map<string, McpServerPreference>()
    for (const r of rows) {
      const name = String(r.name)
      map.set(name, {
        name,
        enabled: fromSqlBool(r.enabled),
        pinnedActive: fromSqlBool(r.pinned_active)
      })
    }
    return map
  }

  public setMcpPreference(name: string, enabled: boolean, pinnedActive: boolean): void {
    this.db
      .prepare(
        `INSERT INTO mcp_preferences (name, enabled, pinned_active, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           enabled = excluded.enabled,
           pinned_active = excluded.pinned_active,
           updated_at = excluded.updated_at`
      )
      .run(name, toSqlBool(enabled), toSqlBool(pinnedActive), new Date().toISOString())
  }
}
