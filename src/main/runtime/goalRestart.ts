import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { validRestartBudget } from './taskBudget'
import { type TaskBudget, classifyCommand, isDirectCheck, reportsEmptyTestRun, type BackgroundTaskInfo, type RunReportCommand } from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import { isPathInside } from './executionPolicy'
import { editStamp, GOAL_EDITS, GOAL_LOCAL_TOOLS, nodeVersionReading, type EditStamp } from './goalContinuity'

export const GOAL_WAIT_AUTH = '上次目标已保存。正在等原账号就绪，15 分钟内会自动复核并续做；停止、发送新消息或关闭应用将取消这次自动续做。'
const MAX_TRACKED_FILES = 128
const MAX_TRACKED_BYTES = 16 * 1024 * 1024
const HOUR_MS = 60 * 60 * 1000

export interface RestoredGoal {
  remaining: number
  budget?: TaskBudget
  accountId: string
  editedFiles: string[]
  protectedEdits: EditStamp[]
  prepared: boolean
  tests: RunReportCommand[]
  startedAt: string
}

interface Ticket {
  version: 1
  issued: number
  remaining: number
  budget?: TaskBudget
  digest: string
}

type LookupTask = (id: string) => BackgroundTaskInfo | null | undefined

/** A completed test may depend on more than the files the agent read.
 * Capture local metadata only (not file contents) for the rest of a small
 * project. Refuse links, heavy workspaces and unreadable directories rather
 * than silently skipping a dependency. No environment or command output. */
export function testScope(root: string): string | undefined {
  try {
    const digest = createHash('sha256')
    const pending = [resolve(root)]
    const until = Date.now() + 220
    let count = 0
    while (pending.length) {
      const dir = pending.pop()!
      const names = readdirSync(dir)
      if ((count += names.length) > 768) return
      for (const name of names.sort()) {
        if (Date.now() > until) return
        const path = resolve(dir, name)
        const stat = lstatSync(path)
        if (stat.isSymbolicLink()) return
        if (stat.isDirectory()) pending.push(path)
        else if (!stat.isFile() || stat.nlink !== 1) return
        digest.update(JSON.stringify([relative(root, path), stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs]))
      }
    }
    return digest.digest('hex')
  } catch {
    return undefined
  }
}

/**
 * A ticket is a short-lived fingerprint, never a prompt, tool envelope or command.
 * Reconstruct evidence from the ordinary ledger; fail closed on missing evidence.
 * Bound the synchronous work so a large project never stalls a streaming turn.
 */
