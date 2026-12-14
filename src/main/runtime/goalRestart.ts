import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { SqliteStore } from '../db/sqliteStore'
import { isPathInside } from './executionPolicy'
import { editStamp, GOAL_EDITS, GOAL_LOCAL_TOOLS, type EditStamp } from './goalContinuity'

const MAX_AGE_MS = 60 * 60 * 1000

export interface RestoredGoal {
  remaining: number
  accountId: string
  editedFiles: string[]
  protectedEdits: EditStamp[]
  startedAt: string
}

interface Ticket {
  version: 1
  issued: number
  remaining: number
  digest: string
}

/**
 * A ticket is a short-lived fingerprint, never a prompt, tool envelope or command.
 * Reconstruct evidence from the ordinary ledger; fail closed on missing evidence.
 * Bound the synchronous work so a large project never stalls a streaming turn.
 */
function evidence(store: SqliteStore, messageId: string, issued: number, remaining: number) {
  const message = store.getMessage(messageId)
  if (!message || message.agentName !== 'primary' || message.role !== 'assistant' ||
      message.content || message.toolCalls?.length || message.attachments?.length) return
  const conv = store.getConversationInternal(message.conversationId)
  const state = conv?.summary
  const settings = store.getAutoCheckSettings()
  if (!conv || !state || state.mode !== 'goal' || !state.geminiChatId || !state.activeAccountId ||
      state.extraFolders?.length || state.swarmId || !isAbsolute(state.workspacePath) ||
      !settings.enabled || !settings.maxFixRounds || settings.autoResumeGoals === false) return
  const profile = store.getAccount(state.activeAccountId)
  if (!profile || ['disabled', 'captcha_required', 'rate_limited'].includes(profile.status)) return
  const history = store.listMessages(state.id)
  if (history.at(-1)?.id !== messageId) return
  const lastUser = [...history].reverse().find(m => m.role === 'user')
  if (!lastUser || lastUser.attachments?.length || !Number.isFinite(Date.parse(lastUser.createdAt))) return
  const root = resolve(state.workspacePath)
  const realRoot = realpathSync.native(root)
  const files = new Set<string>()
  const edited = new Set<string>()
  const stamps = new Set<EditStamp>()
  let planned = false
  for (const m of history.slice(history.indexOf(lastUser) + 1, -1)) {
    if (m.attachments?.length || (m.role === 'assistant' && m.agentName !== 'primary')) return
    for (const call of m.toolCalls ?? []) {
      if (call.status !== 'done' || !GOAL_LOCAL_TOOLS.has(call.name)) return
      if (call.name === 'update_steps') planned = true
      if (GOAL_EDITS.has(call.name)) {
        const stamp = editStamp(root, call.name, JSON.parse(call.argsJson))
        if (!stamp) return
        stamps.add(stamp)
        const file = call.diffPatch?.filePath
        if (!file) return
        const path = resolve(root, file)
        files.add(path)
        edited.add(path)
      } else if (call.name === 'read_file') {
        const file = JSON.parse(call.argsJson).Path
        if (typeof file !== 'string' || !file) return
        files.add(resolve(root, file))
      }
    }
  }
  const prepared = planned && files.size > 0 &&
    state.steps.filter(s => s.status === 'pending' || s.status === 'in_progress').length >= 2
  if ((!edited.size && !prepared) || files.size > 40) return
  const hash = createHash('sha256')
  hash.update(JSON.stringify([
    issued, remaining, messageId, lastUser.id, lastUser.content, state.id, state.model, state.mode, state.steps,
    root, realRoot, conv.sessionNonce, state.geminiChatId, profile.id, profile.partition, profile.createdAt,
    profile.email, store.getExecutionPolicy(), settings, [...edited], [...stamps]
  ]))
  let bytes = 0
  for (const path of files) {
    if (!isPathInside(path, root)) return
    const file = lstatSync(path)
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || (bytes += file.size) > 4 * 1024 * 1024) return
    const real = realpathSync.native(path)
    if (relative(realRoot, real) !== relative(root, path)) return
    hash.update(JSON.stringify([real, file.size, file.mtimeMs]))
    hash.update(readFileSync(real))
  }
  const goal: RestoredGoal = {
    remaining, accountId: profile.id, editedFiles: [...edited], startedAt: lastUser.createdAt,
    protectedEdits: [...stamps]
  }
  return { goal, digest: hash.digest('hex') }
}

export function armGoalRestart(store: SqliteStore, messageId: string, remaining: number): boolean {
  if (remaining < 1) return false
  try {
    const issued = Date.now()
    const proof = evidence(store, messageId, issued, remaining)
    if (!proof) return false
    const ticket: Ticket = { version: 1, issued, remaining, digest: proof.digest }
    store.setGoalRestartTicket(messageId, JSON.stringify(ticket))
    return true
  } catch {
    // Missing files, concurrent edits and unsupported file systems disable auto restart only.
    return false
  }
}

export function restoreGoal(store: SqliteStore, messageId: string, raw: string): RestoredGoal | undefined {
  try {
    const ticket: Ticket = JSON.parse(raw)
    if (ticket.version !== 1 || !Number.isSafeInteger(ticket.issued) || ticket.issued > Date.now() ||
        Date.now() - ticket.issued > MAX_AGE_MS || !Number.isSafeInteger(ticket.remaining) || ticket.remaining < 1) return
    const proof = evidence(store, messageId, ticket.issued, ticket.remaining)
    if (proof && proof.digest === ticket.digest) return proof.goal
  } catch {
    // An unreadable or stale ticket is an ordinary manual checkpoint.
  }
  return undefined
}
