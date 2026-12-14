import type { PendingApprovalRequest } from './policy'
import type { BackgroundTaskInfo, PendingQuestionRequest, ScheduleJobInfo } from './tools'

/** How a conversation's run ended; sent with the run:status that leaves the conversation idle */
export type RunOutcome = 'finished' | 'failed' | 'stopped' | 'paused'

export interface NotificationSettings {
  /** Show a system notification when a run ends or needs the user */
  enabled: boolean
  /** Also while the app window is in front (otherwise only when it is in the background) */
  whenFocused: boolean
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  whenFocused: false
}

/** Everything going on across all conversations right now (the task overview) */
export interface ActivitySnapshot {
  /** Conversations with a run in progress, and since when (epoch ms) */
  running: Array<{ conversationId: string; startedAt: number }>
  approvals: PendingApprovalRequest[]
  questions: PendingQuestionRequest[]
  /** Background commands of every conversation */
  tasks: BackgroundTaskInfo[]
  /** Scheduled prompts of every conversation */
  schedules: ScheduleJobInfo[]
}

export type NotificationKind = 'finished' | 'failed' | 'paused' | 'approval' | 'question' | 'test'

export interface NotificationDraft {
  kind: NotificationKind
  /** Conversation the notification opens when clicked */
  conversationId: string | null
  title: string
  body: string
}

/** One line of plain text from the agent's markdown, short enough for a notification or a list row */
export function plainSummary(text: string, max = 140): string {
  const plain = text
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|[^*\w])[*_](\S(?:[^*_\n]*\S)?)[*_](?=[^*\w]|$)/g, '$1$2')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, ' ')
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= max) return plain
  return `${plain.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}
