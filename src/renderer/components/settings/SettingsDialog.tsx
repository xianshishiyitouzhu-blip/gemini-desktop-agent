import React, { useEffect, useMemo, useState } from 'react'
import { version as desktopVersion } from '../../../../package.json'
import {
  Activity,
  Bell,
  BookOpen,
  Brain,
  ChevronRight,
  ExternalLink,
  Folder,
  Globe,
  Keyboard,
  ListChecks,
  Monitor,
  Moon,
  Pin,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Sparkles,
  Sun,
  Trash2,
  Users,
  Wrench
} from 'lucide-react'
import {
  MAX_MEMORY_CHARS,
  type AntiBanPolicyConfig,
  type ApprovalMode,
  type ExecutionPolicySettings,
  type MemoryEntry,
  type MemoryScope,
  type SandboxStatus,
  type SkillSummary
} from '@shared/index'
import { useAgentStore, type SettingsSectionKey } from '@renderer/store/useAgentStore'
import { cx, normalizePath } from '@renderer/lib/format'
import { getAgentApi } from '@renderer/lib/ipcClient'
import { describeUntrusted, summarizeUntrusted } from '@renderer/lib/workspaceTrust'
import {
  Button,
  Chip,
  CloseButton,
  DialogShell,
  Kbd,
  SegmentedControl,
  StatusDot,
  Switch
} from '@renderer/components/common/ui'
import { ACCOUNT_STATUS_META, webPendingLabel } from '@renderer/components/common/modes'
import { ModelEffortSelector } from '@renderer/components/topbar/ModelEffortSelector'
import { SkinPicker } from './SkinPicker'

/* ------------------------------------------------------------------ */
/* Layout helpers                                                      */
/* ------------------------------------------------------------------ */

const NAV: Array<{ key: SettingsSectionKey; label: string; icon: React.ReactNode; group: string }> = [
  { key: 'general', label: '通用', icon: <Settings className="w-4 h-4" />, group: '应用' },
  { key: 'execution', label: '执行权限', icon: <ShieldCheck className="w-4 h-4" />, group: '应用' },
  { key: 'checks', label: '自动检查', icon: <ListChecks className="w-4 h-4" />, group: '应用' },
  { key: 'memory', label: '记忆', icon: <Brain className="w-4 h-4" />, group: '应用' },
  { key: 'notifications', label: '通知', icon: <Bell className="w-4 h-4" />, group: '应用' },
  { key: 'shortcuts', label: '快捷键', icon: <Keyboard className="w-4 h-4" />, group: '应用' },
  { key: 'accounts', label: 'Google 账号', icon: <Users className="w-4 h-4" />, group: '账号' },
  { key: 'policy', label: '防封策略', icon: <Shield className="w-4 h-4" />, group: '账号' },
  { key: 'mcp', label: 'MCP 服务', icon: <Plug className="w-4 h-4" />, group: '扩展' },
  { key: 'skills', label: '技能 Skills', icon: <BookOpen className="w-4 h-4" />, group: '扩展' },
  { key: 'rules', label: '规则 Rules', icon: <ScrollText className="w-4 h-4" />, group: '扩展' }
]

const SECTION_META: Record<SettingsSectionKey, { title: string; desc: React.ReactNode }> = {
  general: { title: '通用', desc: '外观、默认模型与工作区' },
  execution: { title: '执行权限', desc: 'Agent 改文件、跑命令、调用外部工具前，什么时候先停下来问你' },
  checks: { title: '自动检查', desc: 'Agent 改完代码后自动跑检查，把这次新出现的错误交回给它修改' },
  memory: { title: '记忆', desc: 'Agent 在不同对话之间记住的经验：项目怎么跑、你的习惯和偏好' },
  notifications: { title: '通知', desc: 'Agent 做完或需要你的时候，怎么提醒你' },
  shortcuts: { title: '快捷键', desc: '全局与输入框快捷键一览' },
  accounts: {
    title: 'Google 账号',
    desc: (
      <>
        每个账号独占独立持久化 <code className="font-mono">persist:gemini-acct-*</code> 分区，安全支撑{' '}
        <code className="font-mono">/swarm</code> 多路并发
      </>
    )
  },
  policy: { title: '防封策略', desc: '交互节律、并发上限与请求头伪装' },
  mcp: {
    title: 'MCP 服务',
    desc: (
      <>
        自动继承本机 <code className="font-mono">~/.gemini/config</code> 下的 MCP Server
      </>
    )
  },
  skills: { title: '技能 Skills', desc: '工作区、全局与内置技能，可一键引用到输入框' },
  rules: { title: '规则 Rules', desc: '自动注入到系统提示的工作区与全局规则' }
}

const Row: React.FC<{ title: React.ReactNode; desc?: React.ReactNode; children?: React.ReactNode }> = ({
  title,
  desc,
  children
}) => (
  <div className="flex items-center gap-4 py-3.5 border-b border-line last:border-b-0">
    <div className="min-w-0 flex-1">
      <div className="text-[13.5px] text-fg">{title}</div>
      {desc && <div className="text-[12px] text-fg-3 mt-0.5 leading-relaxed">{desc}</div>}
    </div>
    {children && <div className="shrink-0 flex items-center gap-2">{children}</div>}
  </div>
)

const Card: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => (
  <div className={cx('rounded-xl border border-line bg-raised', className)}>{children}</div>
)

const SearchField: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string }> = ({
  value,
  onChange,
  placeholder
}) => (
  <div className="relative flex-1 min-w-[180px]">
    <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-fg-4 pointer-events-none" />
    <input
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      className="w-full h-8 pl-8 pr-3 rounded-lg border border-line bg-main text-[12.5px] text-fg placeholder:text-fg-4 focus:border-fg-4 focus:outline-none"
    />
  </div>
)

const EmptyLine: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="rounded-xl border border-dashed border-line py-10 text-center text-[12.5px] text-fg-4">{children}</div>
)

/* ------------------------------------------------------------------ */
/* Sections                                                            */
/* ------------------------------------------------------------------ */

const GeneralSection: React.FC = () => {
  const themePref = useAgentStore((s) => s.themePref)
  const setThemePref = useAgentStore((s) => s.setThemePref)
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const selectWorkspace = useAgentStore((s) => s.selectWorkspace)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const sidebarCollapsed = useAgentStore((s) => s.sidebarCollapsed)
  const setSidebarCollapsed = useAgentStore((s) => s.setSidebarCollapsed)
  const showAgentWeb = useAgentStore((s) => s.showAgentWeb)
  const setShowAgentWeb = useAgentStore((s) => s.setShowAgentWeb)
  const syncWebModels = useAgentStore((s) => s.syncWebModels)
  const syncingModels = useAgentStore((s) => s.syncingModels)
  const accounts = useAgentStore((s) => s.accounts)
  const readyAccount = accounts.find((a) => a.status === 'ready') ?? accounts[0]

  return (
    <div className="space-y-6">
      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">外观</div>
        <Card className="px-4">
          <Row title="主题" desc="跟随系统，或固定为浅色 / 深色">
            <SegmentedControl
              size="md"
              value={themePref}
              onChange={setThemePref}
              options={[
                { value: 'system', label: (<><Monitor className="w-3.5 h-3.5" />系统</>) },
                { value: 'light', label: (<><Sun className="w-3.5 h-3.5" />浅色</>) },
                { value: 'dark', label: (<><Moon className="w-3.5 h-3.5" />深色</>) }
              ]}
            />
          </Row>
          <div className="py-3.5 border-b border-line">
            <div className="mb-3">
              <div className="text-[13.5px] text-fg">风格</div>
              <div className="text-[12px] text-fg-3 mt-0.5 leading-relaxed">
                点一下立即换上，下次打开还是这套。深色、浅色各记住一套，主题选「系统」时跟着 Windows 自动切换。也可以按
                Ctrl+K 输入「切换外观」。
              </div>
            </div>
            <SkinPicker />
          </div>
          <Row title="显示侧边栏" desc="也可使用 Ctrl+B 切换">
            <Switch checked={!sidebarCollapsed} onChange={(v) => setSidebarCollapsed(!v)} />
          </Row>
          <Row title="新任务自动展开实况网页" desc="普通 Agent 和 /goal 首次发送时显示对应的 Gemini 页面，便于核对收发。关闭后也能后台运行和续做；需要本人验证时会暂停。">
            <Switch checked={showAgentWeb} onChange={setShowAgentWeb} />
          </Row>
        </Card>
      </div>

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">模型</div>
        <Card className="px-4">
          <Row title="默认模型与 Thinking level" desc="新会话及当前会话使用的 Gemini 网页端模型">
            <ModelEffortSelector placement="down" align="end" />
          </Row>
          <Row title="同步网页端模型列表" desc="从已登录账号的 Gemini 网页菜单读取可用模型">
            <Button
              size="sm"
              disabled={syncingModels}
              icon={<RefreshCw className={cx('w-3.5 h-3.5', syncingModels && 'animate-spin')} />}
              onClick={() => void syncWebModels(readyAccount?.id, false)}
            >
              {syncingModels ? '同步中…' : '立即同步'}
            </Button>
          </Row>
        </Card>
      </div>

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">工作区</div>
        <Card className="px-4">
          <Row
            title="当前工作区"
            desc={<span className="font-mono break-all">{workspacePath ? normalizePath(workspacePath) : '未绑定工作区'}</span>}
          >
            {workspacePath && (
              <Button size="sm" variant="ghost" icon={<ExternalLink className="w-3.5 h-3.5" />} onClick={() => void openFileExternal(workspacePath)}>
                打开
              </Button>
            )}
            <Button size="sm" icon={<Folder className="w-3.5 h-3.5" />} onClick={() => void selectWorkspace()}>
              更换…
            </Button>
          </Row>
        </Card>
      </div>
      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">资料与更新</div>
        <Card className="px-4 py-3">
          <div className="text-[13px] font-medium">Gemini Desktop Agent · v{desktopVersion}</div>
          <p className="text-[12px] text-fg-3 mt-1.5 leading-relaxed">
            Windows 免安装版：退出客户端，在启动目录双击 <code>Maintenance.cmd</code>。
            可以检查、备份和恢复会话数据库，或导出不含聊天内容的诊断。项目文件和登录状态需另行保留。
          </p>
          <p className="text-[12px] text-fg-3 mt-1 leading-relaxed">
            只有在维护工具中选择检查或下载更新时才会查询 GitHub 发行页。新版本会保存到 Updates，不会自动安装。
          </p>
        </Card>
      </div>
    </div>
  )
}

