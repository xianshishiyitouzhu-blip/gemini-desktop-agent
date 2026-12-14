/** Remote documents are not the workbench. Keep their privileges independent
 * of the local Agent's command approval mode. */
function documentOrigin(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.origin
  } catch { /* Reject malformed or relative destinations. */ }
  return undefined
}

export function isAccountPopup(value: string): boolean {
  const origin = documentOrigin(value)
  return origin === 'https://accounts.google.com' || origin === 'https://gemini.google.com'
}

export function allowedRemotePermission(permission: string, url: string, mainFrame: boolean): boolean {
  return mainFrame && permission === 'clipboard-sanitized-write' &&
    documentOrigin(url) === 'https://gemini.google.com'
}

/** Compare DNS labels, not arbitrary string suffixes. */
export function allowedAccountDomain(host: string): boolean {
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]+$/.test(host)) return false
  return ['google.com', 'googleapis.com', 'googleusercontent.com'].some(
    domain => host === domain || host.endsWith('.' + domain)
  )
}
