import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import mermaid from 'mermaid'
import { Check, ChevronLeft, ChevronRight, Code2, Copy, Eye, Layers } from 'lucide-react'
import { getAgentApi } from '@renderer/lib/ipcClient'
import {
  parseFileUriTarget,
  renderMarkdownWithKatex,
  splitMarkdownBlocks,
  splitRichSegments
} from '@renderer/lib/markdown'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { getSkinMeta, type ResolvedTheme, type SkinId } from '@renderer/lib/skins'

let mermaidThemeApplied: string | null = null
/** Mermaid colours follow the current style (each style lists literal values in lib/skins.ts). */
function ensureMermaidInitialized(theme: ResolvedTheme, skin: SkinId): void {
  const key = `${theme}:${skin}`
  if (mermaidThemeApplied === key) return
  mermaid.initialize({
    startOnLoad: false,
    theme: 'base',
    // Diagrams come from model output: no click callbacks or raw HTML labels
    securityLevel: 'strict',
    fontFamily: '"Segoe UI Variable Text", Inter, "PingFang SC", "Microsoft YaHei", sans-serif',
    themeVariables: getSkinMeta(theme, skin).mermaid
  })
  mermaidThemeApplied = key
}

async function writeTextToClipboardSafe(text: string): Promise<void> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fallback below when document focus or clipboard permission rejects
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  ta.style.pointerEvents = 'none'
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  try {
    document.execCommand('copy')
  } finally {
    document.body.removeChild(ta)
  }
}

const copyResetTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>()

/** One top-level Markdown block, rendered again only when its own source changes. */
const MarkdownBlockHtml = React.memo(function MarkdownBlockHtml({ source }: { source: string }) {
  return <div className="gda-md-block" dangerouslySetInnerHTML={{ __html: renderMarkdownWithKatex(source) }} />
})

const MarkdownSegment = React.memo(function MarkdownSegment({ content }: { content: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content])
  return (
    <div>
      {blocks.map((block, i) => (
        <MarkdownBlockHtml key={i} source={block} />
      ))}
    </div>
  )
})

const MermaidDiagramBlock: React.FC<{ code: string }> = ({ code }) => {
  const reactId = useId().replace(/[^a-zA-Z0-9]/g, '')
  const resolvedTheme = useAgentStore((s) => s.resolvedTheme)
  const resolvedSkin = useAgentStore((s) => s.resolvedSkin)
  const [svgHtml, setSvgHtml] = useState<string | null>(null)
  const [renderErr, setRenderErr] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'diagram' | 'source'>('diagram')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let cancelled = false

    const timer = setTimeout(async () => {
      try {
        ensureMermaidInitialized(resolvedTheme, resolvedSkin)
        const elementId = `gda-mmd-${reactId}-${Date.now()}`
        const { svg } = await mermaid.render(elementId, code)
        if (!cancelled) {
          setSvgHtml(svg)
          setRenderErr(null)
        }
      } catch (err) {
        if (!cancelled) {
          setRenderErr(err instanceof Error ? err.message : String(err))
        }
      }
    }, 120)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [code, reactId, resolvedTheme, resolvedSkin])

  const handleCopyMermaid = async () => {
    await writeTextToClipboardSafe(code)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  const tabCls = (active: boolean) =>
    `inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11.5px] transition-colors ${
      active ? 'bg-fg/[0.09] text-fg' : 'text-fg-3 hover:text-fg'
    }`

  return (
    <div className="my-3.5 rounded-[0.65rem] border border-line bg-sunken overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2 py-1 border-b border-line text-xs">
        <span className="flex items-center gap-2 min-w-0 pl-1.5">
          <span className="gda-code-lang">mermaid</span>
          {renderErr && <span className="text-[11px] text-warn shrink-0">解析失败，已回退源码</span>}
        </span>

        <div className="flex items-center gap-0.5 shrink-0">
          <button type="button" onClick={() => setViewMode('diagram')} className={tabCls(viewMode === 'diagram')}>
            <Eye className="w-3 h-3" />
            <span>图表</span>
          </button>
          <button type="button" onClick={() => setViewMode('source')} className={tabCls(viewMode === 'source')}>
            <Code2 className="w-3 h-3" />
            <span>源码</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopyMermaid()}
            className={`gda-code-copy-btn ${copied ? 'is-copied' : ''}`}
          >
            {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {viewMode === 'diagram' && svgHtml && !renderErr ? (
        <div
          className="p-4 overflow-x-auto flex justify-center [&_svg]:max-w-full [&_svg]:h-auto"
          dangerouslySetInnerHTML={{ __html: svgHtml }}
        />
      ) : (
        <pre className="m-0 p-3.5 text-[12px] font-mono text-fg overflow-x-auto whitespace-pre">
          {code}
        </pre>
      )}
    </div>
  )
}