const APPROVAL_MODES: Array<{ value: ApprovalMode; title: string; badge?: string; desc: string }> = [
  {
    value: 'strict',
    title: '严格',
    desc: '改文件、运行会改动东西的命令、调用 MCP 工具、操作浏览器前都先问你。适合刚打开的陌生项目。'
  },
  {
    value: 'auto',
    title: '自动',
    badge: '推荐',
    desc: '工作区内改文件、跑常规命令直接执行；写工作区外的文件、危险命令（递归删除、git push / reset --hard、注册表、系统设置、全局安装等）先问你。'
  },
  {
    value: 'full',
    title: '完全放开',
    desc: '除了「总是询问」名单里的命令和 Agent 自身的配置文件（hooks、MCP 配置、全局规则），其余全部直接执行。'
  }
]

const PatternListEditor: React.FC<{
  items: string[]
  placeholder: string
  empty: string
  mono?: boolean
  onChange: (next: string[]) => void
}> = ({ items, placeholder, empty, mono = true, onChange }) => {
  const [draft, setDraft] = useState('')
  const add = (): void => {
    const value = draft.trim()
    if (!value) return
    if (!items.some((it) => it.toLowerCase() === value.toLowerCase())) onChange([...items, value])
    setDraft('')
  }
  return (
    <div className="space-y-2">
      {items.length === 0 ? (
        <div className="text-[12px] text-fg-4 py-1">{empty}</div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {items.map((it) => (
            <span
              key={it}
              className={cx(
                'inline-flex items-center gap-1 max-w-full h-7 pl-2.5 pr-1 rounded-lg border border-line bg-main text-[12px] text-fg-2',
                mono && 'font-mono'
              )}
            >
              <span className="truncate" title={it}>
                {it}
              </span>
              <button
                type="button"
                onClick={() => onChange(items.filter((x) => x !== it))}
                className="w-5 h-5 rounded-md inline-flex items-center justify-center text-fg-4 hover:text-err hover:bg-err/10 shrink-0"
                title="移除"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              add()
            }
          }}
          placeholder={placeholder}
          className={cx(
            'flex-1 h-8 px-3 rounded-lg border border-line bg-main text-[12.5px] text-fg placeholder:text-fg-4 focus:border-fg-4 focus:outline-none',
            mono && 'font-mono'
          )}
        />
        <Button size="sm" disabled={!draft.trim()} icon={<Plus className="w-3.5 h-3.5" />} onClick={add}>
          添加
        </Button>
      </div>
    </div>
  )
}

const SandboxSettings: React.FC<{
  policy: ExecutionPolicySettings
  onPatch: (p: Partial<ExecutionPolicySettings>) => void
}> = ({ policy, onPatch }) => {
  const pushToast = useAgentStore((s) => s.pushToast)
  const [status, setStatus] = useState<SandboxStatus | null>(null)
  const [cleaning, setCleaning] = useState(false)

  const refresh = (): void => {
    void getAgentApi()
      .getSandboxStatus()
      .then(setStatus)
      .catch(() => setStatus(null))
  }
  useEffect(refresh, [])

  const cleanup = async (): Promise<void> => {
    setCleaning(true)
    try {
      const result = await getAgentApi().cleanupSandbox()
      if (result.failed.length > 0) {
        pushToast('error', `有 ${result.failed.length} 个文件夹没能清理：${result.failed.join('、')}`)
      } else {
        pushToast('success', result.cleaned > 0 ? `已清理 ${result.cleaned} 个文件夹的沙箱权限` : '没有需要清理的沙箱权限')
      }
    } catch (err) {
      pushToast('error', `清理失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setCleaning(false)
      refresh()
    }
  }

  const supported = status?.supported ?? true
  const folders = status?.grantedFolders ?? []

  return (
    <div>
      <div className="text-[12px] font-medium text-fg-3 mb-1.5">命令沙箱</div>
      <Card className="px-4">
        <Row
          title="在沙箱里运行 Agent 的命令"
          desc={
            supported
              ? 'Windows 为每个项目分配独立的 AppContainer。命令可改项目文件和专用临时目录，已有的 .git 和应用配置受保护。文件读取也有限制，默认不授予网络权限。'
              : '目前只支持 Windows。'
          }
        >
          <Switch
            checked={supported && policy.sandboxCommands}
            disabled={!supported}
            onChange={(v) => onPatch({ sandboxCommands: v })}
          />
        </Row>
        <div className="py-3.5 space-y-2.5">
          <ul className="text-[12px] text-fg-3 leading-relaxed list-disc pl-4 space-y-1">
            <li>
              删除或移动项目外的文件、目标不明确等操作会单独核对权限。沙箱不替代文件备份。
            </li>
            <li>
              沙箱限制对资源管理器等外部程序的调用。项目里已有的可执行文件（如 .exe）不允许直接覆盖。
            </li>
            <li>
              支持本地 Node、npm、pnpm 和 Python 标准库。依赖联网、特定系统组件或子进程通信的命令可能无法运行。原命令被拦下时，可以拒绝在沙箱外重试。
            </li>
            <li>在沙箱外运行前会先询问，除非已加入下方名单。自动发现的项目测试只在沙箱内运行。</li>
            <li>
              首次运行会为项目配置专用文件权限，并按需准备只读工具副本。文件多时耗时较长。可在下方清理这些权限。
            </li>
          </ul>
          <div className="text-[12px] font-medium text-fg-2 pt-1">总是在沙箱外运行的命令</div>
          <p className="text-[12px] text-fg-3 leading-relaxed">
            按开头匹配，连在一起的命令要每一段都匹配才算。这些命令不受沙箱限制，可以改项目以外的东西。
          </p>
          <PatternListEditor
            items={policy.sandboxBypassCommands}
            placeholder="命令开头，如 pnpm install"
            empty="还没有设置"
            onChange={(next) => onPatch({ sandboxBypassCommands: next })}
          />
          {supported && (
            <div className="pt-1 space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="flex-1 text-[12px] font-medium text-fg-2">加过沙箱权限的文件夹</span>
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={cleaning || folders.length === 0}
                  onClick={() => void cleanup()}
                  title="把沙箱加在这些文件夹上的权限记录全部去掉。之后再在沙箱里运行命令时会重新加上。"
                >
                  {cleaning ? '正在清理…' : '清理沙箱权限'}
                </Button>
              </div>
              {folders.length === 0 ? (
                <p className="text-[12px] text-fg-4">还没有</p>
              ) : (
                <div className="space-y-1">
                  {folders.map((folder) => (
                    <div key={folder} className="text-[12px] font-mono text-fg-3 truncate" title={folder}>
                      {normalizePath(folder)}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </Card>
    </div>
  )
}

const ExecutionSection: React.FC = () => {
  const policy = useAgentStore((s) => s.executionPolicy)
  const loadExecutionPolicy = useAgentStore((s) => s.loadExecutionPolicy)
  const patchExecutionPolicy = useAgentStore((s) => s.patchExecutionPolicy)
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const untrustedConfigs = useAgentStore((s) => s.untrustedWorkspaceConfigs)
  const trustWorkspace = useAgentStore((s) => s.trustWorkspace)
  const refreshCustomizations = useAgentStore((s) => s.refreshCustomizations)

  useEffect(() => {
    void loadExecutionPolicy()
  }, [loadExecutionPolicy])

  if (!policy) return <EmptyLine>正在读取执行权限设置…</EmptyLine>

  const patch = (p: Partial<ExecutionPolicySettings>): void => {
    void patchExecutionPolicy(p)
  }
  const normalizedWorkspace = workspacePath ? normalizePath(workspacePath) : ''
  const workspaceTrusted =
    Boolean(normalizedWorkspace) &&
    policy.trustedWorkspaces.some((w) => normalizePath(w).toLowerCase() === normalizedWorkspace.toLowerCase())

  return (
    <div className="space-y-6">
      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">审批模式</div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {APPROVAL_MODES.map((m) => {
            const active = policy.approvalMode === m.value
            return (
              <button
                key={m.value}
                type="button"
                onClick={() => patch({ approvalMode: m.value })}
                className={cx(
                  'text-left rounded-xl border p-3.5 transition-colors',
                  active ? 'border-accent/60 bg-accent/[0.07]' : 'border-line bg-raised hover:border-line-strong'
                )}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={cx(
                      'w-3.5 h-3.5 rounded-full border-2 shrink-0',
                      active ? 'border-accent bg-accent' : 'border-fg-4'
                    )}
                  />
                  <span className="text-[13.5px] font-medium text-fg">{m.title}</span>
                  {m.badge && <Chip tone="ok">{m.badge}</Chip>}
                </div>
                <p className="mt-2 text-[12px] text-fg-3 leading-relaxed">{m.desc}</p>
              </button>
            )
          })}
        </div>
        <p className="mt-2.5 text-[11.5px] text-fg-4 leading-relaxed">
          计划模式下，方案批准前 Agent 不会修改项目文件，会改动东西的命令也要先确认。弹出审批卡片时可以按 Y 批准、N 拒绝，
          或者直接在输入框回复“可以 / 不行，改成…”。审批只是按规则提醒你；真正限制命令能改哪里的，是下面的「命令沙箱」。
        </p>
      </div>

      <SandboxSettings policy={policy} onPatch={patch} />

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">直接放行的命令</div>
        <Card className="px-4 py-3.5">
          <p className="text-[12px] text-fg-3 leading-relaxed mb-2.5">
            按开头匹配，例如 <code className="font-mono">npm test</code>、<code className="font-mono">git push</code>。
            连在一起的命令（<code className="font-mono">&&</code>、<code className="font-mono">;</code>、<code className="font-mono">|</code>）
            要每一段都在名单里才会放行。在自动 / 严格模式下，名单里的命令即使被判断为有风险也不再询问。
          </p>
          <PatternListEditor
            items={policy.commandAllowList}
            placeholder="命令开头，如 npm run build"
            empty="还没有设置"
            onChange={(next) => patch({ commandAllowList: next })}
          />
        </Card>
      </div>

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">总是询问的命令</div>
        <Card className="px-4 py-3.5">
          <p className="text-[12px] text-fg-3 leading-relaxed mb-2.5">
            命令里包含这段文字就一定先问你，任何模式下都生效。也可以写成 <code className="font-mono">/正则/</code>，如{' '}
            <code className="font-mono">/docker\s+(rm|prune)/</code>。
          </p>
          <PatternListEditor
            items={policy.commandDenyList}
            placeholder="如 deploy 或 /kubectl\s+delete/"
            empty="还没有设置"
            onChange={(next) => patch({ commandDenyList: next })}
          />
        </Card>
      </div>

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">受信任的工作区</div>
        <Card className="px-4 py-3.5">
          <p className="text-[12px] text-fg-3 leading-relaxed mb-2.5">
            只有受信任的工作区，才会把其中的规则（<code className="font-mono">AGENTS.md</code>、
            <code className="font-mono">GEMINI.md</code>）、技能，以及 <code className="font-mono">hooks.json</code>、
            <code className="font-mono">.mcp.json</code> 等配置交给 Agent。规则会直接指挥 Agent，hooks 和 MCP 会自动启动程序，
            打开别人的仓库时先别信任。
          </p>
          {normalizedWorkspace && !workspaceTrusted && (
            <div className="mb-2.5 rounded-lg border border-line bg-main px-3 py-2 space-y-1.5">
              <div className="flex items-center gap-2">
                <span className="flex-1 min-w-0 text-[12px] font-mono text-fg-2 truncate" title={normalizedWorkspace}>
                  {normalizedWorkspace}
                </span>
                <Button size="xs" variant="primary" onClick={() => void trustWorkspace(workspacePath)}>
                  信任当前工作区
                </Button>
              </div>
              {untrustedConfigs.length > 0 && (
                <div className="text-[11.5px] text-warn leading-relaxed">
                  当前没有加载：
                  {untrustedConfigs.map((f) => (
                    <code key={f} className="font-mono ml-1.5 break-all">
                      {normalizePath(f).slice(normalizedWorkspace.length).replace(/^\//, '') || f}
                    </code>
                  ))}
                </div>
              )}
            </div>
          )}
          <PatternListEditor
            items={policy.trustedWorkspaces}
            placeholder="文件夹完整路径（其中的子文件夹也算受信任）"
            empty="还没有受信任的工作区"
            onChange={(next) => {
              void patchExecutionPolicy({ trustedWorkspaces: next }).then(() => refreshCustomizations())
            }}
          />
        </Card>
      </div>
    </div>
  )
}

type FixRoundValue = '0' | '1' | '2' | '3'

const FIX_ROUND_OPTIONS: Array<{ value: FixRoundValue; label: string; title?: string }> = [
  { value: '0', label: '只提示', title: '只在对话里显示检查结果，不让 Agent 自动修改' },
  { value: '1', label: '1 次' },
  { value: '2', label: '2 次' },
  { value: '3', label: '3 次' }
]

/* ---------- Memory ---------- */

function memoryDate(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `${d.getMonth() + 1}月${d.getDate()}日`
}

const MemoryItem: React.FC<{ entry: MemoryEntry }> = ({ entry }) => {
  const updateMemory = useAgentStore((s) => s.updateMemory)
  const deleteMemory = useAgentStore((s) => s.deleteMemory)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(entry.content)

  const save = async () => {
    if (!draft.trim() || draft.trim() === entry.content) {
      setEditing(false)
      return
    }
    if (await updateMemory(entry.id, draft)) setEditing(false)
  }

  return (
    <div className="group flex items-start gap-3 px-4 py-2.5 border-b border-line last:border-b-0">
      <div className="min-w-0 flex-1">
        {editing ? (
          <div className="space-y-1.5">
            <textarea
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void save()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setDraft(entry.content)
                  setEditing(false)
                }
              }}
              rows={2}
              maxLength={MAX_MEMORY_CHARS}
              className="w-full resize-none px-2.5 py-1.5 rounded-lg bg-main border border-line focus:border-fg-4 focus:outline-none text-[13px] text-fg"
            />
            <div className="flex gap-1.5">
              <Button size="xs" variant="primary" onClick={() => void save()}>
                保存
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setDraft(entry.content)
                  setEditing(false)
                }}
              >
                取消
              </Button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setDraft(entry.content)
              setEditing(true)
            }}
            className="block w-full text-left text-[13px] text-fg leading-relaxed break-words hover:text-accent"
            title="点一下修改"
          >
            {entry.content}
          </button>
        )}
        <div className="flex items-center gap-2 mt-1 text-[11px] text-fg-4">
          <Chip tone={entry.source === 'user' ? 'accent' : 'neutral'}>{entry.source === 'user' ? '你加的' : 'Agent 记的'}</Chip>
          <span>{memoryDate(entry.updatedAt)}</span>
        </div>
      </div>
      <button
        type="button"
        onClick={() => void deleteMemory(entry.id)}
        className="mt-0.5 w-6 h-6 inline-flex items-center justify-center rounded-md text-fg-4 hover:text-err hover:bg-err/10 opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity"
        title="删除这条"
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

const MemoryAdder: React.FC<{ scope: MemoryScope; workspacePath?: string; placeholder: string }> = ({
  scope,
  workspacePath,
  placeholder
}) => {
  const addMemory = useAgentStore((s) => s.addMemory)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    if (!draft.trim() || busy) return
    setBusy(true)
    try {
      if (await addMemory(scope, draft, workspacePath)) setDraft('')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex items-center gap-2 px-4 py-2.5 border-t border-line">
      <input
        type="text"
        value={draft}
        maxLength={MAX_MEMORY_CHARS}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void submit()
          }
        }}
        placeholder={placeholder}
        className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-main border border-line focus:border-fg-4 focus:outline-none text-[12.5px] text-fg placeholder:text-fg-4"
      />
      <Button size="sm" disabled={!draft.trim() || busy} onClick={() => void submit()} icon={<Plus className="w-3.5 h-3.5" />}>
        添加
      </Button>
    </div>
  )
}

const MemorySection: React.FC = () => {
  const memories = useAgentStore((s) => s.memories)
  const settings = useAgentStore((s) => s.memorySettings)
  const loadMemories = useAgentStore((s) => s.loadMemories)
  const patchMemorySettings = useAgentStore((s) => s.patchMemorySettings)
  const workspacePath = useAgentStore((s) => s.workspacePath)

  useEffect(() => {
    void loadMemories()
    // The page shows memories live while it is open; closing it stops reloading on changes
    return () => useAgentStore.setState({ memories: null })
  }, [loadMemories])

  const groups = useMemo(() => {
    const all = memories ?? []
    const key = (p: string) => normalizePath(p).replace(/\/+$/, '').toLowerCase()
    const current = workspacePath ? key(workspacePath) : null
    const here: MemoryEntry[] = []
    const global: MemoryEntry[] = []
    const others = new Map<string, { path: string; entries: MemoryEntry[] }>()
    for (const m of all) {
      if (m.scope === 'global') global.push(m)
      else if (m.workspacePath && current && key(m.workspacePath) === current) here.push(m)
      else if (m.workspacePath) {
        const k = key(m.workspacePath)
        const group = others.get(k) ?? { path: normalizePath(m.workspacePath), entries: [] }
        group.entries.push(m)
        others.set(k, group)
      }
    }
    return { here, global, others: Array.from(others.values()) }
  }, [memories, workspacePath])

  if (!memories || !settings) return <EmptyLine>正在读取记忆…</EmptyLine>
  const shownWorkspace = workspacePath ? normalizePath(workspacePath) : ''

  return (
    <div className="space-y-6">
      <Card className="px-4">
        <Row title="把记住的经验告诉 Agent" desc="每次开始新对话时，把下面这些放进 Agent 的提示里，它会照着做。中途改了也会告诉正在进行的对话。">
          <Switch checked={settings.useInPrompt} onChange={(v) => void patchMemorySettings({ useInPrompt: v })} />
        </Row>
        <Row
          title="允许 Agent 自己记"
          desc="Agent 发现值得长期记住的事（比如项目用 pnpm、测试命令、你纠正过它的做法），会自己记下来。记下的内容都在这里，可以改、可以删。不会记密码和密钥。"
        >
          <Switch
            checked={settings.agentCanRemember}
            onChange={(v) => void patchMemorySettings({ agentCanRemember: v })}
          />
        </Row>
      </Card>

      <div>
        <div className="flex items-baseline gap-2 mb-1.5">
          <span className="text-[12px] font-medium text-fg-3">这个项目</span>
          {shownWorkspace && (
            <span className="text-[11.5px] font-mono text-fg-4 truncate min-w-0" title={shownWorkspace}>
              {shownWorkspace}
            </span>
          )}
        </div>
        <Card>
          {!shownWorkspace ? (
            <p className="px-4 py-3 text-[12px] text-fg-3">还没有选择工作区。</p>
          ) : (
            <>
              {groups.here.length === 0 && (
                <p className="px-4 py-3 text-[12px] text-fg-3">还没有记下这个项目的事。</p>
              )}
              {groups.here.map((m) => (
                <MemoryItem key={m.id} entry={m} />
              ))}
              <MemoryAdder
                scope="workspace"
                workspacePath={workspacePath || undefined}
                placeholder="加一条，比如：这个项目用 pnpm，测试命令是 pnpm vitest run"
              />
            </>
          )}
        </Card>
      </div>

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">所有项目通用</div>
        <Card>
          {groups.global.length === 0 && (
            <p className="px-4 py-3 text-[12px] text-fg-3">还没有通用的偏好。</p>
          )}
          {groups.global.map((m) => (
            <MemoryItem key={m.id} entry={m} />
          ))}
          <MemoryAdder scope="global" placeholder="加一条，比如：回复用简单的中文" />
        </Card>
      </div>

      {groups.others.length > 0 && (
        <div>
          <div className="text-[12px] font-medium text-fg-3 mb-1.5">其他项目</div>
          <div className="space-y-3">
            {groups.others.map((g) => (
              <Card key={g.path}>
                <div className="px-4 pt-2.5 pb-1 text-[11.5px] font-mono text-fg-4 truncate" title={g.path}>
                  {g.path}
                </div>
                {g.entries.map((m) => (
                  <MemoryItem key={m.id} entry={m} />
                ))}
              </Card>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

const AutoCheckSection: React.FC = () => {
  const settings = useAgentStore((s) => s.autoCheckSettings)
  const loadAutoCheckSettings = useAgentStore((s) => s.loadAutoCheckSettings)
  const patchAutoCheckSettings = useAgentStore((s) => s.patchAutoCheckSettings)
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const workspaceCheck = useAgentStore((s) => s.workspaceCheck)
  const loadWorkspaceCheck = useAgentStore((s) => s.loadWorkspaceCheck)
  const setWorkspaceCheckCommand = useAgentStore((s) => s.setWorkspaceCheckCommand)
  const executionPolicy = useAgentStore((s) => s.executionPolicy)
  const loadExecutionPolicy = useAgentStore((s) => s.loadExecutionPolicy)
  const patchExecutionPolicy = useAgentStore((s) => s.patchExecutionPolicy)
  const setSettingsSection = useAgentStore((s) => s.setSettingsSection)

  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void loadAutoCheckSettings()
    void loadExecutionPolicy()
  }, [loadAutoCheckSettings, loadExecutionPolicy])

  useEffect(() => {
    void loadWorkspaceCheck(workspacePath)
  }, [loadWorkspaceCheck, workspacePath])

  const savedCustom = workspaceCheck?.source === 'custom' ? (workspaceCheck.command ?? '') : ''
  useEffect(() => {
    setDraft(savedCustom)
  }, [savedCustom])

  if (!settings) return <EmptyLine>正在读取自动检查设置…</EmptyLine>

  const saveCommand = async (command: string | null): Promise<void> => {
    setSaving(true)
    try {
      await setWorkspaceCheckCommand(workspacePath, command)
    } finally {
      setSaving(false)
    }
  }
  const allowHint = workspaceCheck?.allowListHint
  const askListHit = Boolean(workspaceCheck?.blockedReason?.includes('总是询问'))
  const alreadyAllowed = Boolean(
    allowHint && executionPolicy?.commandAllowList.some((p) => p.trim().toLowerCase() === allowHint.toLowerCase())
  )
  const allowCheckCommand = async (): Promise<void> => {
    if (!allowHint || !executionPolicy) return
    await patchExecutionPolicy({ commandAllowList: [...executionPolicy.commandAllowList, allowHint] })
    await loadWorkspaceCheck(workspacePath)
  }
  const draftChanged = draft.trim() !== savedCustom
  const shownWorkspace = workspacePath ? normalizePath(workspacePath) : ''

  return (
    <div className="space-y-6">
      <Card className="px-4">
        <Row
          title="改完代码后自动检查"
          desc="改完代码后检查类型、lint 或可识别的本地单元测试。明确要求修复并测试时，以最后一次修改后的结果为准。未通过验收时会继续修复或说明卡点。"
        >
          <Switch checked={settings.enabled} onChange={(v) => void patchAutoCheckSettings({ enabled: v })} />
        </Row>
        <Row
          title="发现新错误时，让 Agent 自动修改"
          desc="最多改几次。改了之后错误一点没变，会提前停下。选“只提示”就只在对话里显示结果。"
        >
          <SegmentedControl
            value={String(settings.maxFixRounds) as FixRoundValue}
            options={FIX_ROUND_OPTIONS}
            onChange={(v) => void patchAutoCheckSettings({ maxFixRounds: Number(v) })}
          />
        </Row>
        <Row
          title="目标任务中断后自动续做"
          desc="仅限 /goal，实况网页可收起。异常退出后可从有效断点重开一次；原账号未就绪时最多等待 15 分钟。主动停止、正常退出、回执不明或文件被外部修改时不自动重放。"
        >
          <Switch
            title="目标任务中断后自动续做"
            checked={settings.autoResumeGoals !== false}
            disabled={!settings.enabled || settings.maxFixRounds === 0}
            onChange={(v) => void patchAutoCheckSettings({ autoResumeGoals: v })}
          />
        </Row>
        <Row title="断点有效期" desc="按最近一次安全断点计算。任务预算到期后，即使断点仍有效也会暂停。">
          <SegmentedControl
            value={String(settings.restartWindowHours ?? 1)}
            options={[1, 4, 12].map(h => ({ value: String(h), label: h + ' 小时' }))}
            onChange={v => void patchAutoCheckSettings({ restartWindowHours: Number(v) })}
          />
        </Row>
        <Row
          title="改了网页后自动打开验收"
          desc="Agent 改了网页代码（html、css、js、vue 等）并回复完成时，在内置浏览器里打开它在做的页面（它自己打开过的本地页面、正在运行的开发服务器，或改过的 html 文件），截图并看有没有报错。有报错会带着截图交回给 Agent 改，最多 2 次。"
        >
          <Switch
            checked={settings.pageCheck}
            disabled={!settings.enabled}
            onChange={(v) => void patchAutoCheckSettings({ pageCheck: v })}
          />
        </Row>
      </Card>

      <Card className="px-4">
        <Row title="每次 Agent 任务的网页发送上限" desc="自动补验、续做和协作助手共用同一份预算；只有明确未送达才退回次数。这不是 Google 的剩余额度。">
          <select className="rounded-lg border border-line bg-surface px-2 py-1.5 text-[13px]" aria-label="网页发送上限"
            value={settings.maxWebSends ?? 60} onChange={e => void patchAutoCheckSettings({ maxWebSends: Number(e.target.value) })}>
            {Array.from({ length: 60 }, (_, i) => <option key={i} value={i + 1}>{i + 1} 次</option>)}
          </select>
        </Row>
        <Row title="每次任务的发送时限" desc="从任务开始计时，包含重启和等待。到期不再发送下一轮，不强杀已在运行的命令。可在指令首行写“预算：8 次，20 分钟”收紧单次上限。">
          <select className="rounded-lg border border-line bg-surface px-2 py-1.5 text-[13px]" aria-label="任务发送时限"
            value={settings.maxTaskMinutes ?? 120} onChange={e => void patchAutoCheckSettings({ maxTaskMinutes: Number(e.target.value) })}>
            {[...new Set([1, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 720, settings.maxTaskMinutes ?? 120])]
              .sort((a, b) => a - b).map(m => <option key={m} value={m}>{m} 分钟</option>)}
          </select>
        </Row>
      </Card>

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">当前工作区</div>
        <Card className="px-4 py-3.5 space-y-3.5">
          {!shownWorkspace ? (
            <p className="text-[12px] text-fg-3">还没有选择工作区。</p>
          ) : (
            <>
              <div className="text-[12px] font-mono text-fg-3 truncate" title={shownWorkspace}>
                {shownWorkspace}
              </div>

              <div>
                <div className="text-[12px] text-fg-3 mb-1.5">检查命令</div>
                {workspaceCheck?.command ? (
                  <div className="flex items-center gap-2 flex-wrap">
                    <code className="font-mono text-[12.5px] text-fg break-all">{workspaceCheck.command}</code>
                    <Chip tone={workspaceCheck.source === 'custom' ? 'accent' : 'neutral'}>
                      {workspaceCheck.source === 'custom' ? '你填的' : `自动找到 · ${workspaceCheck.label ?? ''}`}
                    </Chip>
                    {workspaceCheck.runsWithoutAsking ? (
                      <Chip tone="ok">会直接运行</Chip>
                    ) : (
                      <Chip tone="warn">要先问你，所以不会自动跑</Chip>
                    )}
                  </div>
                ) : (
                  <p className="text-[12px] text-fg-3 leading-relaxed">
                    没找到检查命令。会自动认 package.json 里的 typecheck / lint、tsconfig.json、ruff、Cargo.toml、go.mod，
                    都没有的话可以在下面填一个。子文件夹里的项目（比如 web/、server/）会各自找。
                  </p>
                )}
                {workspaceCheck?.command && !workspaceCheck.runsWithoutAsking && (
                  <div className="mt-2 rounded-lg border border-warn/25 bg-warn/[0.06] px-3 py-2 text-[12px] text-fg-2 leading-relaxed">
                    按现在的「执行权限」设置，运行它要先问你
                    {workspaceCheck.blockedReason ? `（${workspaceCheck.blockedReason}）` : ''}。自动检查不会弹窗问你，所以会跳过。
                    {askListHit ? (
                      <div className="mt-1.5">
                        <Button size="xs" onClick={() => setSettingsSection('execution')}>
                          去改“总是询问的命令”
                        </Button>
                      </div>
                    ) : allowHint && !alreadyAllowed ? (
                      <div className="mt-1.5">
                        <Button size="xs" variant="primary" onClick={() => void allowCheckCommand()}>
                          把「{allowHint}」加入直接放行的命令
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>

              <div>
                <div className="text-[12px] text-fg-3 mb-1.5">自己填检查命令（只对这个文件夹有效）</div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && draftChanged && draft.trim() && !saving) void saveCommand(draft)
                    }}
                    placeholder={
                      workspaceCheck?.detectedCommand
                        ? `不填就用自动找到的：${workspaceCheck.detectedCommand}`
                        : '如 npm test 或 python -m pytest -q'
                    }
                    className="flex-1 min-w-0 h-8 px-3 rounded-lg border border-line bg-main font-mono text-[12.5px] text-fg placeholder:font-sans placeholder:text-fg-4 focus:border-fg-4 focus:outline-none"
                  />
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={saving || !draftChanged || !draft.trim()}
                    onClick={() => void saveCommand(draft)}
                  >
                    保存
                  </Button>
                  {savedCustom && (
                    <Button size="sm" disabled={saving} onClick={() => void saveCommand(null)}>
                      改回自动
                    </Button>
                  )}
                </div>
              </div>
            </>
          )}
        </Card>
      </div>

      <p className="text-[11.5px] text-fg-4 leading-relaxed">
        怎么分出“新错误”：第一次需要检查时，会在 Agent 动手改之前先跑一次，记下原来就有的错误；之后只把这次新出现的错误交给
        Agent，原来就有的不让它去动。检查命令和 Agent 自己跑的命令一样受「执行权限」管，每次最多等 3 分钟。
      </p>
    </div>
  )
}

const SHORTCUTS: Array<{ group: string; items: Array<{ keys: string[]; label: string }> }> = [
  {
    group: '全局',
    items: [
      { keys: ['Ctrl', 'N'], label: '新建会话' },
      { keys: ['Ctrl', 'K'], label: '搜索会话与命令' },
      { keys: ['Ctrl', 'Shift', 'O'], label: '任务总览：所有对话在做什么、哪些在等你' },
      { keys: ['Ctrl', 'B'], label: '显示 / 隐藏侧边栏' },
      { keys: ['Ctrl', 'J'], label: '显示 / 隐藏右侧面板' },
      { keys: ['Ctrl', ','], label: '打开设置' }
    ]
  },
  {
    group: '输入框',
    items: [
      { keys: ['Enter'], label: '发送' },
      { keys: ['Shift', 'Enter'], label: '换行' },
      { keys: ['Shift', 'Tab'], label: '切换模式（快速 / 计划 / Swarm / 长程目标），对当前对话立即生效' },
      { keys: ['/'], label: '打开命令菜单' },
      { keys: ['↑'], label: '输入框为空时，调出上一条指令' },
      { keys: ['Esc'], label: '运行中中断当前执行' },
      { keys: ['Ctrl', 'V'], label: '粘贴截图或文件' }
    ]
  }
]

const NotificationsSection: React.FC = () => {
  const settings = useAgentStore((s) => s.notificationSettings)
  const loadNotificationSettings = useAgentStore((s) => s.loadNotificationSettings)
  const patchNotificationSettings = useAgentStore((s) => s.patchNotificationSettings)
  const testNotification = useAgentStore((s) => s.testNotification)
  const closeSettings = useAgentStore((s) => s.closeSettings)
  const openOverview = useAgentStore((s) => s.openOverview)
  const [testing, setTesting] = useState(false)

  useEffect(() => {
    void loadNotificationSettings()
  }, [loadNotificationSettings])

  const enabled = settings?.enabled ?? true

  return (
    <div className="space-y-6">
      <Card className="px-4">
        <Row
          title="系统通知"
          desc="Agent 做完、出错、停下来，或者等你批准、回答问题时，在屏幕右下角弹出提醒。点提醒会打开那个对话。"
        >
          <Switch
            checked={enabled}
            disabled={!settings}
            onChange={(v) => void patchNotificationSettings({ enabled: v })}
          />
        </Row>
        <Row
          title="窗口在前台时也弹"
          desc="关着时，只有你切到别的窗口时才弹；窗口在前台时，应用里会出一个小提示。"
        >
          <Switch
            checked={settings?.whenFocused ?? false}
            disabled={!settings || !enabled}
            onChange={(v) => void patchNotificationSettings({ whenFocused: v })}
          />
        </Row>
        <Row title="试一下" desc="发一条测试通知，看看 Windows 有没有拦住。">
          <Button
            size="sm"
            icon={<Bell className="w-3.5 h-3.5" />}
            disabled={testing}
            onClick={() => {
              setTesting(true)
              void testNotification().finally(() => setTesting(false))
            }}
          >
            {testing ? '发送中…' : '发测试通知'}
          </Button>
        </Row>
      </Card>
      <div className="text-[12.5px] text-fg-3 leading-relaxed">
        想一眼看到所有对话在做什么、哪些在等你，打开
        <button
          type="button"
          className="mx-1 text-accent hover:underline"
          onClick={() => {
            closeSettings()
            openOverview()
          }}
        >
          任务总览
        </button>
        （侧栏里，或按 <Kbd>Ctrl</Kbd> <Kbd>Shift</Kbd> <Kbd>O</Kbd>）。
      </div>
    </div>
  )
}

const ShortcutsSection: React.FC = () => (
  <div className="space-y-6">
    {SHORTCUTS.map((g) => (
      <div key={g.group}>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">{g.group}</div>
        <Card className="px-4">
          {g.items.map((it) => (
            <Row key={it.label} title={it.label}>
              <span className="flex items-center gap-1">
                {it.keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </span>
            </Row>
          ))}
        </Card>
      </div>
    ))}
  </div>
)

const AccountsSection: React.FC = () => {
  const accounts = useAgentStore((s) => s.accounts)
  const liveSlots = useAgentStore((s) => s.liveSlots)
  const createAccount = useAgentStore((s) => s.createAccount)
  const deleteAccount = useAgentStore((s) => s.deleteAccount)
  const checkAccountLogin = useAgentStore((s) => s.checkAccountLogin)
  const loginAccountViaSystemBrowser = useAgentStore((s) => s.loginAccountViaSystemBrowser)
  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)

  const [newLabel, setNewLabel] = useState('')
  const [adding, setAdding] = useState(false)
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [chromeLoginId, setChromeLoginId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => {
    if (!confirmDeleteId) return
    const t = setTimeout(() => setConfirmDeleteId(null), 3500)
    return () => clearTimeout(t)
  }, [confirmDeleteId])

  const handleAddAccount = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newLabel.trim() || adding) return
    setAdding(true)
    try {
      await createAccount(newLabel.trim())
      setNewLabel('')
    } finally {
      setAdding(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between text-[12px] text-fg-3">
        <span>账号槽位池 · {accounts.length}</span>
        <span className="tabular-nums">
          活跃槽位 {liveSlots.filter((s) => s.busy).length} / {liveSlots.length}
        </span>
      </div>

      <form onSubmit={handleAddAccount} className="flex items-center gap-2">
        <input
          type="text"
          value={newLabel}
          onChange={(e) => setNewLabel(e.target.value)}
          placeholder="新账号备注标签（如：主力账号 02）…"
          className="flex-1 h-9 px-3 rounded-lg border border-line bg-main text-[13px] text-fg placeholder:text-fg-4 focus:border-fg-4 focus:outline-none"
        />
        <Button type="submit" variant="primary" size="md" disabled={adding || !newLabel.trim()} icon={<Plus className="w-3.5 h-3.5" />}>
          {adding ? '创建中…' : '新增账号'}
        </Button>
      </form>

      {accounts.length === 0 ? (
        <EmptyLine>
          <p className="text-fg-2 text-[13px] mb-1">尚未添加 Google 账号</p>
          添加账号后点击「系统 Chrome 登录」即可一键同步会话。
        </EmptyLine>
      ) : (
        <div className="space-y-2.5">
          {accounts.map((acct) => {
            const meta = ACCOUNT_STATUS_META[acct.status]
            const isChecking = checkingId === acct.id
            const cooldownLeftSec =
              acct.cooldownUntil && acct.cooldownUntil > Date.now()
                ? Math.ceil((acct.cooldownUntil - Date.now()) / 1000)
                : 0
            const initial = (acct.email || acct.label || '?').trim().charAt(0).toUpperCase()

            return (
              <Card key={acct.id} className="p-3.5">
                <div className="flex items-start gap-3">
                  <span className="relative w-9 h-9 rounded-full bg-accent/15 text-accent flex items-center justify-center text-[14px] font-medium shrink-0">
                    {initial}
                    <span className="absolute -bottom-0.5 -right-0.5 p-[2px] rounded-full bg-raised">
                      <StatusDot tone={meta.tone} className="w-2 h-2" />
                    </span>
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[13.5px] font-medium text-fg">{acct.label}</span>
                      <Chip tone={meta.tone === 'idle' ? 'neutral' : meta.tone}>{webPendingLabel([acct]) ?? meta.label}</Chip>
                      {cooldownLeftSec > 0 && <Chip tone="warn" mono>冷却 {cooldownLeftSec}s</Chip>}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px] font-mono text-fg-4 min-w-0">
                      <span className="text-fg-3">{acct.email || '未读取邮箱'}</span>
                      <span>·</span>
                      <span className="truncate">{acct.partition}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (confirmDeleteId === acct.id) {
                        setConfirmDeleteId(null)
                        void deleteAccount(acct.id)
                      } else {
                        setConfirmDeleteId(acct.id)
                      }
                    }}
                    className={cx(
                      'inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[12px] transition-colors shrink-0',
                      confirmDeleteId === acct.id ? 'bg-err/15 text-err' : 'text-fg-4 hover:text-err hover:bg-err/10'
                    )}
                    title="移除该账号"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {confirmDeleteId === acct.id && <span>确认移除？</span>}
                  </button>
                </div>

                <div className="mt-3 pt-3 border-t border-line flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-4 text-[11.5px] text-fg-3 tabular-nums">
                    <span className="flex items-center gap-1">
                      <Activity className="w-3 h-3" />
                      并发 {acct.activeSlots}/{acct.maxConcurrency}
                    </span>
                    <span>累计 {acct.totalTurns} 轮</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="primary"
                      disabled={chromeLoginId === acct.id}
                      icon={<ExternalLink className="w-3 h-3" />}
                      onClick={async () => {
                        setChromeLoginId(acct.id)
                        try {
                          await loginAccountViaSystemBrowser(acct.id)
                        } finally {
                          setChromeLoginId(null)
                        }
                      }}
                    >
                      {chromeLoginId === acct.id ? '同步中…' : '系统 Chrome 登录'}
                    </Button>
                    <Button
                      size="xs"
                      icon={<Globe className="w-3 h-3" />}
                      onClick={() => openLiveViewForTarget({ accountId: acct.id })}
                    >
                      实况查看
                    </Button>
                    <Button
                      size="xs"
                      disabled={isChecking}
                      onClick={async () => {
                        setCheckingId(acct.id)
                        try {
                          await checkAccountLogin(acct.id)
                        } finally {
                          setCheckingId(null)
                        }
                      }}
                    >
                      {isChecking ? '验证中…' : '检测'}
                    </Button>
                  </div>
                </div>
              </Card>
            )
          })}
        </div>
      )}
    </div>
  )
}

const PolicySection: React.FC = () => {
  const antiBanPolicy = useAgentStore((s) => s.antiBanPolicy)
  const patchAntiBanPolicy = useAgentStore((s) => s.patchAntiBanPolicy)
  const [draftPolicy, setDraftPolicy] = useState<AntiBanPolicyConfig>(antiBanPolicy)
  const [savingPolicy, setSavingPolicy] = useState(false)

  useEffect(() => {
    setDraftPolicy(antiBanPolicy)
  }, [antiBanPolicy])

  const dirty = JSON.stringify(draftPolicy) !== JSON.stringify(antiBanPolicy)

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingPolicy(true)
    try {
      const normalizedMin = Math.max(200, Number(draftPolicy.minInterTurnDelayMs) || 1200)
      const normalizedMax = Math.max(normalizedMin + 200, Number(draftPolicy.maxInterTurnDelayMs) || 3500)
      const normalizedConc = Math.max(1, Math.min(4, Number(draftPolicy.maxConcurrentPerAccount) || 2))
      await patchAntiBanPolicy({
        minInterTurnDelayMs: normalizedMin,
        maxInterTurnDelayMs: normalizedMax,
        maxConcurrentPerAccount: normalizedConc,
        autoPauseOnCaptcha: draftPolicy.autoPauseOnCaptcha,
        sanitizeUserAgent: draftPolicy.sanitizeUserAgent
      })
    } finally {
      setSavingPolicy(false)
    }
  }

  return (
    <form onSubmit={handleSavePolicy} className="space-y-6">
      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">交互节律</div>
        <Card className="px-4 py-1">
          <div className="py-3.5 border-b border-line">
            <div className="flex items-center justify-between mb-2.5">
              <span className="text-[13.5px] text-fg">最小轮间停顿</span>
              <span className="font-mono text-[12.5px] text-accent tabular-nums">{draftPolicy.minInterTurnDelayMs} ms</span>
            </div>
            <input
              type="range"
              min={300}
              max={6000}
              step={100}
              value={draftPolicy.minInterTurnDelayMs}
              onChange={(e) => {
                const minVal = Number(e.target.value)
                setDraftPolicy((p) => ({
                  ...p,
                  minInterTurnDelayMs: minVal,
                  maxInterTurnDelayMs: Math.max(p.maxInterTurnDelayMs, minVal + 300)
                }))
              }}
              className="gda-range w-full"
            />
          </div>
          <div className="py-3.5">
            <div className="flex items-center justify-between mb-2.5">
              <span className="text-[13.5px] text-fg">最大随机抖动上限</span>
              <span className="font-mono text-[12.5px] text-accent tabular-nums">{draftPolicy.maxInterTurnDelayMs} ms</span>
            </div>
            <input
              type="range"
              min={800}
              max={12000}
              step={100}
              value={draftPolicy.maxInterTurnDelayMs}
              onChange={(e) => {
                const maxVal = Number(e.target.value)
                setDraftPolicy((p) => ({
                  ...p,
                  maxInterTurnDelayMs: Math.max(maxVal, p.minInterTurnDelayMs + 200)
                }))
              }}
              className="gda-range w-full"
            />
          </div>
        </Card>
      </div>

      <div>
        <div className="text-[12px] font-medium text-fg-3 mb-1.5">并发与防护</div>
        <Card className="px-4">
          <Row title="单账号最大并发" desc={`当前 ${draftPolicy.maxConcurrentPerAccount} 路，建议不超过 2`}>
            <SegmentedControl
              size="md"
              value={String(draftPolicy.maxConcurrentPerAccount) as '1' | '2' | '3' | '4'}
              onChange={(v) => setDraftPolicy((p) => ({ ...p, maxConcurrentPerAccount: Number(v) }))}
              options={(['1', '2', '3', '4'] as const).map((n) => ({ value: n, label: n }))}
            />
          </Row>
          <Row title="触发验证自动暂停告警" desc="检测到验证页时暂停当前账号队列并提示切出实况视图处理。">
            <Switch
              checked={draftPolicy.autoPauseOnCaptcha}
              onChange={(v) => setDraftPolicy((p) => ({ ...p, autoPauseOnCaptcha: v }))}
            />
          </Row>
          <Row title="对齐标准桌面 Chrome 请求头" desc="使用标准桌面浏览器 UA 与 Sec-CH-UA 标头。">
            <Switch
              checked={draftPolicy.sanitizeUserAgent}
              onChange={(v) => setDraftPolicy((p) => ({ ...p, sanitizeUserAgent: v }))}
            />
          </Row>
        </Card>
      </div>

      <div className="flex items-center justify-end gap-2">
        {dirty && (
          <Button size="md" variant="ghost" onClick={() => setDraftPolicy(antiBanPolicy)}>
            还原
          </Button>
        )}
        <Button type="submit" size="md" variant="primary" disabled={savingPolicy}>
          {savingPolicy ? '保存中…' : '保存并应用策略'}
        </Button>
      </div>
    </form>
  )
}

/** What the current workspace brought of its own and is not loaded because it is not trusted */
const UntrustedWorkspaceNotice: React.FC<{ only?: 'rules' | 'skills' | 'programs' }> = ({ only }) => {
  const untrustedConfigs = useAgentStore((s) => s.untrustedWorkspaceConfigs)
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const trustWorkspace = useAgentStore((s) => s.trustWorkspace)
  const summary = summarizeUntrusted(untrustedConfigs)
  const relevant =
    only === 'rules'
      ? summary.rules.length > 0
      : only === 'skills'
        ? summary.skillFolders > 0
        : only === 'programs'
          ? summary.hooks + summary.mcp > 0
          : untrustedConfigs.length > 0
  if (!relevant || !workspacePath) return null
  return (
    <div className="flex items-center gap-3 rounded-xl border border-warn/40 bg-warn/[0.06] px-3.5 py-2.5">
      <Shield className="w-4 h-4 text-warn shrink-0" />
      <span className="flex-1 min-w-0 text-[12px] text-fg-2 leading-relaxed">
        当前工作区自带{describeUntrusted(untrustedConfigs)}，没有加载，因为这个工作区还没被信任。
      </span>
      <Button size="xs" variant="primary" onClick={() => void trustWorkspace(workspacePath)}>
        信任并加载
      </Button>
    </div>
  )
}

const McpSection: React.FC<{ query: string }> = ({ query }) => {
  const mcpServers = useAgentStore((s) => s.mcpServers)
  const setMcpServerToggle = useAgentStore((s) => s.setMcpServerToggle)
  const triggerMcpActivateNow = useAgentStore((s) => s.triggerMcpActivateNow)
  const [expandedServers, setExpandedServers] = useState<Record<string, boolean>>({})
  const [activatingServer, setActivatingServer] = useState<string | null>(null)

  const filteredMcp = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return mcpServers
    return mcpServers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.sourcePath.toLowerCase().includes(q) ||
        s.tools.some((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
    )
  }, [mcpServers, query])

  const untrustedNotice = <UntrustedWorkspaceNotice only="programs" />

  if (filteredMcp.length === 0) {
    return (
      <div className="space-y-2.5">
        {untrustedNotice}
        <EmptyLine>未检索到匹配的 MCP Server</EmptyLine>
      </div>
    )
  }

  return (
    <div className="space-y-2.5">
      {untrustedNotice}
      {filteredMcp.map((srv) => {
        const isExpanded = Boolean(expandedServers[srv.name])
        const isWindowsMcp = srv.name.toLowerCase().includes('windows')
        const isActivating = activatingServer === srv.name
        return (
          <Card key={srv.name} className="overflow-hidden">
            <div className="p-3.5 flex items-start gap-3">
              <button
                type="button"
                onClick={() => setExpandedServers((prev) => ({ ...prev, [srv.name]: !prev[srv.name] }))}
                className="mt-0.5 w-5 h-5 rounded-md inline-flex items-center justify-center text-fg-4 hover:text-fg hover:bg-fg/[0.06] shrink-0"
                title={isExpanded ? '收起工具列表' : '展开工具列表'}
              >
                <ChevronRight className={cx('w-4 h-4 transition-transform', isExpanded && 'rotate-90')} />
              </button>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-[13.5px] font-medium text-fg">{srv.name}</span>
                  <Chip tone={srv.connected ? 'ok' : srv.enabled ? 'warn' : 'neutral'}>
                    <StatusDot tone={srv.connected ? 'ok' : srv.enabled ? 'warn' : 'idle'} />
                    {srv.connected ? `已连接 · ${srv.toolCount} 工具` : srv.enabled ? '按需待命 (Lazy)' : '已停用'}
                  </Chip>
                  <Chip mono>{srv.transport}</Chip>
                  {isWindowsMcp && <Chip tone="info">Windows UIA 桌面操控</Chip>}
                </div>
                <div className="text-[11.5px] font-mono text-fg-4 truncate" title={`${srv.command ?? srv.url ?? ''} · ${srv.sourcePath}`}>
                  {srv.command ? `${srv.command} ${(srv.args ?? []).join(' ')}` : srv.url} · {srv.sourcePath}
                </div>
                {srv.lastError && (
                  <div className="text-[12px] text-err font-mono bg-err/[0.08] border border-err/25 rounded-lg px-2.5 py-1.5 mt-1.5 break-all">
                    错误: {srv.lastError}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={!srv.enabled}
                  onClick={() => void setMcpServerToggle(srv.name, srv.enabled, !srv.pinnedActive)}
                  className={cx(
                    'inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[12px] border transition-colors disabled:opacity-40',
                    srv.pinnedActive
                      ? 'border-accent/40 bg-accent/10 text-accent'
                      : 'border-line text-fg-3 hover:text-fg hover:border-line-strong'
                  )}
                  title="常驻：启动时立即连接；懒加载：首次调用时再连接"
                >
                  <Pin className="w-3 h-3" />
                  {srv.pinnedActive ? '常驻' : '懒加载'}
                </button>
                <Button
                  size="sm"
                  disabled={!srv.enabled || isActivating}
                  icon={<PlugZap className="w-3.5 h-3.5" />}
                  onClick={async () => {
                    setActivatingServer(srv.name)
                    try {
                      await triggerMcpActivateNow(srv.name)
                      setExpandedServers((p) => ({ ...p, [srv.name]: true }))
                    } finally {
                      setActivatingServer(null)
                    }
                  }}
                >
                  {isActivating ? '连接中…' : '激活连接'}
                </Button>
                <Switch
                  checked={srv.enabled}
                  onChange={(v) => void setMcpServerToggle(srv.name, v, srv.pinnedActive)}
                  title={srv.enabled ? '已启用' : '已停用'}
                />
              </div>
            </div>

            {isExpanded && (
              <div className="px-4 py-3 bg-sunken border-t border-line">
                {srv.tools.length === 0 ? (
                  <p className="text-[12px] text-fg-4">
                    {srv.connected ? '该服务暂未暴露工具列表' : '点击「激活连接」探测全部工具 Schema'}
                  </p>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {srv.tools.map((tool) => (
                      <div key={tool.name} className="p-2.5 rounded-lg bg-raised border border-line space-y-1">
                        <div className="flex items-center gap-1.5 font-mono text-[12px] text-fg font-medium">
                          <Wrench className="w-3 h-3 text-fg-3 shrink-0" />
                          <span className="truncate">{tool.name}</span>
                        </div>
                        <p className="text-[11.5px] text-fg-3 line-clamp-2">{tool.description || '无工具描述'}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Card>
        )
      })}
    </div>
  )
}

const SKILL_SCOPE_LABEL: Record<SkillSummary['scope'], string> = {
  workspace: '工作区',
  global: '全局',
  'agents-global': '全局 · agents',
  builtin: '内置'
}

const SkillsSection: React.FC<{ query: string; scope: 'all' | SkillSummary['scope'] }> = ({ query, scope }) => {
  const skills = useAgentStore((s) => s.skills)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const setComposerDraft = useAgentStore((s) => s.setComposerDraft)
  const composerDraft = useAgentStore((s) => s.composerDraft)
  const pushToast = useAgentStore((s) => s.pushToast)
  const closeSettings = useAgentStore((s) => s.closeSettings)

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase()
    return skills.filter((sk) => {
      if (scope !== 'all' && sk.scope !== scope) return false
      if (!q) return true
      return (
        sk.name.toLowerCase().includes(q) ||
        sk.description.toLowerCase().includes(q) ||
        sk.skillFilePath.toLowerCase().includes(q)
      )
    })
  }, [skills, query, scope])

  if (filteredSkills.length === 0) {
    return (
      <div className="space-y-2.5">
        <UntrustedWorkspaceNotice only="skills" />
        <EmptyLine>未检索到匹配的 Skill</EmptyLine>
      </div>
    )
  }

  return (
    <div className="space-y-2.5">
      <UntrustedWorkspaceNotice only="skills" />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
        {filteredSkills.map((sk) => (
          <Card key={`${sk.scope}:${sk.name}`} className="p-3.5 flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[13px] font-medium text-fg truncate">{sk.name}</span>
              <Chip>{SKILL_SCOPE_LABEL[sk.scope] ?? sk.scope}</Chip>
            </div>
            <p className="text-[12px] text-fg-3 line-clamp-3 leading-relaxed flex-1">{sk.description}</p>
            <div className="pt-2 border-t border-line flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => void openFileExternal(sk.skillFilePath)}
                className="inline-flex items-center gap-1 text-[11.5px] font-mono text-fg-3 hover:text-fg min-w-0"
                title={sk.skillFilePath}
              >
                <ExternalLink className="w-3 h-3 shrink-0" />
                <span className="truncate">SKILL.md</span>
              </button>
              <Button
                size="xs"
                icon={<Sparkles className="w-3 h-3" />}
                onClick={() => {
                  const next = composerDraft
                    ? `${composerDraft} 请参考并使用技能 \`${sk.name}\`：`
                    : `请使用技能 \`${sk.name}\` 协助完成：`
                  setComposerDraft(next)
                  pushToast('info', `已将技能 ${sk.name} 插入输入框`)
                  closeSettings()
                }}
              >
                引用技能
              </Button>
            </div>
          </Card>
        ))}
      </div>
    </div>
  )
}

