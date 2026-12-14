import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { app, session, type CookiesSetDetails, type Session } from 'electron'
import WebSocket from 'ws'
import { allowedAccountDomain, allowedRemotePermission } from './remotePolicy'

export interface StealthSessionOptions {
  /** Whether to sanitize Electron UA tokens and align Sec-CH-UA headers (default: true) */
  sanitizeUserAgent?: boolean
  /** Optional proxy rules string for Electron session.setProxy, e.g. 'http://127.0.0.1:7890' */
  proxyRules?: string
}

export interface ManagedBrowserLaunchOptions {
  /** Account ID used to isolate the managed browser profile directory */
  accountId: string
  /** Optional base directory to store managed browser profiles (defaults to app.getPath('userData')/ManagedBrowsers) */
  profileRootDir?: string
  /** Target URL to open in standalone app window mode (default: https://gemini.google.com/app) */
  targetUrl?: string
  /** Preferred system browser channel */
  preferredChannel?: 'chrome' | 'msedge'
}

export interface ManagedBrowserLaunchResult {
  browserChannel: 'chrome' | 'msedge'
  executablePath: string
  userDataDir: string
  pid?: number
  process: ChildProcess
}

/**
 * Extracts the real underlying Chromium major version bundled in Electron,
 * falling back to a modern stable Chrome release number when running outside Electron (e.g. unit tests).
 */
export function resolveChromiumMajorVersion(): string {
  const rawChromeVer = process.versions.chrome
  if (rawChromeVer && /^\d+/.test(rawChromeVer)) {
    return rawChromeVer.split('.')[0]!
  }
  return '136'
}

/**
 * Builds a clean, standard Windows Google Chrome User-Agent string without `Electron/*` or app tokens.
 */