const CarouselBlock: React.FC<{
  slides: string[]
  onOpenFile?: (filePath: string, line?: number) => void
}> = ({ slides, onOpenFile }) => {
  const [index, setIndex] = useState(0)
  const safeIdx = Math.min(index, Math.max(0, slides.length - 1))

  const navBtn =
    'inline-flex items-center justify-center w-6 h-6 rounded-md text-fg-3 hover:text-fg hover:bg-fg/[0.07] disabled:opacity-30 transition-colors'

  return (
    <div className="my-3.5 rounded-xl border border-line bg-raised overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-line text-xs">
        <div className="flex items-center gap-2 text-fg-2">
          <Layers className="w-3.5 h-3.5 text-fg-3" />
          <span>
            第 {safeIdx + 1} / {slides.length} 页
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={safeIdx === 0}
            onClick={() => setIndex((i) => Math.max(0, i - 1))}
            className={navBtn}
            title="上一页"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
          <div className="flex items-center gap-1 px-1">
            {slides.map((_, i) => (
              <button
                key={i}
                type="button"
                onClick={() => setIndex(i)}
                className={`h-1.5 rounded-full transition-all ${
                  i === safeIdx ? 'w-4 bg-accent' : 'w-1.5 bg-fg/20 hover:bg-fg/40'
                }`}
                title={`第 ${i + 1} 页`}
              />
            ))}
          </div>
          <button
            type="button"
            disabled={safeIdx >= slides.length - 1}
            onClick={() => setIndex((i) => Math.min(slides.length - 1, i + 1))}
            className={navBtn}
            title="下一页"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      <div className="p-4">
        <MarkdownRenderer content={slides[safeIdx] ?? ''} onOpenFile={onOpenFile} />
      </div>
    </div>
  )
}

export interface MarkdownRendererProps {
  content: string
  className?: string
  onOpenFile?: (filePath: string, line?: number) => void
}

export const MarkdownRenderer = React.memo(function MarkdownRenderer({
  content,
  className = '',
  onOpenFile
}: MarkdownRendererProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const segments = useMemo(() => splitRichSegments(content), [content])

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null
    if (!target) return

    // 1. Code block copy button
    const copyBtn = target.closest<HTMLButtonElement>('button[data-copy-code]')
    if (copyBtn) {
      e.preventDefault()
      const encoded = copyBtn.getAttribute('data-copy-code') ?? ''
      const rawCode = decodeURIComponent(encoded)
      void writeTextToClipboardSafe(rawCode).then(() => {
        const prevTimer = copyResetTimers.get(copyBtn)
        if (prevTimer) clearTimeout(prevTimer)

        copyBtn.textContent = '已复制'
        copyBtn.classList.add('is-copied')

        const timer = setTimeout(() => {
          copyBtn.textContent = '复制'
          copyBtn.classList.remove('is-copied')
          copyResetTimers.delete(copyBtn)
        }, 1600)
        copyResetTimers.set(copyBtn, timer)
      })
      return
    }

    // 2. Link interception (file:// and external http/https)
    const anchor = target.closest<HTMLAnchorElement>('a')
    if (anchor) {
      const href =
        anchor.getAttribute('data-file-href') ||
        anchor.getAttribute('data-ext-href') ||
        anchor.getAttribute('href') ||
        ''

      if (href.toLowerCase().startsWith('file://')) {
        e.preventDefault()
        const parsed = parseFileUriTarget(href)
        if (parsed) {
          if (onOpenFile) {
            onOpenFile(parsed.filePath, parsed.line)
          } else {
            void getAgentApi().openExternalPath(parsed.filePath, parsed.line)
          }
        }
        return
      }

      if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
        e.preventDefault()
        if (onOpenFile) {
          onOpenFile(href)
        } else {
          void getAgentApi().openExternalPath(href)
        }
        return
      }

      // In-page anchors are fine; anything else must never navigate the app window
      if (!href.startsWith('#')) e.preventDefault()
    }
  }

  return (
    <div
      ref={containerRef}
      onClick={handleContainerClick}
      className={`gda-prose ${className}`}
    >
      {segments.map((seg, i) => {
        if (seg.kind === 'mermaid') {
          return <MermaidDiagramBlock key={i} code={seg.code} />
        }
        if (seg.kind === 'carousel') {
          return <CarouselBlock key={i} slides={seg.slides} onOpenFile={onOpenFile} />
        }
        return <MarkdownSegment key={i} content={seg.content} />
      })}
    </div>
  )
})
