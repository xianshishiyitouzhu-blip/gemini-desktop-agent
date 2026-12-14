import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type {
  BackgroundTaskInfo,
  RegisteredTool,
  ToolExecutionContext,
  ToolResultPayload
} from '@shared/index'
import { deriveCommandPrefix, findCommandRisk } from '../runtime/executionPolicy'
import {
  describeSeal,
  detectSandboxBlock,
  type CommandSandbox,
  type SandboxBlock,
  type SandboxLaunch,
  type SealReport
} from '../sandbox/commandSandbox'
import { resolveToolPath } from './fsTools'
import { killProcessTree, spawnShellCommand } from './shellProcess'
import { fenceUntrustedText } from './untrustedText'

export { killProcessTree }

const RECENT_RING_MAX_CHARS = 65_536

interface ManagedTaskRuntime {
  info: BackgroundTaskInfo
  child: ChildProcessWithoutNullStreams
  exitPromise: Promise<number | null>
  sealed: Promise<SealReport | null>
  promotedToBackground: boolean
  notificationTimer?: NodeJS.Timeout
  notifyCallback?: (targetConversationId: string, targetAgentName: string, systemMessage: string) => void
}

interface CommandOptions {
  commandLine: string
  toolSummary: string
  cwd: string
  waitMsBeforeAsync: number
  isDaemon: boolean
  notificationTimeoutSeconds?: number
  ctx: ToolExecutionContext
  /** Start it in the command sandbox (see runAgentCommand). */
  sandbox?: SandboxLaunch
  /**
   * Runs once the command ended, killed or not, before a background task is reported finished:
   * the sandbox's seal (see runAgentCommand).
   */
  sealAfter?: () => Promise<SealReport | null>
  /** The tool the model would call again to leave the sandbox (background-task hints). */
  toolName?: string
}

/** What executeCommand started. */
interface CommandRun {
  /** It ended within the wait; otherwise it went on as a background task */
  completedSynchronously: boolean
  task: BackgroundTaskInfo
  /** The seal after it (sealAfter), once it ended; null without one */
  sealed: Promise<SealReport | null>
}

/** What the agent's command run became (runAgentCommand). */
export type AgentCommandOutcome =
  | {
      kind: 'ran'
      completedSynchronously: boolean
      task: BackgroundTaskInfo
      /** Things the model should know about the sandbox for this run, in English. */
      notes: string[]
    }
  | { kind: 'refused'; message: string }

function describeBlock(block: SandboxBlock): string {
  return block === 'spawn'
    ? 'a tool or child process could not start in the sandbox; try running the project check directly'
    : "it attempted restricted access (e.g. files outside this project, its protected .git or settings, network, or another application)"
}

/** The hint for a command the sandbox stopped when the user could not be asked right away. */
export function sandboxRetryHint(toolName: string, workspaceRoot: string, block: SandboxBlock): string {
  return `[Sandbox] This command ran in the write sandbox, which may only change files inside ${workspaceRoot} (except its .git folder and the app's own settings) and its own temp folder, and it looks blocked by it (${describeBlock(block)}). If it must run outside the sandbox, call ${toolName} again with RunOutsideSandbox: true; the user will be asked.`
}

