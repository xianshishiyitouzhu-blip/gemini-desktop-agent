import React from 'react'
import { ChevronDown, Folder, FolderPlus, FolderSync, MessageSquareDashed, X } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { basename, cx, normalizePath } from '@renderer/lib/format'
import { MenuItem, MenuLabel, MenuSeparator, MenuSurface, useDropdown } from '@renderer/components/common/ui'

/**
 * The composer footer's folder control: the conversation's folder (or that it has none), its other
 * folders, and switching / adding a folder or starting a conversation without one.
 */
export const FolderChip: React.FC = () => {
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const activeConversation = useAgentStore((s) => s.activeConversation)
  const selectWorkspace = useAgentStore((s) => s.selectWorkspace)
  const addConversationFolder = useAgentStore((s) => s.addConversationFolder)
  const removeConversationFolder = useAgentStore((s) => s.removeConversationFolder)
  const createNewConversation = useAgentStore((s) => s.createNewConversation)
  const menu = useDropdown<HTMLDivElement>()

  const inBranch = Boolean(activeConversation?.isolation)
  const scratch = Boolean(activeConversation?.scratch)
  const extra = activeConversation?.extraFolders ?? []
  const label = scratch ? '临时对话' : workspacePath ? basename(workspacePath) : '选择工作区'

  return (
    <div ref={menu.rootRef} className="relative min-w-0">
      <button
        type="button"
        onClick={menu.toggle}
        className={cx(
          'inline-flex items-center gap-1.5 h-6 px-1.5 rounded-md transition-colors min-w-0',
          menu.open ? 'bg-fg/[0.08] text-fg' : 'text-fg-3 hover:text-fg hover:bg-fg/[0.06]'
        )}
        title={
          scratch
            ? '这个对话没有选文件夹：Agent 在一个临时文件夹里工作'
            : [workspacePath ? normalizePath(workspacePath) : '选择本地工作区', ...extra.map((f) => `+ ${normalizePath(f)}`)].join('\n')
        }
      >
        {scratch ? <MessageSquareDashed className="w-3.5 h-3.5 shrink-0" /> : <Folder className="w-3.5 h-3.5 shrink-0" />}
        <span className="truncate max-w-[220px]">{label}</span>
        {extra.length > 0 && <span className="text-fg-4">+{extra.length}</span>}
        <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
      </button>
      {menu.open && (
        <MenuSurface placement="top-start" width={300}>
          <MenuLabel>{scratch ? '这个对话没有文件夹' : '这个对话的文件夹'}</MenuLabel>
          {!scratch && workspacePath && (
            <div className="px-2.5 py-1.5 flex items-center gap-2 text-[12.5px] text-fg" title={normalizePath(workspacePath)}>
              <Folder className="w-4 h-4 text-fg-3 shrink-0" />
              <span className="truncate flex-1 min-w-0">{basename(workspacePath)}</span>
              <span className="text-[11px] text-fg-4 shrink-0">主文件夹</span>
            </div>
          )}
          {extra.map((folder) => (
            <div
              key={folder}
              className="group px-2.5 py-1.5 flex items-center gap-2 text-[12.5px] text-fg rounded-lg hover:bg-fg/[0.05]"
              title={normalizePath(folder)}
            >
              <Folder className="w-4 h-4 text-fg-3 shrink-0" />
              <span className="truncate flex-1 min-w-0">{basename(folder)}</span>
              <button
                type="button"
                onClick={() => void removeConversationFolder(folder)}
                className="w-5 h-5 rounded-md inline-flex items-center justify-center text-fg-4 hover:text-err hover:bg-err/10"
                title="从这个对话里移除（文件夹本身不动）"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
          <MenuItem
            icon={<FolderPlus className="w-4 h-4" />}
            label="再加一个文件夹…"
            description="Agent 也能在那里读写文件"
            onClick={() => {
              menu.close()
              void addConversationFolder()
            }}
          />
          <MenuSeparator />
          <MenuItem
            icon={<FolderSync className="w-4 h-4" />}
            label={scratch ? '给这个对话选一个文件夹…' : '换主文件夹…'}
            description={inBranch ? '对话在独立分支里：先合并或丢弃分支' : undefined}
            disabled={inBranch}
            onClick={() => {
              menu.close()
              void selectWorkspace()
            }}
          />
          <MenuItem
            icon={<MessageSquareDashed className="w-4 h-4" />}
            label="新建临时对话（不用文件夹）"
            description="随便聊、查资料：Agent 只在一个临时文件夹里工作"
            onClick={() => {
              menu.close()
              void createNewConversation({ scratch: true })
            }}
          />
        </MenuSurface>
      )}
    </div>
  )
}