function evidence(store: SqliteStore, messageId: string, issued: number, remaining: number,
  arming: boolean, lookup?: LookupTask, waitNoticeId?: string, budget?: TaskBudget) {
  const message = store.getMessage(messageId)
  if (!message || message.agentName !== 'primary' || message.role !== 'assistant' ||
      message.content || message.toolCalls?.length || message.attachments?.length) return
  const conv = store.getConversationInternal(message.conversationId)
  const state = conv?.summary
  const settings = store.getAutoCheckSettings()
  if (!conv || !state || state.mode !== 'goal' || !state.geminiChatId || !state.activeAccountId ||
      state.extraFolders?.length || state.swarmId || !isAbsolute(state.workspacePath) ||
      !settings.enabled || !settings.maxFixRounds || settings.autoResumeGoals === false) return
  if (budget !== undefined && !validRestartBudget(budget, settings, issued)) return
  const profile = store.getAccount(state.activeAccountId)
  if (!profile || ['disabled', 'captcha_required', 'rate_limited'].includes(profile.status)) return
  const history = store.listMessages(state.id)
  if (waitNoticeId) {
    const notice = history.pop()
    if (notice?.id !== waitNoticeId || notice.agentName !== 'system' || notice.role !== 'system' ||
        notice.content !== GOAL_WAIT_AUTH || notice.toolCalls?.length || notice.attachments?.length) return
  }
  if (history.at(-1)?.id !== messageId) return
  const lastUser = [...history].reverse().find(m => m.role === 'user')
  if (!lastUser || lastUser.attachments?.length || !Number.isFinite(Date.parse(lastUser.createdAt))) return
  const root = resolve(state.workspacePath)
  const realRoot = realpathSync.native(root)
  const files = new Set<string>()
  const edited = new Set<string>()
  const stamps = new Set<EditStamp>()
  const tests: RunReportCommand[] = []
  const receipts: string[] = []
  let pendingEdit: string | undefined
  let testedScope: string | undefined
  let planned = false
  for (const m of history.slice(history.indexOf(lastUser) + 1, -1)) {
    if (m.attachments?.length || (m.role === 'assistant' && m.agentName !== 'primary')) return
    if (pendingEdit && m.role === 'assistant' && !m.toolCalls?.some(c => c.name === pendingEdit)) return
    for (const call of m.toolCalls ?? []) {
      // A sole missing-slot edit rejected before dispatch has no side effects.
      // Bind the *whole* card into the ticket, keep it an error in the UI, and
      // require a later successful edit of the same kind with a real file stamp.
      if (call.goalRejectedEdit !== undefined) {
        if (call.goalRejectedEdit !== 'unresolved_slot' || !GOAL_EDITS.has(call.name) ||
            m.role !== 'assistant' || m.agentName !== 'primary' || m.toolCalls?.length !== 1 ||
            call.status !== 'error' || call.argsJson !== '{}' || !call.callId || !call.startedAt ||
            call.startedAt !== call.completedAt || call.diffPatch || call.goalTest || call.goalNodeVersion ||
            call.images?.length || call.autoCheck || call.runReport) return
        pendingEdit = call.name
        receipts.push(JSON.stringify([m.id, call]))
        continue
      }
      if (call.status !== 'done') return
      if (call.name === 'run_command') {
        const version = call.goalNodeVersion
        const proof = version ?? call.goalTest
        if (!proof?.taskId || (version && call.goalTest) || m.agentName !== 'primary' ||
            m.role !== 'assistant' || !call.completedAt || tests.length >= 24) return
        const args = JSON.parse(call.argsJson)
        const command = args.CommandLine
        const cwd = resolve(root, args.Cwd || '.')
        if (typeof command !== 'string' || !isPathInside(cwd, root) || relative(cwd, proof.cwd) || !isAbsolute(proof.cwd) ||
            relative(realRoot, realpathSync.native(cwd)) !== relative(root, cwd)) return
        if (version) {
          if (receipts.length || edited.size || relative(root, cwd) || !version.version ||
              nodeVersionReading(command, version.version) !== version.version) return
        } else if (!call.goalTest || !/^[0-9a-f]{64}$/.test(call.goalTest.scope) ||
            !isDirectCheck(command) || classifyCommand(command) !== 'test') return
        // On the issuing side query the actual runner again. After a crash the
        // original task no longer exists: validate the hash-bound record only.
        if (arming) {
          const task = lookup?.(proof.taskId)
          if (!task || !task.sandboxed || task.isDaemon || task.ownerAgent !== 'primary' ||
              task.conversationId !== state.id || task.commandLine !== command || task.taskId !== proof.taskId ||
              relative(cwd, task.cwd) || task.status !== 'completed' || task.exitCode !== 0 ||
              (version ? nodeVersionReading(command, task.recentOutput) !== version.version :
                reportsEmptyTestRun(command, task.recentOutput))) return
        }
        receipts.push(JSON.stringify([m.id, call.callId, call.argsJson, proof, call.completedAt]))
        if (version || !call.goalTest) continue
        if (testedScope && testedScope !== call.goalTest.scope) return
        testedScope = call.goalTest.scope
        const folder = relative(root, cwd).replace(/\\/g, '/')
        tests.push({ command, ...(folder ? { cwd: folder } : {}), kind: 'test', status: 'passed', exitCode: 0 })
        continue
      }
      if (!GOAL_LOCAL_TOOLS.has(call.name)) return
      if (call.name === 'update_steps') planned = true
      if (GOAL_EDITS.has(call.name)) {
        const stamp = editStamp(root, call.name, JSON.parse(call.argsJson))
        if (!stamp) return
        stamps.add(stamp)
        if (pendingEdit === call.name) pendingEdit = undefined
        const file = call.diffPatch?.filePath
        if (!file) return
        const path = resolve(root, file)
        files.add(path)
        edited.add(path)
        testedScope = undefined
        for (const test of tests) test.stale = true
      } else if (call.name === 'read_file') {
        const file = JSON.parse(call.argsJson).Path
        if (typeof file !== 'string' || !file) return
        files.add(resolve(root, file))
      }
    }
  }
  const prepared = planned && files.size > 0 &&
    state.steps.filter(s => s.status === 'pending' || s.status === 'in_progress').length >= 2
  if (pendingEdit || (!edited.size && !prepared) || files.size > MAX_TRACKED_FILES) return
  const scope = tests.length ? testScope(root) : undefined
  if (tests.length && (!scope || (testedScope && testedScope !== scope))) return
  const hash = createHash('sha256')
  hash.update(JSON.stringify([
    issued, remaining, budget, messageId, lastUser.id, lastUser.content, state.id, state.model, state.mode, state.steps,
    root, realRoot, conv.sessionNonce, state.geminiChatId, profile.id, profile.partition, profile.createdAt,
    profile.email, store.getExecutionPolicy(), settings, [...edited], [...stamps], tests, receipts, scope
  ]))
  let bytes = 0
  for (const path of files) {
    if (!isPathInside(path, root)) return
    const file = lstatSync(path)
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || (bytes += file.size) > MAX_TRACKED_BYTES) return
    const real = realpathSync.native(path)
    if (relative(realRoot, real) !== relative(root, path)) return
    hash.update(JSON.stringify([real, file.size, file.mtimeMs]))
    hash.update(readFileSync(real))
  }
  const goal: RestoredGoal = {
    remaining, budget, accountId: profile.id, editedFiles: [...edited], startedAt: lastUser.createdAt,
    protectedEdits: [...stamps], prepared, tests
  }
  return { goal, digest: hash.digest('hex') }
}

