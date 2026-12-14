import React, { useEffect, useState } from 'react'
import {
  ChevronDown,
  Copy,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  ListChecks,
  Minimize2,
  Network,
  PanelLeft,
  PanelRight,
  Settings,
  SquarePen,
  Trash2
} from 'lucide-react'
import { useAgentStore, type InspectorTabKey } from '@renderer/store/useAgentStore'
import { basename, copyText, cx, normalizePath } from '@renderer/lib/format'
import {
  IconButton,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSurface,
  StatusDot,
  useDropdown
} from '@renderer/components/common/ui'
import { MODE_META, webPendingLabel } from '@renderer/components/common/modes'

const PaneToggle: React.FC<{
  tab: InspectorTabKey
  icon: React.ReactNode
  label: string
  badge?: number | string
  dot?: 'accent' | 'warn' | 'err' | 'ok'
  className?: string
}> = ({ tab, icon, label, badge, dot, className }) => {
  const inspectorOpen = useAgentStore((s) => s.inspectorOpen)
  const inspectorTab = useAgentStore((s) => s.inspectorTab)
  const toggleInspectorTab = useAgentStore((s) => s.toggleInspectorTab)
  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)
  const active = inspectorOpen && inspectorTab === tab

  return (
    <IconButton
      size="sm"
      active={active}
      dot={dot}
      badge={badge}
      className={className}
      title={label}
      onClick={() => {
        if (tab === 'live' && !active) {
          openLiveViewForTarget()
          return
        }
        toggleInspectorTab(tab)
      }}
    >
      {icon}
    </IconButton>
  )
}

/**
 * Main column header — session title + quick context on the left,
 * pane toggles (artifacts / swarm / changes / tasks / live) on the right.
 */
