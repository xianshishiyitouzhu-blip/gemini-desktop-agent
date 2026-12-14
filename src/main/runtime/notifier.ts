import {
  plainSummary,
  type AgentStreamEvent,
  type NotificationDraft,
  type NotificationSettings,
  type PendingApprovalRequest
} from '@shared/index'

/** Approvals and questions of one conversation that arrive in a burst get one notification */
const ATTENTION_COOLDOWN_MS = 20_000

export interface RunNotifierDeps {
  conversationTitle(conversationId: string): string | null
  getSettings(): NotificationSettings
  /** True while the app window is in front */
  isWindowFocused(): boolean
  show(draft: NotificationDraft): void
  now?(): number
}

function fileNameOf(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || filePath
}

function describeApproval(req: PendingApprovalRequest): string {
  if (req.command) return `运行命令：${req.command}`
  if (req.filePath) return `修改文件：${fileNameOf(req.filePath)}`
  return `使用工具：${req.toolName}`
}

/**
 * Turns agent events into system notifications: a run finished, failed or paused, or the agent
 * waits for an approval or an answer. Silent while the window is in front unless the user wants
 * otherwise.
 */
export class RunNotifier {
  private readonly lastAttentionAt = new Map<string, number>()

  constructor(private readonly deps: RunNotifierDeps) {}

  /** Shows the notification the event deserves, if any; returns what was shown */
  public handle(event: AgentStreamEvent): NotificationDraft | null {
    const draft = this.draft(event)
    if (!draft) return null
    const settings = this.deps.getSettings()
    if (!settings.enabled) return null
    if (!settings.whenFocused && this.deps.isWindowFocused()) return null
    this.deps.show(draft)
    return draft
  }

  private draft(event: AgentStreamEvent): NotificationDraft | null {
    switch (event.type) {
      case 'run:status': {
        if (event.running || !event.outcome) return null
        const conversationId = event.conversationId
        this.lastAttentionAt.delete(conversationId)
        const name = this.titleOf(conversationId)
        if (event.outcome === 'finished') {
          return {
            kind: 'finished',
            conversationId,
            title: `做完了 · ${name}`,
            body: plainSummary(event.summary ?? '') || '点这里查看结果。'
          }
        }
        if (event.outcome === 'failed') {
          return {
            kind: 'failed',
            conversationId,
            title: `出错了 · ${name}`,
            body: plainSummary(event.error ?? '') || '运行中断了，点这里查看。'
          }
        }
        if (event.outcome === 'paused') {
          return {
            kind: 'paused',
            conversationId,
            title: `停下来了 · ${name}`,
            body: plainSummary(event.summary ?? '') || '回复「继续」可以接着做。'
          }
        }
        // Stopped: the user did it, there is nothing to tell
        return null
      }
      case 'approval:requested': {
        const req = event.request
        if (!this.attentionDue(req.conversationId)) return null
        return {
          kind: 'approval',
          conversationId: req.conversationId,
          title: `等你批准 · ${this.titleOf(req.conversationId)}`,
          body: plainSummary(describeApproval(req), 160)
        }
      }
      case 'question:requested': {
        const req = event.request
        if (!this.attentionDue(req.conversationId)) return null
        return {
          kind: 'question',
          conversationId: req.conversationId,
          title: `Agent 在问你 · ${this.titleOf(req.conversationId)}`,
          body: plainSummary(req.questions[0]?.question ?? '') || '点这里回答。'
        }
      }
      default:
        return null
    }
  }

  private titleOf(conversationId: string): string {
    const title = this.deps.conversationTitle(conversationId)?.trim()
    return title ? plainSummary(title, 40) : '对话'
  }

  private attentionDue(conversationId: string): boolean {
    const now = this.deps.now?.() ?? Date.now()
    const last = this.lastAttentionAt.get(conversationId)
    if (last !== undefined && now - last < ATTENTION_COOLDOWN_MS) return false
    this.lastAttentionAt.set(conversationId, now)
    return true
  }
}
