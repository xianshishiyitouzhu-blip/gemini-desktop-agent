import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  BookOpen,
  CornerDownLeft,
  FileDiff,
  FileText,
  Folder,
  GitBranch,
  Globe,
  Keyboard,
  ListChecks,
  ListTodo,
  MessageSquare,
  MessageSquareText,
  Minimize2,
  Monitor,
  Moon,
  Network,
  PanelLeft,
  PanelRight,
  Plug,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  Shield,
  SquarePen,
  Sun,
  Users
} from 'lucide-react'
import type { MessageSearchHit, SlashCommandMode } from '@shared/index'
import { MODE_CYCLE, useAgentStore } from '@renderer/store/useAgentStore'
import { basename, cx, formatRelativeTime } from '@renderer/lib/format'
import { projectFolderOf } from '@renderer/lib/branches'
import { DialogShell, Kbd, SparkSpinner } from '@renderer/components/common/ui'
import { MODE_META } from '@renderer/components/common/modes'
import { ALL_SKINS, modeLabel } from '@renderer/lib/skins'

interface PaletteItem {
  id: string
  group: string
  label: string
  hint?: string
  keywords?: string
  icon: React.ReactNode
  shortcut?: string
  right?: React.ReactNode
  run: () => void
}

export const CommandPalette: React.FC = () => {
  const open = useAgentStore((s) => s.paletteOpen)
  const setPaletteOpen = useAgentStore((s) => s.setPaletteOpen)

  const conversations = useAgentStore((s) => s.conversations)
  const activeConversationId = useAgentStore((s) => s.activeConversationId)
  const runningByConv = useAgentStore((s) => s.runningByConv)
  const sidebarCollapsed = useAgentStore((s) => s.sidebarCollapsed)
  const inspectorOpen = useAgentStore((s) => s.inspectorOpen)
  const currentMode = useAgentStore((s) => s.currentMode)
  const themePref = useAgentStore((s) => s.themePref)
  const resolvedTheme = useAgentStore((s) => s.resolvedTheme)
  const resolvedSkin = useAgentStore((s) => s.resolvedSkin)
  const accounts = useAgentStore((s) => s.accounts)

  const createNewConversation = useAgentStore((s) => s.createNewConversation)
  const selectConversation = useAgentStore((s) => s.selectConversation)
  const selectWorkspace = useAgentStore((s) => s.selectWorkspace)
  const isolateNew = useAgentStore((s) => s.isolateNewConversation)
  const setIsolateNew = useAgentStore((s) => s.setIsolateNewConversation)
  const openSettings = useAgentStore((s) => s.openSettings)
  const setSidebarCollapsed = useAgentStore((s) => s.setSidebarCollapsed)
  const setInspectorOpen = useAgentStore((s) => s.setInspectorOpen)
  const setInspectorTab = useAgentStore((s) => s.setInspectorTab)
  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)
  const compactCurrentConversation = useAgentStore((s) => s.compactCurrentConversation)
  const setThemePref = useAgentStore((s) => s.setThemePref)
  const pickSkin = useAgentStore((s) => s.pickSkin)
  const syncWebModels = useAgentStore((s) => s.syncWebModels)
  const refreshAccounts = useAgentStore((s) => s.refreshAccounts)
  const refreshCustomizations = useAgentStore((s) => s.refreshCustomizations)
  const setMode = useAgentStore((s) => s.setMode)
  const openOverview = useAgentStore((s) => s.openOverview)
  const searchMessages = useAgentStore((s) => s.searchMessages)
  const jumpToMessage = useAgentStore((s) => s.jumpToMessage)

  const [query, setQuery] = useState('')
  const [messageHits, setMessageHits] = useState<{ query: string; hits: MessageSearchHit[] }>({ query: '', hits: [] })

  // What was said in past conversations (two characters or more)
  useEffect(() => {
    const q = query.trim()
    if (!open || q.length < 2) {
      setMessageHits({ query: '', hits: [] })
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void searchMessages(q).then((hits) => {
        if (!cancelled) setMessageHits({ query: q, hits })
      })
    }, 160)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [open, query, searchMessages])
  const [activeIdx, setActiveIdx] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) {
      setQuery('')
      setActiveIdx(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [open])

  const close = () => setPaletteOpen(false)
  const runAndClose = (fn: () => void) => () => {
    close()
    fn()
  }

  const items = useMemo<PaletteItem[]>(() => {
    const readyAccount = accounts.find((a) => a.status === 'ready') ?? accounts[0]

    const actions: PaletteItem[] = [
      {
        id: 'new',
        group: '操作',
        label: '新建 Agent 任务',
        icon: <SquarePen className="w-4 h-4" />,
        shortcut: 'Ctrl N',
        run: runAndClose(() => void createNewConversation())
      },
      {
        id: 'new-chat',
        group: '操作',
        label: '新建聊天',
        keywords: 'gemini chat 普通聊天 纯聊天',
        icon: MODE_META.chat.icon,
        shortcut: 'Ctrl Shift N',
        run: runAndClose(() => void createNewConversation({ mode: 'chat' }))
      },
      {
        id: 'workspace',
        group: '操作',
        label: '切换工作区…',
        keywords: 'workspace folder 目录',
        icon: <Folder className="w-4 h-4" />,
        run: runAndClose(() => void selectWorkspace())
      },
      {
        id: 'isolate-new',
        group: '操作',
        label: isolateNew ? '新对话不再开独立分支' : '新对话开在独立分支',
        hint: isolateNew ? '现在：开' : '现在：关',
        keywords: 'branch worktree 分支 副本 隔离',
        icon: <GitBranch className="w-4 h-4" />,
        run: runAndClose(() => setIsolateNew(!isolateNew))
      },
      {
        id: 'compact',
        group: '操作',
        label: '压缩当前会话上下文',
        keywords: '/compact',
        icon: <Minimize2 className="w-4 h-4" />,
        run: runAndClose(() => void compactCurrentConversation())
      },
      {
        id: 'sync-models',
        group: '操作',
        label: '同步网页端模型列表',
        keywords: 'model gemini',
        icon: <RefreshCw className="w-4 h-4" />,
        run: runAndClose(() => void syncWebModels(readyAccount?.id, false))
      },
      {
        id: 'refresh-accounts',
        group: '操作',
        label: '刷新账号状态',
        icon: <Users className="w-4 h-4" />,
        run: runAndClose(() => void refreshAccounts())
      },
      {
        id: 'reload-ext',
        group: '操作',
        label: '热重载 MCP / Skills / Rules',
        icon: <Plug className="w-4 h-4" />,
        run: runAndClose(() => void refreshCustomizations())
      },
      ...MODE_CYCLE.map<PaletteItem>((m: SlashCommandMode) => ({
        id: `mode-${m}`,
        group: '模式',
        label: `切换到${MODE_META[m].label}`,
        hint: MODE_META[m].hint,
        keywords: `${m} ${MODE_META[m].short}`,
        icon: MODE_META[m].icon,
        right: currentMode === m ? <span className="text-[11px] text-accent">当前</span> : undefined,
        run: runAndClose(() => setMode(m))
      })),
      {
        id: 'task-overview',
        group: '视图',
        label: '打开任务总览',
        hint: '所有对话在做什么、哪些在等你',
        keywords: 'overview tasks running waiting 总览 运行 等待 通知',
        icon: <ListTodo className="w-4 h-4" />,
        shortcut: 'Ctrl Shift O',
        run: runAndClose(() => openOverview())
      },
      {
        id: 'toggle-sidebar',
        group: '视图',
        label: sidebarCollapsed ? '显示侧边栏' : '隐藏侧边栏',
        icon: <PanelLeft className="w-4 h-4" />,
        shortcut: 'Ctrl B',
        run: runAndClose(() => setSidebarCollapsed(!sidebarCollapsed))
      },
      {
        id: 'toggle-inspector',
        group: '视图',
        label: inspectorOpen ? '隐藏右侧面板' : '显示右侧面板',
        icon: <PanelRight className="w-4 h-4" />,
        shortcut: 'Ctrl J',
        run: runAndClose(() => setInspectorOpen(!inspectorOpen))
      },
      {
        id: 'tab-artifacts',
        group: '视图',
        label: '打开工件与计划',
        keywords: 'artifacts plan',
        icon: <FileText className="w-4 h-4" />,
        run: runAndClose(() => setInspectorTab('artifacts'))
      },
      {
        id: 'tab-swarm',
        group: '视图',
        label: '打开 Swarm 协作看板',
        icon: <Network className="w-4 h-4" />,
        run: runAndClose(() => setInspectorTab('swarm'))
      },
      {
        id: 'tab-snapshots',
        group: '视图',
        label: '打开文件变更',
        keywords: 'snapshots diff rollback undo 快照 回滚 撤销',
        icon: <FileDiff className="w-4 h-4" />,
        run: runAndClose(() => setInspectorTab('snapshots'))
      },
      {
        id: 'tab-tasks',
        group: '视图',
        label: '打开后台任务与定时',
        keywords: 'tasks cron timer powershell',
        icon: <ListChecks className="w-4 h-4" />,
        run: runAndClose(() => setInspectorTab('tasks'))
      },
      {
        id: 'tab-live',
        group: '视图',
        label: '打开实况 Gemini Web',
        keywords: 'live web browser',
        icon: <Globe className="w-4 h-4" />,
        run: runAndClose(() => openLiveViewForTarget())
      },
      {
        id: 'theme-system',
        group: '外观',
        label: '主题：跟随系统',
        keywords: 'theme',
        icon: <Monitor className="w-4 h-4" />,
        right: themePref === 'system' ? <span className="text-[11px] text-accent">当前</span> : undefined,
        run: runAndClose(() => setThemePref('system'))
      },
      {
        id: 'theme-light',
        group: '外观',
        label: '主题：浅色',
        keywords: 'theme light',
        icon: <Sun className="w-4 h-4" />,
        right: themePref === 'light' ? <span className="text-[11px] text-accent">当前</span> : undefined,
        run: runAndClose(() => setThemePref('light'))
      },
      {
        id: 'theme-dark',
        group: '外观',
        label: '主题：深色',
        keywords: 'theme dark',
        icon: <Moon className="w-4 h-4" />,
        right: themePref === 'dark' ? <span className="text-[11px] text-accent">当前</span> : undefined,
        run: runAndClose(() => setThemePref('dark'))
      },
      // One entry per style; picking one shows it at once (a style of the other mode fixes the theme)
      ...ALL_SKINS.map<PaletteItem>((skin) => {
        const current = skin.mode === resolvedTheme && skin.id === resolvedSkin
        return {
          id: `skin-${skin.mode}-${skin.id}`,
          group: '外观',
          label: `切换外观：${skin.fullName}`,
          hint: `${modeLabel(skin.mode)} · ${skin.desc}`,
          keywords: `skin style theme appearance 风格 外观 皮肤 换肤 配色 ${skin.id} ${skin.name}`,
          icon: (
            <span
              className="w-3.5 h-3.5 mx-[1px] rounded-full border border-line-strong"
              style={{ background: skin.preview.accent }}
            />
          ),
          right: current ? <span className="text-[11px] text-accent">当前</span> : undefined,
          run: runAndClose(() => pickSkin(skin.mode, skin.id, { applyNow: true }))
        }
      }),
      { id: 's-general', group: '设置', label: '设置：通用', icon: <Settings className="w-4 h-4" />, shortcut: 'Ctrl ,', run: () => openSettings('general') },
      { id: 's-accounts', group: '设置', label: '设置：Google 账号', icon: <Users className="w-4 h-4" />, run: () => openSettings('accounts') },
      { id: 's-policy', group: '设置', label: '设置：防封策略', icon: <Shield className="w-4 h-4" />, run: () => openSettings('policy') },
      { id: 's-mcp', group: '设置', label: '设置：MCP 服务', icon: <Plug className="w-4 h-4" />, run: () => openSettings('mcp') },
      { id: 's-skills', group: '设置', label: '设置：技能 Skills', icon: <BookOpen className="w-4 h-4" />, run: () => openSettings('skills') },
      { id: 's-rules', group: '设置', label: '设置：规则 Rules', icon: <ScrollText className="w-4 h-4" />, run: () => openSettings('rules') },
      { id: 's-shortcuts', group: '设置', label: '设置：快捷键', icon: <Keyboard className="w-4 h-4" />, run: () => openSettings('shortcuts') }
    ]

    const sessions: PaletteItem[] = [...conversations]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => ({
        id: `conv-${c.id}`,
        group: '会话',
        label: c.title?.trim() || '未命名会话',
        hint: projectFolderOf(c) ? `${basename(projectFolderOf(c))}${c.isolation ? ' · 独立分支' : ''}` : c.scratch ? '临时对话' : '未绑定工作区',
        keywords: `${projectFolderOf(c)} ${c.mode}`,
        icon: runningByConv[c.id] ? <SparkSpinner size={14} /> : <MessageSquare className="w-4 h-4" />,
        right: (
          <span className={cx('text-[11px]', c.id === activeConversationId ? 'text-accent' : 'text-fg-4')}>
            {c.id === activeConversationId ? '当前' : formatRelativeTime(c.updatedAt)}
          </span>
        ),
        run: runAndClose(() => void selectConversation(c.id))
      }))

    const q = query.trim().toLowerCase()
    if (!q) {
      // Without a query: recent sessions first, then all actions
      return [...sessions.slice(0, 6), ...actions]
    }
    const match = (it: PaletteItem) =>
      `${it.label} ${it.hint ?? ''} ${it.keywords ?? ''} ${it.group}`.toLowerCase().includes(q)
    const titleOf = new Map(conversations.map((c) => [c.id, c.title?.trim() || '未命名会话']))
    const found: PaletteItem[] =
      messageHits.query === query.trim()
        ? messageHits.hits
            .filter((h) => titleOf.has(h.conversationId))
            .slice(0, 20)
            .map((h) => ({
              id: `msg-${h.messageId}`,
              group: '消息内容',
              label: h.snippet,
              hint: `${titleOf.get(h.conversationId)} · ${h.role === 'user' ? '你说' : 'Agent'}`,
              icon: <MessageSquareText className="w-4 h-4" />,
              right: <span className="text-[11px] text-fg-4 whitespace-nowrap">{formatRelativeTime(h.createdAt)}</span>,
              run: runAndClose(() => void jumpToMessage(h.conversationId, h.messageId))
            }))
        : []
    return [...sessions.filter(match), ...found, ...actions.filter(match)]
  }, [
    messageHits,
    query,
    conversations,
    activeConversationId,
    runningByConv,
    sidebarCollapsed,
    inspectorOpen,
    currentMode,
    themePref,
    resolvedTheme,
    resolvedSkin,
    accounts,
    isolateNew
  ])

  useEffect(() => {
    setActiveIdx(0)
  }, [query])

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIdx])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => (items.length === 0 ? 0 : (i + 1) % items.length))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => (items.length === 0 ? 0 : (i - 1 + items.length) % items.length))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      items[activeIdx]?.run()
    }
  }

  let lastGroup = ''

  return (
    <DialogShell open={open} onClose={close} align="top" className="w-[min(620px,92vw)] flex flex-col max-h-[64vh]">
      <div className="flex items-center gap-2.5 px-4 h-12 border-b border-line shrink-0">
        <Search className="w-4 h-4 text-fg-3 shrink-0" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="搜索会话、聊过的内容、命令与设置…"
          className="flex-1 min-w-0 bg-transparent text-[14.5px] text-fg placeholder:text-fg-4 outline-none"
        />
        <Kbd>Esc</Kbd>
      </div>

      <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto p-1.5">
        {items.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-fg-4">没有匹配的结果</div>
        ) : (
          items.map((it, idx) => {
            const header = it.group !== lastGroup ? it.group : null
            lastGroup = it.group
            const active = idx === activeIdx
            return (
              <React.Fragment key={it.id}>
                {header && <div className="px-2.5 pt-2.5 pb-1 text-[11px] font-medium text-fg-4">{header}</div>}
                <button
                  type="button"
                  data-idx={idx}
                  onMouseMove={() => setActiveIdx(idx)}
                  onClick={() => it.run()}
                  className={cx(
                    'w-full flex items-center gap-3 h-9 px-2.5 rounded-lg text-left transition-colors',
                    active ? 'bg-fg/[0.07]' : ''
                  )}
                >
                  <span className={cx('shrink-0 flex items-center', active ? 'text-fg' : 'text-fg-3')}>{it.icon}</span>
                  <span className="min-w-0 truncate text-[13.5px] text-fg">{it.label}</span>
                  {it.hint && <span className="min-w-0 truncate text-[12px] text-fg-4">{it.hint}</span>}
                  <span className="flex-1" />
                  {it.right}
                  {it.shortcut && <Kbd>{it.shortcut}</Kbd>}
                  {active && <CornerDownLeft className="w-3.5 h-3.5 text-fg-4 shrink-0" />}
                </button>
              </React.Fragment>
            )
          })
        )}
      </div>

      <div className="shrink-0 h-9 px-4 border-t border-line flex items-center gap-3 text-[11.5px] text-fg-4">
        <span className="flex items-center gap-1">
          <Kbd>↑↓</Kbd> 选择
        </span>
        <span className="flex items-center gap-1">
          <Kbd>Enter</Kbd> 执行
        </span>
        <span className="flex-1" />
        <span>{conversations.length} 个会话</span>
      </div>
    </DialogShell>
  )
}
