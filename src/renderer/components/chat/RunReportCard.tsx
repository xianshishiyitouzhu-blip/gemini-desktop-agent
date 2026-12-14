import React, { useState } from 'react'
import {
  AlertTriangle,
  Check,
  CircleSlash,
  ClipboardCheck,
  FileText,
  Globe,
  ImageIcon,
  Loader2,
  ShieldCheck,
  Terminal,
  X
} from 'lucide-react'
import {
  describeRunOutcome,
  describeRunVerification,
  type ChatMessageRecord,
  type RunReportCommand,
  type RunReportInfo,
  type ToolCallViewRecord
} from '@shared/index'
import { cx, formatClock, formatDurationMs } from '@renderer/lib/format'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { ScreenshotThumb } from '@renderer/components/common/ScreenshotThumb'

const FILES_SHOWN = 8
const PAGE_ERRORS_SHOWN = 3

const Section: React.FC<{
  icon: React.ReactNode
  title: string
  extra?: React.ReactNode
  children: React.ReactNode
}> = ({ icon, title, extra, children }) => (
  <div className="pt-2.5 first:pt-0">
    <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-fg-3 mb-1">
      {icon}
      <span>{title}</span>
      {extra}
    </div>
    <div className="pl-5 space-y-0.5">{children}</div>
  </div>
)

const LineCounts: React.FC<{ added: number; removed: number }> = ({ added, removed }) => (
  <span className="font-mono tabular-nums text-[11.5px] shrink-0">
    {added > 0 && <span className="text-ok">+{added}</span>}
    {added > 0 && removed > 0 && ' '}
    {removed > 0 && <span className="text-err">−{removed}</span>}
  </span>
)

const Badge: React.FC<{ tone?: 'ok' | 'err' | 'muted'; children: React.ReactNode }> = ({ tone = 'muted', children }) => (
  <span
    className={cx(
      'inline-flex items-center h-[18px] px-1.5 rounded text-[10.5px] shrink-0',
      tone === 'ok' ? 'bg-ok/10 text-ok' : tone === 'err' ? 'bg-err/10 text-err' : 'bg-fg/[0.06] text-fg-3'
    )}
  >
    {children}
  </span>
)

function commandStatusIcon(status: RunReportCommand['status']): React.ReactNode {
  const cls = 'w-3.5 h-3.5 shrink-0'
  if (status === 'passed') return <Check className={cx(cls, 'text-ok')} />
  if (status === 'failed') return <X className={cx(cls, 'text-err')} />
  if (status === 'running') return <Loader2 className={cx(cls, 'text-accent')} />
  return <CircleSlash className={cx(cls, 'text-fg-4')} />
}

function commandStatusText(c: RunReportCommand): string {
  if (c.status === 'running') return '还在运行'
  if (c.status === 'stopped') return '已停止'
  return c.exitCode === null ? '' : `退出码 ${c.exitCode}`
}

const KIND_LABEL: Record<RunReportCommand['kind'], string> = {
  test: '测试',
  build: '构建检查',
  other: ''
}

const VerificationBanner: React.FC<{ info: RunReportInfo }> = ({ info }) => {
  const text = describeRunVerification(info)
  if (!text) return null
  const tone = info.verification
  return (
    <div
      className={cx(
        'flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] mb-2.5',
        tone === 'verified'
          ? 'bg-ok/[0.08] text-ok'
          : tone === 'failing'
            ? 'bg-err/[0.08] text-err'
            : 'bg-warn/[0.08] text-warn'
      )}
    >
      {tone === 'verified' ? (
        <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
      ) : tone === 'failing' ? (
        <X className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      )}
      <span>{text}</span>
    </div>
  )
}

/**
 * What a run of the agent actually did, collected by the app (not written by the agent): changed
 * files with line counts, commands with exit codes, checks, opened pages and screenshots.
 */
