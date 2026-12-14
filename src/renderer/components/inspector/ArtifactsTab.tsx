import React, { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, ExternalLink, FileText, MessageSquarePlus, Send, Sparkles, Trash2 } from 'lucide-react'
import { formatArtifactComments, type ArtifactRecord } from '@shared/index'
import { MarkdownRenderer } from '@renderer/components/common/MarkdownRenderer'
import { useAgentStore, type DraftArtifactComment } from '@renderer/store/useAgentStore'
import { cx, formatRelativeTime } from '@renderer/lib/format'
import { Button, EmptyState, IconButton } from '@renderer/components/common/ui'

const HIGHLIGHT = 'gda-artifact-comment'
const NO_COMMENTS: DraftArtifactComment[] = []
const HIGHLIGHT_ACTIVE = 'gda-artifact-comment-active'

/** Finds a passage in the rendered document, ignoring whitespace (selections add line breaks). */
function findTextRange(root: HTMLElement, quote: string): Range | null {
  const target = quote.replace(/\s+/g, '')
  if (!target) return null
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const chars: Array<{ node: Text; offset: number }> = []
  let text = ''
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const data = node.data
    for (let i = 0; i < data.length; i++) {
      const ch = data[i]!
      if (/\s/.test(ch)) continue
      text += ch
      chars.push({ node, offset: i })
    }
  }
  const at = text.indexOf(target)
  if (at < 0) return null
  const start = chars[at]!
  const end = chars[at + target.length - 1]!
  const range = document.createRange()
  range.setStart(start.node, start.offset)
  range.setEnd(end.node, end.offset + 1)
  return range
}

function supportsHighlights(): boolean {
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'
}

interface Anchor {
  quote?: string
  top: number
  left: number
}

const CommentItem: React.FC<{
  comment: DraftArtifactComment
  index: number
  active: boolean
  onFocus: () => void
  onChange: (text: string) => void
  onRemove: () => void
}> = ({ comment, index, active, onFocus, onChange, onRemove }) => (
  <div
    className={cx(
      'rounded-lg border px-2.5 py-2 space-y-1.5 transition-colors',
      active ? 'border-warn/50 bg-warn/[0.05]' : 'border-line bg-main'
    )}
    onMouseEnter={onFocus}
  >
    <div className="flex items-start gap-2">
      <span className="text-[11px] text-fg-4 tabular-nums mt-[1px]">{index + 1}</span>
      {comment.quote ? (
        <span className="flex-1 min-w-0 text-[11.5px] text-fg-3 border-l-2 border-warn/60 pl-1.5 line-clamp-2 break-words">
          {comment.quote}
        </span>
      ) : (
        <span className="flex-1 min-w-0 text-[11.5px] text-fg-4">整体意见</span>
      )}
      <button
        type="button"
        onClick={onRemove}
        className="w-5 h-5 inline-flex items-center justify-center rounded text-fg-4 hover:text-err hover:bg-err/10 shrink-0"
        title="删除这条批注"
      >
        <Trash2 className="w-3 h-3" />
      </button>
    </div>
    <textarea
      value={comment.text}
      onFocus={onFocus}
      onChange={(e) => onChange(e.target.value)}
      rows={Math.min(4, Math.max(1, comment.text.split('\n').length))}
      className="w-full resize-none bg-transparent text-[12.5px] text-fg focus:outline-none"
    />
  </div>
)

