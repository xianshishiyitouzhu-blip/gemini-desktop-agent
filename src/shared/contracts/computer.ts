/** Only the trusted workbench can grant a window. Models never supply a window id. */
export interface ComputerWindow {
  id: string
  app: string
  title: string
}

export type ComputerRequest =
  | { action: 'list' }
  | { action: 'start'; conversationId: string; windowId: string }
  | { action: 'pause' | 'resume' | 'stop' | 'refresh'; conversationId: string }

export interface ComputerState {
  conversationId: string
  target: ComputerWindow
  paused: boolean
  busy: boolean
  expiresAt: number
  steps: number
  shortcut: boolean
  activity: { time: number; label: string }[]
  preview?: { dataUrl: string; width: number; height: number; time: number }
}

export const COMPUTER_PAUSE_KEY = 'Ctrl+Alt+F8'
export const COMPUTER_SESSION_MINUTES = 15
export const COMPUTER_MAX_STEPS = 40
