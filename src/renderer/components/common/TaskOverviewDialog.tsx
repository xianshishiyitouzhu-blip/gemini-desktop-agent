import React, { useEffect, useMemo, useState } from 'react'
import {
  AlarmClock,
  AlertTriangle,
  CheckCircle2,
  CircleHelp,
  ListTodo,
  PauseCircle,
  ShieldQuestion,
  SquareTerminal
} from 'lucide-react'
import {
  plainSummary,
  type ConversationSummary,
  type PendingApprovalRequest
} from '@shared/index'
import { useAgentStore, type RecentRunRecord } from '@renderer/store/useAgentStore'
import { basename, cx, formatElapsedSeconds, formatRelativeTime } from '@renderer/lib/format'
import { projectFolderOf } from '@renderer/lib/branches'
import {
  Button,
  CloseButton,
  DialogShell,
  EmptyState,
  Kbd,
  SparkSpinner,
  StatusDot,
  useOverlayGuard
} from './ui'

/** Re-renders every second while `active`, for running clocks */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

function agoText(at: number): string {
  const rel = formatRelativeTime(new Date(at).toISOString())
  return rel === '刚刚' ? rel : `${rel}前`
}

function describeApproval(req: PendingApprovalRequest): string {
  if (req.command) return `运行命令：${req.command}`
  if (req.filePath) return `修改文件：${basename(req.filePath)}`
  return `使用工具：${req.toolName}`
}

function currentStepOf(conv: ConversationSummary | undefined): string {
  if (!conv) return ''
  const step = conv.steps.find((s) => s.status === 'in_progress')
  return step?.title || conv.focusText || ''
}

const Section: React.FC<{
  icon: React.ReactNode
  title: string
  count: number
  right?: React.ReactNode
  children: React.ReactNode
}> = ({ icon, title, count, right, children }) => (
  <section className="space-y-1">
    <div className="flex items-center gap-1.5 h-7 px-1 text-[12px] font-medium text-fg-3">
      <span className="w-4 flex items-center justify-center">{icon}</span>
      <span>{title}</span>
      <span className="tabular-nums text-fg-4">{count}</span>
      <span className="flex-1" />
      {right}
    </div>
    <div className="space-y-1">{children}</div>
  </section>
)

const Row: React.FC<{
  marker: React.ReactNode
  title: string
  meta?: string
  detail?: React.ReactNode
  actions?: React.ReactNode
  onOpen?: () => void
  dataKind: string
}> = ({ marker, title, meta, detail, actions, onOpen, dataKind }) => (
  <div
    data-overview-row={dataKind}
    role={onOpen ? 'button' : undefined}
    tabIndex={onOpen ? 0 : undefined}
    onClick={onOpen}
    onKeyDown={(e) => {
      if (onOpen && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault()
        onOpen()
      }
    }}
    className={cx(
      'group flex items-start gap-2.5 rounded-xl border border-line bg-raised px-3 py-2.5 transition-colors',
      onOpen && 'cursor-pointer hover:border-line-strong hover:bg-fg/[0.03] focus:outline-none focus-visible:border-accent'
    )}
  >
    <span className="mt-[3px] w-4 flex items-center justify-center shrink-0">{marker}</span>
    <div className="min-w-0 flex-1">
      <div className="flex items-baseline gap-2 min-w-0">
        <span className="truncate text-[13px] font-medium text-fg">{title}</span>
        {meta && <span className="shrink-0 text-[11.5px] text-fg-4 tabular-nums">{meta}</span>}
      </div>
      {detail && <div className="mt-0.5 text-[12.5px] leading-relaxed text-fg-2 line-clamp-2 break-words">{detail}</div>}
    </div>
    {actions && (
      <div className="shrink-0 flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
        {actions}
      </div>
    )}
  </div>
)

/**
 * Every conversation at a glance: what waits for the user, what runs, what failed or just finished,
 * and the background commands and timers the agents left running.
 */
