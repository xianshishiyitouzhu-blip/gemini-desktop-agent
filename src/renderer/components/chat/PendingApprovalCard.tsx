import React, { useEffect, useState } from 'react'
import { FilePen, Globe, Monitor, Plug, ShieldAlert, SquareTerminal, Wrench } from 'lucide-react'
import type { ApprovalKind, PendingApprovalRequest } from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { Button, Chip, Kbd } from '@renderer/components/common/ui'
import { UnifiedDiffViewer } from '@renderer/components/common/UnifiedDiffViewer'

const KIND_META: Record<ApprovalKind, { label: string; icon: React.ReactNode }> = {
  command: { label: '运行命令', icon: <SquareTerminal className="w-4 h-4 text-accent" /> },
  write: { label: '修改文件', icon: <FilePen className="w-4 h-4 text-accent" /> },
  mcp: { label: '调用 MCP 工具', icon: <Plug className="w-4 h-4 text-accent" /> },
  browser: { label: '操作浏览器', icon: <Globe className="w-4 h-4 text-accent" /> },
  other: { label: '执行工具', icon: <Wrench className="w-4 h-4 text-accent" /> }
}

function agentLabel(agentName: string): string {
  if (agentName === 'primary') return '主 Agent'
  if (agentName === 'coordinator') return '协调者'
  if (agentName.startsWith('subagent:')) return `子代理 ${agentName.slice('subagent:'.length)}`
  return agentName
}

/**
 * A tool call waiting for the user's go-ahead (Codex / Antigravity style). Shown above the composer;
 * typing a reply in the composer answers it too (a short yes/no approves/rejects, anything else
 * rejects with that text as feedback).
 */
export const PendingApprovalCard: React.FC<{
  request: PendingApprovalRequest
  queuedCount: number
}> = ({ request, queuedCount }) => {
  const respondToApproval = useAgentStore((s) => s.respondToApproval)
  const [feedback, setFeedback] = useState('')
  const [showFeedback, setShowFeedback] = useState(false)
  const meta = request.toolName === 'computer_use'
    ? { label: '电脑操作', icon: <Monitor className="w-4 h-4 text-accent" /> }
    : KIND_META[request.kind]

  useEffect(() => {
    setFeedback('')
    setShowFeedback(false)
  }, [request.requestId])

  const approve = (remember: boolean): void => {
    void respondToApproval(request, { approved: true, rememberForConversation: remember })
  }
  const reject = (): void => {
    void respondToApproval(request, { approved: false, feedback: feedback.trim() || undefined })
  }

  // Keyboard: Y approve, N reject (outside text fields)
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'y' || e.key === 'Y') {
        e.preventDefault()
        approve(false)
      } else if (e.key === 'n' || e.key === 'N') {
        e.preventDefault()
        setShowFeedback(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [request.requestId])

  return (
    <div className="gda-approval rounded-2xl border border-warn/40 bg-raised gda-shadow overflow-hidden gda-pop-in">
      <div className="gda-approval-head flex items-center gap-2 px-4 h-10 border-b border-line">
        {meta.icon}
        <span className="text-[13px] font-medium text-fg">需要你批准：{meta.label}</span>
        <Chip tone="neutral">{agentLabel(request.agentName)}</Chip>
        <span className="flex-1" />
        {queuedCount > 0 && <span className="text-[11.5px] text-fg-4">还有 {queuedCount} 个待批准</span>}
      </div>

      <div className="px-4 py-3 space-y-2.5 max-h-[46vh] overflow-y-auto">
        <div className="flex items-start gap-2 text-[12.5px] text-warn">
          <ShieldAlert className="w-3.5 h-3.5 mt-[2px] shrink-0" />
          <span className="leading-snug">{request.reason}</span>
        </div>

        {request.command !== undefined && (
          <div className="space-y-1">
            <pre className="m-0 px-3 py-2 rounded-xl bg-main border border-line text-[12.5px] font-mono text-fg whitespace-pre-wrap break-all max-h-48 overflow-y-auto">
              {request.command || '(空命令)'}
            </pre>
            {request.cwd && <div className="text-[11.5px] text-fg-4 font-mono break-all">目录：{request.cwd}</div>}
          </div>
        )}

        {request.kind === 'write' && request.diffPreview ? (
          <UnifiedDiffViewer unifiedDiff={request.diffPreview} filePath={request.filePath} maxPreviewLines={80} />
        ) : request.filePath ? (
          <div className="text-[12px] text-fg-2 font-mono break-all">{request.filePath}</div>
        ) : null}

        {request.command === undefined && !request.diffPreview && (
          <details className="text-[12px] text-fg-3">
            <summary className="cursor-pointer select-none">参数（{request.toolName}）</summary>
            <pre className="mt-1.5 m-0 px-3 py-2 rounded-xl bg-main border border-line text-[11.5px] font-mono text-fg-2 whitespace-pre-wrap break-all max-h-48 overflow-y-auto">
              {request.argsPreview}
            </pre>
          </details>
        )}

        {showFeedback && (
          <input
            autoFocus
            type="text"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                reject()
              } else if (e.key === 'Escape') {
                setShowFeedback(false)
              }
            }}
            placeholder="告诉 Agent 为什么不行、应该怎么做（可留空），回车拒绝"
            className="w-full h-9 px-3 rounded-xl border border-line bg-main text-[13px] text-fg placeholder:text-fg-4 focus:outline-none focus:border-accent/50"
          />
        )}
      </div>

      <div className="flex items-center gap-2 px-4 h-11 border-t border-line">
        <span className="text-[11.5px] text-fg-4 flex items-center gap-1.5">
          <Kbd>Y</Kbd> 批准 <Kbd>N</Kbd> 拒绝，也可以直接在输入框回复
        </span>
        <span className="flex-1" />
        {showFeedback ? (
          <Button variant="danger" size="sm" onClick={reject}>
            拒绝
          </Button>
        ) : (
          <Button variant="ghost" size="sm" onClick={() => setShowFeedback(true)}>
            拒绝…
          </Button>
        )}
        {request.rememberLabel && (
          <Button variant="secondary" size="sm" onClick={() => approve(true)} title={`本会话内不再询问：${request.rememberLabel}`}>
            本会话都允许
          </Button>
        )}
        {request.rememberAlwaysLabel && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void respondToApproval(request, { approved: true, rememberAlways: true })}
            title={`以后${request.rememberAlwaysLabel}都直接在沙箱外运行，不再询问。可以在 设置 → 执行权限 里改回来`}
          >
            以后都允许
          </Button>
        )}
        <Button variant="primary" size="sm" onClick={() => approve(false)}>
          批准
        </Button>
      </div>
    </div>
  )
}
