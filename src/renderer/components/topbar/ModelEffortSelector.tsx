import React from 'react'
import { ChevronDown, RefreshCw, ListChecks } from 'lucide-react'
import {
  OFFICIAL_MODEL_CATALOG,
  THINKING_EFFORT_OPTIONS,
  formatModelSpec,
  parseModelSpec,
  type ThinkingEffortLevel
} from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { cx } from '@renderer/lib/format'
import {
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSurface,
  useDropdown,
  type MenuPlacement
} from '@renderer/components/common/ui'

const EFFORT_BARS: Record<ThinkingEffortLevel, number> = { low: 1, medium: 2, high: 3 }

const EffortBars: React.FC<{ level: ThinkingEffortLevel }> = ({ level }) => (
  <span className="inline-flex items-end gap-[2px] h-3" aria-hidden>
    {[1, 2, 3].map((n) => (
      <span
        key={n}
        className={cx('w-[3px] rounded-[1px]', n <= EFFORT_BARS[level] ? 'bg-current' : 'bg-current opacity-25')}
        style={{ height: 4 + n * 2.5 }}
      />
    ))}
  </span>
)

export interface ModelEffortSelectorProps {
  placement?: 'up' | 'down'
  align?: 'start' | 'end'
}

export const ModelEffortSelector: React.FC<ModelEffortSelectorProps> = ({
  placement = 'up',
  align = 'start'
}) => {
  const currentModel = useAgentStore((s) => s.currentModel)
  const discoveredModels = useAgentStore((s) => s.discoveredModels)
  const syncingModels = useAgentStore((s) => s.syncingModels)
  const accounts = useAgentStore((s) => s.accounts)
  const running = useAgentStore((s) => !!(s.activeConversationId && s.runningByConv[s.activeConversationId]))
  const checking = useAgentStore((s) => !!s.activeConversationId && s.checkingModelIds.includes(s.activeConversationId))
  const preparing = useAgentStore((s) => s.loadingDetail || (!!s.activeConversationId && s.preparingBranchIds.includes(s.activeConversationId)))
  const verifySelectedWebModel = useAgentStore((s) => s.verifySelectedWebModel)

  const setModel = useAgentStore((s) => s.setModel)
  const syncWebModels = useAgentStore((s) => s.syncWebModels)

  const { open, toggle, close, rootRef } = useDropdown<HTMLDivElement>()

  const parsed = parseModelSpec(currentModel)
  const readyAccount = accounts.find((a) => a.status === 'ready') ?? accounts[0]

  const extraWebModels = discoveredModels.filter((dm) => {
    const t = `${dm.title} ${dm.subtitle ?? ''}`.toLowerCase()
    if (/(?:^|[^a-z])(carbon|neon|hydrogen)(?:$|[^a-z])/.test(t)) return false
    if (/^(?:auto|自动|自動)(?:$|[^a-z])/.test(dm.title.trim().toLowerCase())) return false
    return true
  })

  const handleSelectModel = (baseId: string, defaultEffort?: ThinkingEffortLevel) => {
    if (baseId === 'auto') {
      setModel('auto')
      close()
      return
    }
    const nextEffort = parsed.hasExplicitEffort ? parsed.effort : (defaultEffort ?? parsed.effort)
    setModel(formatModelSpec(baseId, nextEffort))
  }

  const handleSelectThinkingLevel = (level: ThinkingEffortLevel) => {
    if (!parsed.supportsThinking) return
    setModel(formatModelSpec(parsed.baseModel, level))
    close()
  }

  const primaryBadgeName =
    parsed.baseModel === 'auto'
      ? 'Auto'
      : parsed.isWebDynamic
        ? parsed.displayName
        : parsed.pillLabel.split(' ')[0]

  const menuPlacement: MenuPlacement =
    placement === 'up' ? (align === 'end' ? 'top-end' : 'top-start') : align === 'end' ? 'bottom-end' : 'bottom-start'

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={toggle}
        className={cx(
          'inline-flex items-center gap-1.5 h-7 px-2 rounded-lg text-[12.5px] transition-colors',
          open ? 'bg-fg/[0.08] text-fg' : 'text-fg-2 hover:text-fg hover:bg-fg/[0.06]'
        )}
        title="切换 Gemini 网页端模型与 Thinking level"
      >
        <span className="truncate max-w-[120px] font-medium">{primaryBadgeName}</span>
        {checking && <RefreshCw className="w-3 h-3 animate-spin" aria-label="核对中" />}
        {parsed.supportsThinking && (
          <span className="inline-flex items-center gap-1 text-fg-3">
            <EffortBars level={parsed.effort} />
            <span className="text-[11.5px]">{parsed.effortLabel}</span>
          </span>
        )}
        <ChevronDown className={cx('w-3 h-3 text-fg-4 transition-transform', open && 'rotate-180')} />
      </button>

      {open && (
        <MenuSurface placement={menuPlacement} width={280}>
          <MenuLabel
            right={
              <button
                type="button"
                disabled={syncingModels}
                onClick={() => void syncWebModels(readyAccount?.id, false)}
                className="inline-flex items-center gap-1 text-[11px] text-fg-3 hover:text-fg disabled:opacity-50"
                title="从已登录的网页端菜单同步可用模型"
              >
                <RefreshCw className={cx('w-3 h-3', syncingModels && 'animate-spin')} />
                <span>{syncingModels ? '同步中…' : '同步网页模型'}</span>
              </button>
            }
          >
            模型
          </MenuLabel>

          {OFFICIAL_MODEL_CATALOG.map((item) => (
            <MenuItem
              key={item.id}
              label={item.taskTitle}
              description={item.modelName}
              selected={parsed.baseModel === item.id}
              onClick={() => handleSelectModel(item.id, item.defaultEffort)}
            />
          ))}

          {extraWebModels.length > 0 && (
            <>
              <MenuSeparator />
              <MenuLabel>网页端发现的模型</MenuLabel>
              {extraWebModels.map((dm) => (
                <MenuItem
                  key={dm.id}
                  label={dm.subtitle || dm.title}
                  description={<span className="text-ok">{dm.title}</span>}
                  selected={parsed.baseModel === dm.id}
                  onClick={() => handleSelectModel(dm.id)}
                />
              ))}
            </>
          )}

          <MenuSeparator />
          <MenuLabel>{parsed.supportsThinking ? '思考等级' : '自动模式不指定思考等级'}</MenuLabel>
          {THINKING_EFFORT_OPTIONS.map((lvl) => (
            <MenuItem
              key={lvl.value}
              icon={<EffortBars level={lvl.value} />}
              label={lvl.label}
              description={lvl.subtitle}
              disabled={!parsed.supportsThinking}
              selected={parsed.supportsThinking && parsed.effort === lvl.value}
              onClick={() => handleSelectThinkingLevel(lvl.value)}
            />
          ))}
          <MenuSeparator />
          <MenuItem
            icon={<ListChecks className="w-4 h-4" />}
            label={checking ? '正在核对…' : '应用并核对网页选择'}
            description="读取网页勾选项，不发送消息或附件"
            disabled={checking || preparing || running || syncingModels || readyAccount?.status !== 'ready'}
            onClick={() => { close(); void verifySelectedWebModel() }}
          />
        </MenuSurface>
      )}
    </div>
  )
}
