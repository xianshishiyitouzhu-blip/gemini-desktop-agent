import React, { useState } from 'react'
import { Check, ChevronDown, Circle, ListTodo, SkipForward, X } from 'lucide-react'
import type { StepStatus } from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { cx } from '@renderer/lib/format'
import { SparkSpinner } from '@renderer/components/common/ui'

function StepIcon({ status }: { status: StepStatus }) {
  switch (status) {
    case 'done':
      return (
        <span className="w-4 h-4 rounded-full bg-ok/15 text-ok flex items-center justify-center shrink-0">
          <Check className="w-2.5 h-2.5" strokeWidth={3} />
        </span>
      )
    case 'in_progress':
      return (
        <span className="w-4 h-4 flex items-center justify-center shrink-0">
          <SparkSpinner size={13} />
        </span>
      )
    case 'failed':
      return (
        <span className="w-4 h-4 rounded-full bg-err/15 text-err flex items-center justify-center shrink-0">
          <X className="w-2.5 h-2.5" strokeWidth={3} />
        </span>
      )
    case 'skipped':
      return <SkipForward className="w-3.5 h-3.5 text-fg-4 shrink-0 mx-[1px]" />
    case 'pending':
    default:
      return <Circle className="w-3.5 h-3.5 text-fg-4 shrink-0 mx-[1px]" />
  }
}

/**
 * Compact "plan / todo" tray that sits directly above the composer,
 * mirroring Claude Code's pinned task list.
 */
export const FocusStepsBar: React.FC = () => {
  const activeConversation = useAgentStore((s) => s.activeConversation)
  const runningByConv = useAgentStore((s) => s.runningByConv)
  const [expanded, setExpanded] = useState(false)

  if (!activeConversation) return null

  const focusText = activeConversation.focusText?.trim()
  const steps = activeConversation.steps ?? []
  const isRunning = Boolean(runningByConv[activeConversation.id])

  if (!focusText && steps.length === 0) return null

  const doneCount = steps.filter((s) => s.status === 'done').length
  const inProgressStep = steps.find((s) => s.status === 'in_progress')
  const progressPct = steps.length > 0 ? Math.round((doneCount / steps.length) * 100) : 0
  const headline = focusText || inProgressStep?.title || '执行步骤清单就绪'

  return (
    <div className="rounded-2xl border border-line bg-raised/70 overflow-hidden gda-fade-in">
      <button
        type="button"
        onClick={() => {
          if (steps.length > 0) setExpanded((v) => !v)
        }}
        className={cx(
          'w-full flex items-center gap-2.5 h-9 px-3 text-left',
          steps.length > 0 ? 'hover:bg-fg/[0.03] cursor-pointer' : 'cursor-default'
        )}
      >
        {isRunning ? (
          <SparkSpinner size={13} />
        ) : (
          <ListTodo className="w-3.5 h-3.5 text-fg-3 shrink-0" />
        )}
        <span className="text-[11.5px] font-medium text-fg-4 shrink-0">焦点</span>
        <span className="min-w-0 truncate text-[12.5px] text-fg">{headline}</span>
        <span className="flex-1" />
        {steps.length > 0 && (
          <>
            <span className="hidden sm:block w-20 h-1 rounded-full bg-fg/[0.08] overflow-hidden shrink-0">
              <span
                className="block h-full bg-accent transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </span>
            <span className="text-[11.5px] tabular-nums text-fg-3 shrink-0">
              {doneCount}/{steps.length}
            </span>
            <ChevronDown
              className={cx('w-3.5 h-3.5 text-fg-4 shrink-0 transition-transform', expanded && 'rotate-180')}
            />
          </>
        )}
      </button>

      {expanded && steps.length > 0 && (
        <div className="px-2 pb-2 pt-0.5 max-h-56 overflow-y-auto border-t border-line gda-fade-in">
          {steps.map((step, idx) => {
            const isCurrent = step.status === 'in_progress'
            return (
              <div
                key={`${idx}-${step.title}`}
                className={cx(
                  'flex items-center gap-2.5 h-7 px-1.5 rounded-md text-[12.5px]',
                  isCurrent && 'bg-fg/[0.05]'
                )}
              >
                <StepIcon status={step.status} />
                <span className="font-mono text-[10.5px] text-fg-4 shrink-0 tabular-nums">
                  {String(idx + 1).padStart(2, '0')}
                </span>
                <span
                  className={cx(
                    'truncate flex-1',
                    step.status === 'done' && 'text-fg-3 line-through decoration-fg-4/60',
                    step.status === 'in_progress' && 'text-fg font-medium',
                    step.status === 'failed' && 'text-err',
                    (step.status === 'pending' || step.status === 'skipped') && 'text-fg-3'
                  )}
                >
                  {step.title}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
