import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ExternalLink,
  Globe,
  Layers,
  MoveHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings2
} from 'lucide-react'
import { getAgentApi } from '@renderer/lib/ipcClient'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { cx } from '@renderer/lib/format'
import { Button, IconButton, StatusDot } from '@renderer/components/common/ui'
import { ACCOUNT_STATUS_META, webPendingLabel } from '@renderer/components/common/modes'

export const LiveWebDrawerTab: React.FC = () => {
  const accounts = useAgentStore((s) => s.accounts)
  const liveSlots = useAgentStore((s) => s.liveSlots)
  const liveTargetAccountId = useAgentStore((s) => s.liveTargetAccountId)
  const liveTargetSlotId = useAgentStore((s) => s.liveTargetSlotId)
  const inspectorOpen = useAgentStore((s) => s.inspectorOpen)
  const inspectorTab = useAgentStore((s) => s.inspectorTab)
  const inspectorWidth = useAgentStore((s) => s.inspectorWidth)
  const isResizingInspector = useAgentStore((s) => s.isResizingInspector)
  const floatingOverlayOpen = useAgentStore((s) => s.floatingOverlayOpen)
  const settingsOpen = useAgentStore((s) => s.settingsOpen)
  const paletteOpen = useAgentStore((s) => s.paletteOpen)

  const setLiveTarget = useAgentStore((s) => s.setLiveTarget)
  const checkAccountLogin = useAgentStore((s) => s.checkAccountLogin)
  const loginAccountViaSystemBrowser = useAgentStore((s) => s.loginAccountViaSystemBrowser)
  const resetAccountCookies = useAgentStore((s) => s.resetAccountCookies)
  const createAccount = useAgentStore((s) => s.createAccount)
  const refreshAccounts = useAgentStore((s) => s.refreshAccounts)
  const openSettings = useAgentStore((s) => s.openSettings)

  const anchorRef = useRef<HTMLDivElement>(null)
  const lastDispatchedSignatureRef = useRef<string>('')
  const [measuredBounds, setMeasuredBounds] = useState<{
    x: number
    y: number
    width: number
    height: number
  } | null>(null)
  const checkingLoginIds = useAgentStore(s => s.checkingLoginIds)
  const [chromeLoggingIn, setChromeLoggingIn] = useState(false)
  const [resetTarget, setResetTarget] = useState<string>()
  const [resetting, setResetting] = useState(false)

  const effectiveAccountId = liveTargetAccountId ?? accounts[0]?.id
  const effectiveAccount = accounts.find((a) => a.id === effectiveAccountId)
  const verifying = !!effectiveAccountId && checkingLoginIds.includes(effectiveAccountId)
  const inUse = liveSlots.some(s => s.accountId === effectiveAccountId && s.busy)
  const pending = resetting || chromeLoggingIn || verifying
  useEffect(() => { setResetTarget(undefined) }, [effectiveAccountId, liveTargetSlotId, inspectorTab, inspectorOpen])
  const hasBlockingOverlay = settingsOpen || paletteOpen || floatingOverlayOpen
  const shouldShowNativeView =
    inspectorOpen && inspectorTab === 'live' && !hasBlockingOverlay && !isResizingInspector

  const syncAnchorBounds = useCallback(() => {
    const el = anchorRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const bounds = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height))
    }
    setMeasuredBounds(bounds)

    if (shouldShowNativeView && bounds.width > 20 && bounds.height > 20) {
      const sig = `show:${effectiveAccountId ?? ''}:${liveTargetSlotId ?? ''}:${bounds.x},${bounds.y},${bounds.width},${bounds.height}`
      if (lastDispatchedSignatureRef.current === sig) return
      lastDispatchedSignatureRef.current = sig
      void getAgentApi()
        .toggleLiveDrawer({
          visible: true,
          accountId: effectiveAccountId,
          slotId: liveTargetSlotId,
          bounds
        })
        .catch(() => {})
    } else {
      if (lastDispatchedSignatureRef.current === 'hidden') return
      lastDispatchedSignatureRef.current = 'hidden'
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  }, [shouldShowNativeView, effectiveAccountId, liveTargetSlotId])

  useEffect(() => {
    const el = anchorRef.current
    if (!el) return

    let rafId = 0
    const scheduleMeasure = () => {
      cancelAnimationFrame(rafId)
      rafId = requestAnimationFrame(() => {
        syncAnchorBounds()
      })
    }

    scheduleMeasure()

    const observer = new ResizeObserver(() => scheduleMeasure())
    observer.observe(el)
    window.addEventListener('resize', scheduleMeasure)

    return () => {
      cancelAnimationFrame(rafId)
      observer.disconnect()
      window.removeEventListener('resize', scheduleMeasure)
      lastDispatchedSignatureRef.current = 'hidden'
      void getAgentApi().toggleLiveDrawer({ visible: false }).catch(() => {})
    }
  }, [syncAnchorBounds, inspectorWidth])

  // Re-sync whenever visibility conditions change (mouseup after resize, overlay closed, …)
  useEffect(() => {
    syncAnchorBounds()
  }, [syncAnchorBounds])

  const handleQuickAddAccount = async () => {
    const created = await createAccount(`Google 账号 #${accounts.length + 1}`)
    if (created) setLiveTarget({ accountId: created.id, slotId: undefined })
  }

  const statusMeta = effectiveAccount ? ACCOUNT_STATUS_META[effectiveAccount.status] : undefined

  return (
    <div className="h-full flex flex-col overflow-hidden bg-main">
      {/* Controls */}
      <div className="shrink-0 p-2.5 border-b border-line space-y-2">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <span className="absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none flex items-center">
              {statusMeta ? <StatusDot tone={statusMeta.tone} /> : <Globe className="w-3.5 h-3.5 text-fg-4" />}
            </span>
            <select
              value={effectiveAccountId ?? ''}
              onChange={(e) => setLiveTarget({ accountId: e.target.value || undefined, slotId: undefined })}
              className="w-full h-8 pl-7 pr-7 rounded-lg border border-line bg-raised text-[12.5px] text-fg appearance-none truncate hover:border-line-strong focus:border-fg-4 focus:outline-none"
            >
              {accounts.length === 0 ? (
                <option value="">暂无账号 · 点击右侧「新账号」</option>
              ) : (
                accounts.map((acct) => (
                  <option key={acct.id} value={acct.id}>
                    {acct.label}
                    {' · '}{checkingLoginIds.includes(acct.id) ? '检测中' : webPendingLabel([acct]) ?? ACCOUNT_STATUS_META[acct.status]?.label ?? acct.status}
                  </option>
                ))
              )}
            </select>
            <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-fg-4 pointer-events-none" />
          </div>

          <Button
            size="sm"
            icon={<Plus className="w-3.5 h-3.5" />}
            onClick={() => void handleQuickAddAccount()}
            title="创建一个新的 Google 登录隔离分区"
          >
            新账号
          </Button>
          <IconButton size="sm" onClick={() => void refreshAccounts()} title="刷新账号与活跃槽位">
            <RefreshCw className="w-3.5 h-3.5" />
          </IconButton>
          <IconButton size="sm" onClick={() => openSettings('accounts')} title="打开账号池设置">
            <Settings2 className="w-3.5 h-3.5" />
          </IconButton>
        </div>

        {effectiveAccountId && resetTarget === effectiveAccountId ? (
          <div className="space-y-2 text-[12px] text-fg-2">
            <p>重置会清空「{effectiveAccount?.label}」的网页登录状态和本地网页缓存，未发送的网页草稿可能丢失。检测登录不需要重置。</p>
            <div className="flex gap-2 justify-end">
              <Button size="sm" disabled={resetting} onClick={() => setResetTarget(undefined)}>取消</Button>
              <Button size="sm" disabled={pending || inUse} onClick={async () => {
                setResetting(true)
                try { await resetAccountCookies(effectiveAccountId) }
                finally { setResetting(false); setResetTarget(undefined) }
              }}>确认清空</Button>
            </div>
          </div>
        ) : effectiveAccountId && (
          <>
          {verifying ? (
            <p className="text-[12px] text-fg-2">正在核对网页登录状态，不会自动发送消息。</p>
          ) : effectiveAccount?.webPending === 'controls' ? (
            <p className="text-[12px] text-fg-2">已识别网页账号，正在等待模型菜单加载。无需重新登录，草稿不会自动发送。</p>
          ) : effectiveAccount?.webPending === 'login' ? (
            <p className="text-[12px] text-fg-2">网页还未显示账号状态。页面加载后可点「检测」。草稿不会自动发送。</p>
          ) : effectiveAccount?.status === 'unauthenticated' && (
            <p className="text-[12px] text-fg-2">在下方网页完成登录，再点「检测」。已有消息和草稿不会自动发送。</p>
          )}
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              className="flex-1"
              disabled={pending || inUse}
              icon={<ExternalLink className="w-3.5 h-3.5" />}
              onClick={async () => {
                setChromeLoggingIn(true)
                try {
                  await loginAccountViaSystemBrowser(effectiveAccountId)
                } finally {
                  setChromeLoggingIn(false)
                }
              }}
              title="调用本机系统 Chrome 完成登录并自动导入会话"
            >
              {chromeLoggingIn ? '等待 Chrome 同步…' : '用系统 Chrome 登录并同步'}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={pending}
              icon={<CheckCircle2 className="w-3.5 h-3.5" />}
              onClick={() => void checkAccountLogin(effectiveAccountId)}
              title="检测并刷新当前账号登录状态"
            >
              {verifying ? '检测中' : '检测'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<RotateCcw className="w-3.5 h-3.5" />}
              disabled={pending || inUse}
              onClick={() => setResetTarget(effectiveAccountId)}
              title="清空该分区旧缓存与 Cookie"
            >
              重置
            </Button>
          </div>
          </>
        )}

        {/* Slot switcher */}
        <div className="flex items-center gap-1.5 overflow-x-auto text-[11.5px]">
          <span className="text-fg-4 shrink-0">槽位</span>
          {liveSlots.length === 0 ? (
            <span className="text-fg-4">无并发槽位 · 显示所选账号主页</span>
          ) : (
            liveSlots.map((slot) => {
              const selected = liveTargetSlotId === slot.slotId
              return (
                <button
                  key={slot.slotId}
                  type="button"
                  onClick={() =>
                    setLiveTarget({ accountId: slot.accountId, slotId: selected ? undefined : slot.slotId })
                  }
                  className={cx(
                    'inline-flex items-center gap-1.5 h-6 px-2 rounded-md border font-mono shrink-0 transition-colors',
                    selected
                      ? 'border-accent/50 bg-accent/10 text-fg'
                      : 'border-line text-fg-3 hover:text-fg hover:border-line-strong'
                  )}
                  title={`${slot.accountLabel} · ${slot.chatUrl}`}
                >
                  <StatusDot tone={slot.busy ? 'ok' : 'idle'} pulse={slot.busy} />
                  <span>{slot.ownerAgentId}</span>
                  {slot.modelCheck && (
                    <span className="text-fg-3">
                      · 上次核对 {slot.modelCheck.model}{slot.modelCheck.effort
                        ? ' · ' + ({ high: '高', medium: '中', low: '低' } as const)[slot.modelCheck.effort]
                        : slot.modelCheck.effortVerified ? '' : '（档位未确认）'}
                    </span>
                  )}
                </button>
              )
            })
          )}
        </div>
      </div>

      {/* Native WebContentsView mount anchor */}
      <div
        ref={anchorRef}
        className={cx(
          'flex-1 w-full relative flex flex-col items-center justify-center p-6 text-center select-none transition-colors',
          isResizingInspector ? 'bg-sunken border border-dashed border-line-strong' : 'bg-sunken'
        )}
      >
        {isResizingInspector ? (
          <div className="max-w-xs w-full p-4 rounded-2xl bg-raised border border-line gda-shadow space-y-2.5">
            <div className="w-9 h-9 rounded-xl bg-fg/[0.05] border border-line flex items-center justify-center mx-auto text-fg-2">
              <MoveHorizontal className="w-4 h-4" />
            </div>
            <div className="text-[13px] font-medium text-fg">正在调整实况视口尺寸</div>
            {measuredBounds && (
              <div className="px-3 py-1.5 rounded-lg bg-sunken border border-line font-mono text-[12px] text-fg">
                {measuredBounds.width} × {measuredBounds.height} px
                <span className="text-fg-4 ml-1.5">(栏宽 {inspectorWidth}px)</span>
              </div>
            )}
            <p className="text-[11.5px] text-fg-4 leading-relaxed">松开鼠标后自动恢复原生实况视图。</p>
          </div>
        ) : hasBlockingOverlay ? (
          <div className="max-w-xs space-y-2 text-fg-3">
            <Layers className="w-6 h-6 mx-auto text-fg-4" />
            <p className="text-[13px] font-medium text-fg-2">浮层交互避让中</p>
            <p className="text-[12px] leading-relaxed">关闭弹出菜单或设置窗口后立即恢复实况视图。</p>
          </div>
        ) : (
          <div className="max-w-xs space-y-2 text-fg-3">
            <Globe className="w-7 h-7 mx-auto text-fg-4" />
            <p className="text-[13px] font-medium text-fg-2">Live Gemini Web 实况视口</p>
            <p className="text-[12px] leading-relaxed">
              在此挂载 <code className="font-mono text-fg-2">gemini.google.com</code> 真实隔离分区视图。
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
