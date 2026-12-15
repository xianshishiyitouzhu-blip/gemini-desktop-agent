import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import {
  AUTO_CHECK_CARD_NAME,
  describeAutoCheckOutcome,
  classifyCommand,
  reportsEmptyTestRun,
  type AgentStreamEvent,
  type AutoCheckCardInfo,
  type AutoCheckFollowUp,
  type AutoCheckSettings,
  type ChatMessageRecord,
  type SlashCommandMode,
  type ToolCallViewRecord,
  type WorkspaceCheckDescription
} from '@shared/index'
import type { CompletionRequest } from './completion'
import type { SqliteStore } from '../db/sqliteStore'
import { describeSeal, detectSandboxBlock, type CommandSandbox, type SealReport } from '../sandbox/commandSandbox'
import {
  compareWithBaseline,
  detectChecksInDir,
  diagnosticKey,
  formatDiagnostics,
  isCodeFile,
  needsVerification,
  outputTail,
  planChecksForChanges,
  runCheckPlan,
  type CheckComparison,
  type CheckPlan,
  type CheckRunResult
} from '../tools/codeChecks'
import { fenceUntrustedText } from '../tools/untrustedText'
import {
  evaluateToolCall,
  isPathInside,
  listProtectedPaths,
  type ConversationApprovalRule,
  type PolicyDecision
} from './executionPolicy'

const DEFAULT_BASELINE_TIMEOUT_MS = 60_000
const DEFAULT_CHECK_TIMEOUT_MS = 180_000

export interface AutoCheckControllerDeps {
  store: SqliteStore
  emitEvent: (event: AgentStreamEvent) => void
  homeDir: () => string
  artifactDirOf: (conversationId: string) => string
  /** "Allow for this conversation" grants, which also let a check run without asking */
  conversationRules: (conversationId: string) => ConversationApprovalRule[]
  /** Longest an edit waits for the check of the untouched files (default 60s) */
  baselineTimeoutMs?: number
  /** Longest a check after the agent's reply may run (default 3 min) */
  checkTimeoutMs?: number
  /** The project a folder belongs to: a branch's folder uses its origin's own check command */
  projectOf?: (workspacePath: string) => string
  /** A check card got its result (for the run report) */
  onCardFinished?: (conversationId: string, info: AutoCheckCardInfo) => void
  commandState?: (conversationId: string, cwd: string, command: string) => 'passed' | 'failed' | 'pending' | undefined
  /** With the command sandbox on, checks run in it: they run the project's own code */
  sandbox?: CommandSandbox
}

function folderKey(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function toDisplayPath(path: string): string {
  return path.split(sep).join('/')
}

/** The user's check command for a workspace folder, if they set one. */
export function customCheckCommandFor(settings: AutoCheckSettings, workspaceRoot: string): string | null {
  const target = folderKey(workspaceRoot)
  for (const [folder, command] of Object.entries(settings.customCommands)) {
    if (folderKey(folder) === target && command.trim()) return command.trim()
  }
  return null
}

interface RunState {
  rounds: number
  request?: CompletionRequest
  exhausted?: boolean
  /** A repair must not run another "before" check of the already failing intermediate revision. */
  checked?: Set<string>
  declined?: boolean
  /** Only a new root suite that already passed inside the command sandbox in this goal. */
  standalone?: { root: string; testFile: string; hash: string; dirty: boolean }
  /** What the previous pass found, to notice a fix round that changed nothing */
  lastSignature?: string
}

/** A previously green file is not authority to run a replacement suite. */
function suiteHash(path: string): string | undefined {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1_048_576) return
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch { return }
}

export interface OpenCard {
  finish(patch: Partial<AutoCheckCardInfo> & Pick<AutoCheckCardInfo, 'phase'>, outputPreview: string): void
}