export function armGoalRestart(store: SqliteStore, messageId: string, remaining: number, lookup?: LookupTask, budget?: TaskBudget): boolean {
  if (remaining < 1) return false
  try {
    const issued = Date.now()
    const proof = evidence(store, messageId, issued, remaining, true, lookup, undefined, budget)
    if (!proof) return false
    const ticket: Ticket = { version: 1, issued, remaining, budget, digest: proof.digest }
    store.setGoalRestartTicket(messageId, JSON.stringify(ticket))
    return true
  } catch {
    // Missing files, concurrent edits and unsupported file systems disable auto restart only.
    return false
  }
}

export function restoreGoal(store: SqliteStore, messageId: string, raw: string, waitNoticeId?: string): RestoredGoal | undefined {
  try {
    const ticket: Ticket = JSON.parse(raw)
    if (ticket.version !== 1 || !Number.isSafeInteger(ticket.issued) || ticket.issued > Date.now() ||
        Date.now() - ticket.issued > (store.getAutoCheckSettings().restartWindowHours ?? 1) * HOUR_MS || !Number.isSafeInteger(ticket.remaining) || ticket.remaining < 1) return
    const proof = evidence(store, messageId, ticket.issued, ticket.remaining, false, undefined, waitNoticeId, ticket.budget)
    if (proof && proof.digest === ticket.digest) return proof.goal
  } catch {
    // An unreadable or stale ticket is an ordinary manual checkpoint.
  }
  return undefined
}
