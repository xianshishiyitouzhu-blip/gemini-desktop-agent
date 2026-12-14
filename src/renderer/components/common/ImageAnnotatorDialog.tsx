import React, { useEffect, useMemo, useRef, useState } from 'react'
import { MapPin, Send, Square, Trash2, Undo2, X } from 'lucide-react'
import { formatImageMarks, type ImageMark } from '@shared/index'
import { resolveFullImageSrc } from '@renderer/lib/ipcClient'
import { cx } from '@renderer/lib/format'
import { useAgentStore, type ImageAnnotationTarget } from '@renderer/store/useAgentStore'
import { Button, DialogShell, useOverlayGuard } from './ui'

/** Marks are drawn in one strong colour that stands out on most screenshots */
const MARK_COLOR = '#e5484d'
/** A drag shorter than this (share of the image) is a click: a pin, not a box */
const MIN_BOX = 0.012

type Tool = 'pin' | 'box'

interface Drag {
  x0: number
  y0: number
  x1: number
  y1: number
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v))
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('图片读不出来'))
    img.src = src
  })
}

function drawBadge(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, n: number): void {
  ctx.beginPath()
  ctx.arc(cx, cy, r, 0, Math.PI * 2)
  ctx.fillStyle = MARK_COLOR
  ctx.fill()
  ctx.lineWidth = Math.max(2, r / 6)
  ctx.strokeStyle = '#ffffff'
  ctx.stroke()
  ctx.fillStyle = '#ffffff'
  ctx.font = `bold ${Math.round(r * 1.15)}px system-ui, -apple-system, "Segoe UI", sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(String(n), cx, cy + r * 0.06)
}

/** The screenshot with the numbered marks drawn on it, as a PNG data URL. */
async function renderMarkedImage(src: string, marks: ImageMark[]): Promise<string> {
  const img = await loadImage(src)
  const w = img.naturalWidth
  const h = img.naturalHeight
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法绘制图片')
  ctx.drawImage(img, 0, 0)
  const short = Math.min(w, h)
  const r = Math.max(11, Math.round(short / 42))
  const line = Math.max(3, Math.round(short / 220))
  for (const m of marks) {
    let bx = m.x * w
    let by = m.y * h
    if (m.kind === 'box' && m.w && m.h) {
      ctx.lineWidth = line
      ctx.strokeStyle = MARK_COLOR
      ctx.strokeRect(bx, by, m.w * w, m.h * h)
    }
    bx = Math.min(w - r - 1, Math.max(r + 1, bx))
    by = Math.min(h - r - 1, Math.max(r + 1, by))
    drawBadge(ctx, bx, by, r, m.number)
  }
  return canvas.toDataURL('image/png')
}

const MarkBadge: React.FC<{
  n: number
  active?: boolean
  className?: string
  style?: React.CSSProperties
  onPointerDown?: (e: React.PointerEvent) => void
}> = ({ n, active, className, style, onPointerDown }) => (
  <span
    onPointerDown={onPointerDown}
    className={cx(
      'inline-flex items-center justify-center w-[22px] h-[22px] rounded-full text-white text-[11.5px] font-bold border-2 border-white shadow',
      active && 'ring-2 ring-offset-1 ring-[#e5484d]/60',
      className
    )}
    style={{ backgroundColor: MARK_COLOR, ...style }}
  >
    {n}
  </span>
)

const AnnotatorBody: React.FC<{ target: ImageAnnotationTarget; onClose: () => void }> = ({ target, onClose }) => {
  const previews = useAgentStore((s) => s.attachmentPreviewByPath)
  const submit = useAgentStore((s) => s.submitAnnotatedImage)
  const canSend = useAgentStore((s) => Boolean(s.activeConversationId))
  const src = useMemo(() => resolveFullImageSrc(target.filePath, previews), [target.filePath, previews])

  const [tool, setTool] = useState<Tool>('pin')
  const [marks, setMarks] = useState<ImageMark[]>([])
  const [overall, setOverall] = useState('')
  const [drag, setDrag] = useState<Drag | null>(null)
  const [activeMark, setActiveMark] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const noteRefs = useRef(new Map<number, HTMLTextAreaElement>())

  useEffect(() => {
    if (activeMark === null) return
    noteRefs.current.get(activeMark)?.focus()
  }, [activeMark])

  const pointAt = (e: React.PointerEvent): { x: number; y: number } | null => {
    const rect = imgRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0 || rect.height === 0) return null
    return { x: clamp01((e.clientX - rect.left) / rect.width), y: clamp01((e.clientY - rect.top) / rect.height) }
  }

  const addMark = (mark: Omit<ImageMark, 'number' | 'text'>) => {
    const number = marks.reduce((n, m) => Math.max(n, m.number), 0) + 1
    setMarks((prev) => [...prev, { ...mark, number, text: '' }])
    setActiveMark(number)
  }

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    const p = pointAt(e)
    if (!p) return
    try {
      // Keeps the drag going when the pointer leaves the image
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // not an active pointer (synthetic events): the drag still works over the image
    }
    setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y })
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (!drag) return
    const p = pointAt(e)
    if (p) setDrag({ ...drag, x1: p.x, y1: p.y })
  }
  const onPointerUp = () => {
    if (!drag) return
    const w = Math.abs(drag.x1 - drag.x0)
    const h = Math.abs(drag.y1 - drag.y0)
    if (tool === 'box' && w >= MIN_BOX && h >= MIN_BOX) {
      addMark({ kind: 'box', x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w, h })
    } else {
      addMark({ kind: 'pin', x: drag.x0, y: drag.y0 })
    }
    setDrag(null)
  }

  const removeMark = (number: number) => {
    setMarks((prev) => prev.filter((m) => m.number !== number))
    if (activeMark === number) setActiveMark(null)
  }

  const hasContent = marks.length > 0 || overall.trim().length > 0

  const finish = async (send: boolean) => {
    if (!src || busy || !hasContent) return
    setBusy(true)
    setError(null)
    try {
      const dataUrl = await renderMarkedImage(src, marks)
      await submit({ dataUrl, text: formatImageMarks(marks, overall), send })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  const fileName = target.filePath.startsWith('data:')
    ? '粘贴的图片'
    : target.filePath.split(/[\\/]/).pop() || target.filePath
  const liveBox =
    drag && tool === 'box'
      ? {
          left: `${Math.min(drag.x0, drag.x1) * 100}%`,
          top: `${Math.min(drag.y0, drag.y1) * 100}%`,
          width: `${Math.abs(drag.x1 - drag.x0) * 100}%`,
          height: `${Math.abs(drag.y1 - drag.y0) * 100}%`
        }
      : null

  return (
    <div className="flex flex-col h-[min(86vh,860px)] w-[min(94vw,1280px)]">
      <div className="shrink-0 flex items-center gap-2 px-4 h-12 border-b border-line">
        <span className="text-[14px] font-medium text-fg">在截图上标记</span>
        <span className="text-[12px] text-fg-4 truncate min-w-0" title={target.filePath}>
          {fileName}
        </span>
        <span className="flex-1" />
        <div className="inline-flex items-center rounded-lg border border-line p-0.5 gap-0.5">
          <button
            type="button"
            onClick={() => setTool('pin')}
            className={cx(
              'inline-flex items-center gap-1 h-6 px-2 rounded-md text-[12px] transition-colors',
              tool === 'pin' ? 'bg-fg/[0.1] text-fg' : 'text-fg-3 hover:text-fg'
            )}
            title="点一下放一个编号"
          >
            <MapPin className="w-3.5 h-3.5" />
            标点
          </button>
          <button
            type="button"
            onClick={() => setTool('box')}
            className={cx(
              'inline-flex items-center gap-1 h-6 px-2 rounded-md text-[12px] transition-colors',
              tool === 'box' ? 'bg-fg/[0.1] text-fg' : 'text-fg-3 hover:text-fg'
            )}
            title="拖动画一个框"
          >
            <Square className="w-3.5 h-3.5" />
            框选
          </button>
        </div>
        <Button
          size="sm"
          variant="ghost"
          disabled={marks.length === 0}
          onClick={() => removeMark(marks[marks.length - 1]!.number)}
          icon={<Undo2 className="w-3.5 h-3.5" />}
        >
          撤销
        </Button>
        <button
          type="button"
          onClick={onClose}
          className="w-7 h-7 inline-flex items-center justify-center rounded-md text-fg-4 hover:text-fg hover:bg-fg/[0.07]"
          title="关闭"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 bg-sunken flex items-center justify-center p-4 overflow-auto">
          {src ? (
            <div className="relative inline-block select-none">
              <img
                ref={imgRef}
                src={src}
                alt={fileName}
                draggable={false}
                className="block max-w-full max-h-[calc(min(86vh,860px)-8rem)] rounded-md shadow-lg"
              />
              <div
                className={cx('absolute inset-0', tool === 'pin' ? 'cursor-crosshair' : 'cursor-cell')}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={() => setDrag(null)}
              >
                {marks.map((m) =>
                  m.kind === 'box' ? (
                    <div
                      key={m.number}
                      className="absolute border-[3px] rounded-[2px]"
                      style={{
                        left: `${m.x * 100}%`,
                        top: `${m.y * 100}%`,
                        width: `${(m.w ?? 0) * 100}%`,
                        height: `${(m.h ?? 0) * 100}%`,
                        borderColor: MARK_COLOR
                      }}
                    >
                      <MarkBadge
                        n={m.number}
                        active={activeMark === m.number}
                        className="absolute -left-[11px] -top-[11px] cursor-pointer"
                        onPointerDown={(e) => {
                          e.stopPropagation()
                          setActiveMark(m.number)
                        }}
                      />
                    </div>
                  ) : (
                    <MarkBadge
                      key={m.number}
                      n={m.number}
                      active={activeMark === m.number}
                      className="absolute -translate-x-1/2 -translate-y-1/2 cursor-pointer"
                      style={{ left: `${m.x * 100}%`, top: `${m.y * 100}%` }}
                      onPointerDown={(e) => {
                        e.stopPropagation()
                        setActiveMark(m.number)
                      }}
                    />
                  )
                )}
                {liveBox && <div className="absolute border-2 border-dashed" style={{ ...liveBox, borderColor: MARK_COLOR }} />}
              </div>
            </div>
          ) : (
            <div className="text-[13px] text-fg-3">这张图读不出来（可能已被删除）。</div>
          )}
        </div>

        <div className="w-[300px] shrink-0 border-l border-line flex flex-col">
          <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5">
            {marks.length === 0 ? (
              <p className="text-[12.5px] text-fg-3 leading-relaxed">
                {tool === 'pin' ? '在图上点一下，放一个编号，' : '在图上拖动画框，'}
                然后在这里写这一处要怎么改。图上的编号会和说明一起发给 Agent。
              </p>
            ) : (
              marks.map((m) => (
                <div key={m.number} className="flex items-start gap-2">
                  <button type="button" onClick={() => setActiveMark(m.number)} className="mt-1 shrink-0">
                    <MarkBadge n={m.number} active={activeMark === m.number} />
                  </button>
                  <textarea
                    ref={(el) => {
                      if (el) noteRefs.current.set(m.number, el)
                      else noteRefs.current.delete(m.number)
                    }}
                    value={m.text}
                    onFocus={() => setActiveMark(m.number)}
                    onChange={(e) =>
                      setMarks((prev) => prev.map((x) => (x.number === m.number ? { ...x, text: e.target.value } : x)))
                    }
                    rows={2}
                    placeholder="这里要怎么改？"
                    className="flex-1 min-w-0 resize-y min-h-[52px] px-2.5 py-1.5 rounded-lg bg-main border border-line focus:border-fg-4 focus:outline-none text-[12.5px] text-fg placeholder:text-fg-4"
                  />
                  <button
                    type="button"
                    onClick={() => removeMark(m.number)}
                    className="mt-1 w-6 h-6 inline-flex items-center justify-center rounded-md text-fg-4 hover:text-err hover:bg-err/10 shrink-0"
                    title="删掉这个标记"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
          <div className="shrink-0 border-t border-line p-3 space-y-2.5">
            <textarea
              value={overall}
              onChange={(e) => setOverall(e.target.value)}
              rows={2}
              placeholder="整体说明（可选）"
              className="w-full resize-none px-2.5 py-1.5 rounded-lg bg-main border border-line focus:border-fg-4 focus:outline-none text-[12.5px] text-fg placeholder:text-fg-4"
            />
            {error && <div className="text-[12px] text-err">{error}</div>}
            <div className="flex items-center justify-end gap-2">
              <Button size="md" disabled={!src || busy || !hasContent} onClick={() => void finish(false)}>
                放进输入框
              </Button>
              <Button
                size="md"
                variant="primary"
                disabled={!src || busy || !hasContent || !canSend}
                title={canSend ? undefined : '先打开一个会话'}
                onClick={() => void finish(true)}
                icon={<Send className="w-3.5 h-3.5" />}
              >
                {busy ? '处理中…' : '发给 Agent'}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Lets the user put numbered marks and notes on a screenshot, then hands both to the agent. */
export const ImageAnnotatorDialog: React.FC = () => {
  const target = useAgentStore((s) => s.imageAnnotation)
  const close = useAgentStore((s) => s.closeImageAnnotator)
  useOverlayGuard(Boolean(target))
  if (!target) return null
  return (
    <DialogShell open onClose={close} className="max-w-full">
      <AnnotatorBody key={target.filePath} target={target} onClose={close} />
    </DialogShell>
  )
}