/** Adds a check card to the transcript (running); `finish` fills in the result. */
export function openCheckCard(
  deps: { store: SqliteStore; emitEvent: (event: AgentStreamEvent) => void },
  conversationId: string,
  info: AutoCheckCardInfo,
  onFinished?: (info: AutoCheckCardInfo) => void
): OpenCard {
  const now = new Date().toISOString()
  const view: ToolCallViewRecord = {
    callId: `check_${randomUUID().slice(0, 10)}`,
    name: AUTO_CHECK_CARD_NAME,
    argsJson: JSON.stringify({ command: info.command, cwd: info.cwd }),
    status: 'running',
    summaryText: info.command,
    autoCheck: info,
    startedAt: now
  }
  const msg: ChatMessageRecord = {
    id: `msg_${randomUUID().slice(0, 12)}`,
    conversationId,
    agentName: 'system',
    role: 'system',
    content: `${info.kind === 'page' ? '网页验收' : '自动检查'}：${info.command}`,
    toolCalls: [view],
    turnIndex: deps.store.countMessages(conversationId) + 1,
    createdAt: now
  }
  deps.store.insertMessage(msg)
  deps.emitEvent({ type: 'message:created', message: msg })
  return {
    finish: (patch, outputPreview) => {
      const next: AutoCheckCardInfo = { ...info, ...patch }
      view.autoCheck = next
      view.status = next.phase === 'passed' ? 'done' : 'error'
      view.outputPreview = outputPreview
      view.completedAt = new Date().toISOString()
      if (next.screenshotPath) view.images = [next.screenshotPath]
      deps.store.updateMessage(msg.id, {
        content: `${describeAutoCheckOutcome(next)}：${info.command}`,
        toolCalls: [view]
      })
      deps.emitEvent({
        type: 'tool:updated',
        conversationId,
        messageId: msg.id,
        toolCall: { ...view }
      })
      onFinished?.(next)
    }
  }
}

/** Adds a plain system notice to the transcript. */
export function postSystemNotice(
  deps: { store: SqliteStore; emitEvent: (event: AgentStreamEvent) => void },
  conversationId: string,
  content: string
): void {
  const msg: ChatMessageRecord = {
    id: `msg_${randomUUID().slice(0, 12)}`,
    conversationId,
    agentName: 'system',
    role: 'system',
    content,
    turnIndex: deps.store.countMessages(conversationId) + 1,
    createdAt: new Date().toISOString()
  }
  deps.store.insertMessage(msg)
  deps.emitEvent({ type: 'message:created', message: msg })
}

interface Problem {
  target?: boolean
  plan: CheckPlan
  result: CheckRunResult
  comparison: CheckComparison
  card: OpenCard
}

function cardPreview(result: CheckRunResult, comparison?: CheckComparison): string {
  if (comparison?.newErrors && comparison.newErrors.length > 0) {
    return [
      `新出现的错误：\n${formatDiagnostics(comparison.newErrors, 60, 8_000)}`,
      `输出末尾：\n${outputTail(result.output, 60, 5_000)}`
    ].join('\n\n')
  }
  return outputTail(result.output, 120, 12_000)
}

function problemSignature(problem: Problem): string {
  const { comparison, result, plan } = problem
  if (comparison.newErrors === null) {
    // Durations and counters change between runs; the failure itself does not
    return outputTail(result.output, 30, 3_000).replace(/\d+/g, '#')
  }
  return comparison.newErrors
    .map((d) => diagnosticKey(d, plan.cwd))
    .sort()
    .join('\n')
}

/**
 * Runs the project's check after the lead agent changed code and hands new errors back to it.
 *
 * "New" means not there before the agent's changes. The first time a check is needed in a session,
 * it runs once before the first edit it covers (a baseline). After that, the result each run settles
 * on is what the next run is compared with.
 */
export class AutoCheckController {
  private projectOf(workspacePath: string): string {
    return this.deps.projectOf?.(workspacePath) ?? workspacePath
  }

