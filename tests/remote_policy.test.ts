import { describe, expect, it } from 'vitest'
import { allowedAccountDomain, allowedRemotePermission, isAccountPopup } from '../src/main/bridge/remotePolicy'

describe('Remote web permissions', () => {
  it('allows a sanitized write only from the primary Gemini document', () => {
    const write = 'clipboard-sanitized-write'
    const page = 'https://gemini.google.com/app'
    expect(allowedRemotePermission(write, page, true)).toBe(true)
    expect(allowedRemotePermission(write, page, false)).toBe(false)
    for (const flag of ['clipboard-read', 'notifications', 'media', 'camera', 'fullscreen', 'openExternal']) {
      expect(allowedRemotePermission(flag, page, true)).toBe(false)
    }
    for (const url of ['https://accounts.google.com/', 'https://example.org/', 'blob:' + page, '']) {
      expect(allowedRemotePermission(write, url, true)).toBe(false)
    }
  })

  it('validates complete secure origins before routing account popups', () => {
    expect(isAccountPopup('https://gemini.google.com/app')).toBe(true)
    expect(isAccountPopup('https://accounts.google.com/')).toBe(true)
    for (const url of ['https://gemini.google.com.example.org/', 'http://accounts.google.com/',
      'https://example.org@accounts.google.com/', 'https://accounts.google.com:9090/', 'not a URL']) {
      expect(isAccountPopup(url)).toBe(false)
    }
  })

  it('respects domain label boundaries', () => {
    expect(allowedAccountDomain('accounts.google.com')).toBe(true)
    expect(allowedAccountDomain('google.com')).toBe(true)
    for (const host of ['.google.com', 'notgoogle.com', 'google.com.example.org', 'google.com:443', '']) {
      expect(allowedAccountDomain(host)).toBe(false)
    }
  })
})
