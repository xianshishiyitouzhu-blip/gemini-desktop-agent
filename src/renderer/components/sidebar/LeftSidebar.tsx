import React, { useEffect, useMemo, useState } from 'react'
import {
  Blocks,
  ChevronRight,
  Folder,
  GitBranch,
  Globe,
  ListFilter,
  ListTodo,
  MessageCircle,
  Network,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  SquareTerminal,
  Trash2,
  X
} from 'lucide-react'
import { parseModelSpec, type ConversationSummary, type SwarmMemberState } from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { basename, cx, formatRelativeTime, normalizePath } from '@renderer/lib/format'
import { branchLabelOf, projectFolderOf } from '@renderer/lib/branches'
import { BrandMark, IconButton, Kbd, SparkSpinner, StatusDot } from '@renderer/components/common/ui'
import { MODE_META, webPendingLabel } from '@renderer/components/common/modes'

const SWARM_TONE: Record<SwarmMemberState, 'ok' | 'warn' | 'idle' | 'err'> = {
  working: 'ok',
  waiting: 'warn',
  stopped: 'idle',
  killed: 'err'
}

const UNBOUND_GROUP_KEY = '__unbound__'

interface WorkspaceGroup {
  key: string
  label: string
  fullPath: string
  conversations: ConversationSummary[]
  latest: number
}

function sortByUpdatedDesc(list: ConversationSummary[]): ConversationSummary[] {
  return list
    .slice()
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
}

const NavRow: React.FC<{
  icon: React.ReactNode
  label: string
  right?: React.ReactNode
  active?: boolean
  onClick: () => void
  title?: string
}> = ({ icon, label, right, active, onClick, title }) => (
  <button
    type="button"
    onClick={onClick}
    title={title}
    className={cx(
      'w-full h-8 flex items-center gap-2.5 px-2 rounded-lg text-[13px] transition-colors',
      active ? 'bg-fg/[0.08] text-fg' : 'text-fg-2 hover:bg-fg/[0.05] hover:text-fg'
    )}
  >
    <span className="w-4 flex items-center justify-center text-fg-3 shrink-0">{icon}</span>
    <span className="flex-1 text-left truncate">{label}</span>
    {right}
  </button>
)

const SessionRow: React.FC<{
  conv: ConversationSummary
  active: boolean
  running: boolean
  hasError: boolean
  /** An approval or a question waits for the user */
  waiting: boolean
  /** The run ended and the user has not looked at it yet */
  unread: boolean
  pinned: boolean
  onSelect: () => void
  onTogglePin: () => void
  onDelete: () => void
}> = ({ conv, active, running, hasError, waiting, unread, pinned, onSelect, onTogglePin, onDelete }) => {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const modelLabel = parseModelSpec(conv.model).pillLabel
  const modeMeta = conv.mode !== 'normal' ? MODE_META[conv.mode] : null

  return (
    <div
      onClick={onSelect}
      onMouseLeave={() => setConfirmDelete(false)}
      title={`${conv.title || '新会话'}\n${modelLabel}${conv.mode !== 'normal' ? ` · /${conv.mode}` : ''}\n${
        normalizePath(projectFolderOf(conv)) || (conv.scratch ? '临时对话（没有文件夹）' : '未绑定工作区')
      }${conv.isolation ? `\n独立分支：${branchLabelOf(conv)}` : ''}`}
      data-active={active ? 'true' : undefined}
      className={cx(
        'gda-session group relative h-8 flex items-center gap-2 pl-2 pr-1.5 rounded-lg cursor-pointer transition-colors',
        active ? 'bg-fg/[0.08] text-fg' : 'text-fg-2 hover:bg-fg/[0.05] hover:text-fg'
      )}
    >
      <span className="w-4 flex items-center justify-center shrink-0 text-fg-4">
        {waiting ? (
          <span title="在等你处理" className="flex">
            <StatusDot tone="warn" pulse />
          </span>
        ) : running ? (
          <SparkSpinner size={13} />
        ) : hasError ? (
          <StatusDot tone="err" />
        ) : unread ? (
          <span title="做完了，还没看" className="flex">
            <StatusDot tone="accent" />
          </span>
        ) : modeMeta ? (
          modeMeta.icon
        ) : conv.isolation ? (
          <GitBranch className="w-3.5 h-3.5" />
        ) : null}
      </span>

      <span className="flex-1 min-w-0 truncate text-[13px]">{conv.title || '新会话'}</span>

      <span
        className={cx(
          'text-[11px] text-fg-4 tabular-nums shrink-0',
          'group-hover:hidden',
          confirmDelete && 'hidden'
        )}
      >
        {formatRelativeTime(conv.updatedAt)}
      </span>

      <span className={cx('items-center gap-0.5 shrink-0', confirmDelete ? 'flex' : 'hidden group-hover:flex')}>
        {!confirmDelete && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              onTogglePin()
            }}
            className="w-6 h-6 inline-flex items-center justify-center rounded-md text-fg-3 hover:text-fg hover:bg-fg/[0.08]"
            title={pinned ? '取消置顶' : '置顶'}
          >
            {pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
          </button>
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            if (confirmDelete) {
              setConfirmDelete(false)
              onDelete()
            } else {
              setConfirmDelete(true)
            }
          }}
          className={cx(
            'h-6 inline-flex items-center justify-center rounded-md transition-colors',
            confirmDelete
              ? 'px-2 bg-err/15 text-err text-[11.5px] font-medium'
              : 'w-6 text-fg-3 hover:text-err hover:bg-fg/[0.08]'
          )}
          title={confirmDelete ? '再次点击确认删除' : '删除会话'}
        >
          {confirmDelete ? '删除？' : <Trash2 className="w-3.5 h-3.5" />}
        </button>
      </span>
    </div>
  )
}

