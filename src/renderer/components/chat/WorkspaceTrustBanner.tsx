import React, { useState } from 'react'
import { ShieldQuestion, X } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { normalizePath } from '@renderer/lib/format'
import { readLocalJson, writeLocalJson } from '@renderer/lib/theme'
import { describeUntrusted, untrustedFilesOf } from '@renderer/lib/workspaceTrust'
import { Button } from '@renderer/components/common/ui'

const DISMISSED_KEY = 'gda.trustBannerDismissed'

/**
 * Sits above the composer while the current workspace brings rules, skills, hooks or MCP servers
 * of its own that are not given to the agent because the user has not trusted the workspace yet.
 */
export const WorkspaceTrustBanner: React.FC = () => {
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const untrusted = useAgentStore((s) => s.untrustedWorkspaceConfigs)
  const trustWorkspace = useAgentStore((s) => s.trustWorkspace)
  const [dismissed, setDismissed] = useState<string[]>(() => readLocalJson<string[]>(DISMISSED_KEY, []))
  const [busy, setBusy] = useState(false)

  const files = untrustedFilesOf(untrusted, workspacePath)
  const key = normalizePath(workspacePath).toLowerCase()
  if (!workspacePath || files.length === 0 || dismissed.includes(key)) return null

  const dismiss = (): void => {
    const next = [...dismissed.filter((d) => d !== key), key].slice(-200)
    writeLocalJson(DISMISSED_KEY, next)
    setDismissed(next)
  }

  return (
    <div
      data-trust-banner
      className="flex items-start gap-2.5 rounded-2xl border border-warn/35 bg-warn/[0.06] px-3.5 py-2.5 gda-fade-in"
    >
      <ShieldQuestion className="w-4 h-4 text-warn shrink-0 mt-0.5" />
      <div className="flex-1 min-w-0 text-[12.5px] leading-relaxed text-fg-2">
        这个项目自带{describeUntrusted(files)}，还没交给 Agent，因为你还没信任这个项目。
        <span className="text-fg-3">是你自己的项目就点「信任」；从网上下载的仓库先看看再说。</span>
      </div>
      <Button
        size="xs"
        variant="primary"
        disabled={busy}
        onClick={() => {
          setBusy(true)
          void trustWorkspace(workspacePath).finally(() => setBusy(false))
        }}
      >
        信任这个项目
      </Button>
      <button
        type="button"
        onClick={dismiss}
        title="不再提示这个项目"
        className="w-6 h-6 -mr-1 rounded-full inline-flex items-center justify-center text-fg-4 hover:text-fg hover:bg-fg/[0.07] shrink-0"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
