import React, { useState } from 'react'
import { ShieldAlert, X } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { Button, IconButton } from '@renderer/components/common/ui'

export const CaptchaAlertBanner: React.FC = () => {
  const captchaAlerts = useAgentStore((s) => s.captchaAlerts)
  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)
  const checkAccountLogin = useAgentStore((s) => s.checkAccountLogin)
  const dismissCaptchaAlert = useAgentStore((s) => s.dismissCaptchaAlert)
  const [verifyingId, setVerifyingId] = useState<string | null>(null)

  if (captchaAlerts.length === 0) return null

  return (
    <div className="shrink-0 px-4 pt-2 z-10 flex flex-col gap-1.5">
      {captchaAlerts.map((alert) => {
        const isVerifying = verifyingId === alert.accountId
        return (
          <div
            key={alert.id}
            className="max-w-[880px] w-full mx-auto flex flex-wrap items-center gap-x-3 gap-y-2 pl-3 pr-1.5 py-1.5 rounded-xl border border-err/30 bg-err/[0.07] text-[12.5px] gda-fade-in"
          >
            <ShieldAlert className="w-4 h-4 text-err shrink-0" />
            <div className="min-w-0 flex-1">
              <span className="font-medium text-fg mr-2">账号「{alert.accountLabel}」需要人工验证</span>
              <span className="text-fg-3">{alert.message}</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                size="xs"
                variant="primary"
                onClick={() => openLiveViewForTarget({ accountId: alert.accountId })}
              >
                打开实况视图完成验证
              </Button>
              <Button
                size="xs"
                variant="secondary"
                disabled={isVerifying}
                onClick={async () => {
                  setVerifyingId(alert.accountId)
                  try {
                    await checkAccountLogin(alert.accountId)
                  } finally {
                    setVerifyingId(null)
                  }
                }}
              >
                {isVerifying ? '检测中…' : '已完成 · 恢复队列'}
              </Button>
              <IconButton size="sm" onClick={() => dismissCaptchaAlert(alert.id)} title="忽略">
                <X className="w-3.5 h-3.5" />
              </IconButton>
            </div>
          </div>
        )
      })}
    </div>
  )
}
