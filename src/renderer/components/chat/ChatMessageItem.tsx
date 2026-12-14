import React, { useEffect, useState } from 'react'
import { splitWebReply } from '@shared/webReply'
import { Check, ChevronRight, Copy, FileText, Info, Pencil, RotateCcw } from 'lucide-react'
import type { ChatMessageRecord } from '@shared/index'
import { MarkdownRenderer } from '@renderer/components/common/MarkdownRenderer'
import { resolveAttachmentImageSrc } from '@renderer/lib/ipcClient'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { copyText, cx, formatClock } from '@renderer/lib/format'
import { useThrottledValue } from '@renderer/lib/useThrottledValue'
import { SparkSpinner } from '@renderer/components/common/ui'
import { ToolCallList } from './ToolCallCard'
import { AutoCheckCard } from './AutoCheckCard'
import { RunReportCard } from './RunReportCard'

const DEFAULT_AGENT_NAMES = new Set(['primary', 'coordinator', 'Gemini Agent', 'main', 'assistant'])

const ActionButton: React.FC<{
  title: string
  onClick: () => void
  children: React.ReactNode
}> = ({ title, onClick, children }) => (
  <button
    type="button"
    title={title}
    onClick={onClick}
    className="w-7 h-7 inline-flex items-center justify-center rounded-md text-fg-4 hover:text-fg hover:bg-fg/[0.07] transition-colors"
  >
    {children}
  </button>
)

const CopyAction: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false)
  return (
    <ActionButton
      title={copied ? '已复制' : '复制'}
      onClick={() => {
        void copyText(text).then(() => {
          setCopied(true)
          setTimeout(() => setCopied(false), 1400)
        })
      }}
    >
      {copied ? <Check className="w-3.5 h-3.5 text-ok" /> : <Copy className="w-3.5 h-3.5" />}
    </ActionButton>
  )
}

export interface ChatMessageItemProps {
  message: ChatMessageRecord
  /** Last assistant message in the transcript: shows the retry action */
  isLastAssistant?: boolean
  /** Whether this message is still streaming */
  streaming?: boolean
}

/** How often a reply that is still arriving is re-rendered as Markdown. */
const STREAM_RENDER_INTERVAL_MS = 80

