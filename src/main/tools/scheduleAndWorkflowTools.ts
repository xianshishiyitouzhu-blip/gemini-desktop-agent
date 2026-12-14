import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type {
  RegisteredTool,
  ScheduleJobInfo,
  ToolExecutionContext,
  ToolResultPayload
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import { resolveToolPath } from './fsTools'
import type { TerminalTaskManager } from './terminalTaskEngine'

interface ActiveScheduleHandle {
  job: ScheduleJobInfo
  timer: LongTimer
  exactTiming: boolean
}

/** Node fires any setTimeout longer than this (~24.8 days) immediately. */
const MAX_TIMEOUT_MS = 2_147_483_647

export interface LongTimer {
  cancel(): void
}

/**
 * setTimeout that also works for delays beyond ~24.8 days (monthly / yearly cron jobs, long
 * timers): it waits in chunks and re-checks the wall clock before firing.
 */
export function setLongTimeout(fn: () => void, delayMs: number): LongTimer {
  const fireAt = Date.now() + Math.max(0, delayMs)
  let cancelled = false
  let handle: NodeJS.Timeout | undefined
  const tick = (): void => {
    if (cancelled) return
    const remaining = fireAt - Date.now()
    if (remaining > 0) {
      handle = setTimeout(tick, Math.min(remaining, MAX_TIMEOUT_MS))
      return
    }
    fn()
  }
  handle = setTimeout(tick, Math.min(Math.max(0, delayMs), MAX_TIMEOUT_MS))
  return {
    cancel: () => {
      cancelled = true
      if (handle) clearTimeout(handle)
    }
  }
}

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

function replaceNames(field: string, names: string[], offset: number): string {
  return field.replace(/[a-z]{3}/gi, (word) => {
    const idx = names.indexOf(word.toLowerCase())
    return idx >= 0 ? String(idx + offset) : word
  })
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const allowed = new Set<number>()
  const parts = field.trim().split(',')
  for (const part of parts) {
    const stepParts = part.split('/')
    const rangeStr = stepParts[0]
    const step = stepParts[1] ? Number(stepParts[1]) : 1
    if (!Number.isInteger(step) || step <= 0) return null

    let start = min
    let end = max
    if (rangeStr !== '*') {
      if (rangeStr.includes('-')) {
        const [a, b] = rangeStr.split('-').map((n) => Number(n))
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
          return null
        }
        start = a
        end = b
      } else {
        const single = Number(rangeStr)
        if (!Number.isInteger(single) || single < min || single > max) return null
        start = single
        end = stepParts[1] ? max : single
      }
    }

    for (let v = start; v <= end; v += step) {
      allowed.add(v)
    }
  }
  return allowed.size > 0 ? allowed : null
}

export function computeNextCronDate(cronExpr: string, afterDate = new Date()): Date | null {
  const fields = cronExpr.trim().split(/\s+/)
  if (fields.length !== 5) return null

  const domField = fields[2]!
  const dowField = replaceNames(fields[4]!, DAY_NAMES, 0)
  const minutes = parseCronField(fields[0]!, 0, 59)
  const hours = parseCronField(fields[1]!, 0, 23)
  const doms = parseCronField(domField, 1, 31)
  const months = parseCronField(replaceNames(fields[3]!, MONTH_NAMES, 1), 1, 12)
  // Day of week accepts 0-7 (both 0 and 7 are Sunday), e.g. "1-7" or "5-7"
  const rawDows = parseCronField(dowField, 0, 7)
  const dows = rawDows ? new Set([...rawDows].map((d) => (d === 7 ? 0 : d))) : null

  if (!minutes || !hours || !doms || !months || !dows) return null

  // Standard cron: when both day-of-month and day-of-week are restricted, either one matching is enough
  const domRestricted = !domField.startsWith('*')
  const dowRestricted = !dowField.startsWith('*')
  const dayMatches = (d: Date): boolean =>
    domRestricted && dowRestricted
      ? doms.has(d.getDate()) || dows.has(d.getDay())
      : doms.has(d.getDate()) && dows.has(d.getDay())

  const candidate = new Date(afterDate.getTime())
  candidate.setSeconds(0, 0)
  candidate.setMinutes(candidate.getMinutes() + 1)

  // Search up to 366 days ahead
  const maxChecks = 366 * 24 * 60
  for (let i = 0; i < maxChecks; i++) {
    if (
      months.has(candidate.getMonth() + 1) &&
      dayMatches(candidate) &&
      hours.has(candidate.getHours()) &&
      minutes.has(candidate.getMinutes())
    ) {
      return candidate
    }
    candidate.setMinutes(candidate.getMinutes() + 1)
  }
  return null
}

export class ScheduleManager {
  private readonly activeHandles = new Map<string, ActiveScheduleHandle>()

