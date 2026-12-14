import React, { useMemo, useState } from 'react'
import { FileDiff, FilePlus2, FileText, GitCommitHorizontal, X } from 'lucide-react'
import { parseUnifiedDiff, UnifiedDiffViewer } from '@renderer/components/common/UnifiedDiffViewer'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { basename, cx, formatClock, normalizePath } from '@renderer/lib/format'
import { EmptyState, SectionLabel } from '@renderer/components/common/ui'
import { isUndoSnapshot } from '@shared/index'

interface FileAggregate {
  key: string
  filePath: string
  edits: number
  additions: number
  deletions: number
  isNew: boolean
}

export const SnapshotsTab: React.FC = () => {
  const snapshots = useAgentStore((s) => s.snapshots)
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const rollbackSnapshot = useAgentStore((s) => s.rollbackSnapshot)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)

  const [fileFilter, setFileFilter] = useState<string | null>(null)

  const { files, totalAdd, totalDel } = useMemo(() => {
    const map = new Map<string, FileAggregate>()
    let totalAdd = 0
    let totalDel = 0
    for (const snap of snapshots) {
      const key = normalizePath(snap.filePath).toLowerCase()
      const { additions, deletions } = parseUnifiedDiff(snap.unifiedDiff)
      totalAdd += additions
      totalDel += deletions
      const prev = map.get(key)
      if (prev) {
        prev.edits += 1
        prev.additions += additions
        prev.deletions += deletions
        prev.isNew = prev.isNew || !snap.existedBefore
      } else {
        map.set(key, {
          key,
          filePath: snap.filePath,
          edits: 1,
          additions,
          deletions,
          isNew: !snap.existedBefore
        })
      }
    }
    return { files: Array.from(map.values()), totalAdd, totalDel }
  }, [snapshots])

  const visibleSnapshots = useMemo(
    () => (fileFilter ? snapshots.filter((s) => normalizePath(s.filePath).toLowerCase() === fileFilter) : snapshots),
    [snapshots, fileFilter]
  )

  if (snapshots.length === 0) {
    return (
      <EmptyState icon={<FileDiff className="w-5 h-5" />} title="暂无文件变更">
        agent 每次改文件都会自动记下改动，每一处都可以单独撤销。
      </EmptyState>
    )
  }

  const wsPrefix = workspacePath ? normalizePath(workspacePath).toLowerCase() + '/' : ''
  const relPath = (p: string) => {
    const n = normalizePath(p)
    return wsPrefix && n.toLowerCase().startsWith(wsPrefix) ? n.slice(wsPrefix.length) : n
  }

  return (
    <div className="h-full overflow-y-auto">
      {/* Changed files summary */}
      <div className="px-3 pt-3 pb-2">
        <SectionLabel
          className="px-1 mb-1.5"
          right={
            <span className="font-mono text-[11.5px] tabular-nums">
              <span className="text-ok">+{totalAdd}</span> <span className="text-err">-{totalDel}</span>
            </span>
          }
        >
          已修改 {files.length} 个文件 · {snapshots.length} 次写入
        </SectionLabel>
        <div className="rounded-xl border border-line overflow-hidden">
          {files.map((f) => {
            const active = fileFilter === f.key
            const rel = relPath(f.filePath)
            const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : ''
            return (
              <button
                key={f.key}
                type="button"
                onClick={() => setFileFilter(active ? null : f.key)}
                className={cx(
                  'w-full flex items-center gap-2 h-8 px-2.5 text-left text-[12.5px] border-b border-line last:border-b-0 transition-colors',
                  active ? 'bg-accent/[0.08]' : 'hover:bg-fg/[0.04]'
                )}
                title={f.filePath}
              >
                {f.isNew ? (
                  <FilePlus2 className="w-3.5 h-3.5 text-ok shrink-0" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-fg-3 shrink-0" />
                )}
                <span className="min-w-0 truncate">
                  <span className="text-fg-4">{dir}</span>
                  <span className="text-fg">{basename(f.filePath)}</span>
                </span>
                <span className="flex-1" />
                {f.edits > 1 && <span className="text-[11px] text-fg-4 shrink-0">×{f.edits}</span>}
                <span className="font-mono text-[11.5px] tabular-nums shrink-0">
                  <span className="text-ok">+{f.additions}</span> <span className="text-err">-{f.deletions}</span>
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Timeline */}
      <div className="px-3 pb-4">
        <SectionLabel
          className="px-1 mt-2 mb-2"
          right={
            fileFilter ? (
              <button
                type="button"
                onClick={() => setFileFilter(null)}
                className="inline-flex items-center gap-1 text-[11.5px] text-fg-3 hover:text-fg"
              >
                <X className="w-3 h-3" />
                清除筛选
              </button>
            ) : (
              <span className="text-[11.5px] text-fg-4">每处修改、每一块都可单独撤销</span>
            )
          }
        >
          变更时间轴
        </SectionLabel>

        <div className="relative ml-1.5 pl-4 border-l border-line space-y-4">
          {visibleSnapshots.map((snap, idx) => {
            const isNewFile = !snap.existedBefore
            const isUndo = isUndoSnapshot(snap)
            const beforeShort = snap.beforeSha256 ? snap.beforeSha256.slice(0, 7) : 'null'
            const afterShort = snap.afterSha256 ? snap.afterSha256.slice(0, 7) : 'deleted'

            return (
              <div key={snap.id} className="relative space-y-1.5">
                <span
                  className={cx(
                    'absolute -left-[21px] top-[7px] w-[9px] h-[9px] rounded-full ring-4 ring-main',
                    isNewFile ? 'bg-ok' : 'bg-fg-3'
                  )}
                />
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  <div className="flex items-center gap-2 min-w-0 text-fg-3">
                    <span className="font-medium text-fg-2">{isUndo ? '撤销记录' : `第 ${snap.turnIndex} 轮`}</span>
                    <span className="font-mono text-fg-4 inline-flex items-center gap-1">
                      <GitCommitHorizontal className="w-3 h-3" />
                      {beforeShort} → {afterShort}
                    </span>
                  </div>
                  <span className="font-mono text-fg-4 shrink-0">{formatClock(snap.createdAt, true)}</span>
                </div>

                <UnifiedDiffViewer
                  unifiedDiff={snap.unifiedDiff}
                  filePath={snap.filePath}
                  snapshotId={snap.id}
                  isNewFile={isNewFile}
                  onRollback={rollbackSnapshot}
                  onOpenFile={openFileExternal}
                  defaultExpanded={idx < 3}
                  maxPreviewLines={80}
                  hunkReview
                />
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