  /** Files changed since their last check, per conversation */
  private readonly changedFiles = new Map<string, Set<string>>()
  /** Fix rounds used in the current run, per conversation */
  private readonly runStates = new Map<string, RunState>()
  /** Last settled result of each check (by plan key): "before the changes" for the next run */
  private readonly knownResults = new Map<string, CheckRunResult>()
  private readonly baselinesInFlight = new Map<string, Promise<void>>()
  /** Checks whose command could not be started; skipped until the settings change */
  private readonly unavailablePlans = new Set<string>()
  /** Checks whose baseline could not be taken (too slow, or could not start); not tried again */
  private readonly noBaselinePlans = new Set<string>()
  private readonly hintsShown = new Set<string>()

  constructor(private readonly deps: AutoCheckControllerDeps) {}

  /** After a settings change: give checks that could not run another chance. */
  public resetAvailability(): void {
    this.unavailablePlans.clear()
    this.noBaselinePlans.clear()
  }

  public forgetConversation(conversationId: string): void {
    this.changedFiles.delete(conversationId)
    this.runStates.delete(conversationId)
  }

  /** A new run of the conversation's lead agent starts with a fresh fix-round budget. */
  public beginRun(conversationId: string, request?: CompletionRequest): void {
    this.runStates.set(conversationId, { rounds: 0, request })
  }

  /** Never turn a refusal into another attempt at the end of the turn. */
  public declined(conversationId: string): void {
    const state = this.runStates.get(conversationId)
    if (state) state.declined = true
  }

  public hasOutstandingFailure(conversationId: string): boolean {
    return this.runStates.get(conversationId)?.exhausted === true
  }

  public canContinue(conversationId: string): boolean {
    const state = this.runStates.get(conversationId)
    return !state?.declined && !state?.exhausted && !state?.request?.skip &&
      (this.eligible(conversationId)?.settings.maxFixRounds ?? 0) > 0
  }

  private testOptions(conversationId: string) {
    const request = this.runStates.get(conversationId)?.request
    return {
      preferTests: request?.require === 'test',
      skipTests: !!request?.singleCheck || !this.deps.sandbox?.isActive()
    }
  }

  private admitsTest(command: string): boolean {
    const sandbox = this.deps.sandbox
    return !!sandbox?.isActive() && !sandbox.isBypassed(command)
  }

  /** No package.json is required by the Node test runner. Remember a *known*
   * suite, never guess one from the presence of a JS file or model prose. */
  public rememberNodeSuite(conversationId: string, cwd: string): void {
    const state = this.runStates.get(conversationId)
    const req = state?.request
    if (!state || !req || req.skip || req.singleCheck || req.require !== 'test' ||
        req.commands?.length !== 1 || req.commands[0] !== 'node --test') return
    const root = resolve(cwd)
    const testFile = Array.from(this.changedFiles.get(conversationId) ?? []).find(file =>
      /^[\w.-]+\.test\.[cm]?js$/.test(relative(root, file)))
    const hash = testFile && suiteHash(testFile)
    if (testFile && hash) state.standalone = { root, testFile, hash, dirty: false }
  }

  private standaloneCheck(id: string, cwd: string, files: string[]): CheckPlan | undefined {
    const state = this.runStates.get(id)
    const suite = state?.standalone
    const command = 'node --test'
    if (!state || !suite?.dirty || state.exhausted || !this.admitsTest(command) ||
        this.deps.store.getAutoCheckSettings().autoResumeGoals === false ||
        relative(suite.root, cwd) || existsSync(join(cwd, 'package.json')) ||
        !this.deps.commandState || this.deps.commandState(id, cwd, command)) return
    const changed = files.filter(file => isPathInside(file, cwd) && needsVerification(file))
    if (!changed.length) return
    // Do not retry after an error, removal, replacement by a link or denial.
    state.standalone = undefined
    if (suiteHash(suite.testFile) !== suite.hash) return
    return {
      key: cwd + '|' + command, cwd, command, label: 'Node 测试复检', source: 'project-test',
      steps: [{ type: 'shell', commandLine: command }], allowPrefix: command, files: changed
    }
  }