const RulesSection: React.FC<{ query: string }> = ({ query }) => {
  const rules = useAgentStore((s) => s.rules)
  const openFileExternal = useAgentStore((s) => s.openFileExternal)

  const filteredRules = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return rules
    return rules.filter(
      (r) =>
        r.id.toLowerCase().includes(q) ||
        r.filePath.toLowerCase().includes(q) ||
        r.contentPreview.toLowerCase().includes(q)
    )
  }, [rules, query])

  if (filteredRules.length === 0) {
    return (
      <div className="space-y-2.5">
        <UntrustedWorkspaceNotice only="rules" />
        <EmptyLine>未发现规则文件</EmptyLine>
      </div>
    )
  }

  return (
    <div className="space-y-2.5">
      <UntrustedWorkspaceNotice only="rules" />
      {filteredRules.map((rule) => (
        <Card key={rule.id} className="p-3.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="font-mono text-[13px] font-medium text-fg truncate">{rule.id}</span>
              <Chip>{rule.scope === 'workspace' ? '工作区' : '全局'}</Chip>
              {rule.alwaysOn && <Chip tone="ok">Always On</Chip>}
            </div>
            <Button size="xs" icon={<ExternalLink className="w-3 h-3" />} onClick={() => void openFileExternal(rule.filePath)}>
              编辑
            </Button>
          </div>
          <div className="text-[11.5px] font-mono text-fg-4 truncate">{rule.filePath}</div>
          <pre className="m-0 p-3 rounded-lg bg-sunken border border-line text-[12px] font-mono text-fg-2 whitespace-pre-wrap max-h-40 overflow-y-auto">
            {rule.contentPreview}
          </pre>
        </Card>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

export const SettingsDialog: React.FC = () => {
  const open = useAgentStore((s) => s.settingsOpen)
  const section = useAgentStore((s) => s.settingsSection)
  const closeSettings = useAgentStore((s) => s.closeSettings)
  const setSettingsSection = useAgentStore((s) => s.setSettingsSection)
  const refreshAccounts = useAgentStore((s) => s.refreshAccounts)
  const refreshCustomizations = useAgentStore((s) => s.refreshCustomizations)
  const mcpServers = useAgentStore((s) => s.mcpServers)
  const skills = useAgentStore((s) => s.skills)
  const rules = useAgentStore((s) => s.rules)
  const accounts = useAgentStore((s) => s.accounts)

  const [query, setQuery] = useState('')
  const [skillScope, setSkillScope] = useState<'all' | SkillSummary['scope']>('all')
  const [refreshing, setRefreshing] = useState(false)

  useEffect(() => {
    setQuery('')
  }, [section])

  const isEcosystem = section === 'mcp' || section === 'skills' || section === 'rules'
  const isAccount = section === 'accounts' || section === 'policy'
  const meta = SECTION_META[section]

  const counts: Partial<Record<SettingsSectionKey, number>> = {
    accounts: accounts.length,
    mcp: mcpServers.length,
    skills: skills.length,
    rules: rules.length
  }

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      if (isEcosystem) await refreshCustomizations()
      else if (isAccount) await refreshAccounts()
    } finally {
      setRefreshing(false)
    }
  }

  let lastGroup = ''

  return (
    <DialogShell open={open} onClose={closeSettings} className="w-[min(1040px,94vw)] h-[min(740px,88vh)] flex">
      {/* Left nav */}
      <nav className="w-[208px] shrink-0 bg-app border-r border-line flex flex-col py-3 px-2 overflow-y-auto">
        <div className="px-2.5 pb-3 text-[15px] font-medium text-fg">设置</div>
        {NAV.map((item) => {
          const header = item.group !== lastGroup ? item.group : null
          lastGroup = item.group
          const active = section === item.key
          return (
            <React.Fragment key={item.key}>
              {header && <div className="px-2.5 pt-3 pb-1 text-[11px] font-medium text-fg-4">{header}</div>}
              <button
                type="button"
                onClick={() => {
                  setSettingsSection(item.key)
                  if (item.key === 'accounts') void refreshAccounts()
                }}
                className={cx(
                  'w-full flex items-center gap-2.5 h-8 px-2.5 rounded-lg text-[13px] transition-colors',
                  active ? 'bg-fg/[0.08] text-fg font-medium' : 'text-fg-2 hover:text-fg hover:bg-fg/[0.05]'
                )}
              >
                <span className={active ? 'text-fg' : 'text-fg-3'}>{item.icon}</span>
                <span className="flex-1 text-left">{item.label}</span>
                {counts[item.key] !== undefined && (
                  <span className="text-[11px] text-fg-4 tabular-nums">{counts[item.key]}</span>
                )}
              </button>
            </React.Fragment>
          )
        })}
      </nav>

      {/* Content */}
      <section className="flex-1 min-w-0 flex flex-col bg-main">
        <header className="shrink-0 px-7 pt-5 pb-4 flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[18px] font-medium text-fg">{meta.title}</h2>
            <p className="text-[12.5px] text-fg-3 mt-1">{meta.desc}</p>
          </div>
          {(isEcosystem || isAccount) && (
            <Button
              size="sm"
              disabled={refreshing}
              icon={<RefreshCw className={cx('w-3.5 h-3.5', refreshing && 'animate-spin')} />}
              onClick={() => void handleRefresh()}
            >
              {isEcosystem ? '热重载同步' : '刷新'}
            </Button>
          )}
          <CloseButton onClick={closeSettings} />
        </header>

        {isEcosystem && (
          <div className="shrink-0 px-7 pb-3 flex items-center gap-2">
            <SearchField
              value={query}
              onChange={setQuery}
              placeholder={
                section === 'mcp' ? '搜索 MCP 服务或工具…' : section === 'skills' ? '搜索 Skill 名称或描述…' : '搜索 Rules 内容…'
              }
            />
            {section === 'skills' && (
              <SegmentedControl
                size="md"
                value={skillScope}
                onChange={setSkillScope}
                options={[
                  { value: 'all', label: '全部' },
                  { value: 'workspace', label: '工作区' },
                  { value: 'global', label: '全局', title: '~/.gemini/config' },
                  { value: 'agents-global', label: 'agents', title: '~/.agents' },
                  { value: 'builtin', label: '内置' }
                ]}
              />
            )}
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto px-7 pb-7">
          {section === 'general' && <GeneralSection />}
          {section === 'execution' && <ExecutionSection />}
          {section === 'checks' && <AutoCheckSection />}
          {section === 'memory' && <MemorySection />}
          {section === 'notifications' && <NotificationsSection />}
          {section === 'shortcuts' && <ShortcutsSection />}
          {section === 'accounts' && <AccountsSection />}
          {section === 'policy' && <PolicySection />}
          {section === 'mcp' && <McpSection query={query} />}
          {section === 'skills' && <SkillsSection query={query} scope={skillScope} />}
          {section === 'rules' && <RulesSection query={query} />}
        </div>
      </section>
    </DialogShell>
  )
}
