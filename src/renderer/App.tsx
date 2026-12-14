import React, { useEffect } from 'react'
import { useAgentStore } from './store/useAgentStore'
import { syncTitleBarOverlay } from './lib/theme'
import {
  ChatStreamPane,
  CommandPalette,
  ImageAnnotatorDialog,
  LeftSidebar,
  RightInspector,
  RollbackConflictDialog,
  SettingsDialog,
  TaskOverviewDialog,
  ToastViewport
} from './components'

/**
 * Window title strip. Hidden in most styles (each pane's own header is the drag area); the 极光
 * style floats the panes below it, so it becomes the draggable bar under the window buttons.
 */
const TitleStrip: React.FC = () => {
  const title = useAgentStore((s) => {
    const conv = s.conversations.find((c) => c.id === s.activeConversationId)
    return conv?.title?.trim() || ''
  })
  return (
    <div className="gda-title-strip gda-drag-region" aria-hidden>
      <span className="truncate">{title ? `Gemini Agent · ${title}` : 'Gemini Agent'}</span>
    </div>
  )
}

export const App: React.FC = () => {
  const bootstrap = useAgentStore((s) => s.bootstrap)
  const resolvedTheme = useAgentStore((s) => s.resolvedTheme)
  const resolvedSkin = useAgentStore((s) => s.resolvedSkin)
  const inspectorOpen = useAgentStore((s) => s.inspectorOpen)

  // The window buttons paint their own background: keep it the colour of the surface under them
  useEffect(() => {
    syncTitleBarOverlay(resolvedTheme, resolvedSkin, inspectorOpen)
  }, [resolvedTheme, resolvedSkin, inspectorOpen])

  // Global keyboard shortcuts (Claude Code Desktop style)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const s = useAgentStore.getState()
      const mod = e.ctrlKey || e.metaKey
      const key = e.key.toLowerCase()

      if (mod && !e.shiftKey && !e.altKey) {
        if (key === 'n') {
          e.preventDefault()
          void s.createNewConversation()
          return
        }
        if (key === 'k') {
          e.preventDefault()
          s.setPaletteOpen(!s.paletteOpen)
          return
        }
        if (key === 'b') {
          e.preventDefault()
          s.setSidebarCollapsed(!s.sidebarCollapsed)
          return
        }
        if (key === 'j') {
          e.preventDefault()
          s.setInspectorOpen(!s.inspectorOpen)
          return
        }
        if (key === ',') {
          e.preventDefault()
          if (s.settingsOpen) s.closeSettings()
          else s.openSettings('general')
          return
        }
      }

      if (mod && e.shiftKey && !e.altKey && key === 'n') {
        e.preventDefault()
        if (!e.repeat) void s.createNewConversation({ mode: 'chat' })
        return
      }
      if (mod && e.shiftKey && !e.altKey && key === 'o') {
        e.preventDefault()
        if (s.overviewOpen) s.closeOverview()
        else s.openOverview()
        return
      }

      // Esc anywhere (outside inputs that already handled it) interrupts a running turn
      if (e.key === 'Escape' && !e.defaultPrevented) {
        const convId = s.activeConversationId
        const running = Boolean(convId && s.runningByConv[convId])
        if (running && !s.settingsOpen && !s.paletteOpen && !s.overviewOpen && !s.floatingOverlayOpen) {
          e.preventDefault()
          void s.abortCurrentConversation()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Coming back to the window counts as having seen how the open conversation's run ended
  useEffect(() => {
    let leftAt: number | undefined
    const onBlur = () => { leftAt ??= Date.now() }
    const onFocus = () => {
      if (document.visibilityState === 'hidden') return
      const s = useAgentStore.getState()
      if (leftAt !== undefined) {
        const elapsed = Date.now() - leftAt
        leftAt = undefined
        void s.recheckOnResume(elapsed)
      }
      if (s.activeConversationId) s.markRunSeen(s.activeConversationId)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') onBlur()
      else if (document.hasFocus()) onFocus()
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  // Follow the OS colour scheme when the theme preference is "system"
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: light)')
    if (!mq) return
    const onChange = () => useAgentStore.getState().syncSystemTheme()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  useEffect(() => {
    let cleanup: (() => void) | undefined
    let disposed = false

    void bootstrap().then((fn) => {
      if (disposed) {
        fn()
      } else {
        cleanup = fn
      }
    })

    return () => {
      disposed = true
      cleanup?.()
    }
  }, [bootstrap])

  return (
    <div className="gda-shell relative h-screen w-screen flex bg-app text-fg overflow-hidden">
      <TitleStrip />
      <LeftSidebar />
      <ChatStreamPane />
      <RightInspector />

      <SettingsDialog />
      <RollbackConflictDialog />
      <ImageAnnotatorDialog />
      <TaskOverviewDialog />
      <CommandPalette />
      <ToastViewport />
    </div>
  )
}

export default App