export const RunReportCard: React.FC<{ message: ChatMessageRecord; toolCall: ToolCallViewRecord }> = ({
  message,
  toolCall
}) => {
  const info = toolCall.runReport!
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const [showAllFiles, setShowAllFiles] = useState(false)
  const files = showAllFiles ? info.files : info.files.slice(0, FILES_SHOWN)
  // Screenshots that are not already shown next to their page
  const pageShots = new Set(info.pages.map((p) => p.screenshotPath).filter(Boolean))
  const otherShots = info.screenshots.filter((s) => !pageShots.has(s))

  return (
    <div
      className={cx(
        'rounded-xl border px-3.5 py-3 text-[12.5px] gda-fade-in',
        info.verification === 'failing' ? 'border-err/25 bg-err/[0.03]' : 'border-line bg-fg/[0.025]'
      )}
    >
      <div className="flex items-center gap-2 mb-2">
        <ClipboardCheck className="w-4 h-4 text-fg-3 shrink-0" />
        <span className="text-[13.5px] font-medium text-fg">{describeRunOutcome(info)}</span>
        <span className="text-[11px] text-fg-4">{formatClock(message.createdAt)}</span>
        <span className="flex-1" />
        {info.budget && <span className="text-[11px] text-fg-4 tabular-nums" title="本次任务网页发送次数与预算上限，不是账号剩余额度">
          网页 {info.budget.webSends}/{info.budget.maxWebSends} 次
        </span>}
        <span className="text-[11px] text-fg-4 tabular-nums">用时 {formatDurationMs(info.durationMs)}</span>
      </div>

      <VerificationBanner info={info} />

      <div>
        {info.files.length > 0 && (
          <Section
            icon={<FileText className="w-3.5 h-3.5" />}
            title={`改动的文件（${info.files.length}）`}
            extra={
              <span className="ml-1">
                <LineCounts added={info.totalAdded} removed={info.totalRemoved} />
              </span>
            }
          >
            {files.map((f) => (
              <div key={f.filePath} className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={() => void openFileExternal(f.filePath)}
                  className="min-w-0 truncate text-left font-mono text-[12px] text-fg-2 hover:text-accent hover:underline"
                  title={`打开 ${f.filePath}`}
                >
                  {f.displayPath}
                </button>
                {f.created && <Badge tone="ok">新建</Badge>}
                {f.deleted && <Badge tone="err">删除</Badge>}
                <span className="flex-1" />
                <LineCounts added={f.added} removed={f.removed} />
              </div>
            ))}
            {info.files.length > FILES_SHOWN && (
              <button
                type="button"
                onClick={() => setShowAllFiles((v) => !v)}
                className="text-[11.5px] text-fg-4 hover:text-fg"
              >
                {showAllFiles ? '收起' : `还有 ${info.files.length - FILES_SHOWN} 个文件`}
              </button>
            )}
          </Section>
        )}

        {info.commands.length > 0 && (
          <Section icon={<Terminal className="w-3.5 h-3.5" />} title={`跑过的命令（${info.commands.length}）`}>
            {info.commands.map((c, i) => (
              <div key={`${i}-${c.command}`} className="flex items-center gap-2 min-w-0">
                {c.emptySuite ? <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-fg-4" /> : commandStatusIcon(c.status)}
                <code className="min-w-0 truncate font-mono text-[12px] text-fg-2" title={c.cwd ? `${c.cwd} · ${c.command}` : c.command}>
                  {c.command}
                </code>
                {c.stale && <Badge>改动前</Badge>}
                {c.emptySuite && <Badge>没有运行用例</Badge>}
                {KIND_LABEL[c.kind] && <Badge>{KIND_LABEL[c.kind]}</Badge>}
                <span className="flex-1" />
                <span
                  className={cx(
                    'text-[11px] tabular-nums shrink-0',
                    c.status === 'failed' ? 'text-err' : 'text-fg-4'
                  )}
                >
                  {commandStatusText(c)}
                </span>
              </div>
            ))}
          </Section>
        )}

        {info.checks.length > 0 && (
          <Section icon={<ShieldCheck className="w-3.5 h-3.5" />} title="自动检查">
            {info.checks.map((c, i) => (
              <div key={`${i}-${c.command}`} className="flex items-start gap-2 min-w-0">
                <span className="mt-[2px]">
                  {c.ok ? <Check className="w-3.5 h-3.5 text-ok" /> : <X className="w-3.5 h-3.5 text-err" />}
                </span>
                <span className="text-fg-2 shrink-0">{c.label}</span>
                {c.stale && <Badge>改动前</Badge>}
                {c.superseded && !c.stale && <Badge>已重跑</Badge>}
                <span className={cx('min-w-0', c.ok ? 'text-fg-4' : 'text-err')}>{c.outcome}</span>
              </div>
            ))}
          </Section>
        )}

        {info.pages.length > 0 && (
          <Section icon={<Globe className="w-3.5 h-3.5" />} title="打开过的网页">
            {info.pages.map((p) => (
              <div key={p.url} className="flex items-start gap-2.5 min-w-0 py-0.5">
                {p.screenshotPath && (
                  <ScreenshotThumb path={p.screenshotPath} className="w-[112px] h-[70px]" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 min-w-0">
                    {p.errors.length === 0 ? (
                      <Check className="w-3.5 h-3.5 text-ok shrink-0" />
                    ) : (
                      <X className="w-3.5 h-3.5 text-err shrink-0" />
                    )}
                    <span className="min-w-0 truncate text-fg-2" title={p.url}>
                      {p.title || p.url}
                    </span>
                    {p.source === 'auto' && <Badge>自动验收</Badge>}
                  </div>
                  {p.title && (
                    <div className="pl-5 font-mono text-[11px] text-fg-4 truncate" title={p.url}>
                      {p.url}
                    </div>
                  )}
                  <div className={cx('pl-5 text-[11.5px]', p.errors.length ? 'text-err' : 'text-fg-4')}>
                    {p.errors.length === 0 ? '没有报错' : `${p.errors.length} 个报错`}
                  </div>
                  {p.errors.slice(0, PAGE_ERRORS_SHOWN).map((e, i) => (
                    <div key={i} className="pl-5 font-mono text-[11px] text-fg-3 break-words line-clamp-2">
                      {e}
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </Section>
        )}

        {otherShots.length > 0 && (
          <Section icon={<ImageIcon className="w-3.5 h-3.5" />} title={`截图（${otherShots.length}）`}>
            <div className="flex flex-wrap gap-2 pt-0.5">
              {otherShots.map((s) => (
                <ScreenshotThumb key={s} path={s} />
              ))}
            </div>
          </Section>
        )}
      </div>
    </div>
  )
}
