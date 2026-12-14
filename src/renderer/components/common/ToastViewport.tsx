import React from 'react'
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'

/**
 * Bottom-left toast stack. Kept over the sidebar on purpose: the right inspector can host a
 * native WebContentsView (Live Web) that would paint over any DOM toast placed there.
 */
export const ToastViewport: React.FC = () => {
  const toasts = useAgentStore((s) => s.toasts)
  const dismissToast = useAgentStore((s) => s.dismissToast)

  if (toasts.length === 0) return null

  return (
    <div className="fixed bottom-4 left-4 z-[60] flex flex-col gap-2 w-[340px] max-w-[calc(100vw-2rem)] pointer-events-none">
      {toasts.map((toast) => {
        const icon =
          toast.kind === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-ok shrink-0" />
          ) : toast.kind === 'warning' ? (
            <AlertTriangle className="w-4 h-4 text-warn shrink-0" />
          ) : toast.kind === 'error' ? (
            <XCircle className="w-4 h-4 text-err shrink-0" />
          ) : (
            <Info className="w-4 h-4 text-fg-3 shrink-0" />
          )

        return (
          <div
            key={toast.id}
            className="pointer-events-auto flex items-start gap-2.5 pl-3 pr-2 py-2.5 rounded-xl border border-line bg-pop gda-shadow text-[12.5px] text-fg gda-pop-in"
          >
            <span className="mt-px">{icon}</span>
            <span className="flex-1 leading-[1.5] break-words">{toast.text}</span>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              className="p-0.5 rounded-md text-fg-4 hover:text-fg hover:bg-fg/[0.07] transition-colors"
              title="关闭"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}
