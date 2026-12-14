import React, { useEffect, useMemo, useState } from 'react'
import {
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileSearch,
  Globe,
  HelpCircle,
  Network,
  Plug,
  Terminal,
  Wrench
} from 'lucide-react'
import type { ToolCallViewRecord } from '@shared/index'
import { UnifiedDiffViewer } from '@renderer/components/common/UnifiedDiffViewer'
import { ScreenshotThumb } from '@renderer/components/common/ScreenshotThumb'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { copyText, cx, formatDurationMs } from '@renderer/lib/format'

export type ToolCategory = 'read' | 'edit' | 'command' | 'web' | 'mcp' | 'collab' | 'ask' | 'other'

export function categorizeTool(name: string): ToolCategory {
  const lower = name.toLowerCase()
  if (lower.includes('command') || lower.includes('task') || lower.includes('shell')) return 'command'
  if (lower.includes('edit') || lower.includes('write')) return 'edit'
  if (lower.includes('read') || lower.includes('grep') || lower.includes('find') || lower.includes('list_dir'))
    return 'read'
  if (lower.includes('swarm') || lower.includes('board') || lower.includes('subagent') || lower.includes('merge'))
    return 'collab'
  if (lower.includes('question')) return 'ask'
  if (lower.includes('web') || lower.includes('search') || lower.includes('url')) return 'web'
  if (lower.startsWith('mcp:') || lower.includes('mcp') || lower.includes('windows')) return 'mcp'
  return 'other'
}

const CATEGORY_LABEL: Record<ToolCategory, string> = {
  read: '检索',
  edit: '编辑',
  command: '命令',
  web: '网络',
  mcp: 'MCP',
  collab: '协作',
  ask: '提问',
  other: '工具'
}

function ToolIcon({ category, className }: { category: ToolCategory; className?: string }) {
  const cls = cx('w-3.5 h-3.5', className)
  switch (category) {
    case 'command':
      return <Terminal className={cls} />
    case 'edit':
      return <FileCode2 className={cls} />
    case 'read':
      return <FileSearch className={cls} />
    case 'collab':
      return <Network className={cls} />
    case 'ask':
      return <HelpCircle className={cls} />
    case 'web':
      return <Globe className={cls} />
    case 'mcp':
      return <Plug className={cls} />
    default:
      return <Wrench className={cls} />
  }
}

const StatusGlyph: React.FC<{ status: ToolCallViewRecord['status'] }> = ({ status }) => (
  <span className="relative w-2 h-2 shrink-0 flex items-center justify-center">
    {status === 'running' && <span className="absolute inset-0 rounded-full bg-accent/50 animate-ping" />}
    <span
      className={cx(
        'relative w-2 h-2 rounded-full',
        status === 'running' && 'bg-accent',
        status === 'done' && 'bg-ok',
        status === 'error' && 'bg-err'
      )}
    />
  </span>
)

const CopyMini: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={async (e) => {
        e.stopPropagation()
        await copyText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      }}
      className="inline-flex items-center gap-1 h-5 px-1.5 rounded text-[11px] text-fg-4 hover:text-fg hover:bg-fg/[0.07] transition-colors"
    >
      {copied ? <Check className="w-3 h-3 text-ok" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  )
}

export interface ToolCallCardProps {
  toolCall: ToolCallViewRecord
}

