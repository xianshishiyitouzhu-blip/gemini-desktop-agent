import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  AgentStreamEvent,
  AttachmentPayload,
  AutoCheckFollowUp,
  BackgroundTaskInfo,
  BrowserActionSnapshot,
  IBrowserController,
  RunReportPage
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import { findDevServerUrl, isLocalPageUrl } from '../bridge/browserUrls'
import { fenceUntrustedText } from '../tools/untrustedText'
import { openCheckCard, postSystemNotice } from './autoCheck'
import { isPathInside } from './executionPolicy'

/** Files whose change can show on a web page */
const WEB_FILE_EXTS = new Set([
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.js',
  '.jsx',
  '.mjs',
  '.ts',
  '.tsx',
  '.vue',
  '.svelte',
  '.astro'
])
const HTML_EXTS = new Set(['.html', '.htm'])
/** Page check fix rounds per run, at most (the auto-check setting can lower it) */
const PAGE_CHECK_MAX_ROUNDS = 2
const DEFAULT_SETTLE_MS = 1_500
const DEFAULT_TIMEOUT_MS = 30_000
/** Chromium errors that mean nothing is serving the page (the server is not running) */
const NOT_SERVING_RE = /ERR_(?:CONNECTION_REFUSED|CONNECTION_RESET|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|CONNECTION_TIMED_OUT|FILE_NOT_FOUND|EMPTY_RESPONSE)/

export interface PageCheckDeps {
  store: SqliteStore
  emitEvent: (event: AgentStreamEvent) => void
  browser: IBrowserController
  listTasks: (conversationId: string) => BackgroundTaskInfo[]
  artifactDirOf: (conversationId: string) => string
  /** The page was opened and looked at (for the run report) */
  onPageChecked?: (conversationId: string, page: RunReportPage) => void
  /** Wait after the page loads, for scripts to run and late errors to show (default 1.5s) */
  settleMs?: number
  /** Longest the page may take to open (default 30s) */
  timeoutMs?: number
}

interface RunState {
  rounds: number
  lastSignature?: string
}

function toDisplayPath(path: string): string {
  return path.split(sep).join('/')
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    if (signal.aborted) return resolvePromise()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolvePromise()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`${what} took longer than ${Math.round(ms / 1000)}s`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolvePromise(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        rejectPromise(err)
      }
    )
  })
}

function errorSignature(errors: string[]): string {
  return errors
    .map((e) => e.replace(/:\d+\)$/, ')').replace(/\d+/g, '#'))
    .sort()
    .join('\n')
}

/** The origin of an http(s) URL, for comparing pages of the same server. */
function originOf(url: string): string | null {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'file:' ? null : parsed.origin
  } catch {
    return null
  }
}

/**
 * After the lead agent changes web files: opens the page it works on (the local page it opened
 * itself, a running dev server, or a changed HTML file), screenshots it and reads the console.
 * Errors go back to the agent with the screenshot, a limited number of times per run.
 */
export class PageCheckController {
  /** Web files changed since the last page check, per conversation */
  private readonly changedWebFiles = new Map<string, Set<string>>()
  /** Last local page the agent opened itself, per conversation */
  private readonly agentPages = new Map<string, string>()
  private readonly runStates = new Map<string, RunState>()
  /** Errors a page showed when its last check settled (by conversation and URL) */
  private readonly settledErrors = new Map<string, string>()
  private readonly hintsShown = new Set<string>()

  constructor(private readonly deps: PageCheckDeps) {}

  public beginRun(conversationId: string): void {
    this.runStates.set(conversationId, { rounds: 0 })
  }

  public forgetConversation(conversationId: string): void {
    this.changedWebFiles.delete(conversationId)
    this.agentPages.delete(conversationId)
    this.runStates.delete(conversationId)
    for (const key of Array.from(this.settledErrors.keys())) {
      if (key.startsWith(`${conversationId}|`)) this.settledErrors.delete(key)
    }
  }

  public noteFileChanged(conversationId: string, filePath: string): void {
    if (!WEB_FILE_EXTS.has(extname(filePath).toLowerCase())) return
    let files = this.changedWebFiles.get(conversationId)
    if (!files) {
      files = new Set()
      this.changedWebFiles.set(conversationId, files)
    }
    files.add(resolve(filePath))
  }