  /** A write_file / edit_file call changed this file (any agent of the conversation). */
  public noteFileChanged(conversationId: string, filePath: string): void {
    let files = this.changedFiles.get(conversationId)
    if (!files) {
      files = new Set()
      this.changedFiles.set(conversationId, files)
    }
    files.add(resolve(filePath))
    const suite = this.runStates.get(conversationId)?.standalone
    if (suite && needsVerification(filePath) && isPathInside(resolve(filePath), suite.root)) suite.dirty = true
  }

  private evaluate(command: string, workspaceRoot: string, conversationId?: string): PolicyDecision {
    const conv = conversationId ? this.deps.store.getConversation(conversationId) : null
    return evaluateToolCall(
      'run_command',
      { CommandLine: command },
      {
        settings: this.deps.store.getExecutionPolicy(),
        sandboxActive: this.deps.sandbox?.isActive() === true,
        conversationMode: conv?.mode ?? 'normal',
        workspaceRoot,
        artifactDir: conversationId
          ? this.deps.artifactDirOf(conversationId)
          : join(tmpdir(), 'gda-no-conversation'),
        extraWritableRoots: [tmpdir()],
        protectedPaths: listProtectedPaths(this.deps.homeDir(), workspaceRoot),
        conversationRules: conversationId ? this.deps.conversationRules(conversationId) : []
      }
    )
  }

  private eligible(conversationId: string): { settings: AutoCheckSettings; mode: SlashCommandMode } | null {
    const settings = this.deps.store.getAutoCheckSettings()
    const run = this.runStates.get(conversationId)
    if (!settings.enabled || run?.request?.skip || run?.declined) return null
    const conv = this.deps.store.getConversation(conversationId)
    // Swarm workers edit in worktrees of their own and finish at different times
    if (!conv || conv.mode === 'swarm' || conv.mode === 'chat') return null
    return { settings, mode: conv.mode }
  }

  /**
   * Before an edit: if a check covers the file and nothing is known yet about how it does on the
   * untouched files, run it now, so the check after the agent's changes can tell old errors from new.
   */
  public async prepareForWrite(opts: {
    conversationId: string
    workspaceRoot: string
    filePath: string
    signal: AbortSignal
    onProgress?: (text: string) => void
  }): Promise<void> {
    const ok = this.eligible(opts.conversationId)
    if (!ok) return
    const plans = planChecksForChanges(
      opts.workspaceRoot,
      [opts.filePath],
      customCheckCommandFor(ok.settings, this.projectOf(opts.workspaceRoot)),
      this.testOptions(opts.conversationId)
    )
    for (const plan of plans) {
      if (opts.signal.aborted) return
      if (this.runStates.get(opts.conversationId)?.checked?.has(plan.key)) continue
      if (plan.source === 'project-test' && (!this.admitsTest(plan.command) ||
          this.deps.commandState?.(opts.conversationId, plan.cwd, plan.command))) continue
      if (this.knownResults.has(plan.key) || this.noBaselinePlans.has(plan.key)) continue
      if (this.unavailablePlans.has(plan.key)) continue
      if (this.evaluate(plan.command, opts.workspaceRoot, opts.conversationId).action !== 'allow') continue
      let pending = this.baselinesInFlight.get(plan.key)
      if (!pending) {
        opts.onProgress?.(`改动前先跑一次检查，记下已经存在的问题：${plan.command}\n`)
        pending = this.takeBaseline(plan, opts.workspaceRoot, opts.signal, opts.conversationId).finally(() => {
          this.baselinesInFlight.delete(plan.key)
        })
        this.baselinesInFlight.set(plan.key, pending)
      }
      await pending
    }
  }