export const ToolCallCard: React.FC<ToolCallCardProps> = ({ toolCall }) => {
  const rollbackSnapshot = useAgentStore((s) => s.rollbackSnapshot)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)

  const [ioExpanded, setIoExpanded] = useState(false)
  const [liveNow, setLiveNow] = useState(() => Date.now())

  useEffect(() => {
    if (toolCall.status !== 'running') return
    const timer = setInterval(() => setLiveNow(Date.now()), 200)
    return () => clearInterval(timer)
  }, [toolCall.status])

  const elapsedMs = useMemo(() => {
    const start = Date.parse(toolCall.startedAt)
    if (Number.isNaN(start)) return 0
    const end = toolCall.completedAt ? Date.parse(toolCall.completedAt) : liveNow
    return Math.max(0, (Number.isNaN(end) ? liveNow : end) - start)
  }, [toolCall.startedAt, toolCall.completedAt, liveNow])

  const formattedArgs = useMemo(() => {
    if (!toolCall.argsJson) return '{}'
    try {
      return JSON.stringify(JSON.parse(toolCall.argsJson), null, 2)
    } catch {
      return toolCall.argsJson
    }
  }, [toolCall.argsJson])

  const category = categorizeTool(toolCall.name)
  const isError = toolCall.status === 'error'

  return (
    <div className="gda-fade-in">
      <div
        onClick={() => setIoExpanded((v) => !v)}
        className="group flex items-center gap-2.5 h-8 px-2 -mx-2 rounded-lg hover:bg-fg/[0.04] cursor-pointer select-none transition-colors"
      >
        <StatusGlyph status={toolCall.status} />
        <ToolIcon category={category} className="text-fg-3 shrink-0" />
        <span className="text-[13px] font-medium text-fg shrink-0">{toolCall.name}</span>
        {toolCall.summaryText && (
          <span className="min-w-0 truncate font-mono text-[12px] text-fg-3">{toolCall.summaryText}</span>
        )}
        <span className="flex-1" />
        <span
          className={cx(
            'text-[11.5px] tabular-nums shrink-0',
            toolCall.status === 'running' ? 'text-accent' : isError ? 'text-err' : 'text-fg-4'
          )}
        >
          {toolCall.status === 'running' ? '运行中 · ' : isError ? '失败 · ' : ''}
          {formatDurationMs(elapsedMs)}
        </span>
        <ChevronRight
          className={cx('w-3.5 h-3.5 text-fg-4 shrink-0 transition-transform', ioExpanded && 'rotate-90')}
        />
      </div>

      {ioExpanded && (
        <div className="ml-[18px] mt-1 mb-1.5 rounded-[10px] border border-line bg-sunken overflow-hidden text-xs gda-fade-in">
          <div className="border-b border-line">
            <div className="flex items-center justify-between pl-3 pr-1.5 h-7">
              <span className="text-[11px] font-medium text-fg-4">输入</span>
              <CopyMini text={formattedArgs} />
            </div>
            <pre className="m-0 px-3 pb-2.5 font-mono text-[12px] leading-[1.55] text-fg-2 overflow-x-auto max-h-56">
              {formattedArgs}
            </pre>
          </div>
          {toolCall.outputPreview !== undefined ? (
            <div>
              <div className="flex items-center justify-between pl-3 pr-1.5 h-7">
                <span className={cx('text-[11px] font-medium', isError ? 'text-err' : 'text-fg-4')}>
                  {isError ? '错误输出' : '输出'}
                </span>
                <CopyMini text={toolCall.outputPreview || ''} />
              </div>
              <pre
                className={cx(
                  'm-0 px-3 pb-2.5 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap overflow-x-auto max-h-72',
                  isError ? 'text-err' : 'text-fg-2'
                )}
              >
                {toolCall.outputPreview || '(无标准输出 / exit 0)'}
              </pre>
            </div>
          ) : (
            <div className="px-3 py-2 text-[11.5px] text-fg-4">
              {toolCall.status === 'running' ? '等待工具返回…' : '无输出'}
            </div>
          )}
        </div>
      )}

      {toolCall.images && toolCall.images.length > 0 && (
        <div className="ml-[18px] mt-1 mb-2 flex flex-wrap gap-2">
          {toolCall.images.map((img) =>
            toolCall.name === 'browser_record' ? (
              <ScreenshotThumb key={img} path={img} className="w-[384px] h-[240px]" title={`浏览器录屏回放：${img}`} />
            ) : (
              <ScreenshotThumb key={img} path={img} className="w-[192px] h-[120px]" />
            )
          )}
        </div>
      )}

      {toolCall.diffPatch && (
        <div className="ml-[18px] mt-1 mb-2">
          <UnifiedDiffViewer
            unifiedDiff={toolCall.diffPatch.unifiedDiff}
            filePath={toolCall.diffPatch.filePath}
            snapshotId={toolCall.diffPatch.snapshotId}
            onRollback={rollbackSnapshot}
            onOpenFile={openFileExternal}
            defaultExpanded={true}
            maxPreviewLines={60}
            hunkReview
          />
        </div>
      )}
    </div>
  )
}