  constructor(
    private readonly store: SqliteStore,
    private readonly onScheduleUpdated?: (job: ScheduleJobInfo) => void,
    private readonly onScheduleFired?: (
      conversationId: string,
      ownerAgent: string,
      systemPrompt: string
    ) => void
  ) {}

  public restoreActiveSchedules(): void {
    const existing = this.store.listSchedules()
    for (const job of existing) {
      if (job.status !== 'active') continue
      if (job.kind === 'cron' && job.cronExpression) {
        this.armCronJob(job, false)
      } else {
        // Stale one-shot timer from prior app run -> mark cancelled cleanly
        const updated: ScheduleJobInfo = { ...job, status: 'cancelled', nextFireAt: undefined }
        this.store.upsertSchedule(updated)
      }
    }
  }

  public createTimer(opts: {
    conversationId: string
    ownerAgent: string
    durationSeconds: number
    prompt: string
    timerCondition?: string
  }): ScheduleJobInfo {
    const now = new Date()
    const fireAt = new Date(now.getTime() + opts.durationSeconds * 1000)
    const job: ScheduleJobInfo = {
      jobId: `sched_${randomUUID().slice(0, 8)}`,
      conversationId: opts.conversationId,
      ownerAgent: opts.ownerAgent,
      kind: 'timer',
      durationSeconds: opts.durationSeconds,
      prompt: opts.prompt,
      isDaemon: false,
      timerCondition: opts.timerCondition ?? 'never',
      status: 'active',
      iterations: 0,
      maxIterations: 1,
      createdAt: now.toISOString(),
      nextFireAt: fireAt.toISOString()
    }

    this.store.upsertSchedule(job)
    const timer = setLongTimeout(() => {
      this.activeHandles.delete(job.jobId)
      const finished: ScheduleJobInfo = {
        ...job,
        status: 'completed',
        iterations: 1,
        nextFireAt: undefined
      }
      this.store.upsertSchedule(finished)
      this.onScheduleUpdated?.(finished)
      this.onScheduleFired?.(
        finished.conversationId,
        finished.ownerAgent,
        `[Scheduled Timer Fired (${finished.jobId})] ${finished.prompt}`
      )
    }, opts.durationSeconds * 1000)

    this.activeHandles.set(job.jobId, { job, timer, exactTiming: true })
    this.onScheduleUpdated?.(job)
    return job
  }

  public createCron(opts: {
    conversationId: string
    ownerAgent: string
    cronExpression: string
    prompt: string
    isDaemon: boolean
    exactTiming: boolean
    maxIterations?: number
  }): ScheduleJobInfo {
    const nextDate = computeNextCronDate(opts.cronExpression)
    if (!nextDate) {
      throw new Error(`Invalid 5-field CronExpression: "${opts.cronExpression}"`)
    }

    const job: ScheduleJobInfo = {
      jobId: `cron_${randomUUID().slice(0, 8)}`,
      conversationId: opts.conversationId,
      ownerAgent: opts.ownerAgent,
      kind: 'cron',
      cronExpression: opts.cronExpression,
      prompt: opts.prompt,
      isDaemon: opts.isDaemon,
      status: 'active',
      iterations: 0,
      maxIterations: opts.maxIterations,
      createdAt: new Date().toISOString(),
      nextFireAt: nextDate.toISOString()
    }

    this.store.upsertSchedule(job)
    this.armCronJob(job, opts.exactTiming)
    this.onScheduleUpdated?.(job)
    return job
  }

  private armCronJob(job: ScheduleJobInfo, exactTiming: boolean): void {
    if (!job.cronExpression) return
    const nextDate = computeNextCronDate(job.cronExpression)
    if (!nextDate) return

    const jitterMs = exactTiming ? 0 : Math.floor(Math.random() * 4500)
    const delayMs = Math.max(500, nextDate.getTime() - Date.now() + jitterMs)

    job.nextFireAt = new Date(Date.now() + delayMs).toISOString()
    this.store.upsertSchedule(job)

    const timer = setLongTimeout(() => {
      const current = this.store.getSchedule(job.jobId)
      if (!current || current.status !== 'active') {
        this.activeHandles.delete(job.jobId)
        return
      }

      const nextIter = current.iterations + 1
      const reachedMax =
        current.maxIterations !== undefined && nextIter >= current.maxIterations

      const updated: ScheduleJobInfo = {
        ...current,
        iterations: nextIter,
        status: reachedMax ? 'completed' : 'active',
        nextFireAt: undefined
      }
      this.store.upsertSchedule(updated)
      this.onScheduleUpdated?.(updated)

      this.onScheduleFired?.(
        updated.conversationId,
        updated.ownerAgent,
        `[Scheduled Cron Trigger #${nextIter} (${updated.jobId})] ${updated.prompt}`
      )

      if (!reachedMax) {
        this.armCronJob(updated, exactTiming)
      } else {
        this.activeHandles.delete(job.jobId)
      }
    }, delayMs)

    this.activeHandles.set(job.jobId, { job, timer, exactTiming })
  }