export const TaskOverviewDialog: React.FC = () => {
  const open = useAgentStore((s) => s.overviewOpen)
  const closeOverview = useAgentStore((s) => s.closeOverview)
  const conversations = useAgentStore((s) => s.conversations)
  const activeConversationId = useAgentStore((s) => s.activeConversationId)
  const runningByConv = useAgentStore((s) => s.runningByConv)
  const runStartedAtByConv = useAgentStore((s) => s.runStartedAtByConv)
  const runErrorByConv = useAgentStore((s) => s.runErrorByConv)
  const pendingApprovalsByConv = useAgentStore((s) => s.pendingApprovalsByConv)
  const questionsByConv = useAgentStore((s) => s.questionsByConv)
  const recentRuns = useAgentStore((s) => s.recentRuns)
  const allTasks = useAgentStore((s) => s.allTasks)
  const allSchedules = useAgentStore((s) => s.allSchedules)
  const selectConversation = useAgentStore((s) => s.selectConversation)
  const markRunSeen = useAgentStore((s) => s.markRunSeen)
  const clearRecentRuns = useAgentStore((s) => s.clearRecentRuns)
  const clearRunError = useAgentStore((s) => s.clearRunError)
  const stopConversation = useAgentStore((s) => s.stopConversation)
  const killBackgroundTask = useAgentStore((s) => s.killBackgroundTask)
  const cancelScheduledJob = useAgentStore((s) => s.cancelScheduledJob)
  const pushToast = useAgentStore((s) => s.pushToast)
  useOverlayGuard(open)
  const now = useTicker(open)

  const convById = useMemo(() => new Map(conversations.map((c) => [c.id, c])), [conversations])
  const titleOf = (id: string) => convById.get(id)?.title || '新会话'
  const folderOf = (id: string) => basename(projectFolderOf(convById.get(id))) || ''

  const view = useMemo(() => {
    // Activity of a deleted conversation has nowhere to lead
    const known = (id: string) => convById.has(id)
    const waiting = new Set<string>()
    for (const [id, list] of Object.entries(pendingApprovalsByConv)) if (list.length > 0 && known(id)) waiting.add(id)
    for (const id of Object.keys(questionsByConv)) if (known(id)) waiting.add(id)
    const running = Object.keys(runningByConv).filter((id) => runningByConv[id] && known(id) && !waiting.has(id))
    const failed = Object.keys(runErrorByConv).filter(
      (id) => runErrorByConv[id] && known(id) && !runningByConv[id] && !waiting.has(id)
    )
    const recent = recentRuns.filter(
      (r: RecentRunRecord) => r.outcome !== 'failed' && known(r.conversationId) && !runningByConv[r.conversationId] && !waiting.has(r.conversationId)
    )
    const tasks = allTasks.filter((t) => t.status === 'running' && known(t.conversationId))
    const schedules = allSchedules.filter((j) => j.status === 'active' && known(j.conversationId))
    return { waiting: Array.from(waiting), running, failed, recent, tasks, schedules }
  }, [convById, pendingApprovalsByConv, questionsByConv, runningByConv, runErrorByConv, recentRuns, allTasks, allSchedules])

  if (!open) return null

  const openConversation = (conversationId: string) => {
    closeOverview()
    if (conversationId !== activeConversationId) void selectConversation(conversationId)
    else markRunSeen(conversationId)
  }

  const total =
    view.waiting.length + view.running.length + view.failed.length + view.recent.length + view.tasks.length + view.schedules.length
  const headline = [
    view.waiting.length > 0 && `${view.waiting.length} 个在等你`,
    view.running.length > 0 && `${view.running.length} 个在运行`,
    view.failed.length > 0 && `${view.failed.length} 个出错`
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <DialogShell open onClose={closeOverview} align="top" className="w-[660px] max-w-full flex flex-col max-h-[78vh]">
      <div className="flex items-center gap-2.5 px-5 h-14 border-b border-line shrink-0">
        <ListTodo className="w-[18px] h-[18px] text-fg-3" />
        <div className="min-w-0 flex-1">
          <div className="text-[14.5px] font-medium text-fg">任务总览</div>
          <div className="text-[11.5px] text-fg-4 truncate">{headline || '所有对话现在在做什么'}</div>
        </div>
        <Kbd className="mr-1">Ctrl Shift O</Kbd>
        <CloseButton onClick={closeOverview} />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-4" data-overview-body>
        {total === 0 && (
          <EmptyState icon={<ListTodo className="w-5 h-5" />} title="现在没有进行中的任务">
            Agent 开始干活后，这里会列出每个对话的进度；做完、出错或需要你的时候也会出现在这里。
          </EmptyState>
        )}

        {view.waiting.length > 0 && (
          <Section icon={<ShieldQuestion className="w-3.5 h-3.5 text-warn" />} title="等你处理" count={view.waiting.length}>
            {view.waiting.map((id) => {
              const approvals = pendingApprovalsByConv[id] ?? []
              const question = questionsByConv[id]
              const detail = question
                ? `在问你：${plainSummary(question.questions[0]?.question ?? '', 120)}`
                : `${approvals.length} 个操作等你批准 · ${plainSummary(describeApproval(approvals[0]!), 110)}`
              return (
                <Row
                  key={id}
                  dataKind="waiting"
                  marker={question ? <CircleHelp className="w-4 h-4 text-warn" /> : <StatusDot tone="warn" pulse />}
                  title={titleOf(id)}
                  meta={folderOf(id)}
                  detail={detail}
                  onOpen={() => openConversation(id)}
                  actions={
                    <Button size="xs" variant="primary" onClick={() => openConversation(id)}>
                      去处理
                    </Button>
                  }
                />
              )
            })}
          </Section>
        )}

        {view.running.length > 0 && (
          <Section icon={<SparkSpinner size={12} />} title="正在运行" count={view.running.length}>
            {view.running.map((id) => {
              const startedAt = runStartedAtByConv[id]
              const step = currentStepOf(convById.get(id))
              return (
                <Row
                  key={id}
                  dataKind="running"
                  marker={<SparkSpinner size={13} />}
                  title={titleOf(id)}
                  meta={[folderOf(id), startedAt ? `已运行 ${formatElapsedSeconds((now - startedAt) / 1000)}` : '']
                    .filter(Boolean)
                    .join(' · ')}
                  detail={step ? `正在：${plainSummary(step, 120)}` : '正在思考…'}
                  onOpen={() => openConversation(id)}
                  actions={
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        void stopConversation(id).catch((err) =>
                          pushToast('error', `停止失败: ${err instanceof Error ? err.message : String(err)}`)
                        )
                      }
                    >
                      停止
                    </Button>
                  }
                />
              )
            })}
          </Section>
        )}

        {view.failed.length > 0 && (
          <Section icon={<AlertTriangle className="w-3.5 h-3.5 text-err" />} title="出错了" count={view.failed.length}>
            {view.failed.map((id) => (
              <Row
                key={id}
                dataKind="failed"
                marker={<StatusDot tone="err" />}
                title={titleOf(id)}
                meta={folderOf(id)}
                detail={plainSummary(runErrorByConv[id] ?? '', 160)}
                onOpen={() => openConversation(id)}
                actions={
                  <Button size="xs" variant="ghost" onClick={() => clearRunError(id)}>
                    知道了
                  </Button>
                }
              />
            ))}
          </Section>
        )}

        {view.recent.length > 0 && (
          <Section
            icon={<CheckCircle2 className="w-3.5 h-3.5 text-ok" />}
            title="刚做完"
            count={view.recent.length}
            right={
              <button type="button" className="text-[11.5px] text-fg-4 hover:text-fg-2" onClick={clearRecentRuns}>
                清空
              </button>
            }
          >
            {view.recent.map((run) => (
              <Row
                key={run.conversationId}
                dataKind="recent"
                marker={
                  run.outcome === 'paused' ? (
                    <PauseCircle className="w-4 h-4 text-warn" />
                  ) : !run.seen ? (
                    <StatusDot tone="accent" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4 text-fg-4" />
                  )
                }
                title={titleOf(run.conversationId)}
                meta={[folderOf(run.conversationId), agoText(run.endedAt)].filter(Boolean).join(' · ')}
                detail={
                  plainSummary(run.summary ?? '', 160) || (run.outcome === 'paused' ? '停下来了，等你决定怎么继续。' : '做完了。')
                }
                onOpen={() => openConversation(run.conversationId)}
              />
            ))}
          </Section>
        )}

        {view.tasks.length > 0 && (
          <Section icon={<SquareTerminal className="w-3.5 h-3.5" />} title="后台命令" count={view.tasks.length}>
            {view.tasks.map((task) => (
              <Row
                key={task.taskId}
                dataKind="task"
                marker={<StatusDot tone="ok" pulse />}
                title={plainSummary(task.toolSummary || task.commandLine, 80)}
                meta={`已运行 ${formatElapsedSeconds((now - Date.parse(task.startedAt)) / 1000)}`}
                detail={
                  <>
                    <span className="font-mono text-[11.5px] text-fg-3">{plainSummary(task.commandLine, 90)}</span>
                    <span className="text-fg-4"> · {titleOf(task.conversationId)}</span>
                  </>
                }
                onOpen={() => openConversation(task.conversationId)}
                actions={
                  <Button size="xs" variant="ghost" onClick={() => void killBackgroundTask(task.taskId)}>
                    停止
                  </Button>
                }
              />
            ))}
          </Section>
        )}

        {view.schedules.length > 0 && (
          <Section icon={<AlarmClock className="w-3.5 h-3.5" />} title="定时任务" count={view.schedules.length}>
            {view.schedules.map((job) => {
              const next = job.nextFireAt ? Date.parse(job.nextFireAt) : NaN
              const nextText = Number.isFinite(next)
                ? next > now
                  ? `${formatElapsedSeconds((next - now) / 1000)} 后`
                  : '马上'
                : ''
              return (
                <Row
                  key={job.jobId}
                  dataKind="schedule"
                  marker={<AlarmClock className="w-4 h-4 text-fg-3" />}
                  title={plainSummary(job.prompt, 80)}
                  meta={[job.kind === 'cron' ? job.cronExpression : '定时', nextText && `下次 ${nextText}`]
                    .filter(Boolean)
                    .join(' · ')}
                  detail={`${titleOf(job.conversationId)} · 已执行 ${job.iterations} 次`}
                  onOpen={() => openConversation(job.conversationId)}
                  actions={
                    <Button size="xs" variant="ghost" onClick={() => void cancelScheduledJob(job.jobId)}>
                      取消
                    </Button>
                  }
                />
              )
            })}
          </Section>
        )}
      </div>
    </DialogShell>
  )
}