/** Collapses long runs of finished, diff-less tool calls into one summary line (Claude Code style). */
const ToolCallGroup: React.FC<{ calls: ToolCallViewRecord[] }> = ({ calls }) => {
  const [open, setOpen] = useState(false)
  const hasError = calls.some((c) => c.status === 'error')

  const summary = useMemo(() => {
    const counts = new Map<ToolCategory, number>()
    for (const c of calls) {
      const cat = categorizeTool(c.name)
      counts.set(cat, (counts.get(cat) ?? 0) + 1)
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([cat, n]) => `${CATEGORY_LABEL[cat]} ${n}`)
      .join(' · ')
  }, [calls])

  const totalMs = useMemo(
    () =>
      calls.reduce((sum, c) => {
        const s = Date.parse(c.startedAt)
        const e = c.completedAt ? Date.parse(c.completedAt) : s
        return sum + (Number.isNaN(s) || Number.isNaN(e) ? 0 : Math.max(0, e - s))
      }, 0),
    [calls]
  )

  return (
    <div>
      <div
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-2.5 h-8 px-2 -mx-2 rounded-lg hover:bg-fg/[0.04] cursor-pointer select-none transition-colors"
      >
        <span className={cx('w-2 h-2 rounded-full shrink-0', hasError ? 'bg-err' : 'bg-ok')} />
        <Wrench className="w-3.5 h-3.5 text-fg-3 shrink-0" />
        <span className="text-[13px] font-medium text-fg shrink-0">已调用 {calls.length} 个工具</span>
        <span className="min-w-0 truncate text-[12px] text-fg-3">{summary}</span>
        <span className="flex-1" />
        <span className="text-[11.5px] text-fg-4 tabular-nums shrink-0">{formatDurationMs(totalMs)}</span>
        <ChevronRight className={cx('w-3.5 h-3.5 text-fg-4 shrink-0 transition-transform', open && 'rotate-90')} />
      </div>
      {open && (
        <div className="ml-[3px] pl-[15px] border-l border-line gda-fade-in">
          {calls.map((tc) => (
            <ToolCallCard key={tc.callId} toolCall={tc} />
          ))}
        </div>
      )}
    </div>
  )
}

const GROUP_THRESHOLD = 3

export const ToolCallList: React.FC<{ toolCalls: ToolCallViewRecord[] }> = ({ toolCalls }) => {
  const chunks = useMemo(() => {
    const out: Array<{ kind: 'single'; call: ToolCallViewRecord } | { kind: 'group'; calls: ToolCallViewRecord[] }> = []
    let run: ToolCallViewRecord[] = []
    const flush = () => {
      if (run.length >= GROUP_THRESHOLD) {
        out.push({ kind: 'group', calls: run })
      } else {
        for (const c of run) out.push({ kind: 'single', call: c })
      }
      run = []
    }
    for (const tc of toolCalls) {
      // Edits and screenshots stay visible on their own
      const groupable = !tc.diffPatch && !tc.images?.length && tc.status !== 'running'
      if (groupable) {
        run.push(tc)
      } else {
        flush()
        out.push({ kind: 'single', call: tc })
      }
    }
    flush()
    return out
  }, [toolCalls])

  return (
    <div className="flex flex-col">
      {chunks.map((chunk) =>
        chunk.kind === 'group' ? (
          <ToolCallGroup key={`g-${chunk.calls[0]!.callId}`} calls={chunk.calls} />
        ) : (
          <ToolCallCard key={chunk.call.callId} toolCall={chunk.call} />
        )
      )}
    </div>
  )
}