/** One artifact: the document, comments on its passages, and the plan approval. */
const ArtifactView: React.FC<{ artifact: ArtifactRecord }> = ({ artifact }) => {
  const approveArtifact = useAgentStore((s) => s.approveArtifact)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const comments = useAgentStore((s) => s.artifactComments[artifact.id] ?? NO_COMMENTS)
  const addComment = useAgentStore((s) => s.addArtifactComment)
  const updateComment = useAgentStore((s) => s.updateArtifactComment)
  const removeComment = useAgentStore((s) => s.removeArtifactComment)
  const sendComments = useAgentStore((s) => s.sendArtifactComments)

  const [feedbackDraft, setFeedbackDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [selection, setSelection] = useState<Anchor | null>(null)
  const [editor, setEditor] = useState<Anchor | null>(null)
  const [editorText, setEditorText] = useState('')
  const [activeComment, setActiveComment] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const docRef = useRef<HTMLDivElement>(null)

  const needsApproval = Boolean(artifact.requestFeedback && !artifact.approved)
  const usableComments = comments.filter((c) => c.text.trim())

  // Mark the commented passages in the document
  useEffect(() => {
    const root = docRef.current
    if (!root || !supportsHighlights()) return
    const all: Range[] = []
    const active: Range[] = []
    for (const c of comments) {
      if (!c.quote) continue
      const range = findTextRange(root, c.quote)
      if (!range) continue
      all.push(range)
      if (c.id === activeComment) active.push(range)
    }
    CSS.highlights.set(HIGHLIGHT, new Highlight(...all))
    CSS.highlights.set(HIGHLIGHT_ACTIVE, new Highlight(...active))
    return () => {
      CSS.highlights.delete(HIGHLIGHT)
      CSS.highlights.delete(HIGHLIGHT_ACTIVE)
    }
  }, [comments, activeComment, artifact.content])

  const anchorFor = (rect: DOMRect): { top: number; left: number } | null => {
    const host = scrollRef.current
    if (!host) return null
    const box = host.getBoundingClientRect()
    const left = Math.min(Math.max(rect.left - box.left + rect.width / 2, 150), box.width - 150)
    return { top: rect.bottom - box.top + host.scrollTop + 6, left }
  }

  const onDocMouseUp = () => {
    const sel = window.getSelection()
    const root = docRef.current
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !root) {
      setSelection(null)
      return
    }
    const range = sel.getRangeAt(0)
    if (!root.contains(range.commonAncestorContainer)) return
    const quote = sel.toString().trim()
    if (!quote) {
      setSelection(null)
      return
    }
    const at = anchorFor(range.getBoundingClientRect())
    if (at) setSelection({ quote, ...at })
  }

  const openEditor = (anchor: Anchor) => {
    setEditor(anchor)
    setEditorText('')
    setSelection(null)
  }

  const saveEditor = () => {
    if (!editor || !editorText.trim()) return
    addComment(artifact.id, { quote: editor.quote, text: editorText })
    setEditor(null)
    setEditorText('')
    window.getSelection()?.removeAllRanges()
  }

  const openGeneralComment = () => {
    const host = scrollRef.current
    openEditor({ top: (host?.scrollTop ?? 0) + 12, left: (host?.clientWidth ?? 320) / 2 })
  }

  const handleApprove = async () => {
    if (busy) return
    setBusy(true)
    try {
      const parts = [feedbackDraft.trim()]
      if (usableComments.length > 0) parts.push(`Comments on the plan:\n${formatArtifactComments(usableComments)}`)
      const feedback = parts.filter(Boolean).join('\n\n')
      await approveArtifact(artifact.id, feedback || undefined)
      setFeedbackDraft('')
      for (const c of comments) removeComment(artifact.id, c.id)
    } finally {
      setBusy(false)
    }
  }

  const handleSendComments = async (intent: 'revise' | 'act') => {
    if (busy) return
    setBusy(true)
    try {
      await sendComments(artifact.id, intent)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {/* Title row */}
      <div className="shrink-0 px-4 pt-3 pb-2.5 flex items-start gap-2 border-b border-line">
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-medium text-fg truncate">{artifact.title || 'Artifact'}</div>
          <div className="text-[12px] text-fg-3 truncate mt-0.5" title={artifact.summary || artifact.filePath}>
            {artifact.summary || artifact.filePath}
            <span className="text-fg-4"> · {formatRelativeTime(artifact.updatedAt)}</span>
          </div>
        </div>
        <IconButton size="sm" onClick={openGeneralComment} title="写一条整体意见">
          <MessageSquarePlus className="w-3.5 h-3.5" />
        </IconButton>
        <IconButton
          size="sm"
          onClick={() => void openFileExternal(artifact.filePath)}
          title={`打开源文件\n${artifact.filePath}`}
        >
          <ExternalLink className="w-3.5 h-3.5" />
        </IconButton>
      </div>

      {/* Approval callout */}
      {needsApproval && (
        <div className="shrink-0 m-3 mb-0 p-3 rounded-xl border border-accent/35 bg-accent/[0.06] space-y-2.5">
          <div className="flex items-center gap-1.5 text-[13px] font-medium text-fg">
            <Sparkles className="w-3.5 h-3.5 text-accent" />
            <span>该可执行计划正在等待确认</span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={feedbackDraft}
              onChange={(e) => setFeedbackDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void handleApprove()
                }
              }}
              placeholder="可选：附加调整意见…"
              className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-main border border-line focus:border-fg-4 focus:outline-none text-[12.5px] text-fg placeholder:text-fg-4"
            />
            <Button variant="primary" size="md" disabled={busy} onClick={() => void handleApprove()}>
              {busy ? '提交中…' : '批准并执行'}
            </Button>
          </div>
          <div className="text-[11.5px] text-fg-3">
            {usableComments.length > 0
              ? `批准时会连同下面 ${usableComments.length} 条批注一起交给 Agent；想让它先改计划，点下面的「按批注改计划」。`
              : '选中计划里的文字就能批注，让 Agent 先改计划再动手。'}
          </div>
        </div>
      )}

      {artifact.requestFeedback && artifact.approved && (
        <div className="shrink-0 mx-3 mt-3 px-3 h-8 rounded-lg bg-ok/[0.08] border border-ok/20 flex items-center gap-1.5 text-[12.5px] text-ok">
          <CheckCircle2 className="w-3.5 h-3.5" />
          <span>已批准该计划并移交执行</span>
        </div>
      )}

      {/* Body */}
      <div ref={scrollRef} className="relative flex-1 overflow-y-auto px-4 py-4">
        <div ref={docRef} onMouseUp={onDocMouseUp}>
          <MarkdownRenderer content={artifact.content} onOpenFile={openFileExternal} />
        </div>

        {selection && !editor && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => openEditor(selection)}
            className="absolute z-10 -translate-x-1/2 inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-fg text-main text-[12px] font-medium shadow-lg hover:opacity-90"
            style={{ top: selection.top, left: selection.left }}
          >
            <MessageSquarePlus className="w-3.5 h-3.5" />
            批注
          </button>
        )}

        {editor && (
          <div
            className="absolute z-10 -translate-x-1/2 w-[290px] rounded-xl border border-line bg-raised gda-shadow p-2.5 space-y-2"
            style={{ top: editor.top, left: editor.left }}
          >
            {editor.quote ? (
              <div className="text-[11.5px] text-fg-3 border-l-2 border-warn/60 pl-1.5 line-clamp-2 break-words">
                {editor.quote}
              </div>
            ) : (
              <div className="text-[11.5px] text-fg-4">对整份文档的意见</div>
            )}
            <textarea
              autoFocus
              value={editorText}
              onChange={(e) => setEditorText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault()
                  saveEditor()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setEditor(null)
                }
              }}
              rows={3}
              placeholder="这里要怎么改？（Ctrl+Enter 保存）"
              className="w-full resize-none px-2 py-1.5 rounded-lg bg-main border border-line focus:border-fg-4 focus:outline-none text-[12.5px] text-fg placeholder:text-fg-4"
            />
            <div className="flex justify-end gap-1.5">
              <Button size="xs" variant="ghost" onClick={() => setEditor(null)}>
                取消
              </Button>
              <Button size="xs" variant="primary" disabled={!editorText.trim()} onClick={saveEditor}>
                添加批注
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Comments */}
      {comments.length > 0 && (
        <div className="shrink-0 max-h-[42%] flex flex-col border-t border-line bg-fg/[0.015]">
          <div className="shrink-0 flex items-center gap-2 px-3 pt-2.5 pb-1.5">
            <span className="text-[12px] font-medium text-fg-2">批注（{comments.length}）</span>
            <span className="flex-1" />
            {needsApproval ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={busy || usableComments.length === 0}
                onClick={() => void handleSendComments('revise')}
                icon={<Send className="w-3.5 h-3.5" />}
              >
                按批注改计划
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                disabled={busy || usableComments.length === 0}
                onClick={() => void handleSendComments('act')}
                icon={<Send className="w-3.5 h-3.5" />}
              >
                发给 Agent
              </Button>
            )}
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-3 space-y-1.5">
            {comments.map((c, i) => (
              <CommentItem
                key={c.id}
                comment={c}
                index={i}
                active={activeComment === c.id}
                onFocus={() => setActiveComment(c.id)}
                onChange={(text) => updateComment(artifact.id, c.id, text)}
                onRemove={() => removeComment(artifact.id, c.id)}
              />
            ))}
          </div>
        </div>
      )}
    </>
  )
}

