import React, { useMemo, useState } from 'react'
import { Check, CheckCheck, ChevronRight, Copy, ExternalLink, FilePlus2, FileText, RotateCcw, Undo2 } from 'lucide-react'
import { isUndoSnapshot, undoneHunksOf } from '@shared/index'
import { basename, copyText, cx, normalizePath } from '@renderer/lib/format'
import { hunkKey, useAgentStore } from '@renderer/store/useAgentStore'

export interface UnifiedDiffViewerProps {
  unifiedDiff: string
  filePath?: string
  snapshotId?: string
  isNewFile?: boolean
  onRollback?: (snapshotId: string) => Promise<void> | void
  onOpenFile?: (filePath: string, line?: number) => void
  defaultExpanded?: boolean
  maxPreviewLines?: number
  /** Render without the outer border (when nested inside another card) */
  bare?: boolean
  /** Offer keep / undo per hunk (agent edits of a file that existed before) */
  hunkReview?: boolean
}

type HunkState = 'pending' | 'kept' | 'undone'

export interface ParsedDiffLine {
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'ctx'
  raw: string
  content: string
  oldLine?: number
  newLine?: number
}

export function parseUnifiedDiff(diffText: string): {
  lines: ParsedDiffLine[]
  additions: number
  deletions: number
} {
  const rawLines = diffText.replace(/\r\n/g, '\n').split('\n')
  const lines: ParsedDiffLine[] = []
  let additions = 0
  let deletions = 0
  let oldCursor = 0
  let newCursor = 0
  let inHunk = false

  const hunkRe = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/

  for (const raw of rawLines) {
    const hunkMatch = hunkRe.exec(raw)
    if (hunkMatch) {
      inHunk = true
      oldCursor = Number.parseInt(hunkMatch[1]!, 10)
      newCursor = Number.parseInt(hunkMatch[2]!, 10)
      lines.push({ kind: 'hunk', raw, content: raw })
      continue
    }

    if (
      !inHunk &&
      (raw.startsWith('--- ') ||
        raw.startsWith('+++ ') ||
        raw.startsWith('diff ') ||
        raw.startsWith('index ') ||
        raw.startsWith('Index:') ||
        raw.startsWith('==='))
    ) {
      lines.push({ kind: 'meta', raw, content: raw })
      continue
    }

    if (inHunk) {
      if (raw.startsWith('+') && !raw.startsWith('+++')) {
        additions++
        lines.push({ kind: 'add', raw, content: raw.slice(1), newLine: newCursor++ })
      } else if (raw.startsWith('-') && !raw.startsWith('---')) {
        deletions++
        lines.push({ kind: 'del', raw, content: raw.slice(1), oldLine: oldCursor++ })
      } else if (raw.startsWith('\\ No newline')) {
        lines.push({ kind: 'meta', raw, content: raw })
      } else {
        const text = raw.startsWith(' ') ? raw.slice(1) : raw
        if (raw.length === 0 && lines.length === rawLines.length - 1) {
          continue
        }
        lines.push({
          kind: 'ctx',
          raw,
          content: text,
          oldLine: oldCursor++,
          newLine: newCursor++
        })
      }
    } else if (raw.trim().length > 0) {
      lines.push({ kind: 'ctx', raw, content: raw })
    }
  }

  return { lines, additions, deletions }
}

function splitDir(p: string, workspacePath?: string): { dir: string; name: string } {
  let norm = normalizePath(p)
  const ws = workspacePath ? normalizePath(workspacePath).replace(/\/+$/, '') : ''
  if (ws && norm.toLowerCase().startsWith(ws.toLowerCase() + '/')) norm = norm.slice(ws.length + 1)
  const idx = norm.lastIndexOf('/')
  if (idx < 0) return { dir: '', name: norm }
  return { dir: norm.slice(0, idx + 1), name: norm.slice(idx + 1) }
}

