import { describe, expect, it } from 'vitest'
import { accountHomeForChat, pageIsSignedIn, webLoginState, LOGIN_NEEDED, type WebAccountControl } from '../src/shared/webAccount'
import { guardSubmissionFailure } from '../src/shared/composerGuard'

const page = 'https://gemini.google.com/app'
const profile = { label: 'Google 账号：测试 (demo@example.org)' }

describe('Gemini live page login evidence', () => {
  it('scopes a compact-chat homepage check to a single live URL for less than one minute', () => {
    const chatUrl = page + '/abcd1234'
    const reading = { chatUrl, checkedAt: 1234 }
    expect(pageIsSignedIn('unknown', chatUrl, reading, 1300)).toBe(true)
    expect(pageIsSignedIn('unknown', chatUrl, reading, 61234)).toBe(false)
    expect(pageIsSignedIn('unknown', chatUrl, reading, 61230)).toBe(true)
    expect(pageIsSignedIn('unknown', chatUrl, reading, 61230, 5)).toBe(false)
    expect(pageIsSignedIn('unknown', chatUrl, reading, 61234, -1000)).toBe(false)
    expect(pageIsSignedIn('unknown', chatUrl, reading, 33_000, 25_000)).toBe(true)
    expect(pageIsSignedIn('unknown', chatUrl, reading, 12)).toBe(false)
    expect(pageIsSignedIn('unknown', chatUrl + 'a', reading, 1300)).toBe(false)
    expect(pageIsSignedIn('unknown', page, { ...reading, chatUrl: page }, 1300)).toBe(false)
    expect(pageIsSignedIn('signed-out', chatUrl, reading, 1300)).toBe(false)
  })

  it('only uses the matching Gemini profile homepage for a conversation, never other origins or guest pages', () => {
    expect(accountHomeForChat(page + '/abcdef12')).toBe(page)
    expect(accountHomeForChat('https://gemini.google.com/u/2/app/123456789')).toBe('https://gemini.google.com/u/2/app')
    expect(accountHomeForChat(page + '/abcdef12?authuser=3')).toBe('https://gemini.google.com/u/3/app')
    expect(accountHomeForChat('https://gemini.google.com/u/2/app/123456789?authuser=1')).toBeUndefined()
    expect(accountHomeForChat(page + '/abcdef12?authuser=example')).toBeUndefined()
    expect(accountHomeForChat(page)).toBeUndefined()
    expect(accountHomeForChat('https://example.org/app/abcdef12')).toBeUndefined()
  })
  it.each<WebAccountControl>([
    { label: '登录', text: '登录' }, { text: ' Sign  in ', label: 'Sign in' },
    { label: '\u200e登入\u200f' }, { href: 'https://accounts.google.com/ServiceLogin?continue=app' },
    { text: '登录', label: '登录到您的账号' }
  ])('prefers a real login control even with a stale avatar: %j', (login) => {
    expect(webLoginState(page, [profile, login])).toBe('signed-out')
    expect(webLoginState(page, [login, profile])).toBe('signed-out')
  })

  it.each<WebAccountControl>([
    profile, { label: 'Google Account: Example' }, { label: 'Google 帳戶：測試' },
    { href: 'https://accounts.google.com/SignOutOptions?src=example' }, { profileImage: true }
  ])('accepts a Google account control on Gemini: %j', control => {
    expect(webLoginState(page, [control])).toBe('signed-in')
    expect(webLoginState('https://accounts.google.com/signin', [control])).toBe('signed-out')
    expect(webLoginState('https://gemini.google.com.example.org/app', [control])).toBe('unknown')
  })

  it('never infers an account from an email, a composer, model or URL query', () => {
    expect(webLoginState(page + '?continue=accounts.google.com', [
      { text: '使用 Gemini', label: 'demo@example.org' }, { label: '问问 Gemini' },
      { text: 'Neon 高' }, { href: 'https://example.org/SignOutOptions' }
    ])).toBe('unknown')
    expect(webLoginState(page, [])).toBe('unknown')
    expect(guardSubmissionFailure(LOGIN_NEEDED)).toEqual({ delivered: false, recoverable: false })
  })
})