  /**
   * Cancels any active timer with matching `TimerCondition` ('any' or matching `senderId`)
   * when an incoming message arrives for that conversation/agent.
   */
  public notifyIncomingMessageForTimerCondition(
    conversationId: string,
    senderId: string
  ): void {
    for (const [jobId, handle] of this.activeHandles.entries()) {
      const { job } = handle
      if (job.conversationId !== conversationId || job.kind !== 'timer') continue
      const cond = job.timerCondition ?? 'never'
      if (cond === 'any' || cond === senderId) {
        this.cancelSchedule(jobId)
      }
    }
  }

  public cancelSchedule(jobId: string): ScheduleJobInfo | null {
    const handle = this.activeHandles.get(jobId)
    if (handle) {
      handle.timer.cancel()
      this.activeHandles.delete(jobId)
    }
    const existing = this.store.getSchedule(jobId)
    if (!existing) return null
    const cancelled: ScheduleJobInfo = {
      ...existing,
      status: 'cancelled',
      nextFireAt: undefined
    }
    this.store.upsertSchedule(cancelled)
    this.onScheduleUpdated?.(cancelled)
    return cancelled
  }

  public disposeAll(): void {
    for (const handle of this.activeHandles.values()) {
      handle.timer.cancel()
    }
    this.activeHandles.clear()
  }
}

