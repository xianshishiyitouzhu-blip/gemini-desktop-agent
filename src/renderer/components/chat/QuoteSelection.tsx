import React, { useEffect, useState } from 'react'
import { Quote } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'

/** The selected text when the selection lies inside the container */
function selectionInside(container: HTMLElement | null): { text: string; rect: DOMRect } | null {
  const sel = window.getSelection()
  if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!container.contains(range.commonAncestorContainer)) return null
  const text = sel.toString().trim()
  if (!text) return null
  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  return { text, rect }
}

/**
 * A small "引用" button over text selected in the transcript (and Ctrl+L): adds the passage to the
 * message being written as a quote.
 */
export const QuoteSelectionButton: React.FC<{ containerRef: React.RefObject<HTMLElement | null> }> = ({
  containerRef
}) => {
  const quoteIntoComposer = useAgentStore((s) => s.quoteIntoComposer)
  const [anchor, setAnchor] = useState<{ text: string; top: number; left: number } | null>(null)

  useEffect(() => {
    const update = () => {
      const found = selectionInside(containerRef.current)
      if (!found) {
        setAnchor(null)
        return
      }
      setAnchor({
        text: found.text,
        top: Math.max(8, found.rect.top - 38),
        left: Math.min(window.innerWidth - 90, Math.max(8, found.rect.left + found.rect.width / 2 - 36))
      })
    }
    const onMouseUp = () => setTimeout(update, 0)
    const onSelectionChange = () => {
      // Only hide while the selection changes; it shows again when the mouse is let go
      if (!selectionInside(containerRef.current)) setAnchor(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'l') {
        const found = selectionInside(containerRef.current)
        if (!found) return
        e.preventDefault()
        quoteIntoComposer(found.text)
        window.getSelection()?.removeAllRanges()
        setAnchor(null)
      }
    }
    const scroller = containerRef.current
    const onScroll = () => setAnchor(null)
    document.addEventListener('mouseup', onMouseUp)
    document.addEventListener('selectionchange', onSelectionChange)
    window.addEventListener('keydown', onKeyDown)
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      document.removeEventListener('mouseup', onMouseUp)
      document.removeEventListener('selectionchange', onSelectionChange)
      window.removeEventListener('keydown', onKeyDown)
      scroller?.removeEventListener('scroll', onScroll)
    }
  }, [containerRef, quoteIntoComposer])

  if (!anchor) return null
  return (
    <button
      type="button"
      // Keep the selection while clicking
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        quoteIntoComposer(anchor.text)
        window.getSelection()?.removeAllRanges()
        setAnchor(null)
      }}
      style={{ top: anchor.top, left: anchor.left }}
      className="fixed z-40 inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-line bg-pop gda-shadow text-[12px] text-fg hover:bg-fg/[0.06] gda-pop-in"
      title="把选中的文字作为引用放进输入框（Ctrl+L）"
    >
      <Quote className="w-3.5 h-3.5 text-fg-3" />
      引用
    </button>
  )
}