export function buildCleanChromeUserAgent(majorVersion = resolveChromiumMajorVersion()): string {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`
}

/**
 * Builds standard Sec-CH-UA Client Hints headers matching official Google Chrome on Windows.
 */
export function buildChromeClientHints(majorVersion = resolveChromiumMajorVersion()): Record<string, string> {
  const fullVersion = process.versions.chrome || `${majorVersion}.0.0.0`
  return {
    'Sec-CH-UA': `"Chromium";v="${majorVersion}", "Google Chrome";v="${majorVersion}", "Not-A.Brand";v="99"`,
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
    'Sec-CH-UA-Full-Version-List': `"Chromium";v="${fullVersion}", "Google Chrome";v="${fullVersion}", "Not-A.Brand";v="99.0.0.0"`
  }
}

/**
 * Factory that configures isolated Electron `persist:gemini-acct-<id>` sessions
 * with clean browser headers, permission guards, and optional system Chrome fallback login.
 */
export class StealthSessionFactory {
  private readonly configuredPartitions = new Set<string>()
  private globalFallbackApplied = false

  /**
   * Strips `Electron/*` from Electron's global `app.userAgentFallback` once per process.
   */
  public applyGlobalUserAgentFallback(): void {
    if (this.globalFallbackApplied) return
    this.globalFallbackApplied = true
    try {
      if (app && typeof app.userAgentFallback === 'string') {
        app.userAgentFallback = buildCleanChromeUserAgent()
      }
    } catch {
      // Safe no-op when invoked in non-Electron test environments
    }
  }

  /**
   * Returns an isolated Electron Session for the given partition (e.g. `persist:gemini-acct-1`),
   * idempotently applying User-Agent sanitization, Sec-CH-UA alignment, and permission handlers.
   */
  public getOrCreateAccountSession(
    partition: string,
    opts: StealthSessionOptions = {}
  ): Session {
    const sanitize = opts.sanitizeUserAgent ?? true
    if (sanitize) {
      this.applyGlobalUserAgentFallback()
    }

    const ses = session.fromPartition(partition, { cache: true })

    if (opts.proxyRules) {
      void ses.setProxy({ proxyRules: opts.proxyRules }).catch(() => {
        // Ignore transient proxy config errors
      })
    }

    if (this.configuredPartitions.has(partition)) {
      return ses
    }
    this.configuredPartitions.add(partition)

    const major = resolveChromiumMajorVersion()
    const cleanUa = buildCleanChromeUserAgent(major)

    if (sanitize) {
      // Apply clean Chrome User-Agent natively at the Electron session layer without mutating
      // Sec-CH-UA / high-entropy Client Hints headers via webRequest (which causes mismatches
      // with Chromium's built-in Client Hints on `clients6.google.com` WebChannel requests).
      ses.setUserAgent(cleanUa, 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7')
    }

    // No permission prompts or unattended clipboard reads from remote pages.
    ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
      callback(allowedRemotePermission(permission, details.requestingUrl, details.isMainFrame))
    })
    ses.setPermissionCheckHandler((_wc, permission, origin, details) =>
      allowedRemotePermission(permission, origin, details.isMainFrame)
    )

    return ses
  }

  /**
   * Locates a real installed Google Chrome or Microsoft Edge binary on Windows.
   */
  public findSystemChromiumExecutable(
    preferred: 'chrome' | 'msedge' = 'chrome'
  ): { channel: 'chrome' | 'msedge'; executablePath: string } | null {
    const localAppData = process.env.LOCALAPPDATA ?? ''
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'

    const chromeCandidates = [
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localAppData ? join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : ''
    ].filter(Boolean)

    const edgeCandidates = [
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      localAppData ? join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : ''
    ].filter(Boolean)

    const orderedGroups: Array<{ channel: 'chrome' | 'msedge'; paths: string[] }> =
      preferred === 'chrome'
        ? [
            { channel: 'chrome', paths: chromeCandidates },
            { channel: 'msedge', paths: edgeCandidates }
          ]
        : [
            { channel: 'msedge', paths: edgeCandidates },
            { channel: 'chrome', paths: chromeCandidates }
          ]

    for (const group of orderedGroups) {
      for (const candidate of group.paths) {
        if (existsSync(candidate)) {
          return { channel: group.channel, executablePath: candidate }
        }
      }
    }

    return null
  }

  /**
   * Launches the user's genuine installed Chrome/Edge with an isolated managed profile directory
   * in standalone PWA-style window mode (`--app=https://gemini.google.com/app`) and without
   * `AutomationControlled` flags. Useful for hardware Passkey / strict Workspace accounts.
   */
  public launchSystemBrowserForManagedProfile(
    opts: ManagedBrowserLaunchOptions
  ): ManagedBrowserLaunchResult {
    const found = this.findSystemChromiumExecutable(opts.preferredChannel ?? 'chrome')
    if (!found) {
      throw new Error('Could not find Google Chrome or Microsoft Edge installed on this Windows machine.')
    }

    const baseRoot =
      opts.profileRootDir ??
      join(app ? app.getPath('userData') : process.cwd(), 'ManagedBrowserProfiles')
    const safeAcctSlug = opts.accountId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const userDataDir = join(baseRoot, `acct-${safeAcctSlug}`)
    mkdirSync(userDataDir, { recursive: true })

    const targetUrl = opts.targetUrl ?? 'https://gemini.google.com/app'
    const args = [
      `--user-data-dir=${userDataDir}`,
      `--app=${targetUrl}`,
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows'
    ]

    const child = spawn(found.executablePath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    })
    child.unref()

    return {
      browserChannel: found.channel,
      executablePath: found.executablePath,
      userDataDir,
      pid: child.pid,
      process: child
    }
  }

  /**
   * Clears cached cookies & storage in the given Electron session partition.
   */
  public async clearSessionStorage(ses: Session): Promise<void> {
    await ses.clearStorageData({
      storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage']
    })
    await ses.cookies.flushStore()
  }

  /**
   * Opens the user's installed system Chrome/Edge with an isolated profile directory so the user
   * can complete standard web sign-in (supporting 2FA & Windows Hello Passkeys), then imports
   * the resulting Google session cookies into the target Electron partition.
   */
  public async loginViaSystemBrowserAndImportCookies(opts: {
    accountId: string
    targetSession: Session
    timeoutMs?: number
  }): Promise<{ importedCount: number; email?: string }> {
    const found = this.findSystemChromiumExecutable('chrome')
    if (!found) {
      throw new Error('未检测到本机安装的 Google Chrome 或 Microsoft Edge 浏览器。')
    }

    const debugPort = await allocateFreeLocalPort()
    const baseRoot = join(
      app ? app.getPath('userData') : process.cwd(),
      'ManagedBrowserProfiles'
    )
    const safeAcctSlug = opts.accountId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const userDataDir = join(baseRoot, `acct-${safeAcctSlug}`)
    mkdirSync(userDataDir, { recursive: true })

    const loginUrl =
      'https://accounts.google.com/ServiceLogin?hl=zh-CN&continue=https%3A%2F%2Fgemini.google.com%2Fapp'

    const args = [
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${debugPort}`,
      '--disable-features=EnableBoundSessionCredentials,BoundSessionCredentials,DeviceBoundSessionCredentials',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=980,780',
      loginUrl
    ]

    const child = spawn(found.executablePath, args, {
      detached: false,
      stdio: 'ignore',
      windowsHide: false
    })

    let childExited = false
    child.once('exit', () => {
      childExited = true
    })

    const timeoutMs = opts.timeoutMs ?? 5 * 60_000
    const deadline = Date.now() + timeoutMs

    try {
      while (Date.now() < deadline) {
        if (childExited) {
          throw new Error('系统浏览器窗口在登录完成前已关闭。')
        }

        const readyOnGemini = await checkDebugPortReachedGeminiApp(debugPort)
        if (readyOnGemini) {
          // Wait briefly so gemini.google.com finishes setting subdomain cookies
          await delayMs(2200)
          const wsUrl = await getBrowserDebuggerWsUrl(debugPort)
          if (wsUrl) {
            const rawCookies = await fetchCookiesViaWs(wsUrl)
            const authNames = new Set(rawCookies.map((c) => c.name))
            if (authNames.has('__Secure-1PSID') || authNames.has('SID')) {
              const importedCount = await importCookiesIntoElectronSession(
                opts.targetSession,
                rawCookies
              )
              return { importedCount }
            }
          }
        }

        await delayMs(1200)
      }

      throw new Error('等待系统浏览器登录超时（5 分钟），请重试。')
    } finally {
      if (!childExited && child.pid) {
        try {
          child.kill()
        } catch {
          // Ignore cleanup error
        }
      }
    }
  }
}

function delayMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function allocateFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close((err) => {
        if (err || !port) reject(err ?? new Error('Failed to allocate local port'))
        else resolve(port)
      })
    })
    srv.once('error', reject)
  })
}

async function checkDebugPortReachedGeminiApp(port: number): Promise<boolean> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(1500)
    })
    if (!resp.ok) return false
    const tabs = (await resp.json()) as Array<{ url?: string; type?: string }>
    return tabs.some((t) => {
      const u = t.url ?? ''
      return (
        u.startsWith('https://gemini.google.com/app') &&
        !u.includes('ServiceLogin') &&
        !u.includes('InteractiveLogin')
      )
    })
  } catch {
    return false
  }
}

async function getBrowserDebuggerWsUrl(port: number): Promise<string | null> {
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1500)
    })
    if (!resp.ok) return null
    const data = (await resp.json()) as { webSocketDebuggerUrl?: string }
    return data.webSocketDebuggerUrl ?? null
  } catch {
    return null
  }
}

interface RawBrowserCookie {
  name: string
  value: string
  domain: string
  path: string
  expires: number
  httpOnly: boolean
  secure: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
}

function fetchCookiesViaWs(wsUrl: string): Promise<RawBrowserCookie[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error('Timed out reading cookies from system browser'))
    }, 5000)

    ws.once('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Storage.getCookies' }))
    })

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          id?: number
          result?: { cookies?: RawBrowserCookie[] }
        }
        if (msg.id === 1) {
          clearTimeout(timer)
          ws.close()
          resolve(msg.result?.cookies ?? [])
        }
      } catch {
        // Ignore unrelated frames
      }
    })

    ws.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

async function importCookiesIntoElectronSession(
  targetSession: Session,
  cookies: RawBrowserCookie[]
): Promise<number> {
  await targetSession.clearStorageData({ storages: ['cookies'] })

  let imported = 0
  for (const c of cookies) {
    const cleanDomain = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain
    if (!allowedAccountDomain(cleanDomain)) continue

    const scheme = c.secure ? 'https://' : 'http://'
    const url = `${scheme}${cleanDomain}${c.path || '/'}`

    const sameSiteMap: Record<string, CookiesSetDetails['sameSite']> = {
      Strict: 'strict',
      Lax: 'lax',
      None: 'no_restriction'
    }

    const details: CookiesSetDetails = {
      url,
      name: c.name,
      value: c.value,
      path: c.path || '/',
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite ? sameSiteMap[c.sameSite] : undefined
    }

    // Host-only cookies (like __Host-*) must NOT specify a `domain` attribute
    if (c.domain.startsWith('.') && !c.name.startsWith('__Host-')) {
      details.domain = c.domain
    }
    if (typeof c.expires === 'number' && c.expires > 0) {
      details.expirationDate = c.expires
    }

    try {
      await targetSession.cookies.set(details)
      imported++
    } catch {
      // Skip malformed individual non-essential cookies
    }
  }

  await targetSession.cookies.flushStore()
  return imported
}
