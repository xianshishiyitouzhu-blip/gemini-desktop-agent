import React, { useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import { useAgentStore, type RollbackConflictPrompt } from '@renderer/store/useAgentStore'
import { Button, DialogShell, useOverlayGuard } from './ui'

function describe(conflict: RollbackConflictPrompt): { what: string; effect: string } {
  if (conflict.reason === 'deleted') {
    return {
      what: '这个文件在这次修改之后被删除了。',
      effect: '仍然撤销会把文件恢复成这次修改之前的样子。'
    }
  }
  const what =
    conflict.reason === 'not-text'
      ? '这个文件在这次修改之后又被改过，而且不是文本文件，没法只撤销这一处。'
      : '这个文件在这次修改之后又被改过（可能是你改的，也可能是 agent 后来改的），改动的地方和这处修改重叠，没法只撤销这一处。'
  const effect = conflict.forceDeletesFile
    ? '这个文件是这次修改新建的，仍然撤销会删除它，之后的改动也会一起删掉。'
    : '仍然撤销会把整个文件恢复成这次修改之前的样子，之后的改动会被覆盖。'
  return { what, effect }
}

/** Asks before an undo that would overwrite changes made to the file afterwards. */
export const RollbackConflictDialog: React.FC = () => {
  const conflict = useAgentStore((s) => s.rollbackConflict)
  const dismiss = useAgentStore((s) => s.dismissRollbackConflict)
  const rollbackSnapshot = useAgentStore((s) => s.rollbackSnapshot)
  const [busy, setBusy] = useState(false)
  useOverlayGuard(Boolean(conflict))

  if (!conflict) return null
  const name = conflict.filePath.split(/[\\/]/).pop() || conflict.filePath
  const { what, effect } = describe(conflict)

  const forceUndo = async () => {
    setBusy(true)
    try {
      await rollbackSnapshot(conflict.snapshotId, { force: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogShell open onClose={dismiss} className="w-[460px] max-w-full">
      <div className="p-5">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 w-8 h-8 rounded-lg bg-warn/15 text-warn flex items-center justify-center shrink-0">
            <AlertTriangle className="w-4 h-4" />
          </span>
          <div className="min-w-0 flex-1 space-y-2">
            <div className="text-[14.5px] font-medium text-fg">撤销 {name} 的这处修改？</div>
            <p className="text-[13px] leading-relaxed text-fg-2">{what}</p>
            <p className="text-[13px] leading-relaxed text-fg-2">
              {effect}被覆盖的内容会记在「文件变更」里，需要的话还能撤销回来。
            </p>
            <div className="font-mono text-[11.5px] text-fg-4 break-all">{conflict.filePath}</div>
          </div>
        </div>
        <div className="flex justify-end gap-2 mt-5">
          <Button variant="secondary" size="md" onClick={dismiss} disabled={busy}>
            取消
          </Button>
          <Button variant="danger" size="md" onClick={() => void forceUndo()} disabled={busy}>
            {busy ? '撤销中…' : '仍然撤销'}
          </Button>
        </div>
      </div>
    </DialogShell>
  )
}
