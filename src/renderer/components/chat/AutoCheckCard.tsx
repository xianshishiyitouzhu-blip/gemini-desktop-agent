import React, { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Check, ChevronRight, CircleSlash, Clock, Copy, Loader2, X } from 'lucide-react'
import {
  describeAutoCheckOutcome,
  type AutoCheckCardInfo,
  type ChatMessageRecord,
  type ToolCallViewRecord
} from '@shared/index'
import { copyText, cx, formatClock, formatDurationMs } from '@renderer/lib/format'
import { ScreenshotThumb } from '@renderer/components/common/ScreenshotThumb'

type Tone = 'running' | 'ok' | 'warn' | 'err' | 'muted'

function toneOf(info: AutoCheckCardInfo): Tone {
  switch (info.phase) {
    case 'running':
      return 'running'
    case 'passed':
      return 'ok'
    case 'failed':
      if (info.followUp?.kind === 'fixing') return 'warn'
      if (info.followUp?.kind === 'pre-existing') return 'muted'
      return 'err'
    default:
      return 'muted'
  }
}

const StatusIcon: React.FC<{ info: AutoCheckCardInfo; tone: Tone }> = ({ info, tone }) => {
  const cls = 'w-3.5 h-3.5 shrink-0'
  if (tone === 'running') return <Loader2 className={cx(cls, 'text-accent animate-spin')} />
  if (tone === 'ok') return <Check className={cx(cls, 'text-ok')} />
  if (tone === 'warn') return <AlertTriangle className={cx(cls, 'text-warn')} />
  if (tone === 'err') return <X className={cx(cls, 'text-err')} />
  if (info.phase === 'timeout') return <Clock className={cx(cls, 'text-fg-4')} />
  if (info.phase === 'failed') return <AlertTriangle className={cx(cls, 'text-fg-4')} />
  return <CircleSlash className={cx(cls, 'text-fg-4')} />
}

const CopyMini: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        void copyText(text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1400)
        })
      }}
      className="inline-flex items-center gap-1 h-5 px-1.5 rounded text-[11px] text-fg-4 hover:text-fg hover:bg-fg/[0.07] transition-colors"
    >
      {copied ? <Check className="w-3 h-3 text-ok" /> : <Copy className="w-3 h-3" />}
      <span>{copied ? '已复制' : '复制'}</span>
    </button>
  )
}

function describeFiles(files: string[]): string {
  if (files.length === 0) return ''
  const shown = files.slice(0, 3).join('、')
  return files.length > 3 ? `${shown} 等 ${files.length} 个文件` : shown
}

/** The result of one automatic check after the agent changed code (a system message of the transcript). */
export const AutoCheckCard: React.FC<{ message: ChatMessageRecord; toolCall: ToolCallViewRecord }> = ({
  message,
  toolCall
}) => {
  const info = toolCall.autoCheck!
  const tone = toneOf(info)
  const [expanded, setExpanded] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (info.phase !== 'running') return
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [info.phase])

  const elapsedMs = useMemo(() => {
    if (info.durationMs !== undefined) return info.durationMs
    const start = Date.parse(toolCall.startedAt)
    return Number.isNaN(start) ? 0 : Math.max(0, now - start)
  }, [info.durationMs, toolCall.startedAt, now])

  const output = toolCall.outputPreview ?? ''
  const canExpand = info.phase !== 'running' && (output.trim().length > 0 || Boolean(info.detail))
  const files = describeFiles(info.changedFiles)
  const isPage = info.kind === 'page'

  return (
    <div
      className={cx(
        'rounded-xl border px-3 py-2 text-[12.5px] gda-fade-in',
        tone === 'err' ? 'border-err/25 bg-err/[0.04]' : tone === 'warn' ? 'border-warn/25 bg-warn/[0.04]' : 'border-line bg-fg/[0.025]'
      )}
    >
      <div
        className={cx('flex items-start gap-2.5', canExpand && 'cursor-pointer select-none')}
        onClick={canExpand ? () => setExpanded((v) => !v) : undefined}
      >
        <span className="mt-[3px]">
          <StatusIcon info={info} tone={tone} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[11px] text-fg-4 mb-0.5">
            <span>{isPage ? '网页验收' : `自动检查 · ${info.label}`}</span>
            <span>{formatClock(message.createdAt)}</span>
            <span className="flex-1" />
            <span className={cx('tabular-nums', tone === 'running' && 'text-accent')}>{formatDurationMs(elapsedMs)}</span>
            {canExpand && (
              <ChevronRight className={cx('w-3.5 h-3.5 transition-transform', expanded && 'rotate-90')} />
            )}
          </div>
          <div
            className={cx(
              'text-[13px] leading-[1.55]',
              tone === 'err' ? 'text-err' : tone === 'warn' ? 'text-warn' : tone === 'ok' ? 'text-fg' : 'text-fg-2'
            )}
          >
            {describeAutoCheckOutcome(info)}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11.5px] text-fg-4 min-w-0">
            <code className="font-mono text-fg-3 break-all" title={info.cwd}>
              {info.command}
            </code>
            {files && <span className="min-w-0 truncate">改动：{files}</span>}
          </div>
          {info.screenshotPath && (
            <div className="mt-2">
              <ScreenshotThumb path={info.screenshotPath} className="w-[192px] h-[120px]" title="网页截图（点开看大图）" />
            </div>
          )}
        </div>
      </div>

      {expanded && canExpand && (
        <div className="ml-6 mt-2 mb-0.5 rounded-[10px] border border-line bg-sunken overflow-hidden text-xs">
          {info.detail && (
            <div className="px-3 py-2 text-[11.5px] text-fg-3 border-b border-line whitespace-pre-wrap break-words">
              {info.detail}
            </div>
          )}
          {output.trim() && (
            <>
              <div className="flex items-center justify-between pl-3 pr-1.5 h-7">
                <span className="text-[11px] font-medium text-fg-4">
                  {isPage ? (info.phase === 'passed' ? '页面' : '页面报错') : '检查输出'}
                </span>
                <CopyMini text={output} />
              </div>
              <pre className="m-0 px-3 pb-2.5 font-mono text-[12px] leading-[1.55] whitespace-pre-wrap break-words overflow-x-auto max-h-80 text-fg-2">
                {output}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  )
}