  /**
   * Runs a check, in the command sandbox when it is on: a check runs the project's own scripts and
   * tools, which the agent may have changed. A check the sandbox stops counts as unavailable, unless
   * the user lets that command run outside the sandbox.
   */
  private async runPlan(
    plan: CheckPlan,
    workspaceRoot: string,
    opts: { conversationId: string; timeoutMs: number; signal: AbortSignal; onProgress?: (text: string) => void }
  ): Promise<CheckRunResult> {
    const sandbox = this.deps.sandbox
    if (plan.source === 'project-test' && !this.admitsTest(plan.command)) {
      return { status: 'unavailable', output: '', exitCode: null, diagnostics: [], durationMs: 0,
        detail: '自动发现的项目测试只能在命令沙箱内运行。' }
    }
    if (!sandbox || !sandbox.isActive()) return runCheckPlan(plan, { timeoutMs: opts.timeoutMs, signal: opts.signal })
    // While the sandbox is on, the workspace is sealed around every command (see CommandSandbox)
    const tell = async (when: 'before' | 'after', seal: () => Promise<SealReport | null>): Promise<void> => {
      const told = describeSeal(await seal().catch(() => null), when)
      try {
        if (told) this.notice(opts.conversationId, told.user)
      } catch {
        // the conversation may be gone
      }
    }
    if (sandbox.isBypassed(plan.command)) {
      await tell('before', () => sandbox.sealAroundOutsideRun(workspaceRoot, 'before'))
      try {
        return await runCheckPlan(plan, { timeoutMs: opts.timeoutMs, signal: opts.signal })
      } finally {
        await tell('after', () => sandbox.sealAroundOutsideRun(workspaceRoot, 'after'))
      }
    }
    const started = Date.now()
    const prepared = await sandbox.prepare(workspaceRoot, [], {
      commandLine: plan.steps.some(s => s.type === 'node') ? 'node ' + plan.command : plan.command,
      signal: opts.signal, onProgress: opts.onProgress
    })
    if (!prepared.ok) {
      // A seal that failed may still have turned things off; its failure is the reason given
      const seal = prepared.seal
      if (seal) await tell('before', async () => ({ ...seal, ok: true }))
      return {
        status: opts.signal.aborted ? 'aborted' : 'unavailable',
        exitCode: null,
        durationMs: Date.now() - started,
        output: '',
        diagnostics: [],
        detail: `命令沙箱用不了：${prepared.reason}`
      }
    }
    await tell('before', async () => prepared.seal)
    let result: CheckRunResult
    try {
      result = await runCheckPlan(plan, { timeoutMs: opts.timeoutMs, signal: opts.signal, sandbox: prepared.launch })
    } finally {
      await tell('after', () => sandbox.sealAfterRun(prepared.launch))
    }
    if (result.status !== 'failed' && result.status !== 'unavailable') return result
    const block = detectSandboxBlock(result.output, result.exitCode ?? 1)
    if (!block) return result
    return {
      ...result,
      status: 'unavailable',
      diagnostics: [],
      detail: block === 'spawn'
        ? '检查工具或其子进程在沙箱内未能启动。可以改用项目中可直接执行的检查命令。'
        : '检查需要访问沙箱限制的文件、目录或网络，未在沙箱外自动重试。'
    }
  }

  private async takeBaseline(plan: CheckPlan, workspaceRoot: string, signal: AbortSignal, conversationId: string): Promise<void> {
    const result = await this.runPlan(plan, workspaceRoot, {
      conversationId,
      timeoutMs: this.deps.baselineTimeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS,
      signal
    })
    if (result.status === 'passed' || result.status === 'failed') {
      if (!this.knownResults.has(plan.key)) this.knownResults.set(plan.key, result)
    } else if (result.status !== 'aborted') {
      // Too slow or could not start: edits do not wait for it again; the check after the run reports it
      this.noBaselinePlans.add(plan.key)
    }
  }

