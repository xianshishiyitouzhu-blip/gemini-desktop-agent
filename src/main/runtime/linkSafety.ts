import { extname } from 'node:path'

/**
 * Extensions Windows runs (or hands to a script host) when a file is "opened". Clicking a link in
 * model output must not start one of these: that would run code the execution policy never saw.
 */
const LAUNCHABLE_EXTENSIONS = new Set([
  '.exe',
  '.com',
  '.scr',
  '.pif',
  '.cpl',
  '.msi',
  '.msp',
  '.mst',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.psd1',
  '.ps1xml',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.ws',
  '.hta',
  '.jar',
  '.py',
  '.pyw',
  '.pyz',
  '.pyc',
  '.sh',
  '.lnk',
  '.url',
  '.reg',
  '.inf',
  '.msc',
  '.scf',
  '.application',
  '.appref-ms',
  '.gadget',
  '.settingcontent-ms',
  '.library-ms',
  '.search-ms',
  '.appx',
  '.appxbundle',
  '.msix',
  '.msixbundle'
])

export function isLaunchableFile(filePath: string): boolean {
  return LAUNCHABLE_EXTENSIONS.has(extname(filePath).toLowerCase())
}

/**
 * True when a navigation stays inside the app itself (the dev server origin, or the packaged
 * renderer's index.html). Everything else must not replace the app window.
 */
export function isAppNavigationUrl(targetUrl: string, devServerUrl: string | undefined): boolean {
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return false
  }
  if (devServerUrl) {
    try {
      return target.origin === new URL(devServerUrl).origin
    } catch {
      return false
    }
  }
  if (target.protocol !== 'file:') return false
  const path = decodeURIComponent(target.pathname).replace(/\\/g, '/').toLowerCase()
  return path.endsWith('/renderer/index.html')
}
