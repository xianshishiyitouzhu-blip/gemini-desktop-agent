export type AccountHealthStatus =
  | 'ready'
  | 'unauthenticated'
  | 'rate_limited'
  | 'captcha_required'
  | 'disabled'

export interface GoogleAccountProfile {
  id: string
  label: string
  email?: string
  /** Electron session partition, e.g. 'persist:gemini-acct-<id>' */
  partition: string
  status: AccountHealthStatus
  /** Runtime-only. A cold page can expose its signed-in badge before the app is usable. */
  webPending?: 'login' | 'controls'
  activeSlots: number
  /** Safe concurrency per single web account (default 2 for Anti-Ban safety) */
  maxConcurrency: number
  cooldownUntil?: number
  totalTurns: number
  lastUsedAt?: string
  createdAt: string
}

export interface AntiBanPolicyConfig {
  /** Minimum human-like pause before submitting next prompt on same account */
  minInterTurnDelayMs: number
  /** Maximum jitter added to inter-turn delay (log-normal/uniform jitter) */
  maxInterTurnDelayMs: number
  /** Max simultaneous active generation streams per Google account */
  maxConcurrentPerAccount: number
  /** Immediately pause queue & open live Webview drawer if CAPTCHA detected */
  autoPauseOnCaptcha: boolean
  /** Strip Electron/* tokens & align Sec-CH-UA headers with standard Chrome */
  sanitizeUserAgent: boolean
}