export const LeftSidebar: React.FC = () => {
  const sidebarCollapsed = useAgentStore((s) => s.sidebarCollapsed)
  const conversations = useAgentStore((s) => s.conversations)
  const activeConversationId = useAgentStore((s) => s.activeConversationId)
  const runningByConv = useAgentStore((s) => s.runningByConv)
  const runErrorByConv = useAgentStore((s) => s.runErrorByConv)
  const pendingApprovalsByConv = useAgentStore((s) => s.pendingApprovalsByConv)
  const questionsByConv = useAgentStore((s) => s.questionsByConv)
  const recentRuns = useAgentStore((s) => s.recentRuns)
  const openOverview = useAgentStore((s) => s.openOverview)
  const swarm = useAgentStore((s) => s.swarm)
  const subagents = useAgentStore((s) => s.subagents)
  const mcpServers = useAgentStore((s) => s.mcpServers)
  const skills = useAgentStore((s) => s.skills)
  const tasks = useAgentStore((s) => s.tasks)
  const schedules = useAgentStore((s) => s.schedules)
  const accounts = useAgentStore((s) => s.accounts)
  const checkingLoginIds = useAgentStore(s => s.checkingLoginIds)
  const checkingLogin = checkingLoginIds.length > 0
  const pendingWeb = webPendingLabel(accounts)
  const liveSlots = useAgentStore((s) => s.liveSlots)
  const captchaAlerts = useAgentStore((s) => s.captchaAlerts)
  const pinnedConversationIds = useAgentStore((s) => s.pinnedConversationIds)
  const collapsedWorkspaceGroups = useAgentStore((s) => s.collapsedWorkspaceGroups)
  const inspectorOpen = useAgentStore((s) => s.inspectorOpen)
  const inspectorTab = useAgentStore((s) => s.inspectorTab)

  const createNewConversation = useAgentStore((s) => s.createNewConversation)
  const selectConversation = useAgentStore((s) => s.selectConversation)
  const removeConversation = useAgentStore((s) => s.removeConversation)
  const setInspectorTab = useAgentStore((s) => s.setInspectorTab)
  const toggleInspectorTab = useAgentStore((s) => s.toggleInspectorTab)
  const openSettings = useAgentStore((s) => s.openSettings)
  const setSidebarCollapsed = useAgentStore((s) => s.setSidebarCollapsed)
  const setPaletteOpen = useAgentStore((s) => s.setPaletteOpen)
  const togglePinConversation = useAgentStore((s) => s.togglePinConversation)
  const toggleWorkspaceGroup = useAgentStore((s) => s.toggleWorkspaceGroup)
  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)
  const pushToast = useAgentStore((s) => s.pushToast)

  const [query, setQuery] = useState('')
  const [filterOpen, setFilterOpen] = useState(false)
  const searchMessages = useAgentStore((s) => s.searchMessages)
  /** Conversations whose messages contain the query (two characters or more) */
  const [textMatches, setTextMatches] = useState<{ query: string; ids: Set<string> }>({ query: '', ids: new Set() })

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) return
    let cancelled = false
    const timer = setTimeout(() => {
      void searchMessages(q).then((hits) => {
        if (!cancelled) setTextMatches({ query: q, ids: new Set(hits.map((h) => h.conversationId)) })
      })
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query, searchMessages])

  const filteredConversations = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return conversations
    const byText = textMatches.query.toLowerCase() === q ? textMatches.ids : null
    return conversations.filter(
      (c) =>
        c.title.toLowerCase().includes(q) ||
        projectFolderOf(c).toLowerCase().includes(q) ||
        c.mode.toLowerCase().includes(q) ||
        Boolean(byText?.has(c.id))
    )
  }, [conversations, query, textMatches])

  const pinnedList = useMemo(
    () =>
      pinnedConversationIds
        .map((id) => filteredConversations.find((c) => c.id === id))
        .filter((c): c is ConversationSummary => Boolean(c)),
    [pinnedConversationIds, filteredConversations]
  )

  const workspaceGroups = useMemo<WorkspaceGroup[]>(() => {
    const pinnedSet = new Set(pinnedConversationIds)
    const map = new Map<string, WorkspaceGroup>()
    for (const conv of filteredConversations) {
      if (pinnedSet.has(conv.id)) continue
      const full = normalizePath(projectFolderOf(conv)).replace(/\/+$/, '')
      const key = full ? full.toLowerCase() : UNBOUND_GROUP_KEY
      let group = map.get(key)
      if (!group) {
        group = {
          key,
          label: full ? basename(full) : '临时对话（没有文件夹）',
          fullPath: full,
          conversations: [],
          latest: 0
        }
        map.set(key, group)
      }
      group.conversations.push(conv)
      group.latest = Math.max(group.latest, Date.parse(conv.updatedAt) || 0)
    }
    return Array.from(map.values())
      .map((g) => ({ ...g, conversations: sortByUpdatedDesc(g.conversations) }))
      .sort((a, b) => b.latest - a.latest)
  }, [filteredConversations, pinnedConversationIds])

  const orderedSwarmMembers = useMemo(() => {
    if (!swarm) return []
    return swarm.members.slice().sort((a, b) => {
      if (a.role === 'coordinator' && b.role !== 'coordinator') return -1
      if (b.role === 'coordinator' && a.role !== 'coordinator') return 1
      return a.name.localeCompare(b.name)
    })
  }, [swarm])

  if (sidebarCollapsed) return null

  const connectedMcpCount = mcpServers.filter((m) => m.connected).length
  const runningJobs =
    tasks.filter((t) => t.status === 'running').length +
    schedules.filter((s) => s.status === 'active').length
  const readyAccounts = accounts.filter((a) => a.status === 'ready' && !checkingLoginIds.includes(a.id))
  const busySlots = liveSlots.filter((s) => s.busy).length
  const hasCaptcha =
    captchaAlerts.length > 0 || accounts.some((a) => a.status === 'captcha_required')
  const primaryAccount = readyAccounts[0] ?? accounts[0]
  // A previously saved email is not evidence of who is signed in to the live page now.
  const profileLabel = primaryAccount?.label === 'Primary Google Account' ? 'Google 主账号' : primaryAccount?.label
  const avatarLetter = (profileLabel || 'G').trim().charAt(0).toUpperCase()
  const queryActive = query.trim().length > 0

  const knownIds = new Set(conversations.map((c) => c.id))
  const isWaiting = (id: string) => (pendingApprovalsByConv[id]?.length ?? 0) > 0 || Boolean(questionsByConv[id])
  const unreadIds = new Set(recentRuns.filter((r) => !r.seen).map((r) => r.conversationId))
  const waitingCount = conversations.filter((c) => isWaiting(c.id)).length
  const runningCount = Object.keys(runningByConv).filter((id) => runningByConv[id] && knownIds.has(id)).length
  const unreadCount = conversations.filter((c) => unreadIds.has(c.id) && c.id !== activeConversationId).length

  const renderRow = (conv: ConversationSummary) => (
    <SessionRow
      key={conv.id}
      conv={conv}
      active={conv.id === activeConversationId}
      running={Boolean(runningByConv[conv.id])}
      hasError={Boolean(runErrorByConv[conv.id])}
      waiting={isWaiting(conv.id)}
      unread={unreadIds.has(conv.id) && conv.id !== activeConversationId}
      pinned={pinnedConversationIds.includes(conv.id)}
      onSelect={() => void selectConversation(conv.id)}
      onTogglePin={() => togglePinConversation(conv.id)}
      onDelete={() =>
        void removeConversation(conv.id).catch((err) =>
          pushToast('error', `删除会话失败: ${err instanceof Error ? err.message : String(err)}`)
        )
      }
    />
  )

  return (
    <aside className="gda-pane gda-pane-side w-[264px] shrink-0 h-full bg-app border-r border-line flex flex-col select-none overflow-hidden">
      {/* Title row (window drag region) */}
      <div className="gda-drag-region h-10 shrink-0 flex items-center gap-2 pl-3.5 pr-2">
        <span className="gda-logo">
          <BrandMark size={17} />
        </span>
        <span className="gda-brand text-[13.5px] font-semibold tracking-tight text-fg">Gemini Agent</span>
        <div className="flex-1" />
        <IconButton
          size="sm"
          className="gda-no-drag"
          onClick={() => setSidebarCollapsed(true)}
          title="收起侧栏 (Ctrl+B)"
        >
          <PanelLeftClose className="w-4 h-4" />
        </IconButton>
      </div>

      {/* Primary nav */}
      <div className="px-2 pt-1 pb-2 space-y-px shrink-0">
        <button
          type="button"
          onClick={() => void createNewConversation()}
          className="w-full h-8 flex items-center gap-2.5 px-2 rounded-lg text-[13px] font-medium text-fg hover:bg-fg/[0.05] transition-colors"
        >
          <span className="gda-plus-dot w-4 h-4 rounded-full bg-accent text-on-accent flex items-center justify-center shrink-0">
            <Plus className="w-3 h-3" strokeWidth={2.6} />
          </span>
          <span className="flex-1 text-left">新建 Agent 任务</span>
          <Kbd>Ctrl N</Kbd>
        </button>
        <NavRow
          icon={<MessageCircle className="w-4 h-4" />}
          label="新建聊天"
          title="只发送你写的文字与附件，不运行 Agent 工具"
          onClick={() => void createNewConversation({ mode: 'chat' })}
          right={<Kbd>Ctrl Shift N</Kbd>}
        />
        <NavRow
          icon={<Search className="w-4 h-4" />}
          label="搜索与命令"
          onClick={() => setPaletteOpen(true)}
          right={<Kbd>Ctrl K</Kbd>}
        />
        <NavRow
          icon={<ListTodo className="w-4 h-4" />}
          label="任务总览"
          title="所有对话在做什么、哪些在等你 (Ctrl+Shift+O)"
          onClick={openOverview}
          right={
            waitingCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-warn tabular-nums" title="在等你处理">
                <StatusDot tone="warn" pulse />
                {waitingCount}
              </span>
            ) : runningCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-fg-3 tabular-nums" title="正在运行">
                <SparkSpinner size={11} />
                {runningCount}
              </span>
            ) : unreadCount > 0 ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-accent tabular-nums" title="做完了还没看">
                <StatusDot tone="accent" />
                {unreadCount}
              </span>
            ) : undefined
          }
        />
        <NavRow
          icon={<Blocks className="w-4 h-4" />}
          label="MCP 与技能"
          onClick={() => openSettings('mcp')}
          right={
            <span className="text-[11px] text-fg-4 tabular-nums">
              {connectedMcpCount}/{mcpServers.length} · {skills.length}
            </span>
          }
        />
        <NavRow
          icon={<SquareTerminal className="w-4 h-4" />}
          label="后台任务与定时"
          active={inspectorOpen && inspectorTab === 'tasks'}
          onClick={() => toggleInspectorTab('tasks')}
          right={
            runningJobs > 0 ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-ok tabular-nums">
                <StatusDot tone="ok" pulse />
                {runningJobs}
              </span>
            ) : undefined
          }
        />
        <NavRow
          icon={<Globe className="w-4 h-4" />}
          label="实况 Gemini Web"
          active={inspectorOpen && inspectorTab === 'live'}
          onClick={() =>
            inspectorOpen && inspectorTab === 'live'
              ? toggleInspectorTab('live')
              : openLiveViewForTarget()
          }
        />
      </div>

      {/* Scrollable lists */}
      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
        <div className="flex items-center justify-between h-7 px-2 mt-1">
          <span className="text-[11.5px] font-medium text-fg-3">
            会话{conversations.length > 0 ? ` · ${conversations.length}` : ''}
          </span>
          <button
            type="button"
            onClick={() => {
              setFilterOpen((v) => !v)
              if (filterOpen) setQuery('')
            }}
            className={cx(
              'w-6 h-6 inline-flex items-center justify-center rounded-md transition-colors',
              filterOpen || queryActive ? 'text-fg bg-fg/[0.07]' : 'text-fg-4 hover:text-fg hover:bg-fg/[0.06]'
            )}
            title="筛选会话"
          >
            <ListFilter className="w-3.5 h-3.5" />
          </button>
        </div>

        {(filterOpen || queryActive) && (
          <div className="relative px-0.5 mb-1.5">
            <Search className="w-3.5 h-3.5 text-fg-4 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              autoFocus
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setQuery('')
                  setFilterOpen(false)
                }
              }}
              placeholder="按标题、聊过的内容或工作区筛选…"
              className="w-full h-7 pl-7 pr-7 rounded-lg bg-main border border-line focus:border-line-strong outline-none text-[12.5px] text-fg placeholder:text-fg-4"
            />
            {queryActive && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 w-5 h-5 inline-flex items-center justify-center rounded text-fg-4 hover:text-fg"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        )}

        {conversations.length === 0 ? (
          <div className="px-2 py-3 text-[12.5px] text-fg-4 leading-relaxed">
            暂无会话。直接在右侧输入任务即可开始。
          </div>
        ) : filteredConversations.length === 0 ? (
          <div className="px-2 py-3 text-[12.5px] text-fg-4">没有匹配「{query}」的会话</div>
        ) : (
          <div className="space-y-2">
            {pinnedList.length > 0 && (
              <div>
                <div className="h-7 flex items-center gap-1.5 px-2 text-[11.5px] text-fg-4">
                  <Pin className="w-3 h-3" />
                  <span>置顶</span>
                </div>
                <div className="space-y-px">{pinnedList.map(renderRow)}</div>
              </div>
            )}

            {workspaceGroups.map((group) => {
              const collapsed = !queryActive && Boolean(collapsedWorkspaceGroups[group.key])
              const groupRunning = group.conversations.some((c) => runningByConv[c.id])
              return (
                <div key={group.key}>
                  <div
                    className="group/ws h-7 flex items-center gap-1.5 pl-1.5 pr-1 rounded-md text-[11.5px] text-fg-3 hover:text-fg-2 cursor-pointer"
                    onClick={() => toggleWorkspaceGroup(group.key)}
                    title={group.fullPath || '这些对话没有选文件夹，各自在一个临时文件夹里工作'}
                  >
                    <ChevronRight
                      className={cx('w-3 h-3 text-fg-4 transition-transform', !collapsed && 'rotate-90')}
                    />
                    <Folder className="w-3.5 h-3.5 text-fg-4" />
                    <span className="truncate font-medium">{group.label}</span>
                    {collapsed && groupRunning && <SparkSpinner size={11} />}
                    <span className="text-fg-4 tabular-nums">{group.conversations.length}</span>
                    <div className="flex-1" />
                    {group.fullPath && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          void createNewConversation({ workspacePath: group.fullPath })
                        }}
                        className="hidden group-hover/ws:inline-flex w-5 h-5 items-center justify-center rounded text-fg-3 hover:text-fg hover:bg-fg/[0.08]"
                        title={`在 ${group.label} 中新建会话`}
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  {!collapsed && <div className="space-y-px">{group.conversations.map(renderRow)}</div>}
                </div>
              )
            })}
          </div>
        )}

        {/* Swarm nodes */}
        {(orderedSwarmMembers.length > 0 || swarm) && (
          <div className="mt-4">
            <div className="h-7 flex items-center justify-between px-2 text-[11.5px] font-medium text-fg-3">
              <span className="flex items-center gap-1.5">
                <Network className="w-3.5 h-3.5 text-fg-4" />
                Swarm 节点 · {orderedSwarmMembers.length}
              </span>
              {swarm && (
                <button
                  type="button"
                  onClick={() => setInspectorTab('swarm')}
                  className="font-mono text-[11px] text-fg-4 hover:text-fg"
                  title="打开 Swarm 消息板"
                >
                  #{swarm.headSeq}
                </button>
              )}
            </div>
            <div className="space-y-px">
              {orderedSwarmMembers.map((member) => (
                <button
                  key={member.name}
                  type="button"
                  onClick={() => setInspectorTab('swarm')}
                  className="w-full h-7 flex items-center gap-2 px-2 rounded-lg text-[12.5px] text-fg-2 hover:bg-fg/[0.05] hover:text-fg transition-colors"
                  title={`${member.name} · ${member.role} · ${member.workspaceMode}${
                    member.branchName ? ` · ${member.branchName}` : ''
                  }`}
                >
                  <span className="w-4 flex justify-center">
                    <StatusDot tone={SWARM_TONE[member.state]} pulse={member.state === 'working'} />
                  </span>
                  <span className="truncate font-mono text-[12px]">{member.name}</span>
                  {member.role === 'coordinator' && (
                    <span className="text-[10.5px] text-accent">coord</span>
                  )}
                  <span className="ml-auto text-[11px] text-fg-4">{member.state}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {orderedSwarmMembers.length === 0 && !swarm && (
          <div className="mt-4 px-2 text-[11.5px] text-fg-4 leading-relaxed">
            输入 <code className="font-mono text-fg-3">/swarm</code> 启动多代理协作节点
          </div>
        )}

        {/* Subagents */}
        {subagents.length > 0 && (
          <div className="mt-4">
            <div className="h-7 flex items-center px-2 text-[11.5px] font-medium text-fg-3">
              Subagents · {subagents.length}
            </div>
            <div className="space-y-px">
              {subagents.map((sub) => (
                <div
                  key={sub.subagentId}
                  className="h-7 flex items-center gap-2 px-2 rounded-lg text-[12.5px] text-fg-2"
                  title={`${sub.typeName} · ${sub.role} · ${parseModelSpec(sub.model).pillLabel}`}
                >
                  <span className="w-4 flex justify-center">
                    <StatusDot
                      tone={sub.status === 'working' ? 'ok' : sub.status === 'idle' ? 'idle' : 'err'}
                      pulse={sub.status === 'working'}
                    />
                  </span>
                  <span className="truncate font-mono text-[12px]">{sub.typeName}</span>
                  <span className="ml-auto text-[11px] text-fg-4">{sub.status}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Account / settings footer */}
      <div className="shrink-0 border-t border-line p-2 flex items-center gap-1">
        <button
          type="button"
          onClick={() => openSettings('accounts')}
          className="flex-1 min-w-0 flex items-center gap-2.5 p-1.5 rounded-lg hover:bg-fg/[0.05] transition-colors text-left"
          title={`Google 账号池 · ${readyAccounts.length}/${accounts.length} 就绪 · 活跃槽位 ${busySlots}/${liveSlots.length}`}
        >
          <span
            className={cx(
              'relative w-7 h-7 rounded-full flex items-center justify-center text-[12.5px] font-semibold shrink-0',
              hasCaptcha ? 'bg-err/15 text-err' : 'bg-accent/15 text-accent'
            )}
          >
            {avatarLetter}
            <span
              className={cx(
                'absolute -bottom-px -right-px w-2.5 h-2.5 rounded-full border-2 border-app',
                hasCaptcha ? 'bg-err' : readyAccounts.length > 0 ? 'bg-ok' : 'bg-warn'
              )}
            />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[12.5px] text-fg truncate">
              {profileLabel || 'Google 账号池'}
            </span>
            <span className={cx('block text-[11px] truncate', hasCaptcha ? 'text-err' : 'text-fg-3')}>
              {hasCaptcha
                ? '需要人工验证'
                : checkingLogin && !readyAccounts.length ? '正在核对登录…'
                : !readyAccounts.length && pendingWeb ? pendingWeb
                  : `${readyAccounts.length}/${accounts.length} 就绪${busySlots > 0 ? ` · ${busySlots} 活跃` : ''}`}
            </span>
          </span>
        </button>
        <IconButton onClick={() => openSettings('general')} title="设置 (Ctrl+,)">
          <Settings className="w-4 h-4" />
        </IconButton>
      </div>
    </aside>
  )
}
