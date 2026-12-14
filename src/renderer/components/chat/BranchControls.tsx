import React, { useEffect, useState } from 'react'
import { FolderOpen, GitBranch, GitMerge, Loader2, Trash2 } from 'lucide-react'
import type { ConversationMergeResult } from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { branchLabelOf } from '@renderer/lib/branches'
import { basename, cx, normalizePath } from '@renderer/lib/format'
import {
  Button,
  CloseButton,
  DialogShell,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSurface,
  useDropdown
} from '@renderer/components/common/ui'

const STATUS_LABEL: Record<ConversationMergeResult['changedFiles'][number]['status'], string> = {
  added: '新增',
  modified: '修改',
  deleted: '删除'
}

/**
 * The composer footer's branch control. Before a conversation starts: a switch to start it in a
 * branch of its own. In a conversation that has one: its name, with merge / open / discard.
 */
export const BranchChip: React.FC = () => {
  const activeConversation = useAgentStore((s) => s.activeConversation)
  const messages = useAgentStore((s) => s.messages)
  const isolateNew = useAgentStore((s) => s.isolateNewConversation)
  const preparing = useAgentStore(s => !!s.activeConversationId && s.preparingBranchIds.includes(s.activeConversationId))
  const setIsolateNew = useAgentStore((s) => s.setIsolateNewConversation)
  const runningByConv = useAgentStore((s) => s.runningByConv)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const discardBranch = useAgentStore((s) => s.discardBranch)

  const menu = useDropdown<HTMLDivElement>()
  const [mergeOpen, setMergeOpen] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  useEffect(() => {
    if (!menu.open) setConfirmDiscard(false)
  }, [menu.open])

  const isolation = activeConversation?.isolation
  const running = Boolean(activeConversation && runningByConv[activeConversation.id])

  if (preparing) {
    return (
      <span role="status" className="inline-flex items-center gap-1.5 h-6 px-1.5 text-accent">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />正在准备独立分支…
      </span>
    )
  }

  if (!isolation) {
    // Only a conversation that has not started can still go into a branch of its own
    if (messages.length > 0) return null
    return (
      <button
        type="button"
        onClick={() => setIsolateNew(!isolateNew)}
        aria-pressed={isolateNew}
        className={cx(
          'inline-flex items-center gap-1.5 h-6 px-1.5 rounded-md transition-colors',
          isolateNew ? 'text-accent bg-accent/10 hover:bg-accent/15' : 'text-fg-3 hover:text-fg hover:bg-fg/[0.06]'
        )}
        title={
          isolateNew
            ? '新对话会开在独立分支里：Agent 改的是一份副本（Git 仓库里是一个新分支），满意了再合并回主文件夹。点击关闭'
            : '在独立分支里开始：Agent 改的是一份副本，不动主文件夹，满意了再合并回来'
        }
      >
        <GitBranch className="w-3.5 h-3.5 shrink-0" />
        <span>{isolateNew ? '独立分支：开' : '独立分支'}</span>
      </button>
    )
  }

  const label = branchLabelOf(activeConversation)
  return (
    <div ref={menu.rootRef} className="relative min-w-0">
      <button
        type="button"
        onClick={menu.toggle}
        className={cx(
          'inline-flex items-center gap-1.5 h-6 px-1.5 rounded-md transition-colors min-w-0',
          menu.open ? 'bg-fg/[0.08] text-fg' : 'text-accent hover:bg-accent/10'
        )}
        title={`这个对话在独立分支里工作：${normalizePath(activeConversation!.workspacePath)}`}
      >
        <GitBranch className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate max-w-[160px]">{label}</span>
        {isolation.mergedAt && <span className="text-fg-4">· 合并过</span>}
      </button>
      {menu.open && (
        <MenuSurface placement="top-start" width={280}>
          <MenuLabel>独立分支</MenuLabel>
          <MenuItem
            icon={<GitMerge className="w-4 h-4" />}
            label="合并回主文件夹…"
            description={basename(isolation.baseWorkspacePath)}
            disabled={running}
            onClick={() => {
              menu.close()
              setMergeOpen(true)
            }}
          />
          <MenuItem
            icon={<FolderOpen className="w-4 h-4" />}
            label="打开分支文件夹"
            onClick={() => {
              menu.close()
              void openFileExternal(activeConversation!.workspacePath)
            }}
          />
          <MenuSeparator />
          <MenuItem
            icon={<Trash2 className="w-4 h-4" />}
            label={confirmDiscard ? '再点一次：丢弃分支里的所有改动' : '丢弃这个分支…'}
            description={confirmDiscard ? undefined : '之后这个对话直接在主文件夹里做'}
            danger
            disabled={running}
            onClick={() => {
              if (!confirmDiscard) {
                setConfirmDiscard(true)
                return
              }
              menu.close()
              void discardBranch()
            }}
          />
        </MenuSurface>
      )}
      <BranchMergeDialog open={mergeOpen} onClose={() => setMergeOpen(false)} />
    </div>
  )
}

