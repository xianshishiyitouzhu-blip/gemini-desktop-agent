import React, { useEffect, useMemo, useState } from 'react'
import { FileText, Folder, MessageSquare } from 'lucide-react'
import type { MentionCandidate, MessageMention } from '@shared/index'
import { getAgentApi } from '@renderer/lib/ipcClient'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { cx, formatRelativeTime } from '@renderer/lib/format'
import { Kbd, useOverlayGuard } from '@renderer/components/common/ui'

interface MentionItem {
  key: string
  mention: MessageMention
  title: string
  hint: string
  icon: React.ReactNode
}

/** The @ being typed: where it starts and what follows it (no spaces) */
function mentionTokenAt(draft: string, caret: number): { start: number; query: string } | null {
  const before = draft.slice(0, caret)
  const m = /(^|\s)@([^\s@]{0,80})$/.exec(before)
  if (!m) return null
  return { start: before.length - m[2]!.length - 1, query: m[2]! }
}

/**
 * The composer's @ menu: files and folders of the conversation's folder, and earlier
 * conversations. Picking one writes @name into the text; the agent gets its content with the message.
 */
export function useMentionMenu(opts: {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  draft: string
  setDraft: (draft: string) => void
}): {
  popup: React.ReactNode
  /** True when the key was the menu's (the composer does nothing more with it) */
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean
  syncCaret: (el: HTMLTextAreaElement) => void
} {
  const { textareaRef, draft, setDraft } = opts
  const folder = useAgentStore((s) => s.activeConversation?.workspacePath || s.workspacePath)
  const conversations = useAgentStore((s) => s.conversations)
  const activeConversationId = useAgentStore((s) => s.activeConversationId)
  const addMention = useAgentStore((s) => s.addComposerMention)

  const [caret, setCaret] = useState(0)
  const [dismissedAt, setDismissedAt] = useState<number | null>(null)
  const [selected, setSelected] = useState(0)
  const [files, setFiles] = useState<MentionCandidate[]>([])

  const token = useMemo(() => mentionTokenAt(draft, caret), [draft, caret])
  const open = token !== null && dismissedAt !== token.start
  const query = token?.query ?? ''

  useEffect(() => {
    if (!open) {
      setFiles([])
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      // No folder chosen yet: the main process uses the default one new conversations get
      void getAgentApi()
        .listMentionCandidates(folder || '', query)
        .then((found) => {
          if (!cancelled) setFiles(found)
        })
        .catch(() => {})
    }, 90)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, folder, query])

  useEffect(() => setSelected(0), [query])

  const items = useMemo<MentionItem[]>(() => {
    if (!open) return []
    const q = query.toLowerCase()
    const fileItems: MentionItem[] = files.slice(0, 12).map((f) => ({
      key: `${f.kind}:${f.path}`,
      mention: { kind: f.kind, path: f.path, label: f.kind === 'folder' ? `${f.path}/` : f.path },
      title: f.kind === 'folder' ? `${f.path}/` : f.path,
      hint: f.kind === 'folder' ? '文件夹' : '文件',
      icon: f.kind === 'folder' ? <Folder className="w-4 h-4" /> : <FileText className="w-4 h-4" />
    }))
    const convItems: MentionItem[] = conversations
      .filter((c) => c.id !== activeConversationId && (c.title || '新会话').toLowerCase().includes(q))
      .slice(0, q ? 6 : 4)
      .map((c) => {
        const title = (c.title || '新会话').replace(/\s+/g, ' ').trim()
        return {
          key: `c:${c.id}`,
          mention: { kind: 'conversation', conversationId: c.id, label: title },
          title,
          hint: `对话 · ${formatRelativeTime(c.updatedAt)}`,
          icon: <MessageSquare className="w-4 h-4" />
        }
      })
    return [...fileItems, ...convItems]
  }, [open, query, files, conversations, activeConversationId])

  useOverlayGuard(open && items.length > 0)

  const pick = (item: MentionItem) => {
    if (!token) return
    const inserted = `@${item.mention.label} `
    const next = draft.slice(0, token.start) + inserted + draft.slice(caret)
    const pos = token.start + inserted.length
    // The mention first: the draft update drops mentions whose @name is not in the text
    addMention(item.mention)
    setDraft(next)
    setCaret(pos)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(pos, pos)
    })
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open || items.length === 0) return false
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelected((i) => (i + 1) % items.length)
      return true
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelected((i) => (i - 1 + items.length) % items.length)
      return true
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault()
      const item = items[Math.min(selected, items.length - 1)]
      if (item) pick(item)
      return true
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      setDismissedAt(token!.start)
      return true
    }
    return false
  }

  const syncCaret = (el: HTMLTextAreaElement) => {
    setCaret(el.selectionStart ?? el.value.length)
    if (dismissedAt !== null && mentionTokenAt(el.value, el.selectionStart ?? 0)?.start !== dismissedAt) {
      setDismissedAt(null)
    }
  }

  const popup =
    open && items.length > 0 ? (
      <div className="absolute left-0 right-0 bottom-full mb-2 rounded-xl border border-line bg-pop gda-shadow overflow-hidden z-40 gda-pop-in">
        <div className="px-3 h-8 flex items-center justify-between text-[11.5px] text-fg-3 border-b border-line">
          <span className="font-medium">提到文件、文件夹或之前的对话</span>
          <span className="flex items-center gap-1.5">
            <Kbd>↑↓</Kbd> 选择 <Kbd>Enter</Kbd> 插入 <Kbd>Esc</Kbd> 关闭
          </span>
        </div>
        <div className="p-1 max-h-[320px] overflow-y-auto">
          {items.map((item, idx) => {
            const active = idx === Math.min(selected, items.length - 1)
            return (
              <button
                key={item.key}
                type="button"
                onMouseEnter={() => setSelected(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(item)}
                className={cx(
                  'w-full flex items-center gap-3 px-2.5 py-1.5 rounded-lg text-left transition-colors',
                  active ? 'bg-fg/[0.07]' : ''
                )}
              >
                <span className={cx('shrink-0', active ? 'text-accent' : 'text-fg-3')}>{item.icon}</span>
                <span className="text-[12.5px] text-fg truncate flex-1 min-w-0 font-mono">{item.title}</span>
                <span className="text-[11.5px] text-fg-4 shrink-0">{item.hint}</span>
              </button>
            )
          })}
        </div>
      </div>
    ) : null

  return { popup, onKeyDown, syncCaret }
}