  /** The agent opened a page in the controlled browser. */
  public noteAgentPage(conversationId: string, url: string): void {
    if (isLocalPageUrl(url)) this.agentPages.set(conversationId, url)
  }

  /** Which page to open for these changed files, or null when there is none. */
  private pickUrl(conversationId: string, workspaceRoot: string, files: string[]): string | null {
    const serverUrls = this.deps
      .listTasks(conversationId)
      .filter((t) => t.status === 'running')
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((t) => findDevServerUrl(t.recentOutput))
      .filter((u): u is string => Boolean(u))
    const agentPage = this.agentPages.get(conversationId)
    if (agentPage) {
      if (agentPage.startsWith('file:')) {
        try {
          if (existsSync(fileURLToPath(agentPage))) return agentPage
        } catch {
          // not a usable file URL
        }
      } else {
        const origin = originOf(agentPage)
        if (serverUrls.length === 0 || serverUrls.some((u) => originOf(u) === origin)) return agentPage
      }
    }
    if (serverUrls[0]) return serverUrls[0]
    const html = files
      .filter((f) => HTML_EXTS.has(extname(f).toLowerCase()) && isPathInside(f, workspaceRoot) && existsSync(f))
      .pop()
    return html ? pathToFileURL(html).href : null
  }

  /**
   * After the lead agent's final reply. Returns what to tell the agent (with the screenshot) when it
   * should fix errors on the page, else null.
   */
  public async checkAfterRun(opts: {
    conversationId: string
    workspaceRoot: string
    signal: AbortSignal
  }): Promise<{ notice: string; attachments: AttachmentPayload[] } | null> {
    const changed = this.changedWebFiles.get(opts.conversationId)
    if (!changed || changed.size === 0) return null
    const files = Array.from(changed)
    changed.clear()
    const settings = this.deps.store.getAutoCheckSettings()
    if (!settings.enabled || !settings.pageCheck) return null
    const conv = this.deps.store.getConversation(opts.conversationId)
    if (!conv || conv.mode === 'swarm' || conv.mode === 'chat') return null

    const url = this.pickUrl(opts.conversationId, opts.workspaceRoot, files)
    if (!url) {
      this.hintNoPage(opts.conversationId, opts.workspaceRoot)
      return null
    }

    const started = Date.now()
    const card = openCheckCard(this.deps, opts.conversationId, {
      kind: 'page',
      command: url,
      cwd: opts.workspaceRoot,
      label: '网页验收',
      phase: 'running',
      newErrorCount: null,
      preExistingErrorCount: 0,
      changedFiles: files.slice(0, 30).map((f) => toDisplayPath(relative(opts.workspaceRoot, f)))
    })
    const sessionId = `bsess_${opts.conversationId}_pagecheck`
    let snap: BrowserActionSnapshot
    let screenshotPath: string | undefined
    try {
      snap = await withTimeout(
        this.deps.browser.navigate(sessionId, url),
        this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        'Opening the page'
      )
      await sleep(this.deps.settleMs ?? DEFAULT_SETTLE_MS, opts.signal)
      if (!opts.signal.aborted) snap = await this.deps.browser.snapshot(sessionId)
      if (!opts.signal.aborted) {
        const shotDir = join(this.deps.artifactDirOf(opts.conversationId), 'screenshots')
        await mkdir(shotDir, { recursive: true })
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
        const target = join(shotDir, `page-check-${stamp}-${Math.random().toString(36).slice(2, 6)}.png`)
        screenshotPath = (await this.deps.browser.captureScreenshot(sessionId, target)).savedPath
      }
    } catch (err) {
      card.finish(
        {
          phase: opts.signal.aborted ? 'stopped' : 'unavailable',
          durationMs: Date.now() - started,
          detail: err instanceof Error ? err.message : String(err)
        },
        ''
      )
      return null
    }
    const durationMs = Date.now() - started
    if (opts.signal.aborted) {
      card.finish({ phase: 'stopped', durationMs, screenshotPath }, '')
      return null
    }

    const errors = snap.consoleErrors ?? []
    const pageUrl = snap.url || url
    this.deps.onPageChecked?.(opts.conversationId, {
      url: pageUrl,
      title: snap.title,
      errors,
      screenshotPath,
      source: 'auto'
    })
    const mainLoadFailed = errors.find((e) => e.startsWith('Page failed to load') && NOT_SERVING_RE.test(e))
    if (mainLoadFailed) {
      // Nothing serves the page (the dev server stopped): nothing the agent's change did
      card.finish(
        { phase: 'unavailable', durationMs, detail: mainLoadFailed, screenshotPath },
        errors.join('\n')
      )
      return null
    }

    const settledKey = `${opts.conversationId}|${url}`
    const preview = errors.join('\n')
    if (errors.length === 0) {
      this.settledErrors.set(settledKey, '')
      card.finish({ phase: 'passed', newErrorCount: 0, durationMs, screenshotPath }, `${snap.title}\n${pageUrl}`)
      return null
    }

    const signature = errorSignature(errors)
    if (this.settledErrors.get(settledKey) === signature) {
      card.finish(
        {
          phase: 'failed',
          newErrorCount: errors.length,
          durationMs,
          screenshotPath,
          followUp: { kind: 'pre-existing' }
        },
        preview
      )
      return null
    }

    const runState = this.runStates.get(opts.conversationId) ?? { rounds: 0 }
    this.runStates.set(opts.conversationId, runState)
    const maxRounds = Math.min(settings.maxFixRounds, PAGE_CHECK_MAX_ROUNDS)
    let followUp: AutoCheckFollowUp
    if (settings.maxFixRounds <= 0) {
      followUp = { kind: 'report-only' }
    } else if (runState.rounds >= maxRounds) {
      followUp = { kind: 'gave-up', reason: 'max-rounds', rounds: runState.rounds }
    } else if (runState.lastSignature === signature) {
      followUp = { kind: 'gave-up', reason: 'no-progress', rounds: runState.rounds }
    } else {
      runState.rounds++
      followUp = { kind: 'fixing', round: runState.rounds, maxRounds }
    }
    runState.lastSignature = signature
    card.finish({ phase: 'failed', newErrorCount: errors.length, durationMs, screenshotPath, followUp }, preview)

    if (followUp.kind !== 'fixing') {
      this.settledErrors.set(settledKey, signature)
      return null
    }
    // The page is checked again after the agent's next reply
    for (const f of files) changed.add(f)
    const notice = [
      `[Page Check] You changed web files, so the page was opened in the browser after your reply: ${pageUrl}${snap.title ? ` (title "${snap.title}")` : ''}.`,
      'It shows these errors:',
      fenceUntrustedText('Page errors', errors.slice(0, 20).join('\n')),
      `${screenshotPath ? 'A screenshot of the page is attached. ' : ''}Fix the errors your changes caused, then give your final reply again. This is automatic fix round ${followUp.round} of ${followUp.maxRounds}; the page is checked again after your reply. If an error is not caused by your work, say so in your reply instead of trying again.`
    ].join('\n\n')
    const attachments: AttachmentPayload[] = screenshotPath
      ? [{ filePath: screenshotPath, mimeType: 'image/png', displayName: basename(screenshotPath) }]
      : []
    return { notice, attachments }
  }

  private hintNoPage(conversationId: string, workspaceRoot: string): void {
    const key = `no-page|${conversationId}`
    if (this.hintsShown.has(key)) return
    // Only where a dev server is expected: a package.json with a dev/start/serve script
    let scripts: Record<string, unknown> = {}
    try {
      const pkgPath = join(workspaceRoot, 'package.json')
      if (!existsSync(pkgPath)) return
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
      scripts = pkg.scripts ?? {}
    } catch {
      return
    }
    const devScript = ['dev', 'start', 'serve', 'preview'].find((name) => typeof scripts[name] === 'string')
    if (!devScript) return
    this.hintsShown.add(key)
    postSystemNotice(
      this.deps,
      conversationId,
      `这次改了网页代码，但没有正在运行的开发服务器，所以没有自动打开网页验收。让 Agent 在后台启动它（比如「npm run ${devScript}」）之后，再改完就会自动打开页面检查。`
    )
  }
}