function appendRecentRing(prev: string, chunk: string): string {
  const combined = prev + chunk
  if (combined.length <= RECENT_RING_MAX_CHARS) return combined
  return combined.slice(combined.length - RECENT_RING_MAX_CHARS)
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Notes kept for an agent that is not woken (a daemon or a killed task ended), per agent */
const MAX_LATER_NOTES = 10

export class TerminalTaskManager {
  private readonly tasks = new Map<string, ManagedTaskRuntime>()
  private readonly logsDir: string
  /** What an agent has yet to hear about the sandbox: told with its next command */
  private readonly laterNotes = new Map<string, string[]>()

  constructor(
    dataDir: string,
    private readonly onTaskUpdated?: (task: BackgroundTaskInfo) => void,
    private readonly sandbox?: CommandSandbox,
    /** Shows the user a notice in the conversation (what the sandbox's seals found) */
    private readonly onNotice?: (conversationId: string, text: string) => void
  ) {
    this.logsDir = join(resolve(dataDir), 'logs', 'tasks')
    mkdirSync(this.logsDir, { recursive: true })
  }

  public listTasks(conversationId?: string): BackgroundTaskInfo[] {
    const all = Array.from(this.tasks.values()).map((t) => ({ ...t.info }))
    const filtered = conversationId
      ? all.filter((t) => t.conversationId === conversationId)
      : all
    return filtered.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  public getTask(taskId: string): BackgroundTaskInfo | null {
    const rt = this.tasks.get(taskId)
    return rt ? { ...rt.info } : null
  }

  /** Let a verifier already in flight finish, including its seal and wakeup.
   * Never poll the model or start a duplicate job, and never wait on a daemon. */
  public async waitForChecks(taskIds: string[], signal: AbortSignal, timeoutMs: number): Promise<void> {
    const pending = taskIds.flatMap(id => {
      const rt = this.tasks.get(id)
      return rt && !rt.info.isDaemon ? [rt.sealed] : []
    })
    if (!pending.length || signal.aborted || timeoutMs <= 0) return
    await new Promise<void>((resolveWait) => {
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolveWait()
      }
      const timer = setTimeout(done, timeoutMs)
      signal.addEventListener('abort', done, { once: true })
      void Promise.allSettled(pending).then(done)
    })
  }

  public async sendTaskInput(taskId: string, input: string): Promise<void> {
    const rt = this.tasks.get(taskId)
    if (!rt) throw new Error(`Task "${taskId}" does not exist.`)
    if (rt.info.status !== 'running') {
      throw new Error(`Task "${taskId}" is no longer running (status=${rt.info.status}).`)
    }
    const payload = input.endsWith('\n') ? input : `${input}\n`
    rt.child.stdin.write(payload, 'utf8')
  }

  public async killTask(taskId: string): Promise<BackgroundTaskInfo> {
    const rt = this.tasks.get(taskId)
    if (!rt) throw new Error(`Task "${taskId}" does not exist.`)
    if (rt.notificationTimer) {
      clearTimeout(rt.notificationTimer)
      rt.notificationTimer = undefined
    }
    if (rt.info.status === 'running') {
      rt.info.status = 'killed'
      rt.info.completedAt = new Date().toISOString()
      await killProcessTree(rt.info.pid)
      this.onTaskUpdated?.({ ...rt.info })
    }
    return { ...rt.info }
  }

  /** Stop means no more model turns from already-started commands. Background
   * processes remain visible and controllable in the terminal, including daemons. */
  public detachWakeups(conversationId: string): void {
    for (const rt of this.tasks.values()) {
      if (rt.info.conversationId !== conversationId) continue
      rt.notifyCallback = undefined
      if (rt.notificationTimer) clearTimeout(rt.notificationTimer)
      rt.notificationTimer = undefined
    }
  }

  public async killAllRunningTasks(): Promise<void> {
    const running = Array.from(this.tasks.values()).filter((t) => t.info.status === 'running')
    await Promise.allSettled(running.map((t) => this.killTask(t.info.taskId)))
  }

  public async executeCommand(opts: CommandOptions): Promise<CommandRun> {
    // A cancellation can land while the sandbox or an approval is being prepared.
    if (opts.ctx.abortSignal.aborted) throw new Error('The run was stopped; the command was not run.')
    const taskId = `task_${randomUUID().slice(0, 8)}`
    const logFilePath = join(this.logsDir, `${taskId}.log`)
    const startedAt = new Date().toISOString()

    const child: ChildProcessWithoutNullStreams = spawnShellCommand(opts.commandLine, opts.cwd, {}, opts.sandbox)

    const info: BackgroundTaskInfo = {
      taskId,
      conversationId: opts.ctx.conversationId,
      ownerAgent: opts.ctx.agentName,
      commandLine: opts.commandLine,
      toolSummary: opts.toolSummary,
      cwd: opts.cwd,
      pid: child.pid,
      isDaemon: opts.isDaemon,
      status: 'running',
      exitCode: null,
      startedAt,
      recentOutput: '',
      logFilePath,
      ...(opts.sandbox ? { sandboxed: true } : {})
    }

    let lastBroadcastAt = 0
    const recordChunk = (chunk: Buffer): void => {
      const str = chunk.toString('utf8')
      info.recentOutput = appendRecentRing(info.recentOutput, str)
      try {
        appendFileSync(logFilePath, str, 'utf8')
      } catch {
        // ignore log disk error
      }
      opts.ctx.emitProgress({ streamingLog: str })
      const nowMs = Date.now()
      if (nowMs - lastBroadcastAt > 180) {
        lastBroadcastAt = nowMs
        this.onTaskUpdated?.({ ...info })
      }
    }

    child.stdout.on('data', recordChunk)
    child.stderr.on('data', recordChunk)

    let rt!: ManagedTaskRuntime
    let settleSeal!: (report: SealReport | null) => void
    const sealed = new Promise<SealReport | null>((resolveSeal) => {
      settleSeal = resolveSeal
    })

    const exitPromise = new Promise<number | null>((resolveExit) => {
      child.on('error', (err) => {
        const msg = `\n[Process spawn error: ${err.message}]\n`
        info.recentOutput = appendRecentRing(info.recentOutput, msg)
        if (info.status === 'running') {
          info.status = 'failed'
          info.exitCode = -1
          info.completedAt = new Date().toISOString()
        }
        if (rt?.notificationTimer) clearTimeout(rt.notificationTimer)
        this.onTaskUpdated?.({ ...info })
        resolveExit(-1)
      })

      child.on('close', (code) => {
        if (rt?.notificationTimer) {
          clearTimeout(rt.notificationTimer)
          rt.notificationTimer = undefined
        }
        if (info.status === 'running') {
          info.exitCode = code ?? -1
          info.status = code === 0 ? 'completed' : 'failed'
          info.completedAt = new Date().toISOString()
        }
        this.onTaskUpdated?.({ ...info })

        // The sandbox's seal right away; a background task is reported finished once it is done
        const sealing = opts.sealAfter
          ? Promise.resolve()
              .then(opts.sealAfter)
              .catch(
                (err): SealReport => ({ ok: false, workspace: opts.ctx.workspaceRoot, findings: [], error: errorText(err) })
              )
          : Promise.resolve(null)
        void sealing.then((report) => {
          settleSeal(report)
          if (rt?.promotedToBackground) this.reportFinished(rt, report, opts)
        })
        resolveExit(info.exitCode)
      })
    })

    rt = {
      info,
      child,
      exitPromise,
      sealed,
      promotedToBackground: false,
      notifyCallback: opts.ctx.notifyReactiveWakeup
    }

    this.tasks.set(taskId, rt)
    this.onTaskUpdated?.({ ...info })

    const abortHandler = (): void => {
      if (!rt.promotedToBackground && info.status === 'running') {
        void this.killTask(taskId)
      }
    }
    opts.ctx.abortSignal.addEventListener('abort', abortHandler, { once: true })

    const clampedWait = opts.isDaemon
      ? Math.min(Math.max(opts.waitMsBeforeAsync, 500), 2500)
      : Math.min(Math.max(opts.waitMsBeforeAsync, 500), 10_000)

    let waitTimer: NodeJS.Timeout | undefined
    const winner = await Promise.race([
      exitPromise.then(() => 'exited' as const),
      new Promise<'timeout'>((res) => { waitTimer = setTimeout(() => res('timeout'), clampedWait) })
    ])
    clearTimeout(waitTimer)

    opts.ctx.abortSignal.removeEventListener('abort', abortHandler)

    if (winner === 'exited') {
      return {
        completedSynchronously: true,
        task: { ...info },
        sealed
      }
    }

    // Promoted to background task!
    rt.promotedToBackground = true
    if (
      !opts.isDaemon && rt.notifyCallback &&
      typeof opts.notificationTimeoutSeconds === 'number' &&
      opts.notificationTimeoutSeconds > 0
    ) {
      rt.notificationTimer = setTimeout(() => {
        if (info.status === 'running' && rt.notifyCallback && !opts.ctx.abortSignal.aborted) {
          const tailExcerpt = info.recentOutput.slice(-2500)
          rt.notifyCallback(
            info.conversationId,
            info.ownerAgent,
            `[Background Task Still Running] TaskId=${info.taskId} ("${info.toolSummary}") is still running after ${opts.notificationTimeoutSeconds}s.\n${fenceUntrustedText('Recent output', tailExcerpt || '(no output yet)')}`
          )
        }
      }, opts.notificationTimeoutSeconds * 1000)
    }

    return {
      completedSynchronously: false,
      task: { ...info },
      sealed
    }
  }

  /** A background task ended and was sealed: wakes its agent (not for daemons or killed tasks). */
  private reportFinished(rt: ManagedTaskRuntime, report: SealReport | null, opts: CommandOptions): void {
    const { info } = rt
    const sealText = this.tell(info.conversationId, describeSeal(report, 'after'))
    if (!info.isDaemon && info.status !== 'killed' && rt.notifyCallback && !opts.ctx.abortSignal.aborted) {
      const tailExcerpt = info.recentOutput.slice(-4000)
      const block = info.sandboxed ? detectSandboxBlock(info.recentOutput, info.exitCode) : null
      const hint = block ? `\n${sandboxRetryHint(opts.toolName ?? 'run_command', opts.ctx.workspaceRoot, block)}` : ''
      rt.notifyCallback(
        info.conversationId,
        info.ownerAgent,
        `[Background Task Finished] TaskId=${info.taskId} ("${info.toolSummary}") exited with code ${info.exitCode}.\n${fenceUntrustedText('Recent output', tailExcerpt || '(empty output)')}${hint}${sealText ? `\n${sealText}` : ''}`
      )
    } else if (sealText) {
      // Nobody is woken for these: the agent hears it with its next command
      this.keepForLater(info.conversationId, info.ownerAgent, `[Sandbox] Background task ${info.taskId} ("${info.toolSummary}") ended.\n${sealText}`)
    }
  }

  /** Shows the user what a seal found; returns what to tell the agent ('' when nothing) */
  private tell(conversationId: string, told: { agent: string; user: string } | null): string {
    if (!told) return ''
    try {
      this.onNotice?.(conversationId, told.user)
    } catch {
      // e.g. the conversation is gone, or the app is closing
    }
    return told.agent
  }

  private keepForLater(conversationId: string, agentName: string, note: string): void {
    const key = `${conversationId}::${agentName}`
    const notes = this.laterNotes.get(key) ?? []
    notes.push(note)
    this.laterNotes.set(key, notes.slice(-MAX_LATER_NOTES))
  }

  private takeLaterNotes(conversationId: string, agentName: string): string[] {
    const key = `${conversationId}::${agentName}`
    const notes = this.laterNotes.get(key) ?? []
    this.laterNotes.delete(key)
    return notes
  }

  /**
   * Runs one of the agent's commands (run_command, run_workflow). With the sandbox on, it runs
   * inside; when the sandbox stops it, the user is asked right away whether to run it again outside
   * (or to always run such commands outside). The sandbox is never skipped without the user's OK:
   * if it cannot start, the user decides whether to run the command without it.
   *
   * While the sandbox is on, the workspace is sealed before and after each command (see
   * CommandSandbox): new ".git" folders and app settings lose the sandbox's write access, and what
   * a sandboxed program put in them that would start programs outside the sandbox is turned off.
   * The user sees what was found in the conversation, the agent in the command's notes.
   */
  public async runAgentCommand(opts: {
    commandLine: string
    toolSummary: string
    cwd: string
    waitMsBeforeAsync: number
    isDaemon: boolean
    notificationTimeoutSeconds?: number
    ctx: ToolExecutionContext
    toolName: string
    /** The model asked for it and the approval step let it through. */
    runOutsideSandbox: boolean
  }): Promise<AgentCommandOutcome> {
    const { ctx } = opts
    const plain: CommandOptions = {
      commandLine: opts.commandLine,
      toolSummary: opts.toolSummary,
      cwd: opts.cwd,
      waitMsBeforeAsync: opts.waitMsBeforeAsync,
      isDaemon: opts.isDaemon,
      notificationTimeoutSeconds: opts.notificationTimeoutSeconds,
      ctx,
      toolName: opts.toolName
    }
    const notes = this.takeLaterNotes(ctx.conversationId, ctx.agentName)
    const sandbox = this.sandbox
    if (!sandbox || !sandbox.isActive()) return ran(await this.executeCommand(plain), notes)
    if (sandbox.isBypassed(opts.commandLine)) return this.runOutside(plain, sandbox, notes)
    if (opts.runOutsideSandbox) {
      return this.runOutside(plain, sandbox, [...notes, '[Sandbox] Ran outside the sandbox, as the user approved.'])
    }

    const prepared = await sandbox.prepare(ctx.workspaceRoot, [ctx.artifactDir], {
      commandLine: opts.commandLine,
      signal: ctx.abortSignal,
      onProgress: (text) => ctx.emitProgress({ streamingLog: `${text}\n` })
    })
    if (!prepared.ok) {
      // A seal that failed may still have found (and turned off) things; its failure is the reason
      const found = prepared.seal ? this.tell(ctx.conversationId, describeSeal({ ...prepared.seal, ok: true }, 'before')) : ''
      if (found) notes.push(found)
      if (ctx.abortSignal.aborted) {
        return { kind: 'refused', message: ['The run was stopped; the command was not run.', ...notes].join('\n') }
      }
      const decision = ctx.requestApproval
        ? await ctx.requestApproval({
            kind: 'command',
            reason: `命令沙箱现在用不了：${prepared.reason}\n命令尚未执行。是否仅这一次在沙箱外运行？`,
            command: opts.commandLine,
            cwd: opts.cwd
          })
        : undefined
      if (!decision?.approved) {
        const feedback = decision && !decision.approved ? decision.feedback?.trim() : undefined
        return {
          kind: 'refused',
          message: [
            `[Sandbox] The command sandbox could not start (${prepared.reason}), and the user did not approve running the command without it, so it was not run.${feedback ? ` User feedback: ${feedback}` : ''}`,
            ...notes
          ].join('\n')
        }
      }
      return ran(await this.executeCommand(plain), [
        ...notes,
        '[Sandbox] The sandbox could not start; the user approved running this command without it.'
      ])
    }

    const before = this.tell(ctx.conversationId, describeSeal(prepared.seal, 'before'))
    if (before) notes.push(before)
    const launch = prepared.launch
    let first: CommandRun
    try {
      first = await this.executeCommand({ ...plain, sandbox: launch, sealAfter: () => sandbox.sealAfterRun(launch) })
    } catch (err) {
      // It never started; the seal after it still runs (and the launch is handed back)
      await sandbox.sealAfterRun(launch).catch(() => null)
      throw err
    }
    if (!first.completedSynchronously) return ran(first, notes)
    const after = this.tell(ctx.conversationId, describeSeal(await first.sealed, 'after'))
    if (after) notes.push(after)
    const block = detectSandboxBlock(first.task.recentOutput, first.task.exitCode)
    if (!block) return ran(first, notes)
    if (first.task.exitCode === 0 || !ctx.requestApproval || ctx.abortSignal.aborted) {
      // It finished anyway (PowerShell carries on after a refused write), or nobody can be asked now
      return ran(first, [...notes, sandboxRetryHint(opts.toolName, ctx.workspaceRoot, block)])
    }

    const isCommand = opts.toolName === 'run_command'
    const risky = isCommand ? findCommandRisk(opts.commandLine) : 'script'
    const prefix = isCommand ? deriveCommandPrefix(opts.commandLine) : ''
    const decision = await ctx.requestApproval({
      kind: 'command',
      reason:
        block === 'spawn'
          ? '沙箱内的工具或子进程未能启动。要在沙箱外重新运行吗？在沙箱外，命令可以访问网络和项目以外的文件。'
          : '这个命令在沙箱里被拦住了，可能涉及项目外文件、受保护目录、网络或其他应用。要在沙箱外重新运行吗？',
      command: opts.commandLine,
      cwd: opts.cwd,
      sandboxBypassPrefix: !risky && prefix ? prefix : undefined
    })
    if (!decision.approved) {
      const feedback = decision.feedback?.trim()
      return ran(first, [
        ...notes,
        `[Sandbox] The write sandbox blocked this command (${describeBlock(block)}), and the user chose not to run it outside the sandbox.${feedback ? ` User feedback: ${feedback}` : ''} Keep changes inside ${ctx.workspaceRoot}, or ask the user.`
      ])
    }
    ctx.emitProgress({ streamingLog: '\n[在沙箱外重新运行]\n' })
    return this.runOutside(plain, sandbox, [
      ...notes,
      `[Sandbox] The first attempt ran in the write sandbox and was blocked (${describeBlock(block)}); the user approved running it outside the sandbox, so what follows is the second run.`
    ])
  }

  /**
   * A command that runs outside while the sandbox is on: the workspace is sealed before it (against
   * what a sandboxed program still running may have set up) and after it (CommandSandbox.sealAroundOutsideRun).
   */
  private async runOutside(plain: CommandOptions, sandbox: CommandSandbox, notes: string[]): Promise<AgentCommandOutcome> {
    const { ctx } = plain
    const all = [...notes]
    const before = this.tell(ctx.conversationId, describeSeal(await sandbox.sealAroundOutsideRun(ctx.workspaceRoot, 'before'), 'before'))
    if (before) all.push(before)
    const run = await this.executeCommand({ ...plain, sealAfter: () => sandbox.sealAroundOutsideRun(ctx.workspaceRoot, 'after') })
    if (run.completedSynchronously) {
      const after = this.tell(ctx.conversationId, describeSeal(await run.sealed, 'after'))
      if (after) all.push(after)
    }
    return ran(run, all)
  }
}

function ran(run: CommandRun, notes: string[]): AgentCommandOutcome {
  return { kind: 'ran', completedSynchronously: run.completedSynchronously, task: run.task, notes }
}

export function createTerminalTools(taskManager: TerminalTaskManager): RegisteredTool[] {
  const runCommandTool: RegisteredTool = {
    name: 'run_command',
    source: 'builtin',
    tier: 'core',
    description:
      'Execute a command in Windows PowerShell 5.1 (UTF-8 enforced). Commands that exceed WaitMsBeforeAsync continue running in the background as managed tasks with automatic reactive completion notifications. When the user has the command sandbox on, commands run in an AppContainer with restricted file access and no network capabilities; if the sandbox blocks one, the user is asked whether to run it outside. In the sandbox, programs a command starts and leaves running (Start-Process and the like) are ended when that command ends: run a dev server or watcher as the command itself, with IsDaemon, instead.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        CommandLine: { type: 'string', description: 'Exact PowerShell command line to execute.' },
        RunOutsideSandbox: {
          type: 'boolean',
          description:
            'Only when the command must change things outside the workspace (or the sandbox blocked it): run it outside the command sandbox. The user is asked first.'
        },
        Cwd: {
          type: 'string',
          description: 'Optional working directory (defaults to active workspace root).'
        },
        WaitMsBeforeAsync: {
          type: 'integer',
          description: 'Milliseconds (500..10000) to wait synchronously before backgrounding.'
        },
        IsDaemon: {
          type: 'boolean',
          description: 'Set true for long-running dev servers/watchers meant to stay alive.'
        },
        NotificationTimeoutSeconds: {
          type: 'integer',
          description: 'Optional seconds after backgrounding to receive a still-running notification.'
        },
        toolSummary: {
          type: 'string',
          description: 'Brief 2-5 word noun phrase describing the command.'
        }
      },
      required: ['CommandLine', 'WaitMsBeforeAsync', 'toolSummary']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const commandLine = String(args.CommandLine ?? '').trim()
      if (!commandLine) {
        return { ok: false, outputText: 'Error: CommandLine cannot be empty.' }
      }
      const cwd = args.Cwd
        ? resolveToolPath(String(args.Cwd), ctx.workspaceRoot)
        : resolve(ctx.workspaceRoot)
      const waitMs =
        typeof args.WaitMsBeforeAsync === 'number' ? Math.floor(args.WaitMsBeforeAsync) : 5000
      const isDaemon = Boolean(args.IsDaemon)
      const notifySec =
        typeof args.NotificationTimeoutSeconds === 'number'
          ? Math.floor(args.NotificationTimeoutSeconds)
          : undefined
      const toolSummary = String(args.toolSummary ?? 'PowerShell command')

      ctx.emitProgress({ title: toolSummary })

      const outcome = await taskManager.runAgentCommand({
        commandLine,
        toolSummary,
        cwd,
        waitMsBeforeAsync: waitMs,
        isDaemon,
        notificationTimeoutSeconds: notifySec,
        ctx,
        toolName: 'run_command',
        runOutsideSandbox: args.RunOutsideSandbox === true
      })
      if (outcome.kind === 'refused') return { ok: false, outputText: outcome.message }
      const { completedSynchronously, task, notes } = outcome
      const noteText = notes.length > 0 ? `\n\n${notes.join('\n')}` : ''

      if (completedSynchronously) {
        const ok = task.exitCode === 0 && task.status === 'completed'
        return {
          ok,
          outputText: `Command exited with code ${task.exitCode ?? -1}.\n\nCommand output:\n${task.recentOutput}${noteText}`,
          uiMeta: { taskId: task.taskId }
        }
      }

      return {
        ok: true,
        outputText: [
          `Command promoted to background task: TaskId=${task.taskId} (PID=${task.pid ?? 'unknown'}, IsDaemon=${task.isDaemon}).`,
          `The system will automatically wake you when it exits${notifySec ? ` or after ${notifySec}s` : ''}; do NOT poll in a loop.`,
          `Recent output so far:\n${task.recentOutput || '(no output yet)'}${noteText}`
        ].join('\n'),
        uiMeta: { taskId: task.taskId }
      }
    }
  }

  const manageTaskTool: RegisteredTool = {
    name: 'manage_task',
    source: 'builtin',
    tier: 'core',
    description:
      "Manage background tasks of this conversation: 'list' tasks, check a task's 'status' and recent log output, 'send_input' to stdin, or 'kill' its entire process tree.",
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Action: {
          type: 'string',
          enum: ['list', 'status', 'send_input', 'kill'],
          description: 'Task management action to perform.'
        },
        TaskId: {
          type: 'string',
          description: 'Target TaskId (required for status, send_input, kill).'
        },
        Input: {
          type: 'string',
          description: 'Input string to write to task stdin (required for send_input).'
        }
      },
      required: ['Action']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const action = String(args.Action ?? '')
      if (action === 'list') {
        const list = taskManager.listTasks(ctx.conversationId)
        if (list.length === 0) {
          return { ok: true, outputText: 'No background tasks recorded for this conversation.' }
        }
        const summary = list
          .map(
            (t) =>
              `- ${t.taskId} [${t.status}] (PID=${t.pid ?? 'n/a'}, daemon=${t.isDaemon}, exit=${t.exitCode ?? 'n/a'}): ${t.toolSummary} | ${t.commandLine}`
          )
          .join('\n')
        return { ok: true, outputText: `Tasks (${list.length}):\n${summary}` }
      }

      const taskId = String(args.TaskId ?? '').trim()
      if (!taskId) {
        return { ok: false, outputText: `Error: TaskId is required for Action="${action}".` }
      }

      if (action === 'status') {
        const task = taskManager.getTask(taskId)
        if (!task) {
          return { ok: false, outputText: `Error: Task "${taskId}" not found.` }
        }
        return {
          ok: true,
          outputText: [
            `TaskId: ${task.taskId}`,
            `Status: ${task.status} (exitCode=${task.exitCode ?? 'running'}, PID=${task.pid ?? 'n/a'}, isDaemon=${task.isDaemon})`,
            `Command: ${task.commandLine}`,
            `LogFile: ${task.logFilePath}`,
            `Recent Output:\n${task.recentOutput.slice(-8000) || '(empty)'}`
          ].join('\n'),
          uiMeta: { taskId: task.taskId }
        }
      }

      if (action === 'send_input') {
        const input = String(args.Input ?? '')
        try {
          await taskManager.sendTaskInput(taskId, input)
          return {
            ok: true,
            outputText: `Sent ${Buffer.byteLength(input, 'utf8')} bytes to stdin of ${taskId}.`,
            uiMeta: { taskId }
          }
        } catch (err) {
          return {
            ok: false,
            outputText: `Error sending input to ${taskId}: ${(err as Error).message}`
          }
        }
      }

      if (action === 'kill') {
        try {
          const killed = await taskManager.killTask(taskId)
          return {
            ok: true,
            outputText: `Terminated process tree for ${killed.taskId} (PID=${killed.pid ?? 'n/a'}).`,
            uiMeta: { taskId }
          }
        } catch (err) {
          return {
            ok: false,
            outputText: `Error killing ${taskId}: ${(err as Error).message}`
          }
        }
      }

      return { ok: false, outputText: `Error: Unsupported Action "${action}".` }
    }
  }

  return [runCommandTool, manageTaskTool]
}