export const ArtifactsTab: React.FC = () => {
  const artifacts = useAgentStore((s) => s.artifacts)
  const selectedArtifactId = useAgentStore((s) => s.selectedArtifactId)
  const setSelectedArtifactId = useAgentStore((s) => s.setSelectedArtifactId)
  const artifactComments = useAgentStore((s) => s.artifactComments)

  const currentArtifact = useMemo(() => {
    if (artifacts.length === 0) return null
    return artifacts.find((a) => a.id === selectedArtifactId) ?? artifacts[artifacts.length - 1] ?? null
  }, [artifacts, selectedArtifactId])

  if (!currentArtifact) {
    return (
      <EmptyState icon={<FileText className="w-5 h-5" />} title="暂无工件">
        使用 <code className="font-mono text-fg-2">/plan</code> 生成实施计划或架构报告时，会在这里渲染
        Markdown、Mermaid 图表并提供审批操作。
      </EmptyState>
    )
  }

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* Switcher strip */}
      {artifacts.length > 1 && (
        <div className="shrink-0 px-2.5 pt-2.5 flex items-center gap-1 overflow-x-auto">
          {artifacts.map((art) => {
            const active = art.id === currentArtifact.id
            const pending = art.requestFeedback && !art.approved
            const commentCount = artifactComments[art.id]?.length ?? 0
            return (
              <button
                key={art.id}
                type="button"
                onClick={() => setSelectedArtifactId(art.id)}
                className={cx(
                  'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg text-[12px] whitespace-nowrap transition-colors',
                  active ? 'bg-fg/[0.08] text-fg font-medium' : 'text-fg-3 hover:text-fg hover:bg-fg/[0.05]'
                )}
              >
                {pending && <span className="w-1.5 h-1.5 rounded-full bg-accent animate-pulse" />}
                <span className="truncate max-w-[160px]">{art.title || 'Artifact'}</span>
                {commentCount > 0 && <span className="text-[10.5px] text-warn tabular-nums">{commentCount}</span>}
              </button>
            )
          })}
        </div>
      )}

      <ArtifactView key={currentArtifact.id} artifact={currentArtifact} />
    </div>
  )
}
