import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { MESSAGE_PAGE_SIZE, type ChatMessageRecord, type MessageCursor, type MessagePage } from '@shared/index'
import { getAgentApi } from '@renderer/lib/ipcClient'
import { useAgentStore } from '@renderer/store/useAgentStore'

interface View {
  conversationId: string
  page: MessagePage
  anchor: string
  top?: number
  flash: boolean
}

/** The live tail remains in the store (retry, streaming and approvals). Paging
 * backwards never replaces it, nor does a late IPC response replace a new chat. */
export function useTranscriptWindow(
  scroll: RefObject<HTMLDivElement | null>,
  conversationId: string | null,
  messages: ChatMessageRecord[],
  loading: boolean,
  latestUserId: string | undefined,
  setStick: (stick: boolean) => void
) {
  const earlier = useAgentStore(s => s.hasEarlierMessages)
  const jump = useAgentStore(s => s.jumpToMessageId)
  const clearJump = useAgentStore(s => s.clearJumpToMessage)
  const toast = useAgentStore(s => s.pushToast)
  const [view, setView] = useState<View | null>(null)
  const [busy, setBusy] = useState(false)
  const sequence = useRef(0)
  const archive = view && view.conversationId === conversationId ? view : null
  const shown = archive?.page.messages ?? messages.slice(-MESSAGE_PAGE_SIZE)
  const reset = useCallback(() => {
    sequence.current++
    setView(null)
    setBusy(false)
  }, [])

  useLayoutEffect(() => {
    reset()
    return () => { sequence.current++ }
  }, [conversationId, loading, latestUserId, reset])

  const open = useCallback(async (cursor: MessageCursor) => {
    if (!conversationId || loading) return
    const token = ++sequence.current
    setBusy(true)
    const flash = cursor.direction === 'around'
    try {
      const page = await getAgentApi().getMessagePage(conversationId, cursor)
      if (token !== sequence.current) return
      if (!page || !page.messages.some(m => m.id === cursor.id) ||
          page.messages.some(m => m.conversationId !== conversationId)) throw new Error('missing anchor')
      const top = flash ? undefined : scroll.current?.querySelector<HTMLElement>(
        '[data-message-id="' + CSS.escape(cursor.id) + '"]'
      )?.getBoundingClientRect().top
      setStick(false)
      setView({ conversationId, page, anchor: cursor.id, top, flash })
    } catch {
      if (token === sequence.current) toast('error', '未能定位这条消息，当前记录已保留。')
    } finally {
      if (token === sequence.current) {
        setBusy(false)
        if (flash) clearJump()
      }
    }
  }, [conversationId, loading, setStick, toast, clearJump, scroll])

  useEffect(() => {
    if (jump && !loading && conversationId) void open({ id: jump, direction: 'around' })
  }, [jump, loading, conversationId, open])

  useLayoutEffect(() => {
    const container = scroll.current
    if (!container || !archive) return
    const row = container.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(archive.anchor) + '"]')
    if (!row) return
    if (archive.flash) {
      row.scrollIntoView({ block: 'center' })
      row.classList.remove('gda-flash')
      void row.offsetWidth
      row.classList.add('gda-flash')
    } else if (archive.top !== undefined) {
      // Use actual row geometry, not an estimate: code, images and tools vary in height.
      container.scrollTop += row.getBoundingClientRect().top - archive.top
    }
  }, [archive, scroll])

  const browse = (direction: 'older' | 'newer') => {
    const anchor = direction === 'older' ? shown[0] : shown.at(-1)
    if (!busy && anchor) void open({ id: anchor.id, direction })
  }
  return {
    shown, busy, browse, reset,
    archived: !!archive,
    hasEarlier: archive ? archive.page.hasEarlier : earlier || messages.length > MESSAGE_PAGE_SIZE,
    hasLater: !!archive && (archive.page.hasLater || shown.at(-1)?.id !== messages.at(-1)?.id)
  }
}
