import React, { useState } from 'react'
import { CalendarClock, CornerDownLeft, ExternalLink, OctagonX, Skull, TerminalSquare } from 'lucide-react'
import type { BackgroundTaskInfo } from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { formatClock } from '@renderer/lib/format'
import { Button, Chip, SectionLabel, StatusDot } from '@renderer/components/common/ui'

const TASK_STATUS: Record<BackgroundTaskInfo['status'], { label: string; tone: 'ok' | 'err' | 'accent' | 'idle' }> = {
  running: { label: '运行中', tone: 'accent' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  killed: { label: '已终止', tone: 'idle' }
}

export const TasksSchedulesTab: React.FC = () => {
  const tasks = useAgentStore((s) => s.tasks)
  const schedules = useAgentStore((s) => s.schedules)
  const killBackgroundTask = useAgentStore((s) => s.killBackgroundTask)
  const sendInputToTask = useAgentStore((s) => s.sendInputToTask)
  const cancelScheduledJob = useAgentStore((s) => s.cancelScheduledJob)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)

  const [stdinByTask, setStdinByTask] = useState<Record<string, string>>({})

  const handleSendStdin = async (taskId: string) => {
    const raw = stdinByTask[taskId] ?? ''
    if (!raw) return
    const payload = raw.endsWith('\n') ? raw : `${raw}\n`
    await sendInputToTask(taskId, payload)
    setStdinByTask((prev) => ({ ...prev, [taskId]: '' }))
  }

  const runningCount = tasks.filter((t) => t.status === 'running').length
  const activeScheduleCount = schedules.filter((s) => s.status === 'active').length

  return (
    <div className="h-full overflow-y-auto px-3 py-3 space-y-5">
      {/* Background PowerShell tasks */}
      <section className="space-y-2">
        <SectionLabel
          className="px-1"
          right={<span className="text-[11.5px] text-fg-4 tabular-nums">运行中 {runningCount}</span>}
        >
          <TerminalSquare className="w-3.5 h-3.5" />
          后台 PowerShell 进程 · {tasks.length}
        </SectionLabel>

        {tasks.length === 0 ? (
          <div className="py-6 rounded-xl border border-dashed border-line text-center text-[12.5px] text-fg-4">
            暂无后台终端任务
          </div>
        ) : (
          <div className="space-y-2.5">
            {tasks.map((task) => {
              const isRunning = task.status === 'running'
              const st = TASK_STATUS[task.status]
              return (
                <div key={task.taskId} className="rounded-xl border border-line bg-raised overflow-hidden">
                  <div className="px-3 pt-2.5 pb-2 space-y-1.5">
                    <div className="flex items-center gap-2">
                      <StatusDot tone={st.tone} pulse={isRunning} />
                      <span className="text-[13px] font-medium text-fg truncate min-w-0">
                        {task.toolSummary || task.taskId}
                      </span>
                      {task.isDaemon && <Chip mono>Daemon</Chip>}
                      <span className="flex-1" />
                      <span className="text-[11.5px] text-fg-3 shrink-0">
                        {st.label}
                        {task.exitCode !== null ? ` · exit ${task.exitCode}` : ''}
                      </span>
                      {isRunning && (
                        <Button
                          size="xs"
                          variant="danger"
                          icon={<Skull className="w-3 h-3" />}
                          onClick={() => void killBackgroundTask(task.taskId)}
                          title="递归强杀进程树"
                        >
                          强杀
                        </Button>
                      )}
                    </div>

                    <div className="font-mono text-[11.5px] text-fg-2 truncate" title={task.commandLine}>
                      <span className="text-accent">PS&gt;</span> {task.commandLine}
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[11px] text-fg-4 font-mono">
                      <span className="truncate">
                        PID {task.pid ?? '-'} · {task.ownerAgent} · {formatClock(task.startedAt, true)}
                      </span>
                      {task.logFilePath && (
                        <button
                          type="button"
                          onClick={() => void openFileExternal(task.logFilePath)}
                          className="inline-flex items-center gap-1 text-fg-3 hover:text-fg shrink-0"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>日志</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <pre className="m-0 px-3 py-2.5 bg-sunken border-t border-line font-mono text-[11.5px] text-fg-2 whitespace-pre-wrap max-h-48 overflow-y-auto leading-relaxed">
                    {task.recentOutput || '(等待标准输出…)'}
                  </pre>

                  {isRunning && (
                    <div className="px-2 py-2 border-t border-line flex items-center gap-2">
                      <input
                        type="text"
                        value={stdinByTask[task.taskId] ?? ''}
                        onChange={(e) => setStdinByTask((p) => ({ ...p, [task.taskId]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void handleSendStdin(task.taskId)
                          }
                        }}
                        placeholder="发送标准输入 (stdin)，回车确认…"
                        className="flex-1 min-w-0 h-7 px-2.5 rounded-lg bg-main border border-line focus:border-fg-4 focus:outline-none font-mono text-[12px] text-fg placeholder:text-fg-4"
                      />
                      <Button
                        size="sm"
                        variant="inverse"
                        icon={<CornerDownLeft className="w-3 h-3" />}
                        onClick={() => void handleSendStdin(task.taskId)}
                      >
                        发送
                      </Button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Timers & cron schedules */}
      <section className="space-y-2">
        <SectionLabel
          className="px-1"
          right={<span className="text-[11.5px] text-fg-4 tabular-nums">活跃 {activeScheduleCount}</span>}
        >
          <CalendarClock className="w-3.5 h-3.5" />
          定时器与 Cron 调度 · {schedules.length}
        </SectionLabel>

        {schedules.length === 0 ? (
          <div className="py-6 rounded-xl border border-dashed border-line text-center text-[12.5px] text-fg-4">
            暂无活跃定时器或 Cron 任务
          </div>
        ) : (
          <div className="space-y-2">
            {schedules.map((job) => {
              const isActive = job.status === 'active'
              return (
                <div key={job.jobId} className="p-3 rounded-xl border border-line bg-raised space-y-2">
                  <div className="flex items-center gap-2">
                    <StatusDot tone={isActive ? 'ok' : 'idle'} pulse={isActive} />
                    <Chip mono>{job.kind === 'cron' ? `CRON ${job.cronExpression}` : `TIMER ${job.durationSeconds}s`}</Chip>
                    <span className="text-[11.5px] text-fg-3 tabular-nums">
                      已触发 {job.iterations}
                      {job.maxIterations ? `/${job.maxIterations}` : ''} 次
                    </span>
                    <span className="flex-1" />
                    <span className="text-[11.5px] text-fg-4">
                      {job.status === 'active' ? '活跃' : job.status === 'completed' ? '已完成' : '已取消'}
                    </span>
                    {isActive && (
                      <Button
                        size="xs"
                        variant="danger"
                        icon={<OctagonX className="w-3 h-3" />}
                        onClick={() => void cancelScheduledJob(job.jobId)}
                      >
                        取消
                      </Button>
                    )}
                  </div>

                  <p className="m-0 px-2.5 py-2 rounded-lg bg-sunken border border-line font-mono text-[11.5px] text-fg-2 whitespace-pre-wrap break-words">
                    {job.prompt}
                  </p>

                  {job.nextFireAt && isActive && (
                    <div className="text-[11px] font-mono text-fg-4">
                      下次触发 {new Date(job.nextFireAt).toLocaleString('zh-CN')}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>
    </div>
  )
}
