/**
 * Automatic checks after the agent edits code.
 *
 * Two layers:
 * - Every write_file / edit_file result says at once when the edit left the file with syntax errors
 *   it did not have before (TypeScript/JavaScript, JSON, YAML, Python). This costs no extra model turn.
 * - When the lead agent ends its reply after changing code, the project's own check runs once
 *   (a typecheck script, tsc, ruff, cargo check, go vet, or the user's own command). Errors that were
 *   not there before its changes go back to it to fix, a limited number of times per run.
 */
/** Counts requests that may have reached the website, not a provider balance. */
export interface TaskBudget {
  startedAtMs: number
  webSends: number
  maxWebSends: number
  maxMinutes: number
}

export interface AutoCheckSettings {
  maxWebSends?: number
  maxTaskMinutes?: number
  restartWindowHours?: number
  enabled: boolean
  /** Resume a bound /goal after a recoverable interruption, never a stopped run. */
  autoResumeGoals?: boolean
  /** Fix rounds per run when the check finds new errors; 0 only reports them */
  maxFixRounds: number
  /** Check command per workspace folder (absolute path), replacing the detected one */
  customCommands: Record<string, string>
  /**
   * After web files change: open the page the agent is working on (a running dev server, a page it
   * opened itself, or a changed HTML file), screenshot it and send console errors back.
   */
  pageCheck: boolean
}

export const AUTO_CHECK_MAX_FIX_ROUNDS = 3

export const DEFAULT_AUTO_CHECK_SETTINGS: AutoCheckSettings = {
  enabled: true,
  autoResumeGoals: true,
  maxWebSends: 60,
  maxTaskMinutes: 120,
  restartWindowHours: 1,
  maxFixRounds: 2,
  customCommands: {},
  pageCheck: true
}

/** Tool-card name of an automatic check in the transcript */
export const AUTO_CHECK_CARD_NAME = 'auto_check'

export type AutoCheckPhase = 'running' | 'passed' | 'failed' | 'timeout' | 'unavailable' | 'stopped'

/** What happened after a check found problems */
export type AutoCheckFollowUp =
  | { kind: 'fixing'; round: number; maxRounds: number }
  /** maxFixRounds is 0: the errors are only shown */
  | { kind: 'report-only' }
  | { kind: 'gave-up'; reason: 'max-rounds' | 'no-progress'; rounds: number }
  /** The check failed, but it failed the same way before the changes */
  | { kind: 'pre-existing' }

/** Shown on the transcript card of one check run */
export interface AutoCheckCardInfo {
  /** A project check command (default), or a page opened in the browser (command is its URL) */
  kind?: 'command' | 'page'
  command: string
  cwd: string
  /** What kind of check it is, e.g. "TypeScript 类型检查" */
  label: string
  phase: AutoCheckPhase
  /** Errors that were not there before the agent's changes; null when they cannot be told apart */
  newErrorCount: number | null
  /** Errors that were already there before the changes */
  preExistingErrorCount: number
  /** Files changed since the previous check that this check covers */
  changedFiles: string[]
  durationMs?: number
  followUp?: AutoCheckFollowUp
  /** Why the check could not run or finish (phase unavailable / timeout) */
  detail?: string
  /** Page checks: screenshot of the page */
  screenshotPath?: string
}

/** One line saying how a check went, for the transcript card and the stored message text. */
export function describeAutoCheckOutcome(info: AutoCheckCardInfo): string {
  if (info.kind === 'page') return describePageCheckOutcome(info)
  switch (info.phase) {
    case 'running':
      return '正在检查改动…'
    case 'stopped':
      return '检查已停止'
    case 'timeout':
      return '检查超时，已跳过'
    case 'unavailable':
      return '检查命令没能运行，已跳过'
    case 'passed':
      return info.preExistingErrorCount > 0
        ? `没有新错误（另有 ${info.preExistingErrorCount} 个改动前就有的错误）`
        : '检查通过'
    case 'failed': {
      const found =
        info.newErrorCount === null ? '检查没通过' : `发现 ${info.newErrorCount} 个新错误`
      const next = info.followUp
      if (!next) return found
      switch (next.kind) {
        case 'fixing':
          return `${found}，已让 Agent 修改（第 ${next.round}/${next.maxRounds} 次）`
        case 'report-only':
          return `${found}（设置为只提示，没让 Agent 修改）`
        case 'gave-up':
          return next.reason === 'no-progress'
            ? `${found}，改了之后错误没有变化，已停止自动修改`
            : `${found}，已经自动修改 ${next.rounds} 次还没解决，已停止自动修改`
        case 'pre-existing':
          return '检查没通过，但改动前就没通过，不算这次的新问题'
      }
    }
  }
  return ''
}

function describePageCheckOutcome(info: AutoCheckCardInfo): string {
  switch (info.phase) {
    case 'running':
      return '正在打开网页验收…'
    case 'stopped':
      return '网页验收已停止'
    case 'timeout':
      return '网页打开超时，已跳过'
    case 'unavailable':
      return '网页没能打开，已跳过'
    case 'passed':
      return '网页打开正常，没有报错'
    case 'failed': {
      const found = `网页有 ${info.newErrorCount ?? 0} 个报错`
      const next = info.followUp
      if (!next) return found
      switch (next.kind) {
        case 'fixing':
          return `${found}，已让 Agent 修改（第 ${next.round}/${next.maxRounds} 次）`
        case 'report-only':
          return `${found}（设置为只提示，没让 Agent 修改）`
        case 'gave-up':
          return next.reason === 'no-progress'
            ? `${found}，改了之后报错没有变化，已停止自动修改`
            : `${found}，已经自动修改 ${next.rounds} 次还没解决，已停止自动修改`
        case 'pre-existing':
          return `${found}，和上次打开时一样，不算这次的新问题`
      }
    }
  }
  return ''
}

/** The settings page's view of what runs for a workspace */
export interface WorkspaceCheckDescription {
  workspacePath: string
  /** Command that runs after the agent edits code here; null when none was found */
  command: string | null
  label: string | null
  source: 'custom' | 'detected' | null
  /** Command found in the project itself, shown even when a custom one replaces it */
  detectedCommand: string | null
  detectedLabel: string | null
  /** Whether the command runs without asking under the current approval settings */
  runsWithoutAsking: boolean
  /** Why it would not run on its own */
  blockedReason?: string
  /** What to add to the allow list so it runs on its own */
  allowListHint?: string
}
