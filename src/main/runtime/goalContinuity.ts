import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ParsedToolInvocation } from '@shared/index'
import { isDirectCheck } from '@shared/contracts/reports'

/** Content-addressed receipt, not a stored copy of the edit or its arguments. */
export type EditStamp = string

/** Operation ids are only unique inside one reply. Match the actual edit, not the
 * id. An Append of a section already committed just before a disconnect is still
 * a duplicate even with a different id, absolute path, or Windows line endings. */
export function editStamp(root: string, name: string, args: Record<string, unknown>): EditStamp | undefined {
  if (typeof args.Path !== 'string' || !args.Path.trim()) return
  const file = resolve(root, args.Path.trim())
  const path = process.platform === 'win32' ? file.toLowerCase() : file
  const norm = (s: unknown) => typeof s === 'string' ? s.replace(/\r\n/g, '\n') : null
  let changes: unknown
  if (name === 'write_file' && typeof args.Content === 'string') {
    changes = norm(args.Content)
  } else if (name === 'edit_file') {
    const list = Array.isArray(args.Edits) ? args.Edits : [args]
    changes = list.map(pair => [norm(pair?.Target), norm(pair?.Replacement)])
  } else return
  return createHash('sha256').update(JSON.stringify([path, name, changes])).digest('hex')
}

export const GOAL_EDITS = new Set(['write_file', 'edit_file'])
const FILE_TOOLS = new Set([...GOAL_EDITS, 'read_file', 'grep_search', 'find_by_name'])
export const GOAL_LOCAL_TOOLS = new Set([...FILE_TOOLS, 'list_dir', 'update_steps', 'update_focus'])
// Large multi-file goals can consume a whole web reply in planning. Keep the
// transaction small BEFORE this happens, not just after a transport timeout.
export const GOAL_SLICE =
  '[Goal Slice] Take one concrete step per reply. Avoid planning the whole project again. ' +
  'When implementing, save one short file or one coherent section now (roughly 2500 characters of code). ' +
  'For a long new file, write its first section, wait for success, then add ONLY new sections with write_file Append=true. ' +
  'Never append twice. Use the visible ATCP batch, close it and wait. Keep going through verification.'
export const FIRST_STEP_NOTE =
  'No edit from this run has been confirmed yet. Use the plan and inputs already read. ' +
  'Do ONLY one small action for the first unfinished step. For a requested implementation, save a small first part now, ' +
  'not the whole program (at most 1000 characters of content). Return one complete visible ATCP call in its batch. ' +
  'Do not repeat the plan, initial reads or completed actions. Report a blocker if you cannot proceed.'
export const GOAL_RECOVERY_NOTE =
  '[Goal Recovery] The last reply did not finish. No tools from that reply ran. Prior successful local edits are on disk. ' +
  'Inspect the current files first. Continue ONLY unfinished work in this goal, in small steps. ' +
  'Do not repeat completed actions or denied calls. If the state or goal is unclear, stop and report it.'

export class GoalContinuity {
  private fileTurns = 0
  private editTurns = 0
  private planned = false
  private read = false
  private lastRecovery?: { files: number; edits: number }
  private recoveries = 0
  private preflights = 0
  private tested = false
  private checkProtected = false

  // One file can have multiple already-committed sections. Index the full normalized
  // edit, not only the last section for that path. Never store the actual content.
  private readonly recent = new Set<EditStamp>()
  private readonly protectedEdits: Set<EditStamp>

  constructor(public eligible: boolean, restored: EditStamp[] = [], tested = false) {
    this.protectedEdits = new Set(restored)
    this.tested = tested
    this.checkProtected = tested
  }

  remember(root: string, calls: ParsedToolInvocation[], results: { callId: string; ok: boolean }[]): void {
    if (!this.eligible && !this.protectedEdits.size) return
    const success = new Set(results.filter(r => r.ok).map(r => r.callId))
    for (const call of calls) {
      if (!GOAL_EDITS.has(call.name) || !success.has(call.callId)) continue
      const stamp = editStamp(root, call.name, call.arguments)
      if (!stamp) continue
      this.checkProtected = false
      this.recent.add(stamp)
    }
  }

  protect(): void {
    this.checkProtected = this.tested
    for (const stamp of this.recent) this.protectedEdits.add(stamp)
  }

  repeatsCheck(calls: ParsedToolInvocation[]): boolean {
    return this.checkProtected && calls.some(c => c.name === 'run_command' &&
      typeof c.arguments.CommandLine === 'string' && isDirectCheck(c.arguments.CommandLine))
  }

  repeatsEdit(root: string, calls: ParsedToolInvocation[]): boolean {
    if (!this.protectedEdits.size) return false
    return calls.some(c => {
      const edit = editStamp(root, c.name, c.arguments)
      return edit && this.protectedEdits.has(edit)
    })
  }

  clearProtection(): void {
    this.protectedEdits.clear()
    this.checkProtected = false
    this.recent.clear()
  }

  get hasFiles(): boolean {
    return this.recent.size > 0 || this.prepared
  }

  get prepared(): boolean {
    return this.eligible && this.planned && this.read
  }

  get starting(): boolean {
    return this.prepared && this.editTurns === 0
  }

  get stalled(): boolean {
    return !!this.lastRecovery && this.fileTurns === this.lastRecovery.files
  }

  observe(input: {
    results: readonly { callId: string; name: string; ok: boolean }[]
    userMessages: readonly string[]
    attachments: readonly unknown[]
  }, unfinished: number, verified: ReadonlySet<string>): void {
    if (!this.eligible) return
    // The sole command exception is a finished, sandboxed local test attested by
    // the task manager. Never rely on printed success or the model's own statement.
    if (input.userMessages.length || input.attachments.length ||
        input.results.some(r => !r.ok || !(GOAL_LOCAL_TOOLS.has(r.name) ||
          (r.name === 'run_command' && verified.has(r.callId))))) {
      this.eligible = false
      return
    }
    if (unfinished >= 2 && input.results.some(r => r.name === 'update_steps')) this.planned = true
    if (input.results.some(r => r.name === 'read_file')) this.read = true
    if (input.results.some(r => FILE_TOOLS.has(r.name))) this.fileTurns++
    if (input.results.some(r => GOAL_EDITS.has(r.name))) this.editTurns++
    for (const r of input.results) {
      if (GOAL_EDITS.has(r.name)) this.tested = false
      if (r.name === 'run_command') this.tested = true
    }
  }

  /** Extra preflight checks across a whole goal, in addition to the ordinary one-shot retry. */
  takePreflight(): boolean {
    if (!this.eligible || this.preflights >= 4) return false
    this.preflights++
    return true
  }

  /** Repeated blanks, repeated errors or just one more call never replenish the budget. */
  takeRecovery(): boolean {
    if (!this.eligible || this.recoveries >= 2 || (!this.editTurns && this.fileTurns < 2 && !this.prepared)) return false
    if (this.lastRecovery && (this.fileTurns - this.lastRecovery.files < 2 ||
        this.editTurns <= this.lastRecovery.edits)) return false
    this.lastRecovery = { files: this.fileTurns, edits: this.editTurns }
    this.protect()
    this.recoveries++
    return true
  }
}