  /**
   * After the lead agent's final reply: runs the checks that cover the files changed since their
   * last check. Returns what to tell the agent when it should fix new errors, else null.
   */
  public async checkAfterRun(opts: {
    conversationId: string
    workspaceRoot: string
    signal: AbortSignal
  }): Promise<string | null> {
    const changed = this.changedFiles.get(opts.conversationId)
    if (!changed || changed.size === 0) return null
    const ok = this.eligible(opts.conversationId)
    const files = Array.from(changed)
    changed.clear()
    if (!ok) return null

    const custom = customCheckCommandFor(ok.settings, this.projectOf(opts.workspaceRoot))
    const plans = planChecksForChanges(opts.workspaceRoot, files, custom, this.testOptions(opts.conversationId))
    if (!plans.length && !custom && ok.mode === 'goal' && ok.settings.maxFixRounds > 0) {
      const recheck = this.standaloneCheck(opts.conversationId, opts.workspaceRoot, files)
      if (recheck) plans.push(recheck)
    }
    if (plans.length === 0) {
      this.hintNoCheck(opts.conversationId, opts.workspaceRoot, files)
      return null
    }
    const runState = this.runStates.get(opts.conversationId) ?? { rounds: 0 }
    this.runStates.set(opts.conversationId, runState)
    const timeoutMs = this.deps.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS

    const problems: Problem[] = []
    for (const plan of plans) {
      if (opts.signal.aborted) {
        for (const f of plan.files) changed.add(f)
        continue
      }
      if (plan.source === 'project-test') {
        if (!this.admitsTest(plan.command)) continue
        const manual = this.deps.commandState?.(opts.conversationId, plan.cwd, plan.command)
        if (manual === 'passed' || manual === 'pending') continue
      }
      if (this.unavailablePlans.has(plan.key)) continue
      const decision = this.evaluate(plan.command, opts.workspaceRoot, opts.conversationId)
      if (decision.action !== 'allow') {
        this.hintBlocked(opts.conversationId, plan, decision, ok.mode)
        continue
      }

      const card = this.openCard(opts.conversationId, opts.workspaceRoot, plan)
      const result = await this.runPlan(plan, opts.workspaceRoot, { conversationId: opts.conversationId, timeoutMs, signal: opts.signal })
      const base = { durationMs: result.durationMs }
      if (result.status === 'aborted') {
        card.finish({ ...base, phase: 'stopped' }, outputTail(result.output, 60, 6_000))
        // Not checked after all: check these files next time
        for (const f of plan.files) changed.add(f)
        continue
      }
      if (result.status === 'timeout') {
        card.finish(
          { ...base, phase: 'timeout', detail: `超过 ${Math.round(timeoutMs / 1000)} 秒还没结束，已停止` },
          outputTail(result.output, 60, 6_000)
        )
        continue
      }
      if (result.status === 'unavailable') {
        this.unavailablePlans.add(plan.key)
        card.finish(
          { ...base, phase: 'unavailable', detail: result.detail },
          outputTail(result.output, 60, 6_000)
        )
        continue
      }

      if (result.status === 'passed' && reportsEmptyTestRun(plan.command, result.output)) {
        card.finish({ ...base, phase: 'unavailable', detail: '测试命令没有实际运行用例，请检查测试目录或筛选条件。' },
          outputTail(result.output, 30, 3_000))
        continue
      }

      runState.checked ??= new Set()
      runState.checked.add(plan.key)
      // For a requested test repair the original failure is the task, not
      // unrelated legacy debt. Never turn a red baseline into a green card.
      const target = runState.request?.require === 'test' && classifyCommand(plan.command) === 'test'
      const comparison = compareWithBaseline(result, target ? undefined : this.knownResults.get(plan.key), plan.cwd)
      const hasNewErrors = comparison.newErrors === null || comparison.newErrors.length > 0
      if (!hasNewErrors) {
        this.knownResults.set(plan.key, result)
        card.finish(
          {
            ...base,
            phase: comparison.failedBeforeToo ? 'failed' : 'passed',
            newErrorCount: 0,
            preExistingErrorCount: comparison.preExistingCount,
            followUp: comparison.failedBeforeToo ? { kind: 'pre-existing' } : undefined
          },
          cardPreview(result, comparison)
        )
        continue
      }
      problems.push({ plan, result, comparison, card, target })
    }

    if (opts.signal.aborted) {
      // The run was stopped: show what was found, ask for nothing, check these files next time
      for (const p of problems) {
        p.card.finish(
          {
            durationMs: p.result.durationMs,
            phase: 'failed',
            newErrorCount: p.comparison.newErrors?.length ?? null,
            preExistingErrorCount: p.comparison.preExistingCount
          },
          cardPreview(p.result, p.comparison)
        )
        for (const f of p.plan.files) changed.add(f)
      }
      return null
    }
    if (problems.length === 0) {
      runState.lastSignature = undefined
      return null
    }

    const signature = problems.map((p) => `${p.plan.key}\n${problemSignature(p)}`).join('\n\n')
    let followUp: AutoCheckFollowUp
    if (ok.settings.maxFixRounds <= 0) {
      followUp = { kind: 'report-only' }
    } else if (runState.rounds >= ok.settings.maxFixRounds) {
      followUp = { kind: 'gave-up', reason: 'max-rounds', rounds: runState.rounds }
    } else if (runState.lastSignature === signature) {
      followUp = { kind: 'gave-up', reason: 'no-progress', rounds: runState.rounds }
    } else {
      runState.rounds++
      followUp = { kind: 'fixing', round: runState.rounds, maxRounds: ok.settings.maxFixRounds }
    }
    runState.lastSignature = signature

    for (const p of problems) {
      p.card.finish(
        {
          durationMs: p.result.durationMs,
          phase: 'failed',
          newErrorCount: p.comparison.newErrors?.length ?? null,
          preExistingErrorCount: p.comparison.preExistingCount,
          followUp
        },
        cardPreview(p.result, p.comparison)
      )
    }

    if (followUp.kind !== 'fixing') {
      runState.exhausted = true
      // Settled: the next run is compared with this state, so it is only told about what it adds
      for (const p of problems) this.knownResults.set(p.plan.key, p.result)
      return null
    }
    // Same files get checked again after the agent's fix
    for (const p of problems) for (const f of p.plan.files) changed.add(f)
    return this.buildFeedback(problems, followUp, opts.workspaceRoot)
  }