export function createScheduleAndWorkflowTools(deps: {
  scheduleManager: ScheduleManager
  taskManager: TerminalTaskManager
  dataDir: string
}): RegisteredTool[] {
  const scheduleTool: RegisteredTool = {
    name: 'schedule',
    source: 'builtin',
    tier: 'core',
    description:
      'Schedule a one-shot timer (DurationSeconds) or recurring 5-field cron job (CronExpression) that wakes you with Prompt. Never use shell sleep as a timer.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Prompt: {
          type: 'string',
          description: 'High-priority notification prompt delivered when the schedule triggers.'
        },
        DurationSeconds: {
          type: 'integer',
          description: 'Seconds to wait for a one-shot timer (mutually exclusive with CronExpression).'
        },
        CronExpression: {
          type: 'string',
          description: "5-field cron expression, e.g. '*/5 * * * *' (mutually exclusive with DurationSeconds)."
        },
        TimerCondition: {
          type: 'string',
          description: "Timer early-cancel condition: 'never' (default), 'any', or a specific sender ID."
        },
        ExactTiming: {
          type: 'boolean',
          description: 'Cron only: fire without anti-spike jitter if true.'
        },
        IsDaemon: {
          type: 'boolean',
          description: 'Cron only: keep firing after current task completes if true.'
        },
        MaxIterations: {
          type: 'integer',
          description: 'Cron only: maximum number of triggers before stopping.'
        }
      },
      required: ['Prompt']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const prompt = String(args.Prompt ?? '').trim()
      if (!prompt) {
        return { ok: false, outputText: 'Error: Prompt is required.' }
      }

      // Models sometimes quote numbers ("300"); accept any positive finite number
      const durationValue =
        args.DurationSeconds === undefined || args.DurationSeconds === null || args.DurationSeconds === ''
          ? Number.NaN
          : Number(args.DurationSeconds)
      const hasDuration = Number.isFinite(durationValue) && durationValue > 0
      const hasCron = typeof args.CronExpression === 'string' && args.CronExpression.trim().length > 0

      if ((hasDuration && hasCron) || (!hasDuration && !hasCron)) {
        return {
          ok: false,
          outputText: 'Error: Specify exactly one of DurationSeconds (> 0) or CronExpression.'
        }
      }

      try {
        if (hasDuration) {
          const job = deps.scheduleManager.createTimer({
            conversationId: ctx.conversationId,
            ownerAgent: ctx.agentName,
            durationSeconds: Math.max(1, Math.floor(durationValue)),
            prompt,
            timerCondition: args.TimerCondition ? String(args.TimerCondition) : 'never'
          })
          return {
            ok: true,
            outputText: `Scheduled one-shot timer ${job.jobId} for ${job.durationSeconds}s (fires at ${job.nextFireAt}, condition=${job.timerCondition}). End your turn to wait for notification.`
          }
        }

        const job = deps.scheduleManager.createCron({
          conversationId: ctx.conversationId,
          ownerAgent: ctx.agentName,
          cronExpression: String(args.CronExpression).trim(),
          prompt,
          isDaemon: Boolean(args.IsDaemon),
          exactTiming: Boolean(args.ExactTiming),
          maxIterations: Number.isFinite(Number(args.MaxIterations)) && args.MaxIterations !== null && args.MaxIterations !== ''
            ? Math.max(1, Math.floor(Number(args.MaxIterations)))
            : undefined
        })
        return {
          ok: true,
          outputText: `Scheduled cron job ${job.jobId} ("${job.cronExpression}", next fire at ${job.nextFireAt}).`
        }
      } catch (err) {
        return {
          ok: false,
          outputText: `Schedule error: ${(err as Error).message}`
        }
      }
    }
  }

  const runWorkflowTool: RegisteredTool = {
    name: 'run_workflow',
    source: 'builtin',
    tier: 'lazy',
    description:
      'Execute a Python orchestration workflow script (inline Script or ScriptPath) with JSON Args.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Description: { type: 'string', description: 'Brief summary of workflow goal.' },
        Script: { type: 'string', description: 'Inline Python workflow source code.' },
        ScriptPath: { type: 'string', description: 'Path to an existing Python workflow file.' },
        Args: { type: 'object', description: 'Optional JSON object exposed via GDA_WORKFLOW_ARGS.' },
        Cwd: { type: 'string', description: 'Working directory (defaults to workspace root).' },
        WaitMsBeforeAsync: {
          type: 'integer',
          description: 'Milliseconds (0..10000) to wait before backgrounding.'
        },
        RunOutsideSandbox: {
          type: 'boolean',
          description:
            'Only when the script must change things outside the workspace (or the sandbox blocked it): run it outside the command sandbox. The user is asked first.'
        }
      }
    },
    execute: async (args, ctx: ToolExecutionContext): Promise<ToolResultPayload> => {
      const hasInline = typeof args.Script === 'string' && args.Script.trim().length > 0
      const hasPath = typeof args.ScriptPath === 'string' && args.ScriptPath.trim().length > 0
      if ((hasInline && hasPath) || (!hasInline && !hasPath)) {
        return {
          ok: false,
          outputText: 'Error: Provide exactly one of Script or ScriptPath.'
        }
      }

      let scriptFilePath: string
      if (hasInline) {
        const wfDir = join(resolve(deps.dataDir), 'workflows')
        await mkdir(wfDir, { recursive: true })
        scriptFilePath = join(wfDir, `wf_${randomUUID().slice(0, 8)}.py`)
        const prelude = [
          'import os, json',
          'args = json.loads(os.environ.get("GDA_WORKFLOW_ARGS", "{}"))',
          ''
        ].join('\n')
        await writeFile(scriptFilePath, prelude + String(args.Script), 'utf8')
      } else {
        scriptFilePath = resolveToolPath(String(args.ScriptPath), ctx.workspaceRoot)
        if (!existsSync(scriptFilePath)) {
          return { ok: false, outputText: `Error: ScriptPath not found: ${scriptFilePath}` }
        }
      }

      const cwd = args.Cwd
        ? resolveToolPath(String(args.Cwd), ctx.workspaceRoot)
        : resolve(ctx.workspaceRoot)

      const argsJson = JSON.stringify(args.Args ?? {})
      const b64Args = Buffer.from(argsJson, 'utf8').toString('base64')
      const psCmd = `$env:GDA_WORKFLOW_ARGS = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Args}')); python "${scriptFilePath}"`

      const waitMs =
        typeof args.WaitMsBeforeAsync === 'number' && args.WaitMsBeforeAsync > 0
          ? Math.min(10_000, Math.floor(args.WaitMsBeforeAsync))
          : 1500

      const outcome = await deps.taskManager.runAgentCommand({
        commandLine: psCmd,
        toolSummary: String(args.Description ?? 'Python workflow execution'),
        cwd,
        waitMsBeforeAsync: waitMs,
        isDaemon: false,
        ctx,
        toolName: 'run_workflow',
        runOutsideSandbox: args.RunOutsideSandbox === true
      })
      if (outcome.kind === 'refused') return { ok: false, outputText: outcome.message }
      const { completedSynchronously, task, notes } = outcome
      const noteText = notes.length > 0 ? `\n\n${notes.join('\n')}` : ''

      if (completedSynchronously) {
        return {
          ok: (task.exitCode ?? 0) === 0,
          outputText: `Workflow finished with exit code ${task.exitCode ?? 0}:\n${task.recentOutput}${noteText}`,
          uiMeta: { taskId: task.taskId }
        }
      }

      return {
        ok: true,
        outputText: `Workflow running in background as TaskId=${task.taskId}. You will be notified upon completion.\nRecent output:\n${task.recentOutput}${noteText}`,
        uiMeta: { taskId: task.taskId }
      }
    }
  }

  return [scheduleTool, runWorkflowTool]
}