export const TopBar: React.FC = () => {
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const accounts = useAgentStore((s) => s.accounts)
  const checkingLoginIds = useAgentStore(s => s.checkingLoginIds)
  const checkingLogin = checkingLoginIds.length > 0
  const pendingWeb = webPendingLabel(accounts)
  const liveSlots = useAgentStore((s) => s.liveSlots)
  const captchaAlerts = useAgentStore((s) => s.captchaAlerts)
  const sidebarCollapsed = useAgentStore((s) => s.sidebarCollapsed)
  const inspectorOpen = useAgentStore((s) => s.inspectorOpen)
  const activeConversation = useAgentStore((s) => s.activeConversation)
  const activeConversationId = useAgentStore((s) => s.activeConversationId)
  const currentMode = useAgentStore((s) => s.currentMode)
  const artifacts = useAgentStore((s) => s.artifacts)
  const snapshots = useAgentStore((s) => s.snapshots)
  const tasks = useAgentStore((s) => s.tasks)
  const schedules = useAgentStore((s) => s.schedules)
  const swarm = useAgentStore((s) => s.swarm)
  const unreadArtifactNotice = useAgentStore((s) => s.unreadArtifactNotice)

  const setSidebarCollapsed = useAgentStore((s) => s.setSidebarCollapsed)
  const setInspectorOpen = useAgentStore((s) => s.setInspectorOpen)
  const selectWorkspace = useAgentStore((s) => s.selectWorkspace)
  const compactCurrentConversation = useAgentStore((s) => s.compactCurrentConversation)
  const openSettings = useAgentStore((s) => s.openSettings)
  const createNewConversation = useAgentStore((s) => s.createNewConversation)
  const removeConversation = useAgentStore((s) => s.removeConversation)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const pushToast = useAgentStore((s) => s.pushToast)

  const moreMenu = useDropdown<HTMLDivElement>()
  const [confirmDelete, setConfirmDelete] = useState(false)

  useEffect(() => {
    if (!moreMenu.open) setConfirmDelete(false)
  }, [moreMenu.open])

  const readyAccountsCount = accounts.filter((a) => a.status === 'ready' && !checkingLoginIds.includes(a.id)).length
  const busySlotsCount = liveSlots.filter((s) => s.busy).length
  const hasCaptchaWarning = captchaAlerts.length > 0 || accounts.some((a) => a.status === 'captcha_required')

  const pendingApproval = artifacts.some((a) => a.requestFeedback && !a.approved)
  const runningTaskCount = tasks.filter((t) => t.status === 'running').length
  const activeScheduleCount = schedules.filter((j) => j.status === 'active').length
  const taskBadge = runningTaskCount + activeScheduleCount

  const title = activeConversation?.title?.trim() || (activeConversationId ? '未命名会话' : '新会话')
  const wsFull = workspacePath ? normalizePath(workspacePath) : ''
  const modeMeta = MODE_META[currentMode]

  return (
    <header
      className={cx(
        '@container gda-drag-region h-10 shrink-0 flex items-center gap-1 pl-2 pr-2 select-none z-20 border-b border-line/70',
        !inspectorOpen && 'gda-wco-pad'
      )}
    >
      {/* ---------- Left: sidebar controls + session title ---------- */}
      <div className="gda-no-drag flex items-center gap-0.5 min-w-0 flex-1">
        {sidebarCollapsed && (
          <>
            <IconButton size="sm" onClick={() => setSidebarCollapsed(false)} title="展开侧边栏 (Ctrl+B)">
              <PanelLeft className="w-4 h-4" />
            </IconButton>
            <IconButton size="sm" onClick={() => void createNewConversation()} title="新建 Agent 任务 (Ctrl+N)">
              <SquarePen className="w-4 h-4" />
            </IconButton>
            <span className="w-px h-4 bg-line mx-1 shrink-0" />
          </>
        )}

        <div ref={moreMenu.rootRef} className="relative min-w-0">
          <button
            type="button"
            onClick={moreMenu.toggle}
            className={cx(
              'flex items-center gap-1.5 h-7 pl-2 pr-1.5 rounded-lg min-w-0 max-w-full transition-colors',
              moreMenu.open ? 'bg-fg/[0.07]' : 'hover:bg-fg/[0.05]'
            )}
            title={title}
          >
            <span className="gda-conv-title text-[13px] font-medium text-fg truncate">{title}</span>
            <ChevronDown
              className={cx('w-3.5 h-3.5 text-fg-4 shrink-0 transition-transform', moreMenu.open && 'rotate-180')}
            />
          </button>

          {moreMenu.open && (
            <MenuSurface placement="bottom-start" width={268}>
              <MenuLabel>会话</MenuLabel>
              <MenuItem
                icon={<SquarePen className="w-4 h-4" />}
                label="新建 Agent 任务"
                shortcut="Ctrl N"
                onClick={() => {
                  moreMenu.close()
                  void createNewConversation()
                }}
              />
              <MenuItem
                icon={MODE_META.chat.icon}
                label="新建聊天"
                shortcut="Ctrl Shift N"
                onClick={() => {
                  moreMenu.close()
                  void createNewConversation({ mode: 'chat' })
                }}
              />
              <MenuItem
                icon={<Minimize2 className="w-4 h-4" />}
                label="压缩上下文 /compact"
                disabled={!activeConversationId || currentMode === 'chat'}
                onClick={() => {
                  moreMenu.close()
                  void compactCurrentConversation()
                }}
              />
              <MenuItem
                icon={<Copy className="w-4 h-4" />}
                label="复制会话 ID"
                disabled={!activeConversationId}
                onClick={() => {
                  moreMenu.close()
                  if (activeConversationId) {
                    void copyText(activeConversationId).then(() => pushToast('success', '已复制会话 ID'))
                  }
                }}
              />
              <MenuSeparator />
              <MenuLabel>工作区</MenuLabel>
              <MenuItem
                icon={<FolderOpen className="w-4 h-4" />}
                label="在资源管理器中打开"
                description={wsFull || '未绑定工作区'}
                disabled={!workspacePath}
                onClick={() => {
                  moreMenu.close()
                  if (workspacePath) void openFileExternal(workspacePath)
                }}
              />
              <MenuItem
                icon={<Folder className="w-4 h-4" />}
                label="切换工作区…"
                disabled={currentMode === 'chat'}
                onClick={() => {
                  moreMenu.close()
                  void selectWorkspace()
                }}
              />
              <MenuSeparator />
              <MenuItem
                icon={<Settings className="w-4 h-4" />}
                label="设置"
                shortcut="Ctrl ,"
                onClick={() => {
                  moreMenu.close()
                  openSettings('general')
                }}
              />
              {activeConversationId && (
                <MenuItem
                  icon={<Trash2 className="w-4 h-4" />}
                  label={confirmDelete ? '再次点击确认删除' : '删除会话'}
                  danger
                  onClick={() => {
                    if (!confirmDelete) {
                      setConfirmDelete(true)
                      return
                    }
                    moreMenu.close()
                    void removeConversation(activeConversationId)
                  }}
                />
              )}
            </MenuSurface>
          )}
        </div>

        {currentMode !== 'chat' && <button
          type="button"
          onClick={() => {
            if (!activeConversation?.isolation) void selectWorkspace()
          }}
          className="@max-[560px]:hidden inline-flex items-center gap-1.5 h-6 px-1.5 rounded-md text-[12px] text-fg-3 hover:text-fg hover:bg-fg/[0.05] transition-colors min-w-0 shrink"
          title={
            activeConversation?.isolation
              ? `${wsFull}\n对话在独立分支里：先合并或丢弃分支，才能换文件夹`
              : activeConversation?.scratch
                ? '这个对话没有选文件夹（临时对话）\n点击给它选一个文件夹'
                : wsFull
                  ? `${wsFull}${(activeConversation?.extraFolders ?? []).map((f) => `\n+ ${normalizePath(f)}`).join('')}\n点击切换工作区`
                  : '选择本地工作区'
          }
        >
          <Folder className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate max-w-[180px]">
            {activeConversation?.scratch ? '临时对话' : workspacePath ? basename(workspacePath) : '选择工作区'}
          </span>
          {(activeConversation?.extraFolders?.length ?? 0) > 0 && (
            <span className="text-fg-4">+{activeConversation!.extraFolders!.length}</span>
          )}
        </button>}

        {currentMode !== 'normal' && (
          <span
            className="@max-[640px]:hidden inline-flex items-center gap-1 h-[22px] px-1.5 rounded-md bg-accent/10 text-accent text-[11.5px] shrink-0"
            title={modeMeta.hint}
          >
            {modeMeta.icon}
            <span>{modeMeta.short}</span>
          </span>
        )}
      </div>

      {/* ---------- Right: account pill + pane toggles ---------- */}
      <div className="gda-no-drag flex items-center gap-0.5 shrink-0">
        <button
          type="button"
          onClick={() => openSettings('accounts')}
          className={cx(
            '@max-[720px]:hidden inline-flex items-center gap-1.5 h-7 px-2 mr-1 rounded-lg text-[12px] transition-colors',
            hasCaptchaWarning ? 'bg-err/10 text-err' : 'text-fg-3 hover:text-fg hover:bg-fg/[0.05]'
          )}
          title={`Google 多账号池 · ${readyAccountsCount}/${accounts.length} 就绪 · 活跃槽位 ${busySlotsCount}/${liveSlots.length}`}
        >
          <StatusDot
            tone={hasCaptchaWarning ? 'err' : readyAccountsCount > 0 ? 'ok' : 'warn'}
            pulse={hasCaptchaWarning || (checkingLogin && !readyAccountsCount)}
          />
          <span>
            {hasCaptchaWarning
              ? '需人工验证'
              : checkingLogin && !readyAccountsCount ? '正在核对登录…'
              : !readyAccountsCount && pendingWeb ? pendingWeb
                : `${readyAccountsCount}/${accounts.length} ${readyAccountsCount > 0 ? '就绪' : '未登录'}`}
          </span>
          {busySlotsCount > 0 && (
            <span className="text-fg-4 tabular-nums border-l border-line pl-1.5">{busySlotsCount} 活跃</span>
          )}
        </button>

        {currentMode !== 'chat' && <IconButton
          size="sm"
          className="@max-[480px]:hidden"
          onClick={() => void compactCurrentConversation()}
          disabled={!activeConversationId}
          title="压缩当前会话上下文 (/compact)"
        >
          <Minimize2 className="w-4 h-4" />
        </IconButton>}

        <span className="@max-[480px]:hidden w-px h-4 bg-line mx-1" />

        <PaneToggle
          tab="artifacts"
          label={pendingApproval ? '工件 · 有计划待审批' : '工件与计划'}
          icon={<FileText className="w-4 h-4" />}
          dot={pendingApproval || unreadArtifactNotice ? 'accent' : undefined}
          className="@max-[420px]:hidden"
        />
        <PaneToggle
          tab="swarm"
          label={swarm ? `Swarm 协作看板 · #${swarm.headSeq}` : 'Swarm 协作看板'}
          icon={<Network className="w-4 h-4" />}
          dot={swarm ? 'ok' : undefined}
          className="@max-[420px]:hidden"
        />
        <PaneToggle
          tab="snapshots"
          label={`文件变更 · ${snapshots.length}`}
          icon={<FileDiff className="w-4 h-4" />}
          badge={snapshots.length > 0 ? snapshots.length : undefined}
          className="@max-[420px]:hidden"
        />
        <PaneToggle
          tab="tasks"
          label={`后台任务与定时 · ${taskBadge}`}
          icon={<ListChecks className="w-4 h-4" />}
          badge={taskBadge > 0 ? taskBadge : undefined}
          className="@max-[420px]:hidden"
        />
        <PaneToggle
          tab="live"
          label="实况 Gemini Web"
          icon={<Globe className="w-4 h-4" />}
          dot={busySlotsCount > 0 ? 'ok' : undefined}
          className="@max-[420px]:hidden"
        />

        <span className="w-px h-4 bg-line mx-1" />

        <IconButton
          size="sm"
          active={inspectorOpen}
          onClick={() => setInspectorOpen(!inspectorOpen)}
          title={inspectorOpen ? '收起右侧面板 (Ctrl+J)' : '展开右侧面板 (Ctrl+J)'}
        >
          <PanelRight className="w-4 h-4" />
        </IconButton>
      </div>
    </header>
  )
}

/** Alias kept for readability in the new shell */
export const MainHeader = TopBar