  private buildFeedback(
    problems: Problem[],
    followUp: { round: number; maxRounds: number },
    workspaceRoot: string
  ): string {
    const parts = ['[Auto Check] You changed code, so the project check ran after your reply. It found problems.']
    for (const p of problems) {
      const where = toDisplayPath(relative(workspaceRoot, p.plan.cwd))
      const head = `\`${p.plan.command}\` (run in ${where ? `"${where}"` : 'the workspace root'}) exited with code ${p.result.exitCode ?? '?'} after ${(p.result.durationMs / 1000).toFixed(1)}s.`
      if (p.target) {
        parts.push(`${head} The requested test is still failing. Diagnose the implementation, including the original fault. Do not weaken assertions, change test configuration or hide failed exits.`)
        parts.push(fenceUntrustedText('Check output', outputTail(p.result.output, 60, 6_000)))
        continue
      }
      if (p.comparison.newErrors === null) {
        parts.push(
          `${head}${p.comparison.baselineKnown ? ' It passed before your changes.' : ''} Its output does not list errors in a form the checker reads; this is the end of it:`
        )
        parts.push(fenceUntrustedText('Check output', outputTail(p.result.output, 60, 6_000)))
        continue
      }
      const count = p.comparison.newErrors.length
      const scope = p.comparison.baselineKnown
        ? `${count} error(s) that were not there before your changes`
        : `${count} error(s); it did not run before your changes, so some may be older, fix the ones your changes caused`
      const older =
        p.comparison.preExistingCount > 0
          ? ` Another ${p.comparison.preExistingCount} error(s) existed before your changes; leave those alone.`
          : ''
      parts.push(`${head} It reports ${scope}.${older}`)
      parts.push(fenceUntrustedText('New errors', formatDiagnostics(p.comparison.newErrors, 40, 6_000)))
    }
    parts.push(
      `Fix these errors, then give your final reply again. This is automatic fix round ${followUp.round} of ${followUp.maxRounds}; the check runs again after your reply. Change only what the errors need. If a failure is outside the requested scope or unsafe to fix, explain the blocker instead of retrying.`
    )
    return parts.join('\n\n')
  }