export const UnifiedDiffViewer: React.FC<UnifiedDiffViewerProps> = ({
  unifiedDiff,
  filePath,
  snapshotId,
  isNewFile,
  onRollback,
  onOpenFile,
  defaultExpanded = true,
  maxPreviewLines = 120,
  bare = false,
  hunkReview = false
}) => {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [showAll, setShowAll] = useState(false)
  const [copied, setCopied] = useState(false)
  const [rollingBack, setRollingBack] = useState(false)
  const [confirmRollback, setConfirmRollback] = useState(false)
  const [busyHunk, setBusyHunk] = useState<number | null>(null)
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const snapshots = useAgentStore((s) => s.snapshots)
  const keptHunks = useAgentStore((s) => s.keptHunks)
  const revertHunk = useAgentStore((s) => s.revertHunk)
  const markHunksKept = useAgentStore((s) => s.markHunksKept)

  const { lines, additions, deletions } = useMemo(
    () => parseUnifiedDiff(unifiedDiff || ''),
    [unifiedDiff]
  )

  const bodyLines = useMemo(() => lines.filter((l) => l.kind !== 'meta'), [lines])
  /** Which hunk (`@@` block, from 0) each body line belongs to */
  const hunkOfLine = useMemo(() => {
    let current = -1
    return bodyLines.map((l) => (l.kind === 'hunk' ? ++current : current))
  }, [bodyLines])
  // Hunk numbers only grow down the diff: the last line's is the highest
  const hunkCount = (hunkOfLine[hunkOfLine.length - 1] ?? -1) + 1

  const snapshot = snapshotId ? snapshots.find((s) => s.id === snapshotId) : undefined
  // Hunks can be picked only from an agent edit of a file that existed before and still does
  const reviewable = Boolean(
    hunkReview && snapshotId && snapshot && snapshot.existedBefore && snapshot.afterSha256 && !isUndoSnapshot(snapshot)
  )
  const undone = useMemo(
    () => (snapshotId ? undoneHunksOf(snapshotId, snapshots) : { all: false, hunks: new Set<number>() }),
    [snapshotId, snapshots]
  )
  const hunkState = (index: number): HunkState =>
    undone.all || undone.hunks.has(index)
      ? 'undone'
      : snapshotId && keptHunks[hunkKey(snapshotId, index)]
        ? 'kept'
        : 'pending'
  const pendingHunks = reviewable
    ? Array.from({ length: hunkCount }, (_, i) => i).filter((i) => hunkState(i) === 'pending')
    : []
  const handledCount = reviewable ? hunkCount - pendingHunks.length : 0
  // Nothing of the change is left: undone as a whole, or every hunk of it on its own
  const fullyUndone =
    undone.all || (hunkCount > 0 && Array.from({ length: hunkCount }, (_, i) => i).every((i) => undone.hunks.has(i)))

  const undoHunk = async (index: number) => {
    if (!snapshotId || busyHunk !== null) return
    setBusyHunk(index)
    try {
      await revertHunk(snapshotId, index)
    } finally {
      setBusyHunk(null)
    }
  }
  const visibleLines = useMemo(() => {
    if (showAll || bodyLines.length <= maxPreviewLines) return bodyLines
    return bodyLines.slice(0, maxPreviewLines)
  }, [bodyLines, showAll, maxPreviewLines])

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    await copyText(unifiedDiff)
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }

  const handleRollback = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!snapshotId || !onRollback || rollingBack) return
    if (!confirmRollback) {
      setConfirmRollback(true)
      setTimeout(() => setConfirmRollback(false), 3500)
      return
    }
    setRollingBack(true)
    setConfirmRollback(false)
    try {
      await onRollback(snapshotId)
    } finally {
      setRollingBack(false)
    }
  }

  const { dir, name } = splitDir(filePath || '', workspacePath)
  const displayName = filePath ? name || basename(filePath) : 'Unified Diff'

  return (
    <div
      className={cx(
        'overflow-hidden text-xs bg-sunken',
        bare ? '' : 'rounded-[10px] border border-line'
      )}
    >
      <div
        onClick={() => setExpanded((v) => !v)}
        className="group flex items-center justify-between gap-2 pl-2 pr-1.5 h-9 cursor-pointer select-none hover:bg-fg/[0.03] transition-colors"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <ChevronRight
            className={cx('w-3.5 h-3.5 text-fg-4 shrink-0 transition-transform', expanded && 'rotate-90')}
          />
          {isNewFile ? (
            <FilePlus2 className="w-3.5 h-3.5 text-ok shrink-0" />
          ) : (
            <FileText className="w-3.5 h-3.5 text-fg-3 shrink-0" />
          )}
          <span className="min-w-0 truncate font-mono text-[12px]" title={normalizePath(filePath)}>
            <span className="text-fg-4">{dir}</span>
            <span className="text-fg">{displayName}</span>
          </span>
          <span className="flex items-center gap-1.5 font-mono text-[11.5px] shrink-0 pl-1 tabular-nums">
            <span className="text-ok">+{additions}</span>
            <span className="text-err">-{deletions}</span>
          </span>
          {reviewable && hunkCount > 1 && (
            <span className="shrink-0 pl-1 text-[11px] text-fg-4 tabular-nums" title="已保留或已撤销的块">
              已处理 {handledCount}/{hunkCount} 块
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {reviewable && pendingHunks.length > 1 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                if (snapshotId) markHunksKept(snapshotId, pendingHunks)
              }}
              className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11.5px] text-fg-3 hover:text-fg hover:bg-fg/[0.07] transition-colors"
              title="这处修改剩下的块都看过了，全部保留"
            >
              <CheckCheck className="w-3 h-3" />
              <span>全部保留</span>
            </button>
          )}
          {filePath && onOpenFile && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                onOpenFile(filePath)
              }}
              className="inline-flex items-center justify-center w-6 h-6 rounded-md text-fg-3 hover:text-fg hover:bg-fg/[0.07] transition-colors"
              title="在外部编辑器打开"
            >
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center justify-center w-6 h-6 rounded-md text-fg-3 hover:text-fg hover:bg-fg/[0.07] transition-colors"
            title="复制 Unified Diff"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-ok" /> : <Copy className="w-3.5 h-3.5" />}
          </button>

          {snapshotId && onRollback && fullyUndone && (
            <span
              data-change-undone
              className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11.5px] text-fg-4"
              title="这处修改已经撤销了。要恢复的话，到「文件变更」里撤销对应的撤销记录"
            >
              <Undo2 className="w-3 h-3" />
              <span>已撤销</span>
            </span>
          )}
          {snapshotId && onRollback && !fullyUndone && (
            <button
              type="button"
              disabled={rollingBack}
              onClick={handleRollback}
              className={cx(
                'inline-flex items-center gap-1 h-6 px-2 rounded-md text-[11.5px] transition-colors disabled:opacity-50',
                confirmRollback
                  ? 'bg-warn/15 text-warn'
                  : 'text-fg-3 hover:text-fg hover:bg-fg/[0.07]'
              )}
              title="撤销这处修改（文件之后的其他改动会保留）"
            >
              <RotateCcw className={cx('w-3 h-3', rollingBack && 'animate-spin')} />
              <span>{rollingBack ? '撤销中…' : confirmRollback ? '确认撤销？' : '撤销'}</span>
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="border-t border-line overflow-x-auto font-mono text-[12px] leading-[1.62]">
          {visibleLines.length === 0 ? (
            <div className="px-4 py-3 text-fg-4 italic font-sans">无变更差异内容</div>
          ) : (
            <table className="w-full border-collapse">
              <tbody>
                {visibleLines.map((line, idx) => {
                  const hunkIndex = hunkOfLine[idx] ?? -1
                  const state = reviewable && hunkIndex >= 0 ? hunkState(hunkIndex) : 'pending'
                  if (line.kind === 'hunk') {
                    return (
                      <tr key={idx} className="bg-info/[0.06] text-fg-3" data-hunk-index={hunkIndex} data-hunk-state={reviewable ? state : undefined}>
                        <td colSpan={2} className="px-2 py-0.5 text-right select-none text-[10.5px]">
                          ⋯
                        </td>
                        <td className="px-3 py-0.5">
                          <div className="flex items-center gap-2">
                            <span className="whitespace-pre text-[11.5px]">{line.content}</span>
                            {reviewable && (
                              <span className="sticky right-2 ml-auto flex items-center gap-1 font-sans select-none">
                                {state === 'undone' ? (
                                  <span className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[11px] bg-fg/[0.06] text-fg-3">
                                    <Undo2 className="w-3 h-3" />
                                    已撤销
                                  </span>
                                ) : state === 'kept' ? (
                                  <button
                                    type="button"
                                    onClick={() => snapshotId && markHunksKept(snapshotId, [hunkIndex], false)}
                                    title="点一下取消「已保留」"
                                    className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[11px] bg-ok/10 text-ok hover:bg-ok/15"
                                  >
                                    <Check className="w-3 h-3" />
                                    已保留
                                  </button>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => snapshotId && markHunksKept(snapshotId, [hunkIndex])}
                                      title="这一块没问题，保留"
                                      className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[11px] border border-line bg-raised text-fg-2 hover:text-fg hover:border-line-strong"
                                    >
                                      <Check className="w-3 h-3" />
                                      保留
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busyHunk !== null}
                                      onClick={() => void undoHunk(hunkIndex)}
                                      title="只撤销这一块，这处修改的其他块和之后的改动都保留"
                                      className="inline-flex items-center gap-1 h-[22px] px-2 rounded-md text-[11px] border border-line bg-raised text-fg-2 hover:text-err hover:border-err/40 disabled:opacity-50"
                                    >
                                      <RotateCcw className={cx('w-3 h-3', busyHunk === hunkIndex && 'animate-spin')} />
                                      {busyHunk === hunkIndex ? '撤销中…' : '撤销这块'}
                                    </button>
                                  </>
                                )}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  }

                  const rowCls =
                    line.kind === 'add'
                      ? 'gda-diff-add text-fg'
                      : line.kind === 'del'
                        ? 'gda-diff-del text-fg'
                        : 'text-fg-2'
                  const gutterCls =
                    line.kind === 'add'
                      ? 'gda-diff-add-gutter text-ok/80'
                      : line.kind === 'del'
                        ? 'gda-diff-del-gutter text-err/80'
                        : 'text-fg-4'
                  const prefixChar = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
                  const canOpenLine = Boolean(filePath && line.newLine && onOpenFile)

                  return (
                    <tr key={idx} className={cx(rowCls, state === 'undone' && 'opacity-45')}>
                      <td className={cx('w-10 px-1.5 text-right select-none text-[10.5px] align-top', gutterCls)}>
                        {line.oldLine ?? ''}
                      </td>
                      <td
                        onClick={() => {
                          if (filePath && line.newLine && onOpenFile) {
                            onOpenFile(filePath, line.newLine)
                          }
                        }}
                        className={cx(
                          'w-10 px-1.5 text-right select-none text-[10.5px] align-top',
                          gutterCls,
                          canOpenLine && 'cursor-pointer hover:underline'
                        )}
                      >
                        {line.newLine ?? ''}
                      </td>
                      <td className="pl-2 pr-3 whitespace-pre">
                        <span
                          className={cx(
                            'inline-block w-4 select-none',
                            line.kind === 'add' ? 'text-ok' : line.kind === 'del' ? 'text-err' : 'text-fg-4'
                          )}
                        >
                          {prefixChar}
                        </span>
                        {line.content}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}

          {!showAll && bodyLines.length > maxPreviewLines && (
            <button
              type="button"
              onClick={() => setShowAll(true)}
              className="w-full h-8 text-center font-sans text-[12px] text-fg-3 hover:text-fg border-t border-line hover:bg-fg/[0.03] transition-colors"
            >
              展开剩余 {bodyLines.length - maxPreviewLines} 行
            </button>
          )}
        </div>
      )}
    </div>
  )
}
