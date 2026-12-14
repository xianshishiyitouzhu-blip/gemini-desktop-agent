import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Layers, MessageSquareShare, Network, Target } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { cx, formatClock } from '@renderer/lib/format'
import { Chip, EmptyState } from '@renderer/components/common/ui'

function renderHighlightedBoardText(text: string): React.ReactNode {
  // Highlight @mentions, #seq references and [done] markers
  const tokenRe = /(@[a-zA-Z0-9_-]+|#\d+|\[done\])/g
  const parts = text.split(tokenRe)

  return parts.map((part, idx) => {
    if (/^@[a-zA-Z0-9_-]+$/.test(part)) {
      const isAll = part === '@all'
      return (
        <span
          key={idx}
          className={cx(
            'inline-flex items-center px-1 mx-0.5 rounded font-mono text-[11.5px] font-medium',
            isAll ? 'bg-warn/15 text-warn' : 'bg-accent/10 text-accent'
          )}
        >
          {part}
        </span>
      )
    }
    if (/^#\d+$/.test(part)) {
      return (
        <span key={idx} className="inline-flex items-center px-1 mx-0.5 rounded font-mono text-[11.5px] bg-fg/[0.06] text-fg-3">
          {part}
        </span>
      )
    }
    if (part === '[done]') {
      return (
        <span
          key={idx}
          className="inline-flex items-center gap-0.5 px-1.5 mx-0.5 rounded font-mono text-[11px] font-medium bg-ok/15 text-ok"
        >
          <Check className="w-2.5 h-2.5" strokeWidth={3} />
          done
        </span>
      )
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>
  })
}

export const SwarmBoardTab: React.FC = () => {
  const swarm = useAgentStore((s) => s.swarm)
  const [mentionFilter, setMentionFilter] = useState<string>('ALL')
  const feedRef = useRef<HTMLDivElement>(null)

  const memberNames = useMemo(() => (swarm ? swarm.members.map((m) => m.name) : []), [swarm])

  const filteredMessages = useMemo(() => {
    if (!swarm) return []
    if (mentionFilter === 'ALL') return swarm.recentMessages
    return swarm.recentMessages.filter(
      (msg) =>
        msg.agent === mentionFilter ||
        msg.mentions.includes(mentionFilter) ||
        msg.mentions.includes('all') ||
        msg.text.includes(`@${mentionFilter}`)
    )
  }, [swarm, mentionFilter])

  useEffect(() => {
    const el = feedRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [filteredMessages.length, swarm?.headSeq])

  if (!swarm) {
    return (
      <EmptyState icon={<Network className="w-5 h-5" />} title="当前会话未启动 Swarm 看板">
        切换到 <code className="font-mono text-fg-2">/swarm</code> 模式发送复杂任务，Coordinator
        会在这里实时调度并行 Worker 与共享消息板。
      </EmptyState>
    )
  }

  const plan = swarm.overviewPlan

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* Title & overview plan */}
      <div className="shrink-0 max-h-[44%] overflow-y-auto px-4 py-3 border-b border-line space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Network className="w-4 h-4 text-fg-3 shrink-0" />
            <h3 className="text-[14px] font-medium text-fg truncate">{swarm.title || 'Swarm 协作会话'}</h3>
          </div>
          <Chip mono>
            #{swarm.headSeq} · {swarm.members.length} 成员
          </Chip>
        </div>

        {plan && (
          <div className="space-y-2">
            <div className="p-3 rounded-xl bg-raised border border-line space-y-1">
              <div className="flex items-center gap-1.5 text-[13px] font-medium text-fg">
                <Target className="w-3.5 h-3.5 text-accent" />
                <span>{plan.goal.title}</span>
              </div>
              <p className="text-[12px] text-fg-3 leading-relaxed">{plan.goal.line}</p>
            </div>

            {plan.threads.map((th) => (
              <div key={th.id} className="p-3 rounded-xl bg-raised border border-line space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-fg">
                    <Layers className="w-3.5 h-3.5 text-fg-3" />
                    <span>{th.title}</span>
                  </span>
                  <span className="font-mono text-[10.5px] text-fg-4">{th.id}</span>
                </div>
                <p className="text-[12px] text-fg-3">{th.goal}</p>
                {th.tasks.length > 0 && (
                  <div className="space-y-1 pt-1.5 border-t border-line">
                    {th.tasks.map((taskId) => (
                      <div key={taskId} className="flex items-start gap-1.5 text-[12px] text-fg-2">
                        <span className="font-mono text-fg-4 shrink-0">[{taskId}]</span>
                        <span>{plan.tasks[taskId] ?? taskId}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Mention filter */}
      <div className="shrink-0 px-2.5 py-2 border-b border-line flex items-center gap-1 overflow-x-auto">
        {[{ key: 'ALL', label: `全部 ${swarm.recentMessages.length}` }, ...memberNames.map((n) => ({ key: n, label: `@${n}` }))].map(
          (f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setMentionFilter(f.key)}
              className={cx(
                'h-6 px-2 rounded-md text-[11.5px] font-mono whitespace-nowrap transition-colors shrink-0',
                mentionFilter === f.key ? 'bg-fg/[0.08] text-fg' : 'text-fg-3 hover:text-fg hover:bg-fg/[0.05]'
              )}
            >
              {f.label}
            </button>
          )
        )}
      </div>

      {/* Shared message board feed */}
      <div ref={feedRef} className="flex-1 overflow-y-auto px-3 py-3 space-y-2">
        {filteredMessages.length === 0 ? (
          <div className="py-10 text-center text-[12.5px] text-fg-4">
            <MessageSquareShare className="w-6 h-6 mx-auto mb-2" />
            暂无匹配的看板消息
          </div>
        ) : (
          filteredMessages.map((msg) => (
            <div
              key={`${msg.swarmId}-${msg.seq}`}
              className={cx(
                'px-3 py-2.5 rounded-xl border space-y-1.5',
                msg.kind === 'system' ? 'border-warn/25 bg-warn/[0.05]' : 'border-line bg-raised'
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-mono text-[11px] text-fg-4">#{msg.seq}</span>
                  <span className="font-mono text-[12px] font-medium text-fg truncate">@{msg.agent}</span>
                  <Chip tone={msg.kind === 'system' ? 'warn' : msg.kind === 'brief' ? 'accent' : 'neutral'} mono>
                    {msg.kind}
                  </Chip>
                </div>
                <span className="font-mono text-[11px] text-fg-4 shrink-0">{formatClock(msg.createdAt, true)}</span>
              </div>
              <div className="text-[12.5px] text-fg-2 whitespace-pre-wrap leading-relaxed break-words">
                {renderHighlightedBoardText(msg.text)}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