  private openCard(conversationId: string, workspaceRoot: string, plan: CheckPlan): OpenCard {
    return openCheckCard(
      this.deps,
      conversationId,
      {
        command: plan.command,
        cwd: plan.cwd,
        label: plan.label,
        phase: 'running',
        newErrorCount: null,
        preExistingErrorCount: 0,
        changedFiles: plan.files.slice(0, 30).map((f) => toDisplayPath(relative(workspaceRoot, f)))
      },
      (info) => this.deps.onCardFinished?.(conversationId, info)
    )
  }

  private notice(conversationId: string, content: string): void {
    postSystemNotice(this.deps, conversationId, content)
  }

  private hintBlocked(
    conversationId: string,
    plan: CheckPlan,
    decision: PolicyDecision,
    mode: SlashCommandMode
  ): void {
    // Plan mode blocks commands on purpose until the plan is approved
    if (mode === 'plan') return
    const key = `${conversationId}|blocked|${plan.key}`
    if (this.hintsShown.has(key)) return
    this.hintsShown.add(key)
    const reason = decision.action === 'allow' ? '' : decision.reason
    if (decision.action === 'deny') {
      this.notice(conversationId, `没有自动检查：${reason}`)
      return
    }
    const askListHit = reason.includes('总是询问')
    this.notice(
      conversationId,
      `这次改了代码，但按现在的「执行权限」设置，运行「${plan.command}」要先问你${reason ? `（${reason}）` : ''}，所以没有自动检查。` +
        (askListHit
          ? '想让它自动跑，需要先调整 设置 › 执行权限 里“总是询问的命令”。'
          : `想让它自动跑，可以在 设置 › 执行权限 › 直接放行的命令 里加上「${plan.allowPrefix}」。`)
    )
  }

  private hintNoCheck(conversationId: string, workspaceRoot: string, files: string[]): void {
    if (!files.some((f) => isCodeFile(f) && isPathInside(f, workspaceRoot))) return
    const key = `no-check|${folderKey(workspaceRoot)}`
    if (this.hintsShown.has(key)) return
    this.hintsShown.add(key)
    this.notice(
      conversationId,
      '这次改了代码，但没在这个项目里找到检查命令（比如 package.json 里的 typecheck），所以没有自动检查。可以在 设置 › 自动检查 里给这个文件夹填一个，比如「npm test」或「python -m pytest -q」。'
    )
  }

  /** What the settings page shows for a workspace folder. */
  public describeWorkspace(workspacePath: string): WorkspaceCheckDescription {
    const root = resolve(workspacePath)
    const settings = this.deps.store.getAutoCheckSettings()
    const detected = existsSync(root) ? (detectChecksInDir(root, root)[0] ?? null) : null
    const custom = customCheckCommandFor(settings, this.projectOf(root))
    const command = custom ?? detected?.command ?? null
    const description: WorkspaceCheckDescription = {
      workspacePath: root,
      command,
      label: custom ? '自定义检查' : (detected?.label ?? null),
      source: custom ? 'custom' : detected ? 'detected' : null,
      detectedCommand: detected?.command ?? null,
      detectedLabel: detected?.label ?? null,
      runsWithoutAsking: false
    }
    if (command) {
      if (!custom && detected?.source === 'project-test' && !this.admitsTest(command)) {
        description.blockedReason = '自动发现的项目测试只能在命令沙箱内运行。'
        return description
      }
      const decision = this.evaluate(command, root)
      description.runsWithoutAsking = decision.action === 'allow'
      if (decision.action !== 'allow') {
        description.blockedReason = decision.reason
        description.allowListHint = custom ? custom : detected?.allowPrefix
      }
    }
    return description
  }
}