/** Shows what merging the branch would change, and merges on the user's word */
export const BranchMergeDialog: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
  const activeConversation = useAgentStore((s) => s.activeConversation)
  const previewBranchMerge = useAgentStore((s) => s.previewBranchMerge)
  const mergeBranch = useAgentStore((s) => s.mergeBranch)
  const [preview, setPreview] = useState<ConversationMergeResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [merging, setMerging] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setPreview(null)
    setLoading(true)
    void previewBranchMerge().then((res) => {
      if (cancelled) return
      setPreview(res)
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [open, previewBranchMerge])

  const base = activeConversation?.isolation?.baseWorkspacePath ?? ''
  const files = preview?.changedFiles ?? []

  return (
    <DialogShell open={open} onClose={onClose} className="w-[min(560px,92vw)] flex flex-col max-h-[72vh]">
      <div className="flex items-center gap-2 px-4 h-12 border-b border-line shrink-0">
        <GitMerge className="w-4 h-4 text-fg-3" />
        <div className="flex-1 min-w-0 text-[14px] font-medium text-fg truncate">合并回主文件夹</div>
        <CloseButton onClick={onClose} />
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-3 space-y-3">
        <p className="text-[12.5px] text-fg-3 leading-relaxed">
          把这个对话在独立分支里做的改动，放回 <span className="font-mono text-fg-2 break-all">{normalizePath(base)}</span>。
          主文件夹里也改过的文件不会被覆盖，会单独列出来。合并后对话还在分支里，可以接着做、再合并。
        </p>
        {loading ? (
          <div className="flex items-center gap-2 text-[12.5px] text-fg-3 py-4">
            <Loader2 className="w-4 h-4 animate-spin" /> 正在查看分支里的改动…
          </div>
        ) : !preview ? (
          <div className="text-[12.5px] text-err py-2">没能看到分支里的改动。</div>
        ) : files.length === 0 ? (
          <div className="text-[12.5px] text-fg-3 py-2">分支里没有要合并的改动。</div>
        ) : (
          <div className="rounded-lg border border-line divide-y divide-line">
            {files.map((f) => (
              <div key={`${f.status}:${f.relativePath}`} className="flex items-center gap-2 px-3 h-8 text-[12.5px]">
                <span
                  className={cx(
                    'w-9 shrink-0 text-[11px]',
                    f.status === 'added' ? 'text-ok' : f.status === 'deleted' ? 'text-err' : 'text-warn'
                  )}
                >
                  {STATUS_LABEL[f.status]}
                </span>
                <span className="font-mono text-fg-2 truncate" title={f.relativePath}>
                  {f.relativePath}
                </span>
              </div>
            ))}
          </div>
        )}
        {preview && preview.conflicts.length > 0 && (
          <div className="text-[12px] text-warn">两边都改过、不会合并的文件：{preview.conflicts.join('、')}</div>
        )}
      </div>
      <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-line shrink-0">
        <Button variant="ghost" onClick={onClose}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={loading || merging || files.length === 0}
          icon={merging ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitMerge className="w-3.5 h-3.5" />}
          onClick={() => {
            setMerging(true)
            void mergeBranch().then((res) => {
              setMerging(false)
              if (res) onClose()
            })
          }}
        >
          合并 {files.length > 0 ? `${files.length} 个文件` : ''}
        </Button>
      </div>
    </DialogShell>
  )
}
