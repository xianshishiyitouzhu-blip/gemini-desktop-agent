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
const GOAL_SETUP =
  '[Goal Setup] The directory listing and setup succeeded. Use these results; do not repeat setup or the plan. ' +
  'For a new program in an empty directory, reply with one short write_file request: only the first useful ' +
  'section (about 20 lines, under 1000 characters), not the full file or other work. Otherwise do one small ' +
  'unfinished step. Reply as plain ATCP text for the desktop client, then stop until the result arrives.'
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
export const GOAL_START_NOTE =
  '[Goal Startup] The service asked to try again. No operations were run. Use the assignment already in this ' +
  'conversation only if it is available, clear and permitted. Start with one small local step. Do not invent ' +
  'missing details or repeat a completed action. If context is missing or you cannot proceed, stop and report why.'
export const GOAL_RECOVERY_NOTE =
  '[Goal Recovery] The last reply did not finish. No tools from that reply ran. Prior successful local edits are on disk. ' +
  'Inspect the current files first. Continue ONLY unfinished work in this goal, in small steps. ' +
  'Do not repeat completed actions or denied calls. If the state or goal is unclear, stop and report it.'

/** Only the exact launcher query in the workspace root. No shell, option, path,
 * script or output inference: the caller must attest the completed sandbox task. */
export function nodeVersionReading(command: string, output: string): string | undefined {
  if (command !== 'node -v' && command !== 'node --version') return
  const version = output.trim()
  return /^v\d+\.\d+\.\d+$/.test(version) ? version : undefined
}

export type GoalToolProof = 'test' | 'node-version' | 'local-page' | 'capture' | 'dropped-edit'

export class GoalContinuity {
  private versionSeen = false
  private previewOnly = false
  private pendingEdit?: string
  private fileTurns = 0
  private editTurns = 0
  private planned = false
  private listed = false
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

  constructor(private active: boolean, restored: EditStamp[] = [], tested = false, prepared = false) {
    this.protectedEdits = new Set(restored)
    // The validated ticket proves the prior writes and plan, not a fresh
    // inspection. Require the read on restart before allowing another edit.
    this.planned = prepared
    this.editTurns = restored.length ? 1 : 0
    this.tested = tested
    this.checkProtected = tested
  }

  remember(root: string, calls: ParsedToolInvocation[], results: { callId: string; ok: boolean }[]): void {
    if (!this.active && !this.protectedEdits.size) return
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

  /** Hints do not count a directory listing as a file read or grant a restart. */
  nextStepHint(results: readonly { name: string }[]): string | undefined {
    if (!this.eligible || !this.planned) return
    if ((this.read || this.editTurns > 0) && results.some(r => r.name === 'read_file' || GOAL_EDITS.has(r.name))) {
      return GOAL_SLICE
    }
    if (!this.read && !this.editTurns && results.some(r => r.name === 'list_dir')) return GOAL_SETUP
  }

  get starting(): boolean {
    // With an empty workspace a plan and successful listing are all there
    // is. Permit one in-chat nudge, not a cross-process ticket (hasFiles).
    return this.eligible && this.planned && (this.read || this.listed) && this.editTurns === 0
  }

  get stalled(): boolean {
    return !!this.lastRecovery && this.fileTurns === this.lastRecovery.files
  }

  get tracking(): boolean { return this.active || this.previewOnly }

  // Repair can make a later turn eligible again, but a malformed write itself
  // never permits an extra retry, an auth probe or a restart.
  get eligible(): boolean { return this.active && !this.pendingEdit }

  // A completed browser action cannot be replayed, even locally. It can,
  // however, precede a negative receipt for a *different*, text-only turn.
  get canCheckLogin(): boolean {
    return this.eligible || this.previewOnly
  }

  observe(input: {
    results: readonly { callId: string; name: string; ok: boolean }[]
    userMessages: readonly string[]
    attachments: readonly unknown[]
  }, unfinished: number, verified: ReadonlyMap<string, GoalToolProof>): void {
    if (!this.tracking) return
    const disable = (): void => { this.active = false; this.previewOnly = false }
    if (input.userMessages.length) return disable()
    const only = input.results.length === 1 ? input.results[0] : undefined
    if (this.active && only && !only.ok && !input.attachments.length &&
        GOAL_EDITS.has(only.name) && verified.get(only.callId) === 'dropped-edit') {
      if (this.pendingEdit && this.pendingEdit !== only.name) return disable()
      this.pendingEdit = only.name
      return
    }
    if (this.pendingEdit) {
      if (!input.results.some(r => r.ok && r.name === this.pendingEdit)) return disable()
      this.pendingEdit = undefined
    }
    let captures = 0
    let started = this.editTurns > 0 || this.protectedEdits.size > 0 || this.tested
    for (const r of input.results) {
      if (!r.ok) return disable()
      const kind = verified.get(r.callId)
      if (kind === 'local-page' && r.name.startsWith('browser_')) {
        this.previewOnly = true
        this.active = false
        continue
      }
      if (kind === 'capture' && this.previewOnly && r.name === 'browser_screenshot') {
        captures++
        continue
      }
      if (GOAL_LOCAL_TOOLS.has(r.name)) {
        if (GOAL_EDITS.has(r.name)) started = true
        continue
      }
      if (r.name !== 'run_command') return disable()
      if (kind === 'test') started = true
      else if (kind === 'node-version' && !started && !this.versionSeen && !this.previewOnly) this.versionSeen = true
      else return disable()
    }
    // Only a known, already executed capture may precede a later preflight.
    // An outbound turn carrying attachments is never retried by this path.
    if (input.attachments.length !== captures) return disable()
    if (!this.eligible) return
    if (unfinished >= 2 && input.results.some(r => r.name === 'update_steps')) this.planned = true
    if (input.results.some(r => r.name === 'list_dir')) this.listed = true
    if (input.results.some(r => r.name === 'read_file')) this.read = true
    if (input.results.some(r => FILE_TOOLS.has(r.name))) this.fileTurns++
    if (input.results.some(r => GOAL_EDITS.has(r.name))) this.editTurns++
    for (const r of input.results) {
      if (GOAL_EDITS.has(r.name)) this.tested = false
      if (r.name === 'run_command' && verified.get(r.callId) === 'test') this.tested = true
    }
  }

  /** Extra preflight checks across a whole goal, in addition to the ordinary one-shot retry. */
  takePreflight(pendingLogin = false): boolean {
    if (!(pendingLogin ? this.canCheckLogin : this.eligible) || this.preflights >= 4) return false
    this.preflights++
    return true
  }

  /** Only for the first bound turn, with an explicit service retry receipt.
   * Charge it against the existing recovery pool. Further recovery requires
   * new file work under the usual rules; this creates no restart evidence. */
  takeStartupRecovery(): boolean {
    if (!this.eligible || this.recoveries || this.fileTurns || this.editTurns || this.tested || this.planned) return false
    this.lastRecovery = { files: 0, edits: 0 }
    this.recoveries++
    return true
  }

  /** Repeated blanks, repeated errors or just one more call never replenish the budget. */
  takeRecovery(): boolean {
    if (!this.eligible || this.recoveries >= 2 || (!this.editTurns && this.fileTurns < 2 && !this.starting)) return false
    if (this.lastRecovery && (this.fileTurns - this.lastRecovery.files < 2 ||
        this.editTurns <= this.lastRecovery.edits)) return false
    this.lastRecovery = { files: this.fileTurns, edits: this.editTurns }
    this.protect()
    this.recoveries++
    return true
  }
}
