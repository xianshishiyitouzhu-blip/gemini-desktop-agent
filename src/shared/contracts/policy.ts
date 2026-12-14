/**
 * Execution approval policy (Codex / Antigravity style): which tool calls run on their own and which
 * wait for the user to approve them.
 *
 * - strict: every command, file write, MCP and browser action asks first (known read-only commands
 *   and writes into the conversation's artifact folder excepted).
 * - auto (default): edits inside the workspace and ordinary commands run on their own; risky
 *   commands, writes outside the workspace and changes to the agent's own hooks/MCP config ask.
 * - full: nothing asks, except commands matching the user's own "always ask" patterns and changes
 *   to the agent's own hooks/MCP config.
 *
 * These rules decide when to ask. Separately, on Windows the agent's commands can run in a Windows
 * AppContainer (sandboxCommands) with restricted file and network access. Leaving the
 * sandbox always asks unless the command is on sandboxBypassCommands.
 */
export type ApprovalMode = 'strict' | 'auto' | 'full'

export interface ExecutionPolicySettings {
  approvalMode: ApprovalMode
  /** Command prefixes that never ask (e.g. "npm test", "git status"); checked case-insensitively. */
  commandAllowList: string[]
  /** Substrings or /regex/ patterns that always ask, in every mode (e.g. "git push", "/prod/i"). */
  commandDenyList: string[]
  /** Workspaces whose own hooks.json / MCP config files may run (absolute paths). */
  trustedWorkspaces: string[]
  /**
   * Windows: isolate commands by workspace. Grant access to project files (except
   * protected entries), private temp/cache and staged tools, without network capabilities.
   */
  sandboxCommands: boolean
  /** Command prefixes that always run outside the sandbox (the user picked "always" on a card). */
  sandboxBypassCommands: string[]
}

export const DEFAULT_EXECUTION_POLICY: ExecutionPolicySettings = {
  approvalMode: 'auto',
  commandAllowList: [],
  commandDenyList: [],
  trustedWorkspaces: [],
  sandboxCommands: true,
  sandboxBypassCommands: []
}

export type ApprovalKind = 'command' | 'write' | 'mcp' | 'browser' | 'other'

export interface PendingApprovalRequest {
  requestId: string
  conversationId: string
  /** Agent that issued the call (primary, coordinator, a swarm worker or `subagent:<id>`). */
  agentName: string
  callId: string
  toolName: string
  kind: ApprovalKind
  /** Why the call needs approval (shown to the user). */
  reason: string
  command?: string
  cwd?: string
  filePath?: string
  /** Unified diff of the change a write would make, when it can be computed up front. */
  diffPreview?: string
  argsPreview: string
  /** What "allow for this conversation" would cover; absent when that option is not offered. */
  rememberLabel?: string
  /**
   * Leaving the command sandbox: the commands "always run outside the sandbox" would cover from now
   * on (added to the settings); absent when that option is not offered.
   */
  rememberAlwaysLabel?: string
  createdAt: string
}

export type ApprovalDecision =
  | { approved: true; rememberForConversation?: boolean; rememberAlways?: boolean }
  | { approved: false; feedback?: string }

/** A tool asking the user while it runs (e.g. whether to run a command outside the sandbox). */
export interface ToolApprovalAsk {
  kind: ApprovalKind
  reason: string
  command?: string
  cwd?: string
  /** Offers "always": commands starting with this prefix then skip the sandbox. */
  sandboxBypassPrefix?: string
}

/** Where the command sandbox stands (Settings). */
export interface SandboxStatus {
  /** Only Windows has the sandbox. */
  supported: boolean
  /** Folders whose permissions currently let a sandbox change them (the workspaces it ran in). */
  grantedFolders: string[]
}

export interface SandboxCleanupResult {
  /** Folders whose sandbox permissions were removed. */
  cleaned: number
  /** Folders that could not be cleaned (still listed afterwards). */
  failed: string[]
}