// Memoized: while a reply streams, only its own row re-renders, not the whole transcript.
export const ChatMessageItem = React.memo(function ChatMessageItem({
  message,
  isLastAssistant = false,
  streaming = false
}: ChatMessageItemProps) {
  // Every streamed delta replaces `message`; the Markdown follows at a bounded rate
  const renderedContent = useThrottledValue(message.content, STREAM_RENDER_INTERVAL_MS)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const attachmentPreviewByPath = useAgentStore((s) => s.attachmentPreviewByPath)
  const setComposerDraft = useAgentStore((s) => s.setComposerDraft)
  const retryLastMessage = useAgentStore((s) => s.retryLastMessage)
  const pushToast = useAgentStore((s) => s.pushToast)

  const hasThinking = Boolean(message.thinkingText && message.thinkingText.trim().length > 0)
  const isActivelyThinkingOnly = hasThinking && !message.content.trim() && !(message.toolCalls?.length)

  const [thinkingOpen, setThinkingOpen] = useState(isActivelyThinkingOnly)

  useEffect(() => {
    if (isActivelyThinkingOnly) setThinkingOpen(true)
  }, [isActivelyThinkingOnly])

  const isUser = message.role === 'user'
  const isSystem = message.role === 'system'
  const formattedTime = formatClock(message.createdAt)

  if (isSystem) {
    const checkCall = message.toolCalls?.[0]
    if (checkCall?.autoCheck) return <AutoCheckCard message={message} toolCall={checkCall} />
    if (checkCall?.runReport) return <RunReportCard message={message} toolCall={checkCall} />
    return (
      <div className="flex items-start gap-2.5 px-3 py-2 rounded-xl border border-line bg-fg/[0.025] text-[12.5px] text-fg-3">
        <Info className="w-3.5 h-3.5 mt-[3px] shrink-0 text-fg-4" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[11px] text-fg-4 mb-0.5">
            <span>系统 · {message.agentName}</span>
            <span>{formattedTime}</span>
          </div>
          <div className="whitespace-pre-wrap font-mono text-[12px] leading-[1.6] text-fg-2 break-words">
            {message.content}
          </div>
        </div>
      </div>
    )
  }

  /* ---------- User message: right-aligned bubble ---------- */
  if (isUser) {
    return (
      <div className="group flex flex-col items-end gap-1.5 gda-fade-in">
        {message.attachments && message.attachments.length > 0 && (
          <div className="flex flex-wrap justify-end gap-2 max-w-[85%]">
            {message.attachments.map((att) => {
              const isImg = att.mimeType.startsWith('image/')
              const thumbSrc = isImg ? resolveAttachmentImageSrc(att, attachmentPreviewByPath) : null

              if (isImg && thumbSrc) {
                return (
                  <button
                    key={att.filePath}
                    type="button"
                    onClick={() => void openFileExternal(att.filePath)}
                    className="block w-[88px] h-[88px] rounded-xl overflow-hidden border border-line hover:border-line-strong transition-colors bg-sunken"
                    title={`打开原图: ${att.filePath}`}
                  >
                    <img src={thumbSrc} alt={att.displayName} className="w-full h-full object-cover" />
                  </button>
                )
              }

              return (
                <button
                  key={att.filePath}
                  type="button"
                  onClick={() => void openFileExternal(att.filePath)}
                  className="inline-flex items-center gap-2 h-10 pl-2 pr-3 rounded-xl border border-line bg-raised hover:border-line-strong text-[12.5px] text-fg transition-colors max-w-[240px]"
                  title={att.filePath}
                >
                  <FileText className="w-4 h-4 text-fg-3 shrink-0" />
                  <span className="truncate">{att.displayName}</span>
                </button>
              )
            })}
          </div>
        )}

        {message.content && (
          <div className="gda-user-bubble max-w-[85%] bg-raised border border-line px-4 py-2.5 rounded-[18px] text-[14.5px] leading-[1.62] text-fg whitespace-pre-wrap break-words">
            {message.content}
          </div>
        )}

        <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
          <span className="text-[11px] text-fg-4 mr-1">{formattedTime}</span>
          <ActionButton
            title="编辑后重新发送（填入输入框）"
            onClick={() => {
              setComposerDraft(message.content)
              pushToast('info', '已将该指令填入输入框，可修改后重新发送')
            }}
          >
            <Pencil className="w-3.5 h-3.5" />
          </ActionButton>
          {message.content && <CopyAction text={message.content} />}
        </div>
      </div>
    )
  }

  /* ---------- Assistant message: borderless document flow ---------- */
  const { answer, suggestions } = streaming
    ? { answer: renderedContent, suggestions: [] }
    : splitWebReply(message.content)
  const showAgentLabel = Boolean(message.agentName && !DEFAULT_AGENT_NAMES.has(message.agentName))
  // A finished turn that produced nothing (e.g. an old failed run) would otherwise render as a blank gap
  const isEmptyReply =
    !streaming &&
    !message.content.trim() &&
    !hasThinking &&
    !(message.toolCalls?.length) &&
    !(message.attachments?.length)

  return (
    <div className="group flex flex-col gap-2 gda-fade-in">
      {showAgentLabel && (
        <div className="flex items-center gap-2 text-[11.5px] text-fg-4">
          <span className="inline-flex items-center h-5 px-1.5 rounded-md bg-accent/10 text-accent font-mono">
            @{message.agentName}
          </span>
          <span>{formattedTime}</span>
        </div>
      )}

      {hasThinking && (
        <div>
          <button
            type="button"
            onClick={() => setThinkingOpen((v) => !v)}
            className="inline-flex items-center gap-1.5 h-7 -ml-1 pl-1 pr-2 rounded-md text-[13px] text-fg-3 hover:text-fg-2 hover:bg-fg/[0.04] transition-colors"
          >
            {isActivelyThinkingOnly && streaming ? (
              <SparkSpinner size={13} />
            ) : (
              <ChevronRight className={cx('w-3.5 h-3.5 transition-transform', thinkingOpen && 'rotate-90')} />
            )}
            <span className={cx(isActivelyThinkingOnly && streaming && 'gda-shimmer-text')}>
              {isActivelyThinkingOnly && streaming ? '正在思考…' : '思考过程'}
            </span>
            <span className="text-[11px] text-fg-4 tabular-nums">
              {(message.thinkingText ?? '').length.toLocaleString()} 字
            </span>
          </button>

          {thinkingOpen && (
            <div className="mt-1 ml-[7px] pl-4 border-l-2 border-line text-[13px] leading-[1.7] text-fg-3 whitespace-pre-wrap max-h-80 overflow-y-auto pr-2 gda-fade-in">
              {message.thinkingText}
            </div>
          )}
        </div>
      )}

      {message.toolCalls && message.toolCalls.length > 0 && <ToolCallList toolCalls={message.toolCalls} />}

      {message.attachments && message.attachments.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {message.attachments.map((att) => {
            const isImg = att.mimeType.startsWith('image/')
            const thumbSrc = isImg ? resolveAttachmentImageSrc(att, attachmentPreviewByPath) : null
            if (isImg && thumbSrc) {
              return (
                <button
                  key={att.filePath}
                  type="button"
                  onClick={() => void openFileExternal(att.filePath)}
                  className="rounded-xl overflow-hidden border border-line hover:border-line-strong transition-colors bg-sunken"
                  title={att.filePath}
                >
                  <img src={thumbSrc} alt={att.displayName} className="max-h-72 object-contain" />
                </button>
              )
            }
            return (
              <button
                key={att.filePath}
                type="button"
                onClick={() => void openFileExternal(att.filePath)}
                className="inline-flex items-center gap-2 h-9 pl-2 pr-3 rounded-lg border border-line bg-raised hover:border-line-strong text-[12.5px] text-fg transition-colors"
                title={att.filePath}
              >
                <FileText className="w-4 h-4 text-fg-3" />
                <span className="truncate max-w-[220px]">{att.displayName}</span>
              </button>
            )
          })}
        </div>
      )}

      {answer && <MarkdownRenderer content={answer} onOpenFile={openFileExternal} />}
      {suggestions.map((label, index) => (
        <p key={index} className="text-[12.5px] text-fg-3 leading-relaxed">{label}</p>
      ))}

      {isEmptyReply && (
        <div className="flex items-center gap-2 text-[12.5px] text-fg-4 italic">
          <span>本轮没有返回内容</span>
          <span className="not-italic text-[11px]">{formattedTime}</span>
          {isLastAssistant && (
            <button
              type="button"
              onClick={() => void retryLastMessage()}
              className="not-italic inline-flex items-center gap-1 h-6 px-2 rounded-md text-[12px] text-fg-3 hover:text-fg hover:bg-fg/[0.05] transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              重试
            </button>
          )}
        </div>
      )}

      {message.content && !streaming && (
        <div className="flex items-center gap-0.5 -ml-1.5 opacity-0 group-hover:opacity-100 transition-opacity">
          <CopyAction text={answer} />
          {isLastAssistant && (
            <ActionButton title="重新发送上一条指令" onClick={() => void retryLastMessage()}>
              <RotateCcw className="w-3.5 h-3.5" />
            </ActionButton>
          )}
          {!showAgentLabel && <span className="text-[11px] text-fg-4 ml-1">{formattedTime}</span>}
        </div>
      )}
    </div>
  )
})
