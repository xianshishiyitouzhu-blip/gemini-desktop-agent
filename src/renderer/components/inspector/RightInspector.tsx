import React, { useEffect, useState } from 'react'
import { FileDiff, FileText, Globe, ListChecks, Monitor, Network, X } from 'lucide-react'
import { type InspectorTabKey, useAgentStore } from '@renderer/store/useAgentStore'
import { cx } from '@renderer/lib/format'
import { IconButton } from '@renderer/components/common/ui'
import { ArtifactsTab } from './ArtifactsTab'
import { SwarmBoardTab } from './SwarmBoardTab'
import { SnapshotsTab } from './SnapshotsTab'
import { TasksSchedulesTab } from './TasksSchedulesTab'
import { ComputerTab } from './ComputerTab'
import { LiveWebDrawerTab } from './LiveWebDrawerTab'

export const RightInspector: React.FC = () => {
  const hasComputer = useAgentStore((s) => !!s.computer)
  const inspectorOpen = useAgentStore((s) => s.inspectorOpen)
  const inspectorWidth = useAgentStore((s) => s.inspectorWidth)
  const inspectorTab = useAgentStore((s) => s.inspectorTab)
  const artifacts = useAgentStore((s) => s.artifacts)
  const swarm = useAgentStore((s) => s.swarm)
  const snapshots = useAgentStore((s) => s.snapshots)
  const tasks = useAgentStore((s) => s.tasks)
  const schedules = useAgentStore((s) => s.schedules)

  const setInspectorWidth = useAgentStore((s) => s.setInspectorWidth)
  const setInspectorTab = useAgentStore((s) => s.setInspectorTab)
  const setInspectorOpen = useAgentStore((s) => s.setInspectorOpen)
  const setIsResizingInspector = useAgentStore((s) => s.setIsResizingInspector)

  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    if (!dragging) return

    let rafId = 0
    const handleMouseMove = (e: MouseEvent) => {
      const clientX = e.clientX
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        setInspectorWidth(window.innerWidth - clientX)
      })
    }

    const stopDragging = () => {
      cancelAnimationFrame(rafId)
      setDragging(false)
      setIsResizingInspector(false)
    }

    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', stopDragging)
    window.addEventListener('blur', stopDragging)

    return () => {
      cancelAnimationFrame(rafId)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', stopDragging)
      window.removeEventListener('blur', stopDragging)
    }
  }, [dragging, setInspectorWidth, setIsResizingInspector])

  // Always clear the resize flag if the inspector closes mid-drag
  useEffect(() => {
    if (!inspectorOpen && dragging) {
      setDragging(false)
      setIsResizingInspector(false)
    }
  }, [inspectorOpen, dragging, setIsResizingInspector])

  if (!inspectorOpen) return null

  const pendingArtifactApproval = artifacts.some((a) => a.requestFeedback && !a.approved)
  const runningTasksCount =
    tasks.filter((t) => t.status === 'running').length + schedules.filter((s) => s.status === 'active').length

  const tabs: Array<{
    key: InspectorTabKey
    label: string
    icon: React.ReactNode
    badge?: number | string
    alertDot?: boolean
  }> = [
    {
      key: 'artifacts',
      label: '工件',
      icon: <FileText className="w-3.5 h-3.5" />,
      badge: artifacts.length || undefined,
      alertDot: pendingArtifactApproval
    },
    {
      key: 'swarm',
      label: 'Swarm',
      icon: <Network className="w-3.5 h-3.5" />,
      badge: swarm ? `#${swarm.headSeq}` : undefined
    },
    {
      key: 'snapshots',
      label: '变更',
      icon: <FileDiff className="w-3.5 h-3.5" />,
      badge: snapshots.length || undefined
    },
    {
      key: 'tasks',
      label: '任务',
      icon: <ListChecks className="w-3.5 h-3.5" />,
      badge: runningTasksCount || undefined
    },
    {
      key: 'computer',
      label: '电脑',
      icon: <Monitor className="w-3.5 h-3.5" />,
      alertDot: hasComputer
    },
    {
      key: 'live',
      label: '实况',
      icon: <Globe className="w-3.5 h-3.5" />
    }
  ]

  return (
    <aside
      style={{ width: `${inspectorWidth}px` }}
      className="gda-pane gda-pane-panel shrink-0 h-full bg-main border-l border-line flex flex-col relative select-text"
    >
      {/* Resize handle */}
      <div
        onMouseDown={(e) => {
          e.preventDefault()
          setIsResizingInspector(true)
          setDragging(true)
        }}
        className="group absolute left-0 top-0 bottom-0 w-3 -translate-x-1/2 cursor-col-resize z-30 flex items-stretch justify-center"
        title="拖拽调整面板宽度"
      >
        <div className={cx('w-[2px] h-full transition-colors', dragging ? 'bg-accent/70' : 'group-hover:bg-accent/40')} />
      </div>

      {/* Tab header */}
      <div className="gda-drag-region gda-wco-pad h-10 shrink-0 pl-2 flex items-center gap-1 border-b border-line/70 select-none">
        <div className="gda-no-drag flex items-center gap-0.5 min-w-0 overflow-x-auto">
          {tabs.map((t) => {
            const active = inspectorTab === t.key
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => setInspectorTab(t.key)}
                title={t.badge !== undefined ? `${t.label} · ${t.badge}` : t.label}
                className={cx(
                  'relative inline-flex items-center gap-1.5 h-7 rounded-lg text-[12.5px] whitespace-nowrap transition-colors shrink-0',
                  active
                    ? 'px-2.5 bg-fg/[0.08] text-fg font-medium'
                    : 'px-2 text-fg-3 hover:text-fg hover:bg-fg/[0.05]'
                )}
              >
                {t.icon}
                {active && <span>{t.label}</span>}
                {t.badge !== undefined &&
                  (active ? (
                    <span className="text-[10.5px] font-mono tabular-nums text-fg-4">{t.badge}</span>
                  ) : (
                    !t.alertDot && (
                      <span className="absolute top-0 right-0 min-w-[14px] h-[14px] px-[3px] rounded-full bg-raised border border-line text-[9px] leading-[12px] font-mono tabular-nums text-fg-3 text-center">
                        {t.badge}
                      </span>
                    )
                  ))}
                {t.alertDot && (
                  <span
                    className={cx(
                      'w-1.5 h-1.5 rounded-full bg-accent animate-pulse',
                      !active && 'absolute top-1 right-1'
                    )}
                  />
                )}
              </button>
            )
          })}
        </div>
        <span className="flex-1" />
        <IconButton
          size="sm"
          className="gda-no-drag mr-1"
          onClick={() => setInspectorOpen(false)}
          title="关闭面板 (Ctrl+J)"
        >
          <X className="w-4 h-4" />
        </IconButton>
      </div>

      {/* Active tab content */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {inspectorTab === 'artifacts' && <ArtifactsTab />}
        {inspectorTab === 'swarm' && <SwarmBoardTab />}
        {inspectorTab === 'snapshots' && <SnapshotsTab />}
        {inspectorTab === 'tasks' && <TasksSchedulesTab />}
        {inspectorTab === 'computer' && <ComputerTab />}
        {inspectorTab === 'live' && <LiveWebDrawerTab />}
      </div>
    </aside>
  )
}
