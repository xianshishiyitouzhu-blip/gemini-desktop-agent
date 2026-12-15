import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import type { CompletionRequest } from './completion'
import { relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RUN_REPORT_CARD_NAME,
  classifyCommand,
  isDirectCheck,
  reportsEmptyTestRun,
  describeRunOutcome,
  describeAutoCheckOutcome,
  isUndoSnapshot,
  type AgentStreamEvent,
  type AutoCheckCardInfo,
  type BackgroundTaskInfo,
  type ChatMessageRecord,
  type FileSnapshotRecord,
  type RunBrowserCheck,
  type RunReportCheck,
  type RunReportCommand,
  type RunReportFile,
  type RunReportInfo,
  type RunReportPage,
  type RunVerification,
  type ToolCallViewRecord,
  type ToolResultPayload
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import { isLocalPageUrl } from '../bridge/browserUrls'
import { needsVerification } from '../tools/codeChecks'
import { isPathInside } from './executionPolicy'

interface NetChange {
  added: number
  removed: number
  created: boolean
  deleted: boolean
}

export interface RunReporterDeps {
  store: SqliteStore
  emitEvent: (event: AgentStreamEvent) => void
  /** Conversation folder of the app's own documents (plans, screenshots): not project changes */
  artifactDirOf: (conversationId: string) => string
  /** Net lines added/removed over one file's snapshots (oldest first) */
  netLineChange?: (snapshots: FileSnapshotRecord[]) => Promise<NetChange>
  getTask?: (taskId: string) => BackgroundTaskInfo | null
}

interface Ledger {
  root: string
  edited: Set<string>
  snapshotSince?: string
  startedAt: string
  startedMs: number
  commands: Array<RunReportCommand & { taskId?: string }>
  checks: RunReportCheck[]
  pages: RunReportPage[]
  screenshots: string[]
  browserCheck?: RunBrowserCheck
  browserScope?: string
  formFilled?: boolean
  missingEvidence?: string
}

function newBrowserCheck(required: RunBrowserCheck['required']): RunBrowserCheck {
  return { required, met: false, visited: false, clicks: 0, fills: 0 }
}

/** Use the page the browser actually returned, never the model's requested URL. */
export function localPageScope(root: string, raw: string): string | undefined {
  if (!isLocalPageUrl(raw)) return
  try {
    const url = new URL(raw)
    if (url.protocol !== 'file:') return url.origin
    if (url.hostname) return
    const file = fileURLToPath(url)
    if (isPathInside(file, root)) return file
  } catch { return }
}

// A successful screenshot or an automatic reload must not stand in for an
// interaction that the user explicitly requested. Scope the sequence to one
// actor and origin (or workspace file). Never keep the actual input values.
function recordBrowserAction(
  ledger: Ledger,
  actor: string,
  name: string,
  args: Record<string, unknown>,
  result: ToolResultPayload
): void {
  const proof = ledger.browserCheck
  if (!proof) return
  const visit = name === 'browser_navigate' || (name === 'browser_tabs' && args.action === 'new')
  const input = name === 'browser_fill'
  const click = name === 'browser_click' || name === 'browser_press_key'
  if (!visit && !input && !click) return
  const page = result.uiMeta?.browserPage
  if (!result.ok || !page || page.consoleErrors.length) {
    proof.met = false
    proof.failed = true
    if (visit) ledger.browserScope = undefined
    if (input) ledger.formFilled = false
    return
  }
  const scope = localPageScope(ledger.root, page.url)
  if (!scope) return
  const key = actor + '\0' + scope
  if (visit) {
    ledger.browserScope = key
    ledger.formFilled = false
    proof.visited = true
    if (proof.required === 'visit') {
      proof.met = true
      delete proof.failed
    }
    return
  }
  if (ledger.browserScope !== key) return
  if (input) {
    proof.fills++
    ledger.formFilled = true
  }
  if (click) proof.clicks++
  const confirm = name === 'browser_click' ||
    (name === 'browser_press_key' && /^(?:enter|return|space)$/i.test(String(args.key)))
  if (proof.required !== 'form' || (confirm && ledger.formFilled)) {
    proof.met = true
    delete proof.failed
  }
}

function toDisplayPath(path: string): string {
  return path.split(sep).join('/')
}

function countDiffLines(snapshots: FileSnapshotRecord[]): NetChange {
  let added = 0
  let removed = 0
  for (const snap of snapshots) {
    for (const line of snap.unifiedDiff.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++
      else if (line.startsWith('-') && !line.startsWith('---')) removed++
    }
  }
  const first = snapshots[0]
  const last = snapshots[snapshots.length - 1]
  return { added, removed, created: first ? !first.existedBefore : false, deleted: last ? last.afterSha256 === null : false }
}

type CheckState = 'passed' | 'failed' | 'pending'

function commandKey(command: string, cwd = ''): string {
  // Ignore only display flags for default unittest discovery. Never fold an
  // explicit test name, directory, pattern, -k filter or different interpreter.
  const cmd = command.trim()
    .replace(/^node\.exe\s+/i, 'node ')
    .replace(/^(npm|pnpm|yarn|bun)\.cmd\s+/i, '$1 ')
    .replace(/^(npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?test$/i, '$1 test')
    .replace(/^python\s+-m\s+unittest(?:\s+discover)?(?:\s+(?:-v|-q|--verbose|--quiet))?$/, 'python -m unittest discover')
  return JSON.stringify([process.platform === 'win32' ? cwd.toLowerCase() : cwd, cmd])
}

// Both arguments are workspace-relative display paths. Match whole folder
// segments: a green suite under "api2" is not evidence for edits in "api".
function coveredBy(file: string, cwd = ''): boolean {
  const normalize = (path: string): string => process.platform === 'win32' ? path.replace(/\\/g, '/').toLowerCase() : path
  const path = normalize(file)
  const dir = normalize(cwd)
  if (/^(?:\.\.(?:\/|$)|\/|[a-z]:\/)/i.test(path)) return false
  return !dir || dir === '.' || path.startsWith(dir + '/')
}

function changedPaths(files: RunReportFile[]): string[] {
  return files.filter(f => needsVerification(f.filePath)).map(f => f.displayPath)
}

function latestChecks(
  commands: RunReportCommand[],
  checks: RunReportCheck[],
  testsOnly = false,
  edited: Iterable<string> = []
): Map<string, CheckState> {
  const latest = new Map<string, CheckState>()
  const folders = new Set<string>()
  for (const c of commands) {
    if (c.stale || c.kind === 'other' || (testsOnly && c.kind !== 'test') || !isDirectCheck(c.command)) continue
    folders.add(c.cwd ?? '')
    const done = c.status === 'passed' && c.exitCode === 0 && !c.emptySuite
    latest.set(commandKey(c.command, c.cwd), done ? 'passed' : c.status === 'failed' ? 'failed' : 'pending')
  }
  for (const c of checks) {
    if (c.stale || c.superseded || (testsOnly && (!isDirectCheck(c.command) || classifyCommand(c.command) !== 'test'))) continue
    folders.add(c.cwd ?? '')
    const failedTest = c.phase === 'failed' && classifyCommand(c.command) === 'test'
    latest.set(commandKey(c.command, c.cwd), c.ok && !failedTest ? 'passed' : c.phase === 'failed' ? 'failed' : 'pending')
  }
  if (folders.size && !folders.has('')) {
    const scopes = [...folders]
    for (const file of edited) {
      if (!scopes.some(cwd => coveredBy(file, cwd))) {
        latest.set('missing-project', 'pending')
        break
      }
    }
  }
  return latest
}

function stateOf(latest: Map<string, CheckState>): RunVerification {
  if ([...latest.values()].includes('failed')) return 'failing'
  if (!latest.size || [...latest.values()].includes('pending')) return 'unverified'
  return 'verified'
}

/**
 * How well the run's changes were checked: the latest result of each test or build command, each
 * project check and each local page counts; earlier failures that were fixed later do not.
 */
export function computeVerification(
  files: RunReportFile[],
  commands: RunReportCommand[],
  checks: RunReportCheck[],
  pages: RunReportPage[]
): RunVerification {
  const edited = changedPaths(files)
  const latest = latestChecks(commands, checks, false, edited)
  if (!edited.length && !latest.size) return 'not-needed'
  for (const p of pages) {
    if (p.stale || !isLocalPageUrl(p.url)) continue
    latest.set(`page:${p.url}`, p.errors.length === 0 ? 'passed' : 'failed')
  }
  return stateOf(latest)
}

/** Short plain-language summary of a report (stored as the message text). */
export function summarizeRunReport(info: RunReportInfo): string {
  const parts: string[] = []
  if (info.files.length > 0) {
    parts.push(`改了 ${info.files.length} 个文件（+${info.totalAdded} −${info.totalRemoved}）`)
  }
  if (info.commands.length > 0) parts.push(`跑了 ${info.commands.length} 个命令`)
  const tests = latestChecks(info.commands, info.checks, true, changedPaths(info.files))
  if (tests.size) {
    const failed = [...tests.values()].filter(v => v === 'failed').length
    parts.push(failed ? `${failed} 项测试没通过` : stateOf(tests) === 'verified' ? '测试通过' : '测试结果未确认')
  } else if (info.commands.some(c => c.kind === 'test' && c.stale)) {
    parts.push('改动后未复测')
  }
  if (info.browserCheck) {
    const b = info.browserCheck
    parts.push(!b.met ? '浏览器验收未完成' : b.required === 'visit' ? '已实开页面' :
      `浏览器操作 ${b.clicks + b.fills} 次（填写 ${b.fills} 次）`)
  }
  if (info.pages.length > 0) parts.push(`打开了 ${info.pages.length} 个网页`)
  if (info.screenshots.length > 0) parts.push(`${info.screenshots.length} 张截图`)
  return parts.join('，') || '这次没有改动'
}

/**
 * Keeps track of what the lead agent's run actually did (files changed, commands and their exit
 * codes, checks, pages and screenshots) and posts it as a report card when the run ends: evidence
 * the user can check, not the agent's own account of it.
 */
export class RunReporter {
  private readonly ledgers = new Map<string, Ledger>()
  // Paused verification may outlive the browser turn. Never share its mutable
  // command objects with the report already displayed for that pause.
  private readonly waiting = new Map<string, Ledger>()

  constructor(private readonly deps: RunReporterDeps) {}

  private park(conversationId: string, ledger: Ledger): void {
    if (this.waiting.size >= 32) this.waiting.delete(this.waiting.keys().next().value!)
    this.waiting.set(conversationId, ledger)
  }

  /** Preserve only the change scope after a pause/restart. Old successful tests
   * are not proof and command text is never replayed. */
  public rememberChanges(conversationId: string, info: RunReportInfo): void {
    if ((info.outcome !== 'paused' && info.outcome !== 'failed') || this.waiting.has(conversationId)) return
    const workspace = this.deps.store.getConversation(conversationId)?.workspacePath
    if (!workspace || !Array.isArray(info.files) || !info.files.length || !Number.isFinite(Date.parse(info.startedAt))) return
    const root = resolve(workspace)
    if (!info.files.every(f => typeof f?.filePath === 'string' && isPathInside(f.filePath, root) &&
        toDisplayPath(relative(root, f.filePath)) === f.displayPath)) return
    const edited = new Set(changedPaths(info.files))
    const snapshotSince = info.snapshotSince && Date.parse(info.snapshotSince) <= Date.parse(info.startedAt)
      ? info.snapshotSince : info.startedAt
    this.park(conversationId, {
      root, edited, snapshotSince,
      startedAt: info.startedAt, startedMs: Date.parse(info.startedAt),
      commands: [], checks: [], pages: [], screenshots: []
    })
  }

  public begin(conversationId: string, resume?: true | string): boolean {
    const root = resolve(this.deps.store.getConversation(conversationId)?.workspacePath ?? '.')
    const held = this.waiting.get(conversationId)
    this.waiting.delete(conversationId)
    if (held?.root === root && (resume === true || (resume && held.commands.some(c =>
      !c.stale && c.taskId === resume && c.status === 'running' && isDirectCheck(c.command))))) {
      if (held.snapshotSince && held.commands.length === 0) {
        held.startedMs = Date.now()
        held.startedAt = new Date(held.startedMs).toISOString()
      }
      this.refresh(held)
      this.ledgers.set(conversationId, held)
      return true
    }
    const now = Date.now()
    this.ledgers.set(conversationId, {
      root,
      edited: new Set(),
      startedAt: new Date(now).toISOString(),
      startedMs: now,
      commands: [],
      checks: [],
      pages: [],
      screenshots: []
    })
    return false
  }

  /** Carry verified file changes and digest-bound checks, never browser actions or raw task output. */
  public restoreEdits(conversationId: string, files: string[], since: string, tests: RunReportCommand[] = []): void {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger) return
    ledger.snapshotSince = since
    ledger.commands.push(...tests.map(test => ({ ...test })))
    for (const path of files) {
      if (needsVerification(path) && isPathInside(path, ledger.root)) {
        ledger.edited.add(toDisplayPath(relative(ledger.root, path)))
      }
    }
  }

  public requireBrowser(conversationId: string, required?: RunBrowserCheck['required']): void {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger) return
    ledger.browserCheck = required && newBrowserCheck(required)
    ledger.browserScope = undefined
    ledger.formFilled = false
  }

  public hasBrowserEvidence(conversationId: string): boolean {
    return this.ledgers.get(conversationId)?.browserCheck?.met === true
  }

  public cancelPending(conversationId: string): void {
    this.waiting.delete(conversationId)
  }

  public forgetConversation(conversationId: string): void {
    this.cancelPending(conversationId)
    this.ledgers.delete(conversationId)
  }

  private folder(ledger: Ledger, path?: string): { cwd?: string } {
    const cwd = path && toDisplayPath(relative(ledger.root, resolve(ledger.root, path)))
    return cwd ? { cwd } : {}
  }

  private refresh(ledger: Ledger): void {
    for (const c of ledger.commands) {
      if (c.status !== 'running' || !c.taskId) continue
      const task = this.deps.getTask?.(c.taskId)
      if (!task || task.status === 'running') continue
      c.exitCode = task.exitCode
      if (task.exitCode === 0 && reportsEmptyTestRun(c.command, task.recentOutput)) c.emptySuite = true
      c.status = task.status === 'killed' ? 'stopped'
        : task.status === 'completed' && task.exitCode === 0 ? 'passed' : 'failed'
    }
  }

  /** Manual run of precisely this suite, in this project, since the last edit. */
  public commandState(conversationId: string, cwd: string, command: string): CheckState | undefined {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger || !isDirectCheck(command)) return
    this.refresh(ledger)
    return latestChecks(ledger.commands, []).get(commandKey(command, this.folder(ledger, cwd).cwd))
  }

  public pendingCheckIds(conversationId: string): string[] {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger) return []
    this.refresh(ledger)
    return ledger.commands.flatMap(c => !c.stale && c.status === 'running' && c.taskId &&
      isDirectCheck(c.command) && !this.deps.getTask?.(c.taskId)?.isDaemon ? [c.taskId] : [])
  }

  /** Only real tool exits and final check cards qualify, never assistant prose. */
  public verification(conversationId: string, testsOnly: boolean): RunVerification {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger) return 'unverified'
    this.refresh(ledger)
    const results = latestChecks(ledger.commands, ledger.checks, testsOnly, ledger.edited)
    if (!testsOnly) {
      for (const page of ledger.pages) {
        if (!page.stale && isLocalPageUrl(page.url)) results.set(page.url, page.errors.length ? 'failed' : 'passed')
      }
    }
    return stateOf(results)
  }

  private missingCommand(ledger: Ledger, commands: string[]): string | undefined {
    for (const command of commands) {
      const matches = (entry: RunReportCommand | RunReportCheck) =>
        commandKey(entry.command) === commandKey(command) && isDirectCheck(entry.command)
      const latest = latestChecks(ledger.commands.filter(matches), ledger.checks.filter(matches), false, ledger.edited)
      if (stateOf(latest) !== 'verified') return '没有指定命令在对应项目中通过的记录'
    }
  }

  /** Snapshot proof is scoped to this run. A pre-existing or externally changed
   * file cannot satisfy a request just because its name matches. Read only
   * bounded, regular files already written by a tool in the workspace. */
  public async missingEvidence(id: string, request: CompletionRequest): Promise<string | undefined> {
    const ledger = this.ledgers.get(id)
    if (!ledger) return '缺少本轮验收记录'
    ledger.missingEvidence = undefined
    if (request.artifacts?.length) {
      const since = ledger.snapshotSince ?? ledger.startedAt
      const snapshots = this.deps.store.listSnapshots(id).filter(s => s.createdAt >= since && !isUndoSnapshot(s))
      let bytes = 0
      for (const output of request.artifacts) {
        const file = resolve(ledger.root, output.file)
        const snap = snapshots.find(s => relative(file, s.filePath) === '')
        if (!snap?.afterSha256 || !isPathInside(file, ledger.root) || isPathInside(file, this.deps.artifactDirOf(id))) {
          return '缺少指定文件的写入记录'
        }
        try {
          const stat = await lstat(file)
          if (!stat.isFile() || stat.nlink !== 1 || (bytes += stat.size) > 16 * 1024 * 1024 ||
              relative(await realpath(ledger.root), await realpath(file)) !== relative(ledger.root, file)) {
            return '指定文件无法安全核对'
          }
          const data = await readFile(file)
          if (createHash('sha256').update(data).digest('hex') !== snap.afterSha256) return '指定文件已在写入后改变'
          if (output.literal !== undefined && data.toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n$/, '') !== output.literal) {
            return '文件内容与要求的确切值不符'
          }
        } catch {
          return '指定文件缺失或暂不可读'
        }
      }
    }
    if (request.commands?.length) {
      this.refresh(ledger)
      return this.missingCommand(ledger, request.commands)
    }
    return undefined
  }

  public noteMissingEvidence(id: string, reason: string): void {
    const ledger = this.ledgers.get(id)
    if (ledger) ledger.missingEvidence = reason
  }

  /** A tool call of any agent of the conversation finished. */
  public recordToolResult(
    conversationId: string,
    name: string,
    args: Record<string, unknown>,
    result: ToolResultPayload,
    actor = 'primary'
  ): void {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger) return
    const edited = result.ok && result.uiMeta?.diffPatch?.filePath
    if (edited && needsVerification(edited) && !isPathInside(edited, this.deps.artifactDirOf(conversationId))) {
      const path = toDisplayPath(relative(ledger.root, resolve(ledger.root, edited)))
      ledger.edited.add(path)
      // A workspace-level file may be shared. In separate project folders an
      // independent check remains current until its own files are edited again.
      const affected = (cwd?: string): boolean => !path.includes('/') || coveredBy(path, cwd)
      for (const c of ledger.commands) if (c.kind !== 'other' && affected(c.cwd)) c.stale = true
      for (const check of ledger.checks) if (affected(check.cwd)) check.stale = true
      for (const page of ledger.pages) page.stale = true
      if (ledger.browserCheck) this.requireBrowser(conversationId, ledger.browserCheck.required)
    }
    if (name.startsWith('browser_')) recordBrowserAction(ledger, actor, name, args, result)
    if (name === 'run_command') {
      const command = typeof args.CommandLine === 'string' ? args.CommandLine.trim() : ''
      if (!command) return
      const task = result.uiMeta?.taskId ? this.deps.getTask?.(result.uiMeta.taskId) : undefined
      const folder = this.folder(ledger, task?.cwd ?? (typeof args.Cwd === 'string' ? args.Cwd : undefined))
      const exited = /^Command exited with code (-?\d+)/.exec(result.outputText)
      if ((exited || (result.ok && result.uiMeta?.taskId)) && isDirectCheck(command)) {
        for (const check of ledger.checks) {
          if (commandKey(check.command, check.cwd) === commandKey(command, folder.cwd)) check.superseded = true
        }
      }
      if (exited) {
        const exitCode = Number(exited[1])
        ledger.commands.push({
          ...folder,
          command,
          kind: classifyCommand(command),
          ...(exitCode === 0 && reportsEmptyTestRun(command, result.outputText) ? { emptySuite: true } : {}),
          status: exitCode === 0 && result.ok ? 'passed' : 'failed',
          exitCode
        })
      } else if (result.ok && result.uiMeta?.taskId) {
        ledger.commands.push({
          ...folder,
          command,
          kind: classifyCommand(command),
          status: 'running',
          exitCode: null,
          taskId: result.uiMeta.taskId
        })
      }
      return
    }

    // Window frames are scoped to a short-lived grant, not project artifacts.
    if (name === 'computer_use') return
    const images = (result.attachments ?? [])
      .filter((a) => a.mimeType.startsWith('image/'))
      .map((a) => a.filePath)
    for (const img of images) {
      if (!ledger.screenshots.includes(img)) ledger.screenshots.push(img)
    }
    const page = result.uiMeta?.browserPage
    if (page?.url && page.url !== 'about:blank') {
      this.upsertPage(ledger, { url: page.url, title: page.title, errors: page.consoleErrors, source: 'agent' })
    }
    if (name === 'browser_screenshot' && images[0]) {
      const lastPage = ledger.pages[ledger.pages.length - 1]
      if (lastPage) lastPage.screenshotPath = images[0]
    }
  }

  /** An automatic project check got its result. */
  public recordCheck(conversationId: string, info: AutoCheckCardInfo): void {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger || info.kind === 'page' || info.phase === 'running') return
    ledger.checks.push({
      ...this.folder(ledger, info.cwd),
      label: info.label,
      command: info.command,
      phase: info.phase,
      outcome: describeAutoCheckOutcome(info),
      ok: info.phase === 'passed' || (info.phase === 'failed' && info.followUp?.kind === 'pre-existing' &&
        classifyCommand(info.command) !== 'test')
    })
  }

  /** A page was opened and looked at after the agent's reply. */
  public recordPage(conversationId: string, page: RunReportPage): void {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger) return
    this.upsertPage(ledger, page)
    if (page.screenshotPath && !ledger.screenshots.includes(page.screenshotPath)) {
      ledger.screenshots.push(page.screenshotPath)
    }
  }

  private upsertPage(ledger: Ledger, page: RunReportPage): void {
    const at = ledger.pages.findIndex((p) => p.url === page.url)
    const previous = at >= 0 ? ledger.pages.splice(at, 1)[0] : undefined
    ledger.pages.push({
      ...page,
      screenshotPath: page.screenshotPath ?? previous?.screenshotPath,
      errors: page.errors.slice(0, 20)
    })
  }

  /** The run ended: posts the report when it did anything. Returns the report, or null. */
  public async finish(
    conversationId: string,
    outcome: RunReportInfo['outcome'],
    budget?: RunReportInfo['budget'],
    interruptedRequest?: CompletionRequest
  ): Promise<RunReportInfo | null> {
    const ledger = this.ledgers.get(conversationId)
    if (!ledger) return null
    this.ledgers.delete(conversationId)
    if (outcome === 'paused' && ledger.commands.some(c => !c.stale && c.taskId && c.status === 'running' &&
        isDirectCheck(c.command) && !this.deps.getTask?.(c.taskId)?.isDaemon)) {
      this.park(conversationId, structuredClone(ledger))
    }

    const files = await this.collectFiles(conversationId, ledger)
    this.refresh(ledger)
    // A transport failure can skip the final evidence gate. An error-free
    // browser visit must not stand in for a named or now-stale test.
    if (outcome !== 'finished' && interruptedRequest && !interruptedRequest.skip && !ledger.missingEvidence) {
      if (interruptedRequest.commands?.length) {
        ledger.missingEvidence = this.missingCommand(ledger, interruptedRequest.commands)
      }
      if (!ledger.missingEvidence && interruptedRequest.require === 'test' &&
          stateOf(latestChecks(ledger.commands, ledger.checks, true, ledger.edited)) !== 'verified') {
        ledger.missingEvidence = '本轮缺少改动后通过的测试记录'
      }
    }
    const commands: RunReportCommand[] = ledger.commands.map(({ taskId: _taskId, ...rest }) => rest)
    if (
      files.length === 0 &&
      commands.length === 0 &&
      ledger.checks.length === 0 &&
      ledger.pages.length === 0 &&
      ledger.screenshots.length === 0 && !ledger.browserCheck && !ledger.missingEvidence
    ) {
      return null
    }

    const finishedMs = Date.now()
    const info: RunReportInfo = {
      ...(ledger.snapshotSince ? { snapshotSince: ledger.snapshotSince } : {}),
      startedAt: ledger.startedAt,
      finishedAt: new Date(finishedMs).toISOString(),
      durationMs: finishedMs - ledger.startedMs,
      ...(budget ? { budget: { ...budget } } : {}),
      outcome,
      files,
      totalAdded: files.reduce((n, f) => n + f.added, 0),
      totalRemoved: files.reduce((n, f) => n + f.removed, 0),
      commands,
      checks: ledger.checks,
      pages: ledger.pages,
      screenshots: ledger.screenshots,
      ...(ledger.browserCheck ? { browserCheck: { ...ledger.browserCheck } } : {}),
      verification: computeVerification(files, commands, ledger.checks, ledger.pages)
    }
    if (ledger.browserCheck && !ledger.browserCheck.met) {
      info.verification = ledger.browserCheck.failed || info.verification === 'failing' ? 'failing' : 'unverified'
    }
    if (ledger.missingEvidence) {
      info.missingEvidence = ledger.missingEvidence
      if (info.verification !== 'failing') info.verification = 'unverified'
    }
    this.rememberChanges(conversationId, info)
    this.postCard(conversationId, info)
    return info
  }

  private async collectFiles(conversationId: string, ledger: Ledger): Promise<RunReportFile[]> {
    const conv = this.deps.store.getConversation(conversationId)
    const workspaceRoot = conv ? resolve(conv.workspacePath) : null
    const artifactDir = resolve(this.deps.artifactDirOf(conversationId))
    const snapshots = this.deps.store
      .listSnapshots(conversationId)
      .filter((s) => s.createdAt >= (ledger.snapshotSince ?? ledger.startedAt) && !isUndoSnapshot(s))
      .reverse()
    const byFile = new Map<string, FileSnapshotRecord[]>()
    for (const snap of snapshots) {
      if (isPathInside(snap.filePath, artifactDir)) continue
      const key = process.platform === 'win32' ? snap.filePath.toLowerCase() : snap.filePath
      const group = byFile.get(key)
      if (group) group.push(snap)
      else byFile.set(key, [snap])
    }

    const files: RunReportFile[] = []
    for (const group of byFile.values()) {
      const filePath = group[0]!.filePath
      let net: NetChange
      try {
        net = this.deps.netLineChange ? await this.deps.netLineChange(group) : countDiffLines(group)
      } catch {
        net = countDiffLines(group)
      }
      // Edits that cancelled each other out left nothing to report
      if (net.added === 0 && net.removed === 0 && !net.created && !net.deleted) continue
      const displayPath =
        workspaceRoot && isPathInside(filePath, workspaceRoot)
          ? toDisplayPath(relative(workspaceRoot, filePath))
          : toDisplayPath(filePath)
      files.push({ filePath, displayPath, ...net, edits: group.length })
    }
    return files.sort((a, b) => a.displayPath.localeCompare(b.displayPath))
  }

  private postCard(conversationId: string, info: RunReportInfo): void {
    const now = new Date().toISOString()
    const view: ToolCallViewRecord = {
      callId: `report_${randomUUID().slice(0, 10)}`,
      name: RUN_REPORT_CARD_NAME,
      argsJson: '{}',
      status: info.verification === 'failing' ? 'error' : 'done',
      summaryText: summarizeRunReport(info),
      runReport: info,
      startedAt: info.startedAt,
      completedAt: now
    }
    const msg: ChatMessageRecord = {
      id: `msg_${randomUUID().slice(0, 12)}`,
      conversationId,
      agentName: 'system',
      role: 'system',
      content: `${describeRunOutcome(info)}：${info.missingEvidence ? info.missingEvidence + '，未标为完成。' : ''}${summarizeRunReport(info)}`,
      toolCalls: [view],
      turnIndex: this.deps.store.countMessages(conversationId) + 1,
      createdAt: now
    }
    this.deps.store.insertMessage(msg)
    this.deps.emitEvent({ type: 'message:created', message: msg })
  }
}
