import { extractChatIdFromUrl, matchesComposerTarget } from './composerGuard'

/** Only inspect visible controls in the Gemini chrome, never page text, email snippets or cookies. */
export interface WebAccountControl {
  label?: string | null
  text?: string | null
  href?: string
  profileImage?: boolean
}

export type WebLoginState = 'signed-in' | 'signed-out' | 'unknown'

/** In a conversation the web header can replace the account badge with a three-dot menu.
 * This is a recent positive UI reading on a separate home page in the SAME Electron session.
 * It is never persisted, sent upstream, or used on the landing page or another conversation. */
export interface HomeAccountReading { chatUrl: string; checkedAt: number }
const READING_MS = 60_000
/** This bounds stale badges on window resume; it never extends a per-chat proof. */
export const RECHECK_AFTER_IDLE_MS = 5 * 60_000
// An editor and send button can take up to 12 + 8 seconds to settle. Renew
// early; never extend the lifetime of a reading or reuse it across chats.
export const COMPOSER_RESERVE_MS = 25_000

export function accountHomeForChat(url: string): string | undefined {
  if (!extractChatIdFromUrl(url)) return
  return accountHomeForPage(url)
}

/** Refresh only a known Gemini landing page or a validated chat, keeping the same account index. */
export function accountHomeForPage(url: string): string | undefined {
  if (!matchesComposerTarget(url, {}) && !extractChatIdFromUrl(url)) return
  const parsed = new URL(url)
  const index = /^\/u\/(\d+)\//.exec(parsed.pathname)?.[1]
  const queryUser = parsed.searchParams.get('authuser')
  if (queryUser !== null && (!/^\d+$/.test(queryUser) || (index && index !== queryUser))) return
  const account = index ?? queryUser
  return parsed.origin + (account ? '/u/' + account : '') + '/app'
}

export function pageIsSignedIn(state: WebLoginState, url: string, reading?: HomeAccountReading, now = Date.now(), requiredMs = 0): boolean {
  if (state === 'signed-in') return true
  if (state !== 'unknown' || !reading || reading.chatUrl !== url || !accountHomeForChat(url)) return false
  const age = now - reading.checkedAt
  return age >= 0 && age + Math.max(0, requiredMs) < READING_MS
}

export const LOGIN_NEEDED = 'AUTH_REQUIRED: Gemini 网页未登录。请打开实况 Web 登录，点击「检测」后再重试。'
export const LOGIN_UNCONFIRMED = 'AUTH_REQUIRED: 暂时无法确认 Gemini 网页的登录状态。请在实况 Web 等待页面加载后点击「检测」。'

function clean(value?: string | null): string {
  return (value ?? '').replace(/[\u200B-\u200F\u2066-\u2069\uFEFF]/g, '').replace(/\s+/g, ' ').trim()
}

export function webLoginState(pageUrl: string, controls: Iterable<WebAccountControl>): WebLoginState {
  let origin: string
  try { origin = new URL(pageUrl).origin } catch { return 'unknown' }
  if (origin === 'https://accounts.google.com') return 'signed-out'
  if (origin !== 'https://gemini.google.com') return 'unknown'
  let signedIn = false
  for (const control of controls) {
    // A single button often exposes BOTH aria-label="登录" and textContent="登录".
    const label = clean(control.label)
    if ([label, clean(control.text)].some(t => /^(?:sign in|log in|登录|登入|登錄|ログイン|로그인)(?: Google)?$/i.test(t))) {
      return 'signed-out'
    }
    let accountPath = ''
    if (control.href) {
      try {
        const link = new URL(control.href, pageUrl)
        if (link.origin === 'https://accounts.google.com') accountPath = link.pathname
      } catch { /* no usable link */ }
    }
    if (/^\/(?:ServiceLogin|(?:v\d+\/)?signin)(?:\/|$)/i.test(accountPath)) return 'signed-out'
    if (/^\/SignOutOptions(?:\/|$)/i.test(accountPath) ||
        /^Google\s*(?:Account|账号|帐号|帳戶|帳號|账户|アカウント|계정)(?:\s|[:：(（]|$)/i.test(label) ||
        control.profileImage) signedIn = true
  }
  return signedIn ? 'signed-in' : 'unknown'
}
