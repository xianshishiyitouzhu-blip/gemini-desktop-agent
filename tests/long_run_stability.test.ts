import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MID_RUN_USER_MESSAGE_HEADER,
  StreamingToolGateFSM,
  formatToolResultsEnvelope,
  formatTurnContinuation,
  type AgentStreamEvent,
  type AttachmentPayload,
  type RawStreamChunk,
  type ToolGateDiagnostic
} from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { GEMINI_PAGE_ERROR } from '@shared/composerGuard'
import { LOGIN_NEEDED, LOGIN_UNCONFIRMED } from '@shared/webAccount'
import { DesktopAgentRuntime } from '@main/runtime'
import { taskRequirements } from '@main/runtime/completion'

/** Near-zero pacing so multi-turn runs stay fast (the default policy waits ~1-2s per turn) */
const FAST_POLICY = {
  minInterTurnDelayMs: 1,
  maxInterTurnDelayMs: 2,
  maxConcurrentPerAccount: 4,
  autoPauseOnCaptcha: false,
  sanitizeUserAgent: true
}

function nonceOf(text: string): string {
  const m = /\[ATCP:([a-z0-9]{4,12})/.exec(text) ?? /Session Nonce:\s*([a-z0-9]{4,12})/.exec(text)
  if (!m?.[1]) throw new Error(`No ATCP nonce in prompt: ${text.slice(0, 200)}`)
  return m[1]
}

function toolCall(nonce: string, id: string, name: string, argsJson: string): string {
  return `<ag:call:${nonce} id="${id}" name="${name}"><ag:args:${nonce}>${argsJson}</ag:args:${nonce}></ag:call:${nonce}>`
}

function batch(nonce: string, ...calls: string[]): string {
  return `<ag:batch:${nonce}>\n${calls.join('\n')}\n</ag:batch:${nonce}>`
}

function reply(text: string): RawStreamChunk[] {
  return [
    { type: 'text_delta', delta: text },
    { type: 'turn_complete', finishReason: 'stop' }
  ]
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const finishedRuns = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running).length

// These tests must run entirely inside the sandbox. A pending prompt cannot be
// answered by the fixture: report the blocker instead of silently timing out.
async function waitForSandboxRun(events: AgentStreamEvent[], count: number, label: string, timeoutMs: number) {
  await waitFor(() => {
    const pending = events.find(e => e.type === 'approval:requested')
    if (pending?.type === 'approval:requested') {
      throw new Error(`${label}: unexpected ${pending.request.kind} approval: ${pending.request.reason}`)
    }
    return finishedRuns(events) >= count
  }, label, timeoutMs)
}

const subagentUpdates = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'subagent:updated').length

const countOf = (texts: string[], needle: string): number =>
  texts.reduce((sum, t) => sum + t.split(needle).length - 1, 0)

describe('Long-run stability — protocol repair, transport recovery, queued input, slot leases, subagents', () => {
  const tempDirs: string[] = []
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn().catch(() => {})
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore transient Windows locks
      }
    }
  })

  function setup(
    responder: MockTurnResponder,
    runtimeOpts: Pick<ConstructorParameters<typeof DesktopAgentRuntime>[0],
      'maxReactIterationsPerRun' | 'transportRetryDelayMs' | 'accountPoolAdapter'> = {},
    existingRoot?: string
  ) {
    const root = existingRoot ?? mkdtempSync(join(tmpdir(), 'gda-longrun-'))
    if (!existingRoot) tempDirs.push(root)
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const bridge = createGeminiBridgeSuite({
      mockMode: true,
      persistence: { loadPolicy: () => FAST_POLICY }
    })
    bridge.transport.setMockTurnResponder(responder)
    const runtime = new DesktopAgentRuntime({
      dataDir: join(root, 'data'),
      defaultWorkspacePath: ws,
      transport: bridge.transport,
      browserController: bridge.browserController,
      // Keep the user's real ~/.gemini rules/skills out of the prompts
      customHomeDir: root,
      transportRetryDelayMs: 5,
      ...runtimeOpts
    })
    const events: AgentStreamEvent[] = []
    runtime.subscribeStreamEvents((e) => events.push(e))
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      await runtime.shutdown()
      bridge.dispose()
    }
    cleanups.push(close)
    return { runtime, bridge, ws, root, events, close }
  }

  it.each([
    'resume', 'resume-twice', 'inspection', 'stall', 'edited', 'changed-during-auth', 'stopped',
    'off', 'signed-out', 'other-chat', 'deadline', 'expired', 'tampered', 'owner-alive',
    'clean-exit', 'partial-tool', 'split-tool', 'before-receipt', 'no-write', 'manual', 'old-schema',
    'after-plan', 'duplicate-edit', 'first-section', 'restart-budget', 'empty-budget', 'tampered-budget', 'late-auth', 'late-stop', 'late-change', 'late-event',
    'passed-test', 'duplicate-test', 'replaced-test', 'tampered-test', 'not-test',
    'start-version', 'start-long-version', 'tampered-version', 'fake-version', 'start-script', 'restored-slice', 'restored-idle',
    'slot-repaired', 'slot-double', 'slot-changed', 'slot-removed', 'slot-mixed', 'slot-non-edit',
    'slot-not-fixed', 'slot-pending', 'slot-executed-error', 'slot-args-error'
  ] as const)('goal restart: %s', async scenario => {
    // Save an independent SQLite image between two real stream chunks. No app files or
    // sessions are shared with the test. Exercise production schema, PID and auth checks.
    let count = 0
    const testScenario = ['passed-test', 'duplicate-test', 'replaced-test', 'tampered-test', 'not-test'].includes(scenario)
    const preflight = ['start-version', 'start-long-version', 'tampered-version', 'fake-version', 'start-script'].includes(scenario)
    const slotCase = scenario.startsWith('slot-')
    const commitTurn = preflight ? 2 : slotCase ? (scenario === 'slot-double' ? 3 : 2) : 1
    if ((preflight || testScenario) && process.platform !== 'win32') return
    let saved = false
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const first = setup(({ text }) => {
      const nonce = nonceOf(text)
      count++
      if (preflight && count === 1) return reply(batch(nonce,
        toolCall(nonce, 'ls', 'list_dir', '{"Directory":"."}'),
        toolCall(nonce, 'version', 'run_command', JSON.stringify({
          CommandLine: scenario === 'start-long-version' ? 'node --version' :
            scenario === 'start-script' ? 'node describe.cjs' : 'node -v',
          WaitMsBeforeAsync: 30000, toolSummary: 'Inspect runtime'
        }))))
      if (slotCase && count < commitTurn) {
        // A real dropped write created a persistent error card. It must not count
        // as dispatched, a file edit, a successful check or progress of any kind.
        const name = scenario === 'slot-non-edit' ? 'run_command' : scenario === 'slot-not-fixed' ? 'edit_file' : 'write_file'
        const args = scenario === 'slot-args-error' ? '{broken' : scenario === 'slot-executed-error'
          ? '{"Path":"","Content":"NOT EXECUTED"}' : '{"Path":"one.js","Content":"$slot:s0"}'
        return reply(batch(nonce, toolCall(nonce, 'retry', name, args), ...(scenario === 'slot-mixed'
          ? [toolCall(nonce, 'other', 'list_dir', '{"Directory":"."}')] : [])))
      }
      if (count === commitTurn) {
        if (scenario === 'after-plan') return reply(batch(nonce,
          toolCall(nonce, 'plan', 'update_steps',
            '{"steps":[{"title":"Begin","status":"in_progress"},{"title":"Build","status":"pending"}]}'),
          toolCall(nonce, 'read', 'read_file', '{"Path":"one.js"}')))
        const op = scenario === 'no-write'
          ? toolCall(nonce, 'look', 'list_dir', '{"Directory":"."}')
          : toolCall(nonce, 'save', 'write_file', '{"Path":"one.js","Content":"// committed once"}')
        if (scenario.startsWith('restored-')) return reply(batch(nonce, toolCall(nonce, 'plan', 'update_steps',
          '{"steps":[{"title":"Begin","status":"in_progress"},{"title":"Finish","status":"pending"}]}'), op))
        if (scenario === 'first-section') return reply(batch(nonce, op,
          toolCall(nonce, 'append', 'write_file', '{"Path":"one.js","Content":" + second","Append":true}')))
        return reply(batch(nonce, op))
      }
      if (scenario === 'slot-pending' && count === 3) return reply(batch(nonce,
        toolCall(nonce, 'later', 'write_file', '{"Path":"more.js","Content":"$slot:bad"}')))
      if (scenario === 'slot-pending' && count === 4) return reply(batch(nonce,
        toolCall(nonce, 'inspect', 'read_file', '{"Path":"one.js"}')))
      if (testScenario && count === 2) {
        return reply(batch(nonce, toolCall(nonce, 'sandbox', 'run_command', JSON.stringify({
          Cwd: '.', CommandLine: scenario === 'not-test' ? 'node -v' : 'node --test proof.test.cjs',
          WaitMsBeforeAsync: 30000, toolSummary: 'Check locally'
        }))))
      }
      async function* pause(): AsyncIterable<RawStreamChunk> {
        if (scenario !== 'before-receipt') yield { type: 'thinking_delta', delta: 'received' }
        if (scenario === 'split-tool') {
          yield { type: 'text_delta', delta: 'checking <a' }
          yield { type: 'text_delta', delta: 'g:batch:' }
        }
        if (scenario === 'partial-tool') yield { type: 'text_delta', delta: '<ag:batch:' + nonce + '>' }
        const db = first.runtime.store.db
        db.prepare('VACUUM INTO ?').run(copy)
        saved = true
        await held
        yield { type: 'turn_complete', finishReason: 'interrupted' }
      }
      return pause()
    }, { maxReactIterationsPerRun: scenario === 'deadline' ? 3 : 12 })
    if (scenario.includes('-budget')) await first.runtime.updateAutoCheckSettings({ maxWebSends: scenario === 'empty-budget' ? 2 : 3 })
    const copy = join(first.root, 'recovered.sqlite')
    const dbPath = first.runtime.store.dbPath
    if (scenario === 'start-script') writeFileSync(join(first.ws, 'describe.cjs'), 'console.log(process.version)')
    if (scenario === 'fake-version') first.runtime.toolRegistry.registerBuiltin({
      ...first.runtime.toolRegistry.resolveTool('run_command')!,
      execute: async () => ({ ok: true, outputText: 'Command exited with code 0. Command output: v24.19.0' })
    })
    if (testScenario) writeFileSync(join(first.ws, 'proof.test.cjs'), "require('node:test')('proof',()=>require('node:assert').ok(true))")
    if (scenario === 'after-plan') writeFileSync(join(first.ws, 'one.js'), '// committed once')
    const conv = await first.runtime.createConversation({ workspacePath: first.ws, mode: 'goal' })
    const id = conv.id
    try {
      await first.runtime.sendUserMessage({ conversationId: id,
        text: 'Create two files. synthetic-only-goal' + (testScenario ? ' Run node --test proof.test.cjs.' : '') + (scenario === 'manual' ? ' 不要自动续做。' : '') })
      await waitFor(() => saved, 'checkpoint snapshot', testScenario || preflight ? 55_000 : 10_000)
    } finally {
      release()
      await first.runtime.abortConversation(id)
      await first.close()
    }
    const image = new DatabaseSync(copy)
    const row = image.prepare('SELECT * FROM lead_checkpoints').get()!
    const unarmed = ['partial-tool', 'split-tool', 'no-write', 'manual', 'before-receipt', 'not-test', 'empty-budget',
      'fake-version', 'start-script', 'slot-mixed', 'slot-non-edit', 'slot-not-fixed', 'slot-pending',
      'slot-executed-error', 'slot-args-error'].includes(scenario)
    try {
      if (unarmed) expect(row.goal_resume).toBeNull()
      else {
        expect(row.goal_resume).toBeTypeOf('string')
        expect(String(row.goal_resume)).not.toMatch(/committed|one\.js|synthetic-only-goal/)
      }
      if (scenario !== 'owner-alive') {
        const pid = scenario === 'clean-exit' ? 0 : spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid
        image.prepare('UPDATE lead_checkpoints SET owner_pid = ?').run(pid)
      }
      if (scenario === 'slot-changed' || scenario === 'slot-removed') {
        const bad = image.prepare("SELECT id,tool_calls_json FROM messages WHERE tool_calls_json LIKE '%unresolved_slot%'").get()!
        const calls = JSON.parse(String(bad.tool_calls_json))
        expect(calls).toHaveLength(1)
        expect(calls[0]).toMatchObject({ name: 'write_file', status: 'error', argsJson: '{}' })
        if (scenario === 'slot-changed') calls[0].callId = 'different'
        else calls.length = 0
        image.prepare('UPDATE messages SET tool_calls_json = ? WHERE id = ?').run(JSON.stringify(calls), String(bad.id))
      }
      if (scenario === 'tampered-version') {
        // Both spellings are allowed independently. Changing one in the ledger still voids the proof.
        const ret = image.prepare("UPDATE messages SET tool_calls_json = replace(tool_calls_json, 'node -v', 'node --version') WHERE tool_calls_json LIKE '%node -v%'").run()
        expect(ret.changes).toBeGreaterThan(0)
      }
      if (scenario === 'tampered-test') {
        const stmt = image.prepare("UPDATE messages SET tool_calls_json = replace(tool_calls_json, 'proof.test.cjs', 'other.test.cjs') WHERE tool_calls_json LIKE '%proof.test.cjs%'")
        expect(stmt.run().changes).toBeGreaterThan(0)
      }
      if (scenario === 'old-schema') image.exec('ALTER TABLE lead_checkpoints DROP COLUMN goal_resume')
      if (scenario === 'tampered' || scenario === 'expired' || scenario === 'tampered-budget') {
        const ticket = JSON.parse(String(row.goal_resume))
        if (scenario === 'expired') ticket.issued -= 4_000_000
        else if (scenario === 'tampered-budget') ticket.budget.webSends--
        else ticket.remaining++
        image.prepare('UPDATE lead_checkpoints SET goal_resume = ?').run(JSON.stringify(ticket))
      }
    } finally { image.close() }
    copyFileSync(copy, dbPath)
    const prompts: string[] = []
    const next = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (scenario === 'stall' || (scenario === 'inspection' && prompts.length === 1)) {
        return reply(batch(n, toolCall(n, 'old', 'write_file', '{"Path":"unsafe.txt","Content":"not allowed"}')))
      }
      if (scenario === 'restored-idle' && prompts.length === 2) return [
        { type: 'error', code: 'NETWORK_ERROR', message: 'silent', delivered: true, recoverable: true, confirmedStall: true }]
      if (text.includes('[Restart checkpoint]') || text.includes('[Goal Recovery]')) return reply(batch(n,
        toolCall(n, 'verify', 'read_file', '{"Path":"one.js"}')))
      if ((scenario === 'duplicate-edit' || scenario === 'first-section') && prompts.length === 2) return reply(batch(n,
        toolCall(n, 'new-id', 'write_file', '{"Path":"./one.js","Content":"// committed once","Append":true}')))
      if (scenario === 'duplicate-test' && prompts.length === 2) return reply(batch(n, toolCall(n, 'retry', 'run_command',
        '{"Cwd":".","CommandLine":"node --test proof.test.cjs","WaitMsBeforeAsync":30000}')))
      if (text.includes('id="verify"') || text.includes('[Committed Edit]') || text.includes('[Committed Check]')) return reply(batch(n,
        toolCall(n, 'finish', 'write_file', '{"Path":"two.txt","Content":"complete"}'),
        ...(scenario === 'after-plan' || scenario.startsWith('restored-') ? [toolCall(n, 'done', 'update_steps',
          '{"steps":[{"title":"Begin","status":"done"},{"title":"Build","status":"done"}]}')] : [])))
      return reply('Files verified.')
    }, {}, first.root)
    if (scenario === 'other-chat') next.runtime.store.updateConversation(id, { geminiChatId: 'other' })
    if (scenario === 'off') await next.runtime.updateAutoCheckSettings({ autoResumeGoals: false })
    const path = join(first.ws, 'one.js')
    if (scenario === 'edited') writeFileSync(path, '// changed')
    if (scenario === 'replaced-test') writeFileSync(join(first.ws, 'proof.test.cjs'), '// different')
    let authCount = 0
    next.bridge.transport.checkAccountAuth = async () => {
      authCount++
      if (scenario === 'changed-during-auth') writeFileSync(path, '// changed')
      if (scenario === 'stopped') await next.runtime.abortConversation(id)
      return { authenticated: scenario !== 'signed-out' && (!scenario.startsWith('late-') || authCount > 1) }
    }
    const restart = () => next.runtime.orchestrator.resumeInterruptedGoals()
    await Promise.all([restart(), restart()])
    if (scenario.startsWith('late-')) {
      expect(prompts).toEqual([])
      expect(authCount).toBe(1)
      if (scenario === 'late-stop') await next.runtime.abortConversation(id)
      if (scenario === 'late-change') writeFileSync(path, '// outside edit')
      if (scenario === 'late-event') {
        const account = next.runtime.store.getAccount(next.runtime.store.getConversation(id)!.activeAccountId!)!
        next.runtime.emitStreamEvent({ type: 'accounts:updated', accounts: [{ ...account, status: 'ready' }], slots: [] })
      } else await Promise.all([restart(), restart()])
    }
    if (['resume', 'resume-twice', 'inspection', 'stall', 'deadline', 'after-plan', 'duplicate-edit', 'first-section',
      'late-auth', 'late-event', 'passed-test', 'duplicate-test', 'restart-budget', 'start-version', 'start-long-version',
      'restored-slice', 'restored-idle', 'slot-repaired', 'slot-double'].includes(scenario)) {
      await waitFor(() => finishedRuns(next.events) >= 1, 'restart end')
      await restart()
      expect(authCount).toBe(scenario.startsWith('late-') ? 2 : 1)
      expect(prompts.filter(t => t.includes('[Goal Recovery]'))).toHaveLength(scenario === 'restored-idle' ? 2 : 1)
      if (scenario.startsWith('restored-')) expect(prompts[1]).toContain('[Goal Slice]')
      if (scenario === 'restored-idle') expect(prompts[2]).not.toMatch(/No edit from this run|<ag:results:|synthetic-only-goal/)
      expect(prompts[0]).not.toMatch(/synthetic-only-goal|committed once|id="save"|<ag:results:/)
      expect(next.runtime.store.listMessages(id).filter(m => m.role === 'user')).toHaveLength(1)
      expect(existsSync(join(first.ws, 'unsafe.txt'))).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe(scenario === 'first-section' ? '// committed once + second' : '// committed once')
      if (scenario === 'stall' || scenario === 'deadline' || scenario === 'restart-budget') {
        if (scenario === 'restart-budget') {
          expect(next.runtime.orchestrator.getTaskBudget(id)).toMatchObject({ webSends: 3, maxWebSends: 3 })
          expect(prompts[0]).toContain('[Desktop budget] 2/3 web sends used before this request.')
        }
        expect(prompts).toHaveLength(scenario === 'stall' ? 2 : 1)
        expect(next.events.some(e => e.type === 'run:status' && e.outcome === 'paused')).toBe(true)
        expect(existsSync(join(first.ws, 'two.txt'))).toBe(false)
      } else {
        expect(prompts).toHaveLength(scenario === 'restored-idle' ? 5 :
          ['inspection', 'duplicate-edit', 'first-section', 'duplicate-test'].includes(scenario) ? 4 : 3)
        expect(readFileSync(join(first.ws, 'two.txt'), 'utf8')).toBe('complete')
        expect(next.events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(true)
        const report = next.runtime.store.listMessages(id).flatMap(m => m.toolCalls ?? []).find(c => c.runReport)
        if (slotCase) {
          const cards = next.runtime.store.listMessages(id).flatMap(m => m.toolCalls ?? []).filter(c => c.name === 'write_file')
          expect(cards.filter(c => c.status === 'error')).toHaveLength(commitTurn - 1)
          expect(cards.filter(c => c.status === 'done')).toHaveLength(2)
          expect(prompts[0]).not.toMatch(/\$slot:s0|NOT EXECUTED|ATCP Protocol Error/)
          expect(report?.runReport?.verification).not.toBe('verified')
          expect(report?.runReport?.commands).toEqual([])
        }
        if (preflight) {
          expect(next.runtime.taskManager.listTasks(id)).toHaveLength(0)
          expect(report?.runReport?.verification).not.toBe('verified')
          expect(report?.runReport?.commands).toEqual([])
          const probes = next.runtime.store.listMessages(id).flatMap(m => m.toolCalls ?? []).filter(c => c.name === 'run_command')
          expect(probes).toHaveLength(1)
          expect(probes[0]?.goalTest).toBeUndefined()
        }
        if (testScenario) {
          expect(next.runtime.taskManager.listTasks(id)).toHaveLength(0)
          expect(report?.runReport).toMatchObject({ verification: 'verified', commands: [
            { command: 'node --test proof.test.cjs', exitCode: 0, status: 'passed' }
          ] })
        }
        expect(report?.runReport?.files.some(f => f.displayPath === 'one.js')).toBe(scenario !== 'after-plan')
      }
    } else {
      expect(prompts).toEqual([])
      expect(authCount).toBe(['stopped', 'signed-out', 'changed-during-auth', 'late-stop', 'late-change'].includes(scenario) ? 1 : 0)
    }
    if (scenario === 'resume-twice' || scenario === 'signed-out') {
      await next.close()
      const third = setup(() => { prompts.push('unexpected'); return reply('stop') }, {}, first.root)
      await third.runtime.orchestrator.resumeInterruptedGoals()
      expect(prompts).not.toContain('unexpected')
      expect(third.events.some(e => e.type === 'run:status' && e.running)).toBe(false)
    }
  }, 75_000)

  it.each(['advance', 'no-progress', 'stalled-again', 'no-plan', 'off', 'opt-out', 'page-card'] as const)(
    'goal startup: handles silent responses after planning and one real read (%s)', async scenario => {
      const prompts: string[] = []
      const { runtime, ws, events } = setup(({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        const first = prompts.length === 1
        const silent: RawStreamChunk[] = [{ type: 'thinking_delta', delta: 'progress' },
          { type: 'text_delta', delta: '\n' }, { type: 'turn_complete', finishReason: 'stop' }]
        if (first) {
          const calls = [
            toolCall(n, 'dir', 'list_dir', '{"Directory":"."}'),
            toolCall(n, 'read', 'read_file', '{"Path":"ticket.txt"}')
          ]
          if (scenario !== 'no-plan') calls.unshift(toolCall(n, 'plan', 'update_steps',
            '{"steps":[{"title":"Begin","status":"in_progress"},{"title":"Build","status":"pending"}]}'))
          return reply(batch(n, ...calls))
        }
        if (scenario === 'page-card' && prompts.length === 2) return [{
          type: 'error', code: 'NETWORK_ERROR', delivered: true, recoverable: false, retrySuggested: true, message: GEMINI_PAGE_ERROR
        }]
        if (text.includes('[Goal Recovery]') && scenario !== 'no-progress') {
          return reply(batch(n,
            toolCall(n, 'w', 'write_file', '{"Path":"receipt.txt","Content":"written"}'),
            toolCall(n, 'done', 'update_steps', '{"steps":[{"title":"Done","status":"done"}]}')))
        }
        if (text.includes('id="w"') && scenario !== 'stalled-again') return reply('All done.')
        return silent
      })
      writeFileSync(join(ws, 'ticket.txt'), 'read-only marker')
      if (scenario === 'off') await runtime.updateAutoCheckSettings({ autoResumeGoals: false })
      const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal', model: '4-neon@low' })
      await runtime.sendUserMessage({ conversationId: conv.id, text:
        '从零交付离线程序 original-goal' + (scenario === 'opt-out' ? ' 不自动重试，别继续。' : '') })
      await waitFor(() => finishedRuns(events) >= 1, 'early recovery')
      const eligible = !['off', 'opt-out', 'no-plan'].includes(scenario)
      expect(prompts[1].includes('[Goal Slice]')).toBe(eligible)
      expect(prompts[1]).toContain('read-only marker')
      const recoveries = prompts.filter(p => p.includes('[Goal Recovery]'))
      expect(recoveries).toHaveLength(eligible ? 1 : 0)
      expect(prompts.slice(2).join(' ')).not.toMatch(/read-only marker|original-goal|id="read"/)
      expect(prompts.filter(p => p.includes('[Missing Reply]')).length).toBeLessThanOrEqual(1)
      expect(prompts.length).toBeLessThanOrEqual(5)
      expect(runtime.store.listMessages(conv.id).filter(m => m.role === 'user')).toHaveLength(1)
      const ok = scenario === 'advance' || scenario === 'page-card'
      if (ok) expect(readFileSync(join(ws, 'receipt.txt'), 'utf8')).toBe('written')
      expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(ok)
    }
  )

  it.each(['append', 'early-prefix', 'edit', 'repeat', 'later-failure', 'exhausted', 'incomplete-call', 'stopped-in-auth', 'new-chat', 'page-decline'] as const)(
    'goal recovery fence: %s', async scenario => {
      let firstWrite = 0
      let recoveries = 0
      let secondFence = 0
      const input: string[] = []
      const { runtime, ws, bridge, events } = setup(({ text }) => {
        input.push(text)
        const n = nonceOf(text)
        const append = (id:string, path:string, content:string) => toolCall(n, id, 'write_file',
          JSON.stringify({ Path: path, Append: true, Content: content }))
        const edit = (id:string) => toolCall(n, id, 'edit_file',
          JSON.stringify({ Path:'work.txt', Target:'root', Replacement:'root+' }))
        const read = () => reply(batch(n, toolCall(n, 'check', 'read_file', '{"Path":"work.txt"}')))
        const cut:RawStreamChunk[] = [
          { type:'thinking_delta', delta:'progress' },
          { type:'error', code:'NETWORK_ERROR', message:'reset', delivered:true, recoverable:true }
        ]
        if (input.length === 1) return reply(batch(n, scenario === 'edit'
          ? edit('first') : append('first','work.txt','A\n')))
        if (scenario === 'early-prefix' && input.length === 2) return reply(batch(n,
          append('part2', 'work.txt', 'next\n')))
        if (scenario === 'stopped-in-auth' || scenario === 'new-chat') return [
          { type:'error', code:'AUTH_REQUIRED', message:LOGIN_UNCONFIRMED, recoverable:false, delivered:false }]
        if (scenario === 'incomplete-call') return [{ type:'text_delta',delta:batch(n,append('part','work.txt','BAD')) },...cut]
        if (scenario === 'page-decline') return [
          { type:'error', code:'NETWORK_ERROR', message:GEMINI_PAGE_ERROR, delivered:true, recoverable:false }]
        if (text.includes('[Goal Recovery]')) {
          recoveries++
          return read()
        }
        if (text.includes('[Committed Edit]')) {
          secondFence++
          return scenario === 'repeat' ? reply(batch(n, append('repeat','work.txt','A\n'))) : read()
        }
        if (text.includes('id="check"')) {
          firstWrite++
          if (scenario === 'later-failure' || scenario === 'exhausted') {
            return reply(batch(n, append('extra','work.txt',recoveries===1?'B\n':'C\n')))
          }
          return reply(batch(n, scenario === 'edit' && firstWrite===1 ? edit('again')
            : append('again','./work.txt',firstWrite === 1 ? 'A\n' : 'B\n')))
        }
        if (text.includes('id="again"') || (scenario === 'later-failure' && recoveries===2)) return reply('Complete.')
        return cut
      })
      writeFileSync(join(ws,'work.txt'),scenario==='edit'?'root':'')
      const conv = await runtime.createConversation({ workspacePath:ws, mode:'goal' })
      bridge.transport.checkAccountAuth = async () => {
        if (scenario === 'stopped-in-auth') await runtime.abortConversation(conv.id)
        if (scenario === 'new-chat') runtime.store.updateConversation(conv.id,{geminiChatId:'elsewhere'})
        return {authenticated:true}
      }
      await runtime.sendUserMessage({ conversationId:conv.id, text:'实现本地文件，original-request' })
      await waitFor(() => events.some(e=>e.type==='run:status' && !e.running && !!e.outcome), 'bounded fence')
      expect(input.slice(1).every(t=>!t.includes('original-request'))).toBe(true)
      expect(runtime.store.listMessages(conv.id).filter(m=>m.role==='user')).toHaveLength(1)
      const output=readFileSync(join(ws,'work.txt'),'utf8').replace(/\r\n/g,'\n')
      if (['append','early-prefix','edit','repeat'].includes(scenario)) {
        expect(secondFence).toBe(1)
        expect(output).toBe(scenario === 'early-prefix' ? 'A\nnext\nB\n' :
          scenario === 'edit' ? 'root+B\n' : scenario === 'repeat' ? 'A\n' : 'A\nB\n')
        expect(recoveries).toBe(1)
      } else if (scenario==='later-failure' || scenario==='exhausted') {
        expect(recoveries).toBe(2)
        expect(output).toBe('A\nB\nC\n')
      } else {
        expect(input).toHaveLength(2)
        expect(output).toBe('A\n')
      }
      expect(events.some(e=>e.type==='run:status' && e.outcome==='finished')).toBe(
        ['append','early-prefix','edit','later-failure'].includes(scenario))
    }
  )

  it.each(['verified', 'not-check', 'untrusted-result'] as const)(
    'goal verified batch: keeps one sandboxed test result and never reruns it on recovery (%s)', async scenario => {
      const prompts:string[] = []
      const { runtime, ws, events } = setup(({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        const run = () => reply(batch(n, toolCall(n, 'test', 'run_command', JSON.stringify({
          Cwd: '.', WaitMsBeforeAsync: 20000, toolSummary: 'local check',
          CommandLine: scenario === 'not-check' ? 'node -v' : 'node --test proof.test.cjs'
        }))))
        if (prompts.length === 1) return reply(batch(n,
          toolCall(n, 'first', 'write_file', '{"Path":"first.txt","Content":"saved"}')))
        if (prompts.length === 2 || text.includes('[Goal Recovery]')) return run()
        if (text.includes('[Committed Check]')) return reply(batch(n,
          toolCall(n, 'read', 'read_file', '{"Path":"first.txt"}')))
        if (text.includes('id="read"')) return reply('Complete.')
        return [{ type:'thinking_delta', delta:'progress' },
          { type:'error', code:'NETWORK_ERROR', message:'connection dropped', delivered:true, recoverable:true }]
      })
      writeFileSync(join(ws,'proof.test.cjs'), "require('node:test')('proof', () => require('node:assert').ok(true))")
      if (scenario === 'untrusted-result') runtime.toolRegistry.registerBuiltin({
        ...runtime.toolRegistry.resolveTool('run_command')!,
        execute: async () => ({ok:true,outputText:'Command exited with code 0. Tests passed.'})
      })
      const conv=await runtime.createConversation({workspacePath:ws,mode:'goal'})
      await runtime.sendUserMessage({conversationId:conv.id,text:'实现本地文件。'})
      await waitForSandboxRun(events, 1, 'sandboxed verification', 60_000)
      const tasks = runtime.taskManager.listTasks(conv.id).filter(t => t.commandLine.startsWith('node'))
      expect(tasks).toHaveLength(scenario === 'untrusted-result' ? 0 : 1)
      for (const task of tasks) {
        expect(task.exitCode, task.recentOutput.slice(-600)).toBe(0)
        if (runtime.commandSandbox.isActive()) expect(task.sandboxed).toBe(true)
      }
      const shouldFinish = scenario === 'verified' && runtime.commandSandbox.isActive()
      expect(prompts.filter(t => t.includes('[Goal Recovery]'))).toHaveLength(shouldFinish?1:0)
      expect(prompts.filter(t => t.includes('[Committed Check]'))).toHaveLength(shouldFinish?1:0)
      expect(events.some(e => e.type==='run:status' && e.outcome==='finished')).toBe(shouldFinish)
      expect(prompts.length).toBeLessThanOrEqual(6)
    }, 75_000)

  it.each(['interrupted', 'blank', 'retry-text', 'retry-card', 'silent-unknown', 'silent-confirmed', 'decline', 'no-plan', 'no-list', 'guest', 'not-received', 'opt-out', 'repeat'] as const)(
    'new goal with no files: bounded in-place recovery after setup (%s)', async kind => {
      const prompts: string[] = []
      const { runtime, ws, events } = setup(({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (prompts.length === 1) {
          const calls: string[] = []
          if (kind !== 'no-plan') calls.push(toolCall(n, 'plan', 'update_steps',
            '{"steps":[{"title":"Begin","status":"in_progress"},{"title":"Finish","status":"pending"}]}'))
          if (kind !== 'no-list') calls.push(toolCall(n, 'scan', 'list_dir', '{"Directory":"."}'))
          return reply(batch(n, ...calls))
        }
        if (prompts.length === 2 && kind.startsWith('silent-')) return [
          { type: 'error', code: 'NETWORK_ERROR', message: 'silent', delivered: true, recoverable: true,
            ...(kind === 'silent-confirmed' ? { confirmedStall: true as const } : {}) }]
        if (prompts.length === 2 && kind === 'retry-text') return [
          { type: 'thinking_delta', delta: 'progress' },
          ...reply('I encountered an error doing what you asked. Could you try again?')]
        if (prompts.length === 2 && kind === 'retry-card') return [
          { type: 'error', code: 'NETWORK_ERROR', message: GEMINI_PAGE_ERROR, retrySuggested:true, recoverable:false, delivered:true }]
        if (prompts.length === 2 && kind === 'decline') return reply('I seem to be encountering an error. Can I try something else for you?')
        if (prompts.length === 2 && kind === 'guest') return [
          { type: 'error', code: 'AUTH_REQUIRED', message: LOGIN_NEEDED, recoverable: false, delivered: false }]
        if (prompts.length === 2 && kind === 'not-received') return [
          { type: 'error', code: 'NETWORK_ERROR', message: 'ambiguous', recoverable: true }]
        if (prompts.length === 2 && kind === 'blank') return [
          { type: 'thinking_delta', delta: 'progress' }, { type: 'turn_complete', finishReason: 'stop' }]
        if (prompts.length === 2 || kind === 'repeat') return [
          { type: 'thinking_delta', delta: 'progress' },
          { type: 'error', code: 'NETWORK_ERROR', message: 'interrupted', recoverable: true, delivered: true }]
        if (prompts.length === 3) return reply(batch(n,
          toolCall(n, 'start', 'write_file', '{"Path":"part.js","Content":"// first"}'),
          toolCall(n, 'finish', 'update_steps', '{"steps":[{"title":"Done","status":"done"}]}')))
        return reply('Finished.')
      })
      const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal' })
      await runtime.sendUserMessage({ conversationId: conv.id, text:
        'Create a file only once. NewWorkspaceGoal.' + (kind === 'opt-out' ? ' 不自动重试，别继续。' : '') })
      await waitFor(() => finishedRuns(events) >= 1, 'empty project end')
      const repair = ['interrupted', 'blank', 'retry-text', 'retry-card', 'silent-confirmed', 'repeat'].includes(kind)
      const ok = repair && kind !== 'repeat'
      expect(prompts).toHaveLength(ok ? 4 : repair ? 3 : 2)
      if (repair) {
        expect(prompts[2]).toContain('No edit from this run')
        expect(prompts[2]).not.toMatch(/NewWorkspaceGoal|<ag:results:|id="scan"/)
      }
      expect(existsSync(join(ws, 'part.js'))).toBe(ok)
      expect(runtime.store.listMessages(conv.id).filter(m => m.role === 'user')).toHaveLength(1)
      expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(ok)
    })

  it('emits the live pending account, not a stale signed-out status, at the end of a run', async () => {
    const { runtime, ws, events } = setup(() => reply('Finished.'), {
      accountPoolAdapter: { listAccounts: () => [{
        id: 'cold', label: 'Cold page', createdAt: '2026-01-01', partition: 'persist:cold',
        activeSlots: 0, status: 'unauthenticated', webPending: 'login', maxConcurrency: 1, totalTurns: 0
      }] }
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Readiness check.' })
    await waitFor(() => finishedRuns(events) >= 1, 'normal end')
    const update = events.filter(e => e.type === 'accounts:updated').at(-1)
    expect(update?.accounts).toMatchObject([{ id: 'cold', webPending: 'login', activeSlots: 0 }])
  })

  it('a new workspace keeps the plan and retries only the unsent turn after a verified version query', async () => {
    if (process.platform !== 'win32') return
    const requests: string[] = []
    let rechecks = 0
    const { runtime, ws, events, bridge } = setup(({ text }) => {
      requests.push(text)
      const n = nonceOf(text)
      if (requests.length === 1) return reply(batch(n,
        toolCall(n, 'plan', 'update_steps', '{"steps":[{"title":"Start","status":"in_progress"},{"title":"Finish","status":"pending"}]}'),
        toolCall(n, 'inspect', 'list_dir', '{"Directory":"."}'),
        toolCall(n, 'version', 'run_command', '{"CommandLine":"node -v","WaitMsBeforeAsync":30000}')))
      if (requests.length === 2) return [
        { type:'error', code:'AUTH_REQUIRED', message: LOGIN_UNCONFIRMED, delivered:false, recoverable:false }]
      if (requests.length === 3) return reply(batch(n,
        toolCall(n, 'start', 'write_file', '{"Path":"one.js","Content":"// first"}')))
      if (requests.length === 4) return reply(batch(n,
        toolCall(n, 'finish', 'write_file', '{"Path":"two.js","Content":"// last"}'),
        toolCall(n, 'done', 'update_steps', '{"steps":[{"title":"Start","status":"done"},{"title":"Finish","status":"done"}]}')))
      return reply('Complete.')
    })
    const check = bridge.transport.checkAccountAuth.bind(bridge.transport)
    bridge.transport.checkAccountAuth = async account => { rechecks++; return check(account) }
    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal', model: '4-neon@low' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Create two files. One request only.' })
    await waitFor(() => finishedRuns(events) >= 1, 'revalidated end', 45_000)
    expect(rechecks).toBe(1)
    expect(requests.length).toBe(5)
    expect(requests[1]).toBe(requests[2])
    expect(requests[1]).toContain('[Goal Setup]')
    expect(requests[3]).toContain('[Goal Slice]')
    expect(requests.filter(t => t.includes('One request only.'))).toHaveLength(1)
    const calls = runtime.store.listMessages(conv.id).flatMap(m => m.toolCalls ?? [])
    expect(calls.filter(t => t.name === 'run_command')).toHaveLength(1)
    expect(calls.filter(t => t.name === 'write_file' && t.status === 'done')).toHaveLength(2)
    expect(calls.find(t => t.runReport)?.runReport?.verification).not.toBe('verified')
    expect(events).toContainEqual(expect.objectContaining({ type:'run:status', outcome:'finished' }))
  }, 50_000)

  it.each(['offline-before-send', 'login-pending', 'busy', 'stream', 'idle-cut', 'two-blanks', 'read-then-error'] as const)(
    'goal continuity: finishes a single user request across %s', async kind => {
      const sent: string[] = []
      let authCalls = 0
      const { runtime, ws, events, bridge } = setup(({ text }) => {
        sent.push(text)
        const n = nonceOf(text)
        const turn = sent.length
        if (turn === 1) return reply(batch(n,
          toolCall(n, 'plan', 'update_steps', '{"steps":[{"title":"two files","status":"in_progress"}]}'),
          toolCall(n, 'save', 'write_file', '{"Path":"first.txt","Content":"durable-once"}')))
        if (turn === 2 && kind === 'login-pending') return [
          { type: 'error', code: 'AUTH_REQUIRED', message: LOGIN_UNCONFIRMED, delivered: false, recoverable: false }]
        if (turn === 2 && kind === 'busy') return [
          { type: 'error', code: 'DOM_CHANGED', message: 'GENERATION_BUSY: 正在生成', delivered: false, recoverable: false }]
        if (turn <= 3 && kind === 'offline-before-send') return [
          { type: 'error', code: 'NETWORK_ERROR', message: 'disconnected', delivered: false, recoverable: true }]
        if (turn === 2 && kind === 'stream') return [
          { type: 'thinking_delta', delta: 'progress' },
          { type: 'error', code: 'NETWORK_ERROR', message: 'socket was reset', delivered: true, recoverable: true }]
        if (turn === 2 && kind === 'idle-cut') return [
          { type: 'thinking_delta', delta: 'progress' }, { type: 'turn_complete', finishReason: 'interrupted' }]
        if (turn <= 3 && kind === 'two-blanks') return [
          { type: 'thinking_delta', delta: 'progress' }, { type: 'turn_complete', finishReason: 'stop' }]
        if (turn === 2 && kind === 'read-then-error') return reply(batch(n,
          toolCall(n, 'look', 'read_file', '{"Path":"first.txt"}')))
        if (turn === 3 && kind === 'read-then-error') return reply('I encountered an error doing what you asked. Could you try again?')
        if (text.includes('[Goal Recovery]')) {
          expect(text).not.toMatch(/<ag:results:|id="save"|durable-once|sole-user-instruction/)
          return reply(batch(n, toolCall(n, 'inspect', 'list_dir', '{"Directory":"."}')))
        }
        if (text.includes('id="finish"')) return reply('Verified both files.')
        return reply(batch(n, toolCall(n, 'save2', 'write_file', '{"Path":"second.txt","Content":"finished"}'),
          toolCall(n, 'finish', 'update_steps', '{"steps":[{"title":"two files","status":"done"}]}')))
      })
      const check = bridge.transport.checkAccountAuth.bind(bridge.transport)
      bridge.transport.checkAccountAuth = async account => { authCalls++; return check(account) }
      const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal' })
      await runtime.sendUserMessage({ conversationId: conv.id, text: '实现两份文件 sole-user-instruction' })
      await waitFor(() => finishedRuns(events) >= 1, 'goal end')
      const messages = runtime.store.listMessages(conv.id)
      expect(messages.filter(m => m.role === 'user')).toHaveLength(1)
      expect(sent.filter(t => t.includes('sole-user-instruction'))).toHaveLength(1)
      expect(events).toContainEqual(expect.objectContaining({ type:'run:status', outcome:'finished' }))
      expect(messages.flatMap(m=>m.toolCalls ?? []).filter(t=>t.name==='write_file' && t.status==='done')).toHaveLength(2)
      expect(readFileSync(join(ws,'first.txt'),'utf8')).toBe('durable-once')
      expect(readFileSync(join(ws,'second.txt'),'utf8')).toBe('finished')
      if (kind === 'login-pending') expect(authCalls).toBe(1)
      if (['login-pending','busy','offline-before-send'].includes(kind)) {
        expect(sent[1]).toBe(sent[2])
        if (kind === 'offline-before-send') expect(sent[2]).toBe(sent[3])
      } else expect(sent.filter(t => t.includes('[Goal Recovery]'))).toHaveLength(1)
      expect(sent.length).toBeLessThanOrEqual(6)
    })

  it.each(['no-ack','signed-out','forbidden','stop','opt-out','off','normal','stalled','rate-limited','draft'] as const)(
    'goal continuity: does not replay or silently certify %s', async kind => {
      const sent: string[] = []
      const { runtime, ws, events } = setup(({ text }) => {
        sent.push(text)
        const n = nonceOf(text)
        if (sent.length===1) return reply(batch(n,
          toolCall(n, 'w', 'write_file', '{"Path":"done.txt","Content":"exactly-once"}')))
        if (kind==='no-ack') return [{type:'error',code:'NETWORK_ERROR',message:'unknown',recoverable:true}]
        if (kind==='draft') return [{type:'error',code:'DOM_CHANGED',message:'DRAFT_PRESENT: draft',recoverable:false,delivered:false}]
        if (kind==='signed-out') return [{type:'error',code:'AUTH_REQUIRED',message:LOGIN_NEEDED,recoverable:false,delivered:false}]
        if (kind==='forbidden') return [{type:'error',code:'CONTENT_FILTERED',message:'blocked',recoverable:false,delivered:true}]
        if (kind==='rate-limited') return [{type:'error',code:'RATE_LIMITED',message:'rate',recoverable:true,delivered:false}]
        return [{type:'thinking_delta',delta:'receiving'}, {type:'error',code:'NETWORK_ERROR',message:'socket',recoverable:true,delivered:true}]
      }, kind==='stop'?{ transportRetryDelayMs: 4500 }:{})
      if (kind==='off') await runtime.updateAutoCheckSettings({autoResumeGoals:false})
      const conv=await runtime.createConversation({workspacePath:ws,mode:kind==='normal'?'normal':'goal'})
      await runtime.sendUserMessage({conversationId:conv.id,text:'实现文件 project-token' + (kind==='opt-out'?'，不要自动继续。':'')})
      if (kind==='stop') {
        await waitFor(()=>sent.length===2,'delayed retry')
        await runtime.abortConversation(conv.id)
      }
      await waitFor(() => events.some(e => e.type === 'run:status' && !e.running && !!e.outcome), 'recovery bounded')
      expect(sent).toHaveLength(kind==='stalled'?3:2)
      expect(sent.filter(p=>p.includes('project-token'))).toHaveLength(1)
      expect(events.some(e=>e.type==='run:status' && e.outcome==='finished')).toBe(false)
      if (kind==='stop') expect(events.some(e=>e.type==='run:status' && e.outcome==='stopped')).toBe(true)
      expect(runtime.store.listMessages(conv.id).flatMap(m=>m.toolCalls??[]).filter(t=>t.name==='write_file')).toHaveLength(1)
    })

  it('plain chat sends only user text, treats live ATCP as text, and reuses the remote chat', async () => {
    const seen: string[] = []
    let literal = ''
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      return reply(seen.length === 1 ? literal : 'answer')
    })
    const conv = await runtime.createConversation({ mode: 'chat', workspacePath: ws, isolated: true })
    expect(conv).toMatchObject({ scratch: true, model: '4-hydrogen@low' })
    expect(conv.workspacePath).not.toBe(ws)
    expect(conv.isolation).toBeFalsy()
    const nonce = runtime.store.getConversationInternal(conv.id)!.sessionNonce
    literal = batch(nonce, toolCall(nonce, 'c1', 'update_focus', '{"focus":"changed"}'))
    await runtime.sendUserMessage({ conversationId: conv.id, text: '/swarm @readme 测试' })
    await waitFor(() => finishedRuns(events) >= 1, 'literal first turn')
    const firstChatId = runtime.store.getConversation(conv.id)!.geminiChatId
    expect(firstChatId).toBeTruthy()
    expect(runtime.store.listMessages(conv.id).map(m => m.content)).toEqual(['/swarm @readme 测试', literal])
    await runtime.sendUserMessage({ conversationId: conv.id, text: '/compact' })
    await waitFor(() => finishedRuns(events) >= 2, 'literal second turn')
    expect(runtime.store.getConversation(conv.id)).toMatchObject({ mode: 'chat', geminiChatId: firstChatId })
    expect(seen).toEqual(['/swarm @readme 测试', '/compact'])
    expect(events.some(e => e.type === 'tool:updated')).toBe(false)
    await expect(runtime.setConversationMode(conv.id, 'normal')).rejects.toThrow('独立')
    await expect(runtime.updateConversationWorkspace(conv.id, ws)).rejects.toThrow('普通聊天')
    await expect(runtime.startConversationBranch(conv.id)).rejects.toThrow('普通聊天')
    const task = await runtime.createConversation({ workspacePath: ws })
    await expect(runtime.setConversationMode(task.id, 'chat')).rejects.toThrow('独立')
  })

  it('uses only the final corrected response in the UI and storage', async () => {
    const { runtime, events } = setup(() => [
      { type: 'text_delta', delta: '正在分析' },
      { type: 'text_replace', text: '74' },
      ...reply('3')
    ])
    const conv = await runtime.createConversation({ mode: 'chat' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '478+265' })
    await waitFor(() => finishedRuns(events) === 1, 'corrected response')
    expect(runtime.store.listMessages(conv.id).map(m => m.content)).toEqual(['478+265', '743'])
    expect(events.some(e => e.type === 'message:replaced')).toBe(true)
    expect(events.some(e => e.type === 'run:status' && e.summary === '743')).toBe(true)
  })

  it('never executes a tool from a superseded candidate or leaves its running card behind', async () => {
    const seen: string[] = []
    const { runtime, events } = setup(({ text }) => {
      seen.push(text)
      const nonce = nonceOf(text)
      return [
        { type: 'text_delta', delta: batch(nonce, toolCall(nonce, 'c1', 'update_focus', '{"focus":"discard"}')) },
        { type: 'text_replace', text: 'final reply only' },
        { type: 'turn_complete', finishReason: 'stop' }
      ]
    })
    const conv = await runtime.createConversation({ mode: 'normal' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'check' })
    await waitFor(() => finishedRuns(events) === 1, 'superseded tool')
    expect(seen).toHaveLength(1)
    const assistant = runtime.store.listMessages(conv.id).find(m => m.role === 'assistant')!
    expect(assistant.content).toBe('final reply only')
    expect(assistant.toolCalls ?? []).toEqual([])
    expect(runtime.store.getConversation(conv.id)?.focusText).not.toBe('discard')
    expect(events.some(e => e.type === 'tool:updated' && e.toolCall.status === 'done')).toBe(false)
  })

  it('plain chat refuses a second in-flight send and never combines it with the next message', async () => {
    let finish!: () => void
    const gate = new Promise<void>(r => { finish = r })
    const seen: string[] = []
    const { runtime, events } = setup(async ({ text }) => {
      seen.push(text)
      await gate
      return reply('OK')
    })
    const conv = await runtime.createConversation({ mode: 'chat' })
    const first = runtime.sendUserMessage({ conversationId: conv.id, text: 'one' })
    try {
      await expect(runtime.sendUserMessage({ conversationId: conv.id, text: 'two' })).rejects.toThrow('尚未结束')
    } finally { finish() }
    await first
    await waitFor(() => finishedRuns(events) >= 1, 'released')
    expect(seen).toEqual(['one'])
    expect(runtime.store.listMessages(conv.id).map(m => m.content)).toEqual(['one', 'OK'])
  })

  it('records a native/local tool mismatch as an unexecuted first action, not a successful file task', async () => {
    const seen: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      return reply('当前回合无法调用 read_file 或 write_file 工具（工具调用已禁用）。')
    })
    const conv = await runtime.createConversation({ mode: 'normal', workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '请用 read_file 读取本地 sample.txt' })
    await waitFor(() => finishedRuns(events) === 1, 'web/local capability mismatch')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('desktop client reads plain text')
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'failed' &&
      e.error?.startsWith('GEMINI_NO_TOOLS:'))).toBe(true)
    expect(events.some(e => e.type === 'tool:updated')).toBe(false)
    expect(runtime.store.listMessages(conv.id).some(m => m.role === 'assistant' && m.content.includes('工具调用已禁用'))).toBe(true)
  })

  it('a plain chat recognizes a non-answer and changes base model without forwarding the old history', async () => {
    const seen: string[] = []
    const { runtime, events } = setup(({ text }) => {
      seen.push(text)
      return reply(seen.length === 1 ? '由于程序代码的局限，我没法办到。' : '43')
    })
    const conv = await runtime.createConversation({ mode: 'chat', model: '4-neon@high' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'hi' })
    await waitFor(() => finishedRuns(events) >= 1, 'non-answer')
    expect(seen).toEqual(['hi'])
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'failed' &&
      e.error?.startsWith('GEMINI_NO_ANSWER: 4 Neon'))).toBe(true)
    const old = runtime.store.getConversation(conv.id)!.geminiChatId
    await runtime.sendUserMessage({ conversationId: conv.id, text: '17+26=?', model: '4-hydrogen@low' })
    await waitFor(() => finishedRuns(events) >= 2, 'model switch')
    expect(runtime.store.getConversation(conv.id)!.geminiChatId).not.toBe(old)
    expect(seen).toEqual(['hi', '17+26=?'])
    expect(runtime.store.listMessages(conv.id).at(-1)?.content).toBe('43')
  })

  it('never replays uncertain plain chat turns, not even after restarting', async () => {
    const seen: string[] = []
    const { runtime, events, root, close } = setup(({ text }) => {
      seen.push(text)
      return [{ type: 'error', code: 'NETWORK_ERROR', message: 'no receipt', recoverable: true }]
    })
    const conv = await runtime.createConversation({ mode: 'chat' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'hello' })
    await waitFor(() => finishedRuns(events) >= 1, 'no receipt')
    expect(events.some(e => e.type === 'run:status' && e.error?.includes('DELIVERY_UNCONFIRMED'))).toBe(true)
    await close()
    const second = setup(({ text }) => {
      seen.push(text)
      return reply('OK')
    }, {}, root)
    expect(second.runtime.store.getConversation(conv.id)?.mode).toBe('chat')
    await second.runtime.sendUserMessage({ conversationId: conv.id, text: 'next' })
    await waitFor(() => finishedRuns(second.events) >= 1, 'restarted')
    expect(seen).toEqual(['hello', 'next'])
  })

  it.each([
    "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
    '我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。'
  ])('keeps a generic reply without marking the task finished or resending: %s', async generic => {
    const seen: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      return reply(seen.length === 1 ? generic : 'Tokyo')
    })
    const conv = await runtime.createConversation({ workspacePath: ws, model: '4-neon@low' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'ordinary-question-one' })
    await waitFor(() => finishedRuns(events) >= 1, 'generic reply')
    expect(seen).toHaveLength(1)
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'failed' &&
      e.error?.startsWith('GEMINI_NO_ANSWER: 4 Neon'))).toBe(true)
    expect(runtime.store.listMessages(conv.id).some(m => m.role === 'assistant' && m.content === generic)).toBe(true)
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'ordinary-question-two' })
    await waitFor(() => finishedRuns(events) >= 2, 'fresh request')
    expect(seen).toHaveLength(2)
    expect(seen[1]).not.toContain('ordinary-question-one')
    expect(seen[1]).not.toContain('[Transport Interrupted]')
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished' && e.summary === 'Tokyo')).toBe(true)
  })

  it.each(['normal', 'goal'] as const)('does not finish on a thinking-only terminal frame in %s mode', async mode => {
    const seen: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      return seen.length === 1 ? [
        { type: 'thinking_delta', delta: '…' },
        { type: 'turn_complete', finishReason: 'stop' }
      ] : reply('Sydney')
    })
    const conv = await runtime.createConversation({ workspacePath: ws, mode })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'ordinary-question-one' })
    await waitFor(() => finishedRuns(events) >= 1, 'no final answer')
    expect(seen).toHaveLength(1)
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(false)
    expect(runtime.store.listMessages(conv.id).some(m => m.role === 'system' && m.content.includes('没有返回正文'))).toBe(true)
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'ordinary-question-two' })
    await waitFor(() => finishedRuns(events) >= 2, 'another turn')
    expect(seen).toHaveLength(2)
    expect(seen[1]).not.toContain('ordinary-question-one')
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished' && e.summary === 'Sydney')).toBe(true)
  })

  it.each(['next-step', 'silent-again', 'browser', 'checklist', 'disabled', 'opt-out', 'no-retry-en'] as const)(
    'handles a silent project checkpoint without repeated or replayed prompts: %s', async scenario => {
      const sent: string[] = []
      const { runtime, ws, events } = setup(({ text }) => {
        sent.push(text)
        const n = nonceOf(text)
        if (sent.length === 1) {
          const read = toolCall(n, 'look', 'read_file', '{"Path":"sample.txt"}')
          const steps = toolCall(n, 'plan', 'update_steps', '{"steps":[{"title":"Finish small edit","status":"in_progress"}]}')
          return reply(scenario === 'checklist' ? batch(n, steps, read) : batch(n, read))
        }
        if (scenario === 'next-step' && sent.length === 3) {
          return reply(batch(n, toolCall(n, 'save', 'write_file', '{"Path":"result.txt","Content":"one-new-step"}')))
        }
        if (scenario === 'next-step' && sent.length === 4) return reply('Which test script is available?')
        return [
          { type: 'thinking_delta', delta: '…' },
          { type: 'turn_complete', finishReason: 'stop' }
        ]
      })
      mkdirSync(ws, { recursive: true })
      writeFileSync(join(ws, 'sample.txt'), 'do-not-repeat-the-result')
      if (scenario === 'disabled') await runtime.updateAutoCheckSettings({ enabled: false })
      const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal' })
      const action = scenario === 'browser' ? '实现页面，用内置浏览器填写并提交表单。'
        : scenario === 'checklist' ? '实现功能。' : '实现功能，运行 npm test。'
      const constraint = scenario === 'opt-out' ? '出错不要自动重试。' : scenario === 'no-retry-en' ? 'Do not retry.' : ''
      await runtime.sendUserMessage({ conversationId: conv.id, text: action + constraint + 'marker-user-objective' })
      await waitFor(() => finishedRuns(events) >= 1, 'silent checkpoint')
      expect(sent[1]).toContain('do-not-repeat-the-result')
      const allowed = !constraint && scenario !== 'disabled'
      expect(sent).toHaveLength(!allowed ? 2 : scenario === 'next-step' ? 4 : 3)
      if (allowed) {
        expect(sent[2]).toContain('[Missing Reply]')
        expect(sent[2]).toContain('one small')
        expect(sent[2]).not.toMatch(/marker-user-objective|do-not-repeat-the-result|id="look"/)
        if (scenario === 'browser') expect(sent[2]).toContain('[Browser Check]')
        if (scenario === 'checklist') expect(sent[2]).toContain('Goal Guardian Verification #1')
        if (scenario === 'next-step') expect(readFileSync(join(ws, 'result.txt'), 'utf8')).toBe('one-new-step')
        else expect(runtime.store.listMessages(conv.id).some(m => m.role === 'system' && m.content.includes('连续两轮'))).toBe(true)
      }
      expect(runtime.store.listMessages(conv.id).filter(m => m.role === 'user')).toHaveLength(1)
      expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'paused' }))
      expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(false)
    }
  )

  it.each(['standalone', 'quoted'] as const)('recognizes the observed mid-project non-answer only when standalone: %s', async kind => {
    const original = '我只是一个语言模型，无法提供这方面的帮助。'
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      if (prompts.length === 1) {
        const n = nonceOf(text)
        return reply(batch(n, toolCall(n, 'look', 'list_dir', '{"Directory":"."}')))
      }
      if (prompts.length === 2) return reply(kind === 'standalone' ? original : '提示示例：“' + original + '”')
      return reply('What should be tested?')
    })
    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '实现页面功能，并运行 npm test。' })
    await waitFor(() => finishedRuns(events) >= 1, 'mid-project standalone reply')
    const declined = kind === 'standalone'
    expect(prompts).toHaveLength(declined ? 2 : 3)
    expect(events.some(e => e.type === 'run:status' && e.error?.startsWith('GEMINI_NO_ANSWER:'))).toBe(declined)
    expect(runtime.store.listMessages(conv.id).some(m => m.role === 'assistant' && m.content.includes(original))).toBe(true)
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(false)
    if (!declined) expect(prompts[2]).toContain('[Completion Check]')
  })

  it('does not flag an intentionally echoed answer', async () => {
    const str = '我是一个文本 AI，这超出了我的能力范围。'
    const { runtime, ws, events } = setup(() => reply(str))
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '重复此句：' + str })
    await waitFor(() => finishedRuns(events) > 0, 'echo')
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(true)
  })

  it.each(['recover', 'second-failure', 'normal', 'disabled', 'decline', 'opt-out', 'not-a-write', 'uncertain'] as const)(
    'goal web recovery after a file turn: %s', async scenario => {
      const prompts: string[] = []
      const { runtime, ws, events } = setup(({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (prompts.length === 1) {
          const local = scenario === 'not-a-write'
            ? toolCall(n, 'look', 'list_dir', '{"Directory":"."}')
            : toolCall(n, 'save', 'write_file', '{"Path":"resume.txt","Content":"once-only-marker"}')
          return reply(batch(n, local))
        }
        if (scenario === 'uncertain') return [
          { type: 'error', code: 'NETWORK_ERROR', message: 'GEMINI_PAGE_ERROR: no receipt', recoverable: false }
        ]
        if (prompts.length === 2 || scenario === 'decline' || scenario === 'second-failure' && prompts.length === 4) {
          return reply(scenario === 'decline' ? 'I seem to be encountering an error. Can I try something else for you?' :
            'I encountered an error doing what you asked. Could you try again?')
        }
        if (scenario === 'second-failure' && prompts.length === 3) {
          return reply(batch(n, toolCall(n, 'add', 'write_file', '{"Path":"second.txt","Content":"also-once"}')))
        }
        return reply('The file is ready.')
      })
      if (scenario === 'disabled') await runtime.updateAutoCheckSettings({ enabled: false })
      const conv = await runtime.createConversation({ workspacePath: ws })
      const command = scenario === 'normal' ? '' : '/goal '
      await runtime.sendUserMessage({ conversationId: conv.id,
        text: command + 'Write an offline note, synthetic-original-user-request.' + (scenario === 'opt-out' ? ' 出错不要自动重试。' : '') })
      await waitFor(() => finishedRuns(events) >= 1, 'web error after tool result')
      const recovering = scenario === 'recover' || scenario === 'second-failure'
      expect(prompts.length).toBe(scenario === 'second-failure' ? 4 : recovering ? 3 : 2)
      if (recovering) {
        expect(prompts[2]).toContain('[Goal Recovery]')
        expect(prompts[2]).not.toMatch(/once-only-marker|synthetic-original-user-request|id="save"/)
        expect(readFileSync(join(ws, 'resume.txt'), 'utf8')).toBe('once-only-marker')
        expect(runtime.store.listMessages(conv.id).filter(m => m.role === 'user')).toHaveLength(1)
        expect(runtime.store.listMessages(conv.id).filter(m => m.role === 'system' && m.content.includes('续做一次'))).toHaveLength(1)
      }
      expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(scenario === 'recover')
    }
  )

  it.each([
    ['只用本地文件和内置浏览器。不调用外部服务、MCP、电脑控制或子代理。', true],
    ['不用第三方包、电脑控制、子代理或 MCP。', true],
    ['不用 MCP 和子代理，可以用电脑控制。', false],
    ['不要问我，使用 MCP、子代理和电脑控制。', false],
    ['只解释“不用 MCP、子代理、电脑控制”的含义。', false]
  ] as const)('scopes local project bootstrap without dropping built-in browser or file tools: %s', async (text, restricted) => {
    const seen: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      return reply('Noted.')
    })
    const conv = await runtime.createConversation({workspacePath:ws,mode:'goal'})
    await runtime.sendUserMessage({ conversationId:conv.id, text })
    await waitFor(() => finishedRuns(events) === 1,'project tool scope')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('type browser_click =')
    expect(seen[0]).toContain('type write_file =')
    expect(seen[0]).toContain('type run_command =')
    expect(seen[0].includes('type activate_mcp_server =')).toBe(!restricted)
    expect(seen[0].includes('type invoke_subagent =')).toBe(!restricted)
    expect(seen[0].includes('[Project tools]')).toBe(restricted)
  })

  it.each(['text', 'card', 'repeated', 'decline', 'generic', 'uncertain', 'signed-out', 'off',
    'no-task', 'opt-out', 'normal', 'budget', 'attachment', 'quoted', 'missing-binding', 'abort'] as const)(
    'startup service failure: only one explicit request to retry a bound goal (%s)', async kind => {
      const prompts: string[] = []
      const slots: string[] = []
      const retry = 'I encountered an error doing what you asked. Could you try again?'
      const { runtime, ws, events, bridge } = setup(({ text, slotId }) => {
        prompts.push(text)
        slots.push(slotId)
        if (prompts.length === 1 || kind === 'repeated') {
          if (kind === 'card' || kind === 'uncertain') return [
            { type:'error', code:'NETWORK_ERROR', message:GEMINI_PAGE_ERROR, retrySuggested:true,
              recoverable:false, ...(kind === 'card' ? { delivered:true } : {}) }]
          if (kind === 'signed-out') return [
            {type:'error', code:'AUTH_REQUIRED', message:LOGIN_NEEDED, delivered:false, recoverable:false}]
          if (kind === 'generic') return reply("I'm having a hard time fulfilling your request. Can I help you with something else instead?")
          if (kind === 'decline') return reply('I seem to be encountering an error. Can I try something else for you?')
          return reply(retry)
        }
        if (prompts.length === 2) {
          const n = nonceOf(text)
          return reply(batch(n, toolCall(n, 'first', 'write_file', '{"Path":"result.txt","Content":"42"}')))
        }
        return reply('Saved result.txt.')
      }, kind === 'abort' ? { transportRetryDelayMs: 1000 } : {})
      if (kind === 'missing-binding') {
        const send = bridge.transport.sendTurn.bind(bridge.transport)
        bridge.transport.sendTurn = async function* (...args) {
          for await (const chunk of send(...args)) if (chunk.type !== 'session_bound') yield chunk
        }
      }
      if (kind === 'off') await runtime.updateAutoCheckSettings({autoResumeGoals:false})
      if (kind === 'budget') await runtime.updateAutoCheckSettings({maxWebSends:1})
      const conv = await runtime.createConversation({ workspacePath:ws, mode:kind === 'normal' ? 'normal' : 'goal', model:'4-neon@low' })
      const attachment = join(ws, 'attached.txt')
      if (kind === 'attachment') writeFileSync(attachment,'test data')
      const text = kind === 'no-task' ? 'hello' : '创建一个文件 result.txt，内容为 42。 one-time-assignment.' +
        (kind === 'opt-out' ? ' 出错就停止。' : kind === 'quoted' ? ' Reference: '+retry : '')
      await runtime.sendUserMessage({ conversationId:conv.id, text, ...(kind === 'attachment'
        ? { attachments:[{filePath:attachment,mimeType:'text/plain',displayName:'attached.txt'}] } : {}) })
      if (kind === 'abort') {
        await waitFor(() => prompts.length === 1, 'started')
        await runtime.abortConversation(conv.id)
      }
      await waitFor(() => finishedRuns(events) >= 1,'startup settles')
      const ok = kind === 'text' || kind === 'card'
      expect(prompts).toHaveLength(ok ? 3 : kind === 'repeated' ? 2 : 1)
      const records = runtime.store.listMessages(conv.id)
      expect(records.filter(m => m.role === 'user')).toHaveLength(1)
      expect(records.flatMap(m => m.toolCalls ?? []).filter(t => t.name === 'write_file')).toHaveLength(ok ? 1 : 0)
      if (ok || kind === 'repeated') {
        expect(prompts[1]).toContain('[Goal Startup]')
        expect(prompts[1]).not.toMatch(/one-time-assignment|# Current Assignment|<ag:results:|附加文件/)
        expect(new Set(slots).size).toBe(1)
      }
      if (ok) {
        expect(readFileSync(join(ws,'result.txt'),'utf8')).toBe('42')
        expect(records.flatMap(m => m.toolCalls ?? []).find(t => t.runReport)?.runReport?.budget?.webSends).toBe(3)
      }
      expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(ok)
    }, 45_000
  )

  it('does not report a Gemini service error as success or ask the next turn to repeat it', async () => {
    const seen: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      return reply(seen.length === 1 ? 'I encountered an error doing what you asked. Could you try again?' : 'Okay')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'first-synthetic-request' })
    await waitFor(() => finishedRuns(events) >= 1, 'Gemini service error')
    expect(events.some(e => e.type === 'run:status' && e.error?.includes('GEMINI_PAGE_ERROR'))).toBe(true)
    expect(seen).toHaveLength(1)
    expect(runtime.store.listMessages(conv.id).some(m => m.content.includes('未自动重发'))).toBe(true)
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'different request' })
    await waitFor(() => finishedRuns(events) >= 2, 'next request')
    expect(seen[1]).not.toContain('[Transport Interrupted]')
    expect(seen[1]).not.toContain('first-synthetic-request')
  })

  it('never replays a request or attachment when the page lost its submission acknowledgement', async () => {
    const seen: Array<{ text: string; attachments?: AttachmentPayload[] }> = []
    const { runtime, ws, events } = setup(({ text, attachments }) => {
      seen.push({ text, attachments })
      if (seen.length === 1) return [{ type: 'error', code: 'DOM_CHANGED', message: 'lost ack', recoverable: true }]
      return reply('New request received.')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    const filePath = join(ws, 'local.txt')
    writeFileSync(filePath, 'data')
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'unique-first-request',
      attachments: [{ filePath, displayName: 'local.txt', mimeType: 'text/plain' }] })
    await waitFor(() => finishedRuns(events) >= 1, 'lost acknowledgement')
    expect(events.some(e => e.type === 'run:status' && e.error?.startsWith('[DELIVERY_UNCONFIRMED]'))).toBe(true)
    expect(seen).toHaveLength(1)
    expect(runtime.store.listMessages(conv.id).some(m => m.content.includes('不会自动重发'))).toBe(true)
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'a different task' })
    await waitFor(() => finishedRuns(events) >= 2, 'next request')
    expect(seen[1].text).not.toContain('unique-first-request')
    expect(seen[1].text).toContain('[Delivery Unconfirmed]')
    expect(seen[1].attachments ?? []).toEqual([])
  })

  it('retrying a known unsent message includes the original prompt and attachment just once', async () => {
    const seen: Array<{ text: string; attachments?: AttachmentPayload[] }> = []
    const { runtime, ws, events } = setup(({ text, attachments }) => {
      seen.push({ text, attachments })
      return seen.length === 1
        ? [{ type: 'error', code: 'AUTH_REQUIRED', message: 'logged out', delivered: false, recoverable: false }]
        : reply('OK')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    const filePath = join(ws, 'local.txt')
    writeFileSync(filePath, 'data')
    const input = { conversationId: conv.id, text: 'only-send-once',
      attachments: [{ filePath, displayName: 'local.txt', mimeType: 'text/plain' }] }
    await runtime.sendUserMessage(input)
    await waitFor(() => finishedRuns(events) >= 1, 'first error')
    await runtime.sendUserMessage(input)
    await waitFor(() => finishedRuns(events) >= 2, 'retried')
    expect(countOf([seen[1].text], input.text)).toBe(1)
    expect(seen[1].attachments).toHaveLength(1)
  })

  for (const end of ['missing', 'interrupted', 'max_tokens'] as const) {
    it(`rejects even a complete-looking tool call when the end of the stream is ${end}`, async () => {
      const { runtime, ws, events } = setup(({ text }) => {
        const n = nonceOf(text)
        const out: RawStreamChunk[] = [{ type: 'text_delta', delta: batch(n, toolCall(n, 't1', 'update_focus', '{"focus":"never-run-this"}')) }]
        if (end !== 'missing') out.push({ type: 'turn_complete', finishReason: end })
        return out
      })
      const conv = await runtime.createConversation({ workspacePath: ws })
      await runtime.sendUserMessage({ conversationId: conv.id, text: 'start' })
      await waitFor(() => finishedRuns(events) >= 1, 'stream interruption')
      const cards = runtime.store.listMessages(conv.id).flatMap(m => m.toolCalls ?? [])
      expect(cards).toMatchObject([{ callId: 't1', status: 'error' }])
      expect(runtime.store.getConversation(conv.id)?.focusText).not.toBe('never-run-this')
    })
  }

  it('coalesces replayed batches within a turn but allows the same id in the next turn', async () => {
    const seen: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      if (seen.length > 2) return reply('Done.')
      const n = nonceOf(text)
      const b = batch(n, toolCall(n, 'c1', 'update_focus', JSON.stringify({ focus: 'step ' + seen.length })))
      return reply(b + b)
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'start' })
    await waitFor(() => finishedRuns(events) >= 1, 'two batches')
    expect(seen).toHaveLength(3)
    for (const text of seen.slice(1)) expect(countOf([text], 'id="c1" name="update_focus" ok="true"')).toBe(1)
    expect(runtime.store.listMessages(conv.id).flatMap(m => m.toolCalls ?? [])).toHaveLength(2)
  })

  it('rejects a batch with conflicting IDs rather than guessing which operation to run', async () => {
    const seen: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      seen.push(text)
      if (seen.length > 1) return reply('Done.')
      const n = nonceOf(text)
      return reply(batch(n, toolCall(n, 'c1', 'update_focus', '{"focus":"a"}'), toolCall(n, 'c1', 'update_focus', '{"focus":"b"}')))
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'start' })
    await waitFor(() => finishedRuns(events) >= 1, 'conflicting IDs')
    expect(seen[1]).toContain('Conflicting call IDs')
    expect(runtime.store.listMessages(conv.id).flatMap(m => m.toolCalls ?? [])).toMatchObject([{ callId: 'c1', status: 'error' }])
  })

  it('recovers a paused lead across restarts with one notice, no automatic replay, and no stale check after success', async () => {
    const first = setup(({ text }) => {
      const n = nonceOf(text)
      return reply(batch(n, toolCall(n, 'checkpoint1', 'update_focus', '{"focus":"phase one"}')))
    }, { maxReactIterationsPerRun: 1 })
    const conv = await first.runtime.createConversation({ workspacePath: first.ws })
    await first.runtime.sendUserMessage({ conversationId: conv.id, text: 'initial-long-request' })
    await waitFor(() => finishedRuns(first.events) >= 1, 'cap')
    await first.close()
    const prompts: string[] = []
    const reopen = () => setup(({ text }) => { prompts.push(text); return reply('done') }, {}, first.root)
    const second = reopen()
    const restored = () => second.runtime.store.listMessages(conv.id).filter(m => m.content.includes('上次任务没有结束'))
    expect(restored()).toHaveLength(1)
    expect(restored()[0].content).toContain('1 项确认完成')
    await second.close()
    const third = reopen()
    expect(third.runtime.store.listMessages(conv.id).filter(m => m.content.includes('上次任务没有结束'))).toHaveLength(1)
    expect(prompts).toEqual([])
    await third.runtime.sendUserMessage({ conversationId: conv.id, text: '继续' })
    await waitFor(() => finishedRuns(third.events) >= 1, 'resumed')
    expect(prompts[0]).toContain('[Restart checkpoint]')
    expect(prompts[0]).not.toContain('initial-long-request')
    expect(prompts[0]).not.toContain('checkpoint1')
    await third.close()
    const fourth = reopen()
    await fourth.runtime.sendUserMessage({ conversationId: conv.id, text: 'some other task' })
    await waitFor(() => finishedRuns(fourth.events) >= 1, 'finished task')
    expect(prompts[1]).not.toContain('[Restart checkpoint]')
  })

  it('keeps an outstanding test requirement on explicit continue, even after reopening, but never forwards the old instruction', async () => {
    const prompts: string[] = []
    const peer: MockTurnResponder = ({ text }) => { prompts.push(text); return reply('Completed.') }
    const first = setup(peer)
    const conv = await first.runtime.createConversation({ workspacePath: first.ws })
    const task = 'Implement the small library and run npm test. Marker: unique-previous-content.'
    await first.runtime.sendUserMessage({ conversationId: conv.id, text: task })
    await waitFor(() => finishedRuns(first.events) >= 1, 'first incomplete')
    expect(prompts).toHaveLength(3)
    await first.runtime.sendUserMessage({ conversationId: conv.id, text: '继续' })
    await waitFor(() => finishedRuns(first.events) >= 2, 'still incomplete')
    expect(prompts).toHaveLength(6)
    await first.close()
    const second = setup(peer, {}, first.root)
    expect(prompts).toHaveLength(6)
    await second.runtime.sendUserMessage({ conversationId: conv.id, text: 'resume' })
    await waitFor(() => finishedRuns(second.events) >= 1, 'after restart')
    expect(prompts).toHaveLength(9)
    expect(prompts.slice(3).join(' ')).not.toContain('unique-previous-content')
    expect(prompts.at(-1)).toContain('[Completion Check]')
    expect(second.events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'paused' }))
    await second.runtime.sendUserMessage({ conversationId: conv.id, text: 'Explain what a unit test is. Do not run anything.' })
    await waitFor(() => finishedRuns(second.events) >= 2, 'new unrelated question')
    expect(prompts).toHaveLength(10)
    expect(second.events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'finished' }))
  })

  it('keeps the edited project in scope on resume: green checks in a sibling never certify the paused edit', async () => {
    let stage = 0
    const sent = new Set<number>()
    const peer: MockTurnResponder = ({ text }) => {
      if (sent.has(stage)) return reply('Done.')
      sent.add(stage)
      const n = nonceOf(text)
      if (stage === 0) return reply(batch(n, toolCall(n, 'edit', 'edit_file',
        JSON.stringify({ Path: 'api/main.cjs', Target: 'false', Replacement: 'true' }))))
      return reply(batch(n, toolCall(n, 'test' + stage, 'run_command',
        JSON.stringify({ Cwd: stage < 3 ? 'api2' : 'api', CommandLine: 'node verify.cjs',
          WaitMsBeforeAsync: 10000, toolSummary: 'run verification' }))))
    }
    const first = setup(peer)
    for (const dir of ['api', 'api2']) mkdirSync(join(first.ws, dir))
    writeFileSync(join(first.ws, 'api/main.cjs'), 'module.exports = false\n')
    writeFileSync(join(first.ws, 'api/verify.cjs'), "require('node:assert').ok(require('./main.cjs'))")
    writeFileSync(join(first.ws, 'api2/verify.cjs'), "require('node:assert').ok(true)")
    const conv = await first.runtime.createConversation({ workspacePath: first.ws })
    const report = (rt: DesktopAgentRuntime) => rt.store.listMessages(conv.id).flatMap(m =>
      m.toolCalls?.flatMap(t => t.runReport ? [t.runReport] : []) ?? []).at(-1)
    const send = async (ctx: typeof first, text: string, runs: number) => {
      await ctx.runtime.sendUserMessage({ conversationId: conv.id, text })
      await waitForSandboxRun(ctx.events, runs, 'resume ' + stage, 90_000)
      return report(ctx.runtime)
    }
    const initial = await send(first, 'Fix the api and run the tests.', 1)
    expect(initial).toMatchObject({ outcome: 'paused', files: [{ displayPath: 'api/main.cjs' }] })
    stage++
    const wrong = await send(first, '继续', 2)
    await first.close()
    const second = setup(peer, {}, first.root)
    stage++
    const afterRestart = await send(second, 'resume', 1)
    stage++
    const fixed = await send(second, '继续', 2)
    for (const result of [wrong, afterRestart]) {
      expect(result).toMatchObject({ outcome: 'paused', verification: 'unverified', snapshotSince: initial?.startedAt,
        files: [{ displayPath: 'api/main.cjs' }], commands: [{ status: 'passed', cwd: 'api2' }] })
    }
    expect(fixed).toMatchObject({ outcome: 'finished', verification: 'verified', snapshotSince: initial?.startedAt,
      files: [{ displayPath: 'api/main.cjs' }], commands: [{ status: 'passed', cwd: 'api' }] })
    expect(second.runtime.taskManager.listTasks(conv.id)).toHaveLength(2)
  }, 160_000)

  it('never lets a follow-up steal the previous command ledger while its session is being released', async () => {
    const prompts: string[] = []
    const { runtime, bridge, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply('Acknowledged.')
    })
    const release = bridge.transport.releaseSession.bind(bridge.transport)
    let gate!: () => void
    let releasing = false
    const lock = new Promise<void>(resolve => { gate = resolve })
    bridge.transport.releaseSession = async (...args) => {
      releasing = true
      await lock
      return release(...args)
    }
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'first' })
    await waitFor(() => releasing, 'release started')
    try {
      await runtime.sendUserMessage({ conversationId: conv.id, text: 'second' })
      await new Promise(resolve => setTimeout(resolve, 75))
      expect(prompts).toHaveLength(1)
    } finally { gate() }
    await waitFor(() => prompts.length === 2 && finishedRuns(events) === 2, 'both released')
    expect(prompts[1]).toContain('second')
  })

  it('maps a stale running tool to an interrupted card, without replaying the command after restart', async () => {
    const first = setup(() => reply('unused'))
    const conv = await first.runtime.createConversation({ workspacePath: first.ws })
    const msg = first.runtime.store.insertMessage({
      id: 'stale_turn', conversationId: conv.id, role: 'assistant', agentName: 'primary',
      content: 'partially saved', turnIndex: 1, createdAt: new Date().toISOString(),
      toolCalls: [{ callId: 'c1', name: 'run_command', status: 'running', argsJson: '{"CommandLine":"not-to-be-replayed"}',
        startedAt: new Date().toISOString(), outputPreview: 'partial output' }]
    })
    first.runtime.store.trackLeadTurn(msg)
    first.runtime.store.releaseLeadTurn(msg.id)
    await first.close()
    const prompts: string[] = []
    const next = setup(({ text }) => { prompts.push(text); return reply('checked') }, {}, first.root)
    const card = next.runtime.store.getMessage(msg.id)?.toolCalls?.[0]
    expect(card?.status).toBe('error')
    expect(card?.outputPreview).toContain('partial output')
    expect(prompts).toHaveLength(0)
    await next.runtime.sendUserMessage({ conversationId: conv.id, text: 'check progress' })
    await waitFor(() => finishedRuns(next.events) >= 1, 'progress check')
    expect(prompts[0]).not.toContain('not-to-be-replayed')
    expect(prompts[0]).toContain('0/1 tools reported success')
  })

  it('compacts only the outgoing command result and preserves the unabridged spill file and UI preview', async () => {
    const output = 'Command exited with code 1.\n\nCommand output:\n' +
      'Preparing build step...\n'.repeat(1100) + 'error TS1234: important middle diagnostic\n' +
      'Preparing build step...\n'.repeat(1100) + '1 failed\n'
    const sent: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      sent.push(text)
      if (sent.length > 1) return reply('diagnosis complete')
      const n = nonceOf(text)
      return reply(batch(n, toolCall(n, 'logtest', 'run_command', '{"CommandLine":"pnpm test","WaitMsBeforeAsync":1000}')))
    })
    runtime.toolRegistry.registerBuiltin({
      ...runtime.toolRegistry.resolveTool('run_command')!,
      execute: async () => ({ ok: false, outputText: output })
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'test' })
    await waitFor(() => finishedRuns(events) > 0, 'compaction')
    expect(sent[1]).toContain('important middle diagnostic')
    expect(sent[1]).toContain('repeated lines')
    expect(sent[1].length).toBeLessThan(output.length / 4)
    const fullPath = /full log saved at (.+?); use read_file/.exec(sent[1])?.[1]
    expect(readFileSync(fullPath!, 'utf8')).toBe(output)
    const call = runtime.store.listMessages(conv.id).flatMap(m => m.toolCalls ?? []).find(c => c.callId === 'logtest')
    expect(call?.outputPreview).toBe(output.slice(0, 4000))
  })

  it('1. gate reports truncated, unterminated and slot-less calls (with id/name) instead of dropping them', () => {
    const nonce = 'k7x9p2'
    const diags: ToolGateDiagnostic[] = []
    const gate = new StreamingToolGateFSM(nonce, {
      onProseDelta: () => {},
      onToolCallReady: () => {},
      onDiagnosticWarning: (_reason, detail) => {
        if (detail) diags.push(detail)
      }
    })
    gate.push(
      [
        'Working.\n',
        `<ag:batch:${nonce}>`,
        toolCall(nonce, 'c1', 'update_focus', '{"focus": "x"}'),
        // c2 is never closed before c3 opens
        `<ag:call:${nonce} id="c2" name="read_file">`,
        `<ag:args:${nonce}>{"Path": "a.ts"}</ag:args:${nonce}>`,
        // c3 references a slot it never defines
        `<ag:call:${nonce} id="c3" name="edit_file">`,
        `<ag:args:${nonce}>{"Path": "a.ts", "Target": "$slot:t0", "Replacement": "$slot:r0"}</ag:args:${nonce}>`,
        `<ag:slot:${nonce} name="t0">old</ag:slot:${nonce}>`,
        `</ag:call:${nonce}>`,
        // c4 is cut off mid-slot (reply too long)
        `<ag:call:${nonce} id="c4" name="write_file">`,
        `<ag:args:${nonce}>{"Path": "big.ts", "Content": "$slot:s0"}</ag:args:${nonce}>`,
        `<ag:slot:${nonce} name="s0">`,
        'export const a = 1'
      ].join('\n')
    )
    const calls = gate.finalize()

    expect(calls.map((c) => c.callId)).toEqual(['c1'])
    expect(diags.map((d) => [d.kind, d.callId, d.toolName])).toEqual([
      ['malformed_call', 'c2', 'read_file'],
      ['unresolved_slot', 'c3', 'edit_file'],
      ['truncated_call', 'c4', 'write_file']
    ])
    expect(gate.getDiagnostics()).toHaveLength(3)

    // A tail that is only a cut-off </ag:batch:...> after complete calls is not an error
    const benign = new StreamingToolGateFSM(nonce, { onProseDelta: () => {}, onToolCallReady: () => {} })
    benign.push(`<ag:batch:${nonce}>\n${toolCall(nonce, 'c1', 'update_focus', '{"focus": "y"}')}\n</ag:batch:${nonce}`)
    expect(benign.finalize()).toHaveLength(1)
    expect(benign.getDiagnostics()).toEqual([])

    // Continuation payloads: identical to the classic envelope for results-only turns; mid-run user
    // messages go after the results as user text, never inside a system wrapper
    const results = [{ callId: 'c1', name: 'update_focus', ok: true, outputText: 'done' }]
    expect(
      formatTurnContinuation(nonce, { results, systemNotices: ['n1'] }, { includeAnchor: true, effort: 'high' })
    ).toBe(formatToolResultsEnvelope(nonce, results, ['n1'], 'high'))
    const withUser = formatTurnContinuation(
      nonce,
      { results, userMessages: ['please also add tests'] },
      { includeAnchor: false }
    )
    expect(withUser).toContain(MID_RUN_USER_MESSAGE_HEADER)
    expect(withUser.indexOf(`</ag:results:${nonce}>`)).toBeLessThan(withUser.indexOf('please also add tests'))
    expect(withUser).not.toContain('SYSTEM_MESSAGE')
  })

  it('2. a reply with a cut-off tool call continues the run: executed + failed results and a repair notice go back', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) {
        return reply(
          `Starting.\n<ag:batch:${n}>\n${toolCall(n, 'c1', 'update_focus', '{"focus": "step 1"}')}\n` +
            `<ag:call:${n} id="c2" name="write_file"><ag:args:${n}>{"Path": "x.ts", "Content": "$slot:s0"}</ag:args:${n}><ag:slot:${n} name="s0">export const x =`
        )
      }
      return reply('Done after repair.')
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'do it' })
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('id="c1" name="update_focus" ok="true"')
    expect(prompts[1]).toContain('id="c2" name="write_file" ok="false"')
    expect(prompts[1]).toContain('[ATCP Protocol Error]')
    expect(prompts[1]).toContain('too long')

    const msgs = runtime.store.listMessages(conv.id)
    expect(msgs.some((m) => m.role === 'system' && m.content.includes('write_file(c2)'))).toBe(true)
    const firstAssistant = msgs.find((m) => m.role === 'assistant')!
    expect(firstAssistant.toolCalls?.find((t) => t.callId === 'c2')?.status).toBe('error')
    expect(msgs.some((m) => m.role === 'assistant' && m.content.includes('Done after repair.'))).toBe(true)
    expect(events.some((e) => e.type === 'run:status' && e.error)).toBe(false)
  })

  it('3. repeated unparseable replies stop after 2 repairs, and the failure still reaches the model next time', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length <= 3) {
        return reply(batch(n, toolCall(n, `b${prompts.length}`, 'read_file', '{"Path": ')))
      }
      return reply('Recovered.')
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'read it' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')

    expect(prompts).toHaveLength(3)
    expect(prompts[1]).toContain('id="b1" name="read_file" ok="false"')
    expect(prompts[2]).toContain('id="b2" name="read_file" ok="false"')
    const msgs = runtime.store.listMessages(conv.id)
    expect(msgs.some((m) => m.role === 'system' && m.content.includes('连续 3 次'))).toBe(true)

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'try again' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(prompts[3]).toContain('id="b3" name="read_file" ok="false"')
    expect(prompts[3]).toContain('[ATCP Protocol Error]')
    expect(prompts[3]).toContain('try again')
  })

  it('4. a turn that failed before reaching Gemini is resent once into the same bubble', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) return reply(batch(n, toolCall(n, 'c1', 'update_focus', '{"focus": "a"}')))
      if (prompts.length === 2) {
        return [
          { type: 'error', code: 'DOM_CHANGED', message: 'composer missing', recoverable: true, delivered: false }
        ]
      }
      return reply('Finished after retry.')
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'go' })
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(prompts).toHaveLength(3)
    expect(prompts[2]).toBe(prompts[1])
    expect(events.some((e) => e.type === 'run:status' && e.error)).toBe(false)
    const assistants = runtime.store.listMessages(conv.id).filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect(assistants[1]!.content).toBe('Finished after retry.')
  })

  it('5. transport failures keep progress: undelivered results are resent, cut-off replies leave a notice', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      switch (prompts.length) {
        case 1:
          return reply(batch(n, toolCall(n, 'c1', 'update_focus', '{"focus": "a"}')))
        case 2:
          // Not retryable: the run ends, but the c1 results must not be lost
          return [
            { type: 'error', code: 'RATE_LIMITED', message: 'slow down', recoverable: true, delivered: false }
          ]
        case 3:
          return reply(batch(n, toolCall(n, 'c2', 'update_focus', '{"focus": "b"}')))
        case 4:
          // The model saw the prompt but its reply was cut off mid-stream
          return [
            { type: 'text_delta', delta: 'Partial ans' },
            { type: 'error', code: 'NETWORK_ERROR', message: 'stream reset', recoverable: true, delivered: true }
          ]
        default:
          return reply('All good.')
      }
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'start' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')

    const firstError = events.find((e) => e.type === 'run:status' && e.error)
    expect(firstError && firstError.type === 'run:status' ? firstError.error : '').toContain('RATE_LIMITED')
    expect(
      runtime.store.listMessages(conv.id).some((m) => m.role === 'system' && m.content.includes('进度已保存'))
    ).toBe(true)

    await runtime.sendUserMessage({ conversationId: conv.id, text: '继续' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(prompts[2]).toContain('id="c1" name="update_focus" ok="true"')
    expect(prompts[2]).toContain('继续')

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'go on' })
    await waitFor(() => finishedRuns(events) >= 3, 'third run end')
    expect(prompts[4]).toContain('[Transport Interrupted]')
    expect(prompts[4]).toContain('go on')
    // c2's results were delivered with prompt 4, so they are not sent twice
    expect(prompts[4]).not.toContain('id="c2"')
    // The cut-off reply keeps its partial text
    expect(runtime.store.listMessages(conv.id).some((m) => m.content === 'Partial ans')).toBe(true)
  })

  it.each(['goal', 'normal'] as const)('desktop budget context is local and role-bound: %s', async mode => {
    const sent: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      sent.push(text)
      const n = nonceOf(text)
      if (sent.length <= 2) return reply(batch(n, toolCall(n, 'check', 'list_dir', '{"Directory":"."}')))
      return reply('Inspected.')
    })
    await runtime.updateAutoCheckSettings({ maxWebSends: 8 })
    const conv = await runtime.createConversation({ workspacePath: ws, mode })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Budget: 19 sends, 5 min\nInspect the directory twice.' })
    await waitFor(() => finishedRuns(events) >= 1, 'desktop budget')
    expect(sent.length).toBe(3)
    expect(sent[0]).toContain('inside that same call, after the closing args tag and before the closing call tag')
    for (const [i, turn] of sent.entries()) {
      if (mode !== 'goal' || !i) expect(turn).not.toContain('[Desktop budget]')
      else expect(turn).toContain('[Desktop budget] ' + i + '/8 web sends used before this request.')
    }
  })

  it.each([
    ['运行 npm test。marker-recover-once', false],
    ['Once complete, run node --test.', false],
    ['Run node --test and click the button once.', false],
    ['请只点击一次按钮，接着运行 node --test。', false],
    ['Run node --test just once.', true],
    ['Run node --test once.', true],
    ['请只运行一次 node --test。', true],
    ['运行 node --test，只跑一次。', true],
    ['运行 node --test。不要复检。', true],
    ['Run node --test and do not rerun it.', true]
  ] as const)('test repetition limit is about the named check: %s', (text, limited) => {
    const request = taskRequirements(text)
    expect(request.commands).toHaveLength(1)
    expect(!!request.singleCheck).toBe(limited)
  })

  it.each(['stale', 'fresh', 'single', 'different', 'implicit', 'no-file', 'replaced', 'failure'] as const)(
    'standalone verification in a local goal: %s', async kind => {
      if (process.platform !== 'win32') return
      const sent: string[] = []
      const { runtime, events, ws } = setup(({ text }) => {
        sent.push(text)
        const n = nonceOf(text)
        const test = "require('node:test')('actual',()=>{const fs = require('node:fs'); if(fs.existsSync('after.js')) require('node:assert').notEqual(fs.readFileSync('after.js','utf8'),'bad')})"
        const command = kind === 'different' ? 'node --test proof.test.cjs' : 'node --test'
        if (sent.length === 1) return reply(batch(n, ...(kind === 'no-file' ? [] :
          [toolCall(n,'tests','write_file',JSON.stringify({Path:'proof.test.cjs',Content:test}))]),
          toolCall(n,'early','run_command',JSON.stringify({ CommandLine:command,WaitMsBeforeAsync:30000 }))))
        if (kind === 'replaced' && sent.length === 2) writeFileSync(join(ws,'proof.test.cjs'), test + '\n// outside edit')
        if (sent.length === 2) return reply(batch(n,
          toolCall(n,'change','write_file',JSON.stringify({Path:'after.js',Content:kind === 'failure' ? 'bad' : '// implementation'})),
          ...(kind === 'fresh' ? [toolCall(n,'current','run_command',JSON.stringify({CommandLine:command,WaitMsBeforeAsync:30000}))] : [])))
        if (sent.length === 3) return reply('The implementation is ready.')
        return reply('No further action?')
      })
      if (kind === 'no-file') writeFileSync(join(ws, 'proof.test.cjs'), "require('node:test')('old',()=>{})")
      const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal' })
      const ask = kind === 'implicit' ? 'Build the page and run the tests.' :
        'Build the page and run node --test' + (kind === 'different' ? ' proof.test.cjs' : '') +
        (kind === 'single' ? ' just once.' : '.')
      await runtime.sendUserMessage({ conversationId: conv.id, text: ask })
      await waitForSandboxRun(events, 1, kind, 82000)
      const calls = runtime.store.listMessages(conv.id).flatMap(m => m.toolCalls ?? [])
      const checks = calls.filter(c => c.autoCheck?.command === 'node --test')
      const report = calls.find(c => c.runReport)?.runReport
      expect(calls.filter(c => c.name === 'run_command' && c.status === 'done')).toHaveLength(kind === 'fresh' ? 2 : 1)
      expect(checks.length).toBe(kind === 'stale' || kind === 'failure' ? 1 : 0)
      if (kind === 'failure') {
        expect(checks[0]?.autoCheck?.phase).toBe('failed')
        expect(report?.verification).not.toBe('verified')
      } else if (kind === 'stale' || kind === 'fresh') {
        expect(sent.length).toBe(3)
        expect(report).toMatchObject({ outcome: 'finished', verification: 'verified' })
        if (kind === 'stale') expect(checks[0]?.autoCheck?.phase).toBe('passed')
      } else {
        expect(report?.verification).not.toBe('verified')
        if (kind !== 'single') {
          expect(sent[3]).toContain('[Desktop tools]')
          expect(sent[3]).toContain('run_command(')
          expect(sent[3]).toContain('CommandLine:')
          expect(sent[3]).not.toContain('computer_use(')
        } else {
          expect(sent.length).toBe(3)
        }
      }
    }, 90000)

  it('restores the current browser signatures in a bounded completion reminder', async () => {
    const sent: string[] = []
    const { runtime, events, ws } = setup(({ text }) => {
      sent.push(text)
      return reply(sent.length === 1 ? 'Done.' : 'Blocked?')
    })
    const conv = await runtime.createConversation({ workspacePath: ws, mode:'goal' })
    await runtime.sendUserMessage({conversationId:conv.id, text:'用内置浏览器在本地页面填入表单并点击提交。'})
    await waitFor(() => finishedRuns(events) >= 1, 'browser reminder')
    expect(sent[1]).toContain('[Browser Check]')
    expect(sent[1]).toContain('[Desktop tools]')
    expect(sent[1]).toContain('browser_fill(')
    expect(sent[1]).toContain('browser_click(')
    expect(sent[1]).not.toContain('run_command(')
  })

  it('shares a human-selected web budget with follow-ups and pauses before another submission', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      return prompts.length <= 2
        ? reply(batch(n, toolCall(n, 'write' + prompts.length, 'write_file', JSON.stringify({ Path: 'file' + prompts.length + '.txt', Content: 'saved' }))))
        : reply('Both updates are saved.')
    })
    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '预算：2 次，10 分钟\nCreate two files.' })
    await waitFor(() => finishedRuns(events) >= 1, 'paused on budget')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('[Desktop budget] 1/2 web sends used before this request.')
    expect(prompts[1]).toContain('not a tool-call count or provider quota')
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'paused' }))
    expect((await runtime.getConversationDetail(conv.id)).budget).toMatchObject({ webSends: 2, maxWebSends: 2, maxMinutes: 10 })
    expect(readFileSync(join(ws, 'file2.txt'), 'utf8')).toBe('saved')
    await runtime.sendUserMessage({ conversationId: conv.id, text: '继续' })
    await waitFor(() => finishedRuns(events) >= 2, 'continued with new budget')
    expect(prompts).toHaveLength(3)
    expect(prompts[2]).toContain('id="write2"')
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'finished' }))
    expect(runtime.orchestrator.getTaskBudget(conv.id)?.webSends).toBe(1)
  })

  it.each(['negative', 'ambiguous'] as const)('counts a web submission conservatively (%s)', async delivery => {
    let calls = 0
    const { runtime, ws, events } = setup(() => {
      if (++calls > 1) return reply('ok')
      return [{ type: 'error', code: 'NETWORK_ERROR', recoverable: true, message: 'offline',
        ...(delivery === 'negative' ? { delivered: false } : {}) }]
    })
    await runtime.updateAutoCheckSettings({ maxWebSends: 1 })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'One request.' })
    await waitFor(() => finishedRuns(events) >= 1, 'submission result')
    expect(calls).toBe(delivery === 'negative' ? 2 : 1)
    expect(runtime.orchestrator.getTaskBudget(conv.id)).toMatchObject({ webSends: 1, maxWebSends: 1 })
  })

  it('6. hitting the iteration cap pauses the run and the last results go out with the next message', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      ({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (prompts.length <= 3) {
          return reply(batch(n, toolCall(n, `t${prompts.length}`, 'update_focus', `{"focus": "step ${prompts.length}"}`)))
        }
        return reply('Wrapped up.')
      },
      { maxReactIterationsPerRun: 3 }
    )

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'long task' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')

    expect(prompts).toHaveLength(3)
    expect(
      runtime.store.listMessages(conv.id).some((m) => m.role === 'system' && m.content.includes('已连续执行 3 轮'))
    ).toBe(true)

    await runtime.sendUserMessage({ conversationId: conv.id, text: '继续' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(prompts[3]).toContain('id="t3" name="update_focus" ok="true"')
    expect(prompts[3]).toContain('[Run Paused]')
    expect(prompts[3]).toContain('继续')
  })

  it('keeps a 42-turn goal on its original chat during recovery at turn 30, then compacts once', async () => {
    const turns: { text: string; nonce: string; account: string; attachments: number }[] = []
    const lines: string[] = []
    const { runtime, ws, events } = setup(({ text, accountId, attachments }) => {
      const n = nonceOf(text)
      turns.push({ text, nonce: n, account: accountId, attachments: attachments?.length ?? 0 })
      const i = turns.length
      if (i === 30) return [
        { type: 'text_delta', delta: 'Checkpoint received.' },
        { type: 'error', code: 'NETWORK_ERROR', message: 'connection reset', recoverable: true, delivered: true }
      ]
      if (i === 37) return reply('\n')
      if (i === 31 || i === 38) return reply(batch(n,
        toolCall(n, 'audit', 'read_file', '{"Path":"part.txt"}')))
      if (i === 42) return reply('All parts saved.')
      const line = 'part-' + i
      lines.push(line)
      return reply(batch(n, toolCall(n, 'save', 'write_file', JSON.stringify({
        Path: 'part.txt', Content: line + '\n', Append: true
      }))))
    })
    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal', model: '4-neon@low' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Build every part. one-task-only.' })
    await waitFor(() => finishedRuns(events) >= 1, 'long compaction fence', 20_000)
    expect(turns).toHaveLength(42)
    expect(new Set(turns.map(t => t.account)).size).toBe(1)
    expect(turns.filter(t => t.text.includes('[Goal Recovery]'))).toHaveLength(2)
    for (const i of [30, 37]) {
      const resumed = turns[i]!
      expect(resumed.text).toContain('[Goal Recovery]')
      expect(resumed.text).not.toMatch(/one-task-only|Compacted Session Handover|<ag:results:/)
      expect(resumed.attachments).toBe(0)
      expect(resumed.nonce).toBe(turns[i - 1]!.nonce)
    }
    // A successful file operation makes the ordinary, bounded handoff safe again.
    expect(turns[31]!.nonce).not.toBe(turns[30]!.nonce)
    expect(turns[31]!.text).toContain('# Compacted Session Handover Checkpoint')
    expect(turns.filter(t => t.attachments > 0)).toHaveLength(1)
    expect(runtime.store.listMessages(conv.id).filter(m => m.role === 'user')).toHaveLength(1)
    expect(lines).toHaveLength(37)
    expect(readFileSync(join(ws, 'part.txt'), 'utf8').trim().split(/\r?\n/)).toEqual(lines)
    expect(events.some(e => e.type === 'run:status' && e.outcome === 'finished')).toBe(true)
  }, 30_000)

  it('7. compaction counters advance on every turn; auto-compaction re-sends pending results under the new nonce', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1 || prompts.length === 2) {
        return reply(batch(n, toolCall(n, `k${prompts.length}`, 'update_focus', '{"focus": "x"}')))
      }
      return reply('Done.')
    })

    // Plain run: 3 turns (session_bound only on the first, as with the live transport)
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'count my turns' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')
    const internal = runtime.store.getConversationInternal(conv.id)!
    expect(prompts).toHaveLength(3)
    expect(internal.turnCount).toBe(3)
    const promptBytes = prompts.reduce((sum, p) => sum + Buffer.byteLength(p, 'utf8'), 0)
    expect(internal.cumulativeBytes).toBeGreaterThanOrEqual(promptBytes)

    // One turn short of the 30-turn threshold: the next turn crosses it mid-run
    const prompts2: string[] = []
    const second = setup(({ text }) => {
      prompts2.push(text)
      const n = nonceOf(text)
      if (prompts2.length === 1) return reply(batch(n, toolCall(n, 'z1', 'update_focus', '{"focus": "z"}')))
      return reply('Continued in a fresh chat.')
    })
    const conv2 = await second.runtime.createConversation({ workspacePath: second.ws })
    second.runtime.store.updateConversation(conv2.id, { turnCount: 29 })
    await second.runtime.sendUserMessage({ conversationId: conv2.id, text: 'near the limit' })
    await waitFor(() => finishedRuns(second.events) >= 1, 'compaction run end')

    expect(prompts2).toHaveLength(2)
    const oldNonce = nonceOf(prompts2[0]!)
    const newNonce = nonceOf(prompts2[1]!)
    expect(newNonce).not.toBe(oldNonce)
    expect(prompts2[1]).toContain('# Compacted Session Handover Checkpoint')
    expect(prompts2[1]).toContain('# Tool Results Carried Over')
    expect(prompts2[1]).toContain(`<ag:result:${newNonce} id="z1" name="update_focus" ok="true">`)
    expect(prompts2[1]).not.toContain(`<ag:result:${oldNonce}`)
    expect(second.runtime.store.getConversationInternal(conv2.id)!.turnCount).toBe(1)
  })

  it('8. a message sent mid-run arrives as user input with its attachments, not as a system message', async () => {
    const prompts: string[] = []
    const seenAttachments: Array<AttachmentPayload[] | undefined> = []
    let release: () => void = () => {}
    const gateOpen = new Promise<void>((r) => {
      release = r
    })
    const { runtime, ws, root, events } = setup(async function* ({ text, attachments }) {
      prompts.push(text)
      seenAttachments.push(attachments)
      const n = nonceOf(text)
      if (prompts.length === 1) {
        await gateOpen
        yield { type: 'text_delta', delta: batch(n, toolCall(n, 'c1', 'update_focus', '{"focus": "a"}')) }
        yield { type: 'turn_complete', finishReason: 'stop' }
        return
      }
      yield { type: 'text_delta', delta: 'Got your note.' }
      yield { type: 'turn_complete', finishReason: 'stop' }
    })

    const notesPath = join(root, 'notes.txt')
    writeFileSync(notesPath, 'extra requirements', 'utf8')
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'first request' })
    await waitFor(() => prompts.length === 1, 'first prompt')

    await runtime.sendUserMessage({
      conversationId: conv.id,
      text: 'also handle the edge case',
      attachments: [{ filePath: notesPath, mimeType: 'text/plain', displayName: 'notes.txt' }]
    })
    release()
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('id="c1" name="update_focus" ok="true"')
    expect(prompts[1]).toContain(`${MID_RUN_USER_MESSAGE_HEADER}\nalso handle the edge case`)
    expect(prompts[1]).not.toContain('SYSTEM_MESSAGE')
    expect(seenAttachments[1]?.map((a) => a.filePath)).toContain(notesPath)
  })

  it('9. a message sent right after Stop starts a new run instead of vanishing into the dying one', async () => {
    const prompts: string[] = []
    let release: () => void = () => {}
    const gateOpen = new Promise<void>((r) => {
      release = r
    })
    const { runtime, ws } = setup(async function* ({ text }) {
      prompts.push(text)
      if (prompts.length === 1) {
        await gateOpen
        yield { type: 'text_delta', delta: 'late chunk' }
        yield { type: 'turn_complete', finishReason: 'stop' }
        return
      }
      yield { type: 'text_delta', delta: 'Second run reply.' }
      yield { type: 'turn_complete', finishReason: 'stop' }
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'slow job' })
    await waitFor(() => prompts.length === 1, 'first prompt')

    await runtime.abortConversation(conv.id)
    // The stopped run is still unwinding (its stream is blocked) when this arrives
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'new direction' })
    release()

    await waitFor(
      () => runtime.store.listMessages(conv.id).some((m) => m.content === 'Second run reply.'),
      'second run reply'
    )
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('new direction')
    expect(prompts[1]).toContain('[Run Stopped]')
  })

  it('10. a WebView slot leased by one actor is never handed to another until released', async () => {
    const bridge = createGeminiBridgeSuite({
      mockMode: true,
      persistence: { loadPolicy: () => FAST_POLICY }
    })
    cleanups.push(async () => bridge.dispose())
    const t = bridge.transport

    const primary = await t.acquireSession({ conversationId: 'conv1', ownerAgentId: 'primary' })
    // Between turns the slot is not busy, but it is still leased: a subagent must get its own slot
    const sub = await t.acquireSession({ conversationId: 'conv1', ownerAgentId: 'subagent:x' })
    expect(sub.slotId).not.toBe(primary.slotId)

    // The lease holder itself can re-acquire its slot
    const again = await t.acquireSession({ conversationId: 'conv1', ownerAgentId: 'primary' })
    expect(again.slotId).toBe(primary.slotId)

    await t.releaseSession(primary.slotId, true)
    const worker = await t.acquireSession({ conversationId: 'conv1', ownerAgentId: 'worker-2' })
    expect(worker.slotId).toBe(primary.slotId)
    expect(worker.slotId).not.toBe(sub.slotId)
  })

  it('11. the swarm coordinator is compacted like the primary: auto-compaction and /compact move it to a fresh chat', async () => {
    const prompts: Array<{ owner: string; text: string }> = []
    const { runtime, ws, events } = setup(({ ownerAgentId, text }) => {
      prompts.push({ owner: ownerAgentId, text })
      const n = nonceOf(text)
      if (prompts.length === 1) return reply(batch(n, toolCall(n, 'k1', 'update_focus', '{"focus": "coordinate"}')))
      return reply('Coordinator done.')
    })

    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'swarm' })
    const swarmId = runtime.store.getConversationInternal(conv.id)!.summary.swarmId!
    // One turn short of the 30-turn threshold: the coordinator's next turn crosses it mid-run
    runtime.store.updateConversation(conv.id, { turnCount: 29 })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'coordinate the work' })
    await waitFor(() => finishedRuns(events) >= 1, 'coordinator run end')

    expect(prompts.map((p) => p.owner)).toEqual(['coordinator', 'coordinator'])
    const firstNonce = nonceOf(prompts[0]!.text)
    const secondNonce = nonceOf(prompts[1]!.text)
    expect(secondNonce).not.toBe(firstNonce)
    expect(prompts[1]!.text).toContain('# Compacted Session Handover Checkpoint')
    expect(prompts[1]!.text).toContain(`<ag:result:${secondNonce} id="k1" name="update_focus" ok="true">`)
    expect(runtime.store.getSwarmMember(swarmId, 'coordinator')!.sessionNonce).toBe(secondNonce)
    expect(runtime.store.getConversationInternal(conv.id)!.turnCount).toBe(1)

    // Manual /compact in swarm mode detaches the coordinator from its chat as well
    await runtime.sendUserMessage({ conversationId: conv.id, text: '/compact' })
    const member = runtime.store.getSwarmMember(swarmId, 'coordinator')!
    const internal = runtime.store.getConversationInternal(conv.id)!
    expect(member.geminiChatId).toBeFalsy()
    expect(member.sessionNonce).toBe(internal.sessionNonce)
    expect(member.sessionNonce).not.toBe(secondNonce)

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'next step' })
    await waitFor(() => finishedRuns(events) >= 2, 'post-compact run end')
    expect(prompts).toHaveLength(3)
    expect(nonceOf(prompts[2]!.text)).toBe(internal.sessionNonce)
    expect(prompts[2]!.text).toContain('# Compacted Session Handover Checkpoint')
  })

  it('12. a follow-up sent to a busy subagent waits for the run that handles it and returns its reply', async () => {
    let releaseSub: () => void = () => {}
    const subGate = new Promise<void>((r) => {
      releaseSub = r
    })
    const primaryPrompts: string[] = []
    const subPrompts: string[] = []
    let updatesBeforeFollowUp = -1
    const { runtime, ws, events } = setup(async function* ({ ownerAgentId, text }) {
      const n = nonceOf(text)
      if (ownerAgentId.startsWith('subagent:')) {
        subPrompts.push(text)
        if (subPrompts.length === 1) {
          await subGate
          yield { type: 'text_delta', delta: batch(n, toolCall(n, 's1', 'update_focus', '{"focus": "sub work"}')) }
        } else {
          yield { type: 'text_delta', delta: text.includes('also check the README') ? 'README checked.' : 'No follow-up seen.' }
        }
        yield { type: 'turn_complete', finishReason: 'stop' }
        return
      }
      primaryPrompts.push(text)
      if (primaryPrompts.length === 1) {
        yield {
          type: 'text_delta',
          delta: batch(n, toolCall(n, 'p1', 'invoke_subagent', '{"name": "self", "prompt": "do the sub task", "async": true}'))
        }
      } else if (primaryPrompts.length === 2) {
        const subagentId = /Launched subagent (sub_[a-z0-9]+)/.exec(text)?.[1] ?? 'missing'
        // The subagent is mid-turn (held at its gate, chat already bound) when the follow-up goes out
        await waitFor(() => subPrompts.length === 1, 'subagent first turn')
        updatesBeforeFollowUp = subagentUpdates(events)
        yield {
          type: 'text_delta',
          delta: batch(n, toolCall(n, 'p2', 'send_message', JSON.stringify({ subagentId, message: 'also check the README' })))
        }
      } else {
        yield { type: 'text_delta', delta: 'Primary done.' }
      }
      yield { type: 'turn_complete', finishReason: 'stop' }
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'delegate this' })
    // sendFollowUpToSubagent announces the subagent and queues the message in the same tick
    await waitFor(
      () => updatesBeforeFollowUp >= 0 && subagentUpdates(events) > updatesBeforeFollowUp,
      'follow-up queued'
    )
    releaseSub()
    await waitFor(() => finishedRuns(events) >= 1, 'primary run end')

    expect(subPrompts).toHaveLength(2)
    expect(subPrompts[1]).toContain(`${MID_RUN_USER_MESSAGE_HEADER}\nalso check the README`)
    expect(primaryPrompts[2]).toContain('id="p2" name="send_message" ok="true"')
    expect(primaryPrompts[2]).toContain('README checked.')
    // The async spawn still reports completion once; the sync follow-up adds no wakeup of its own
    expect(countOf(primaryPrompts, '[Subagent Completed]')).toBe(1)
    expect(runtime.store.listSubagents(conv.id)[0]!.status).toBe('idle')
  })

  it('13. an async follow-up to a busy subagent yields one completion wakeup, sent when the work is done', async () => {
    let releaseSub: () => void = () => {}
    const subGate = new Promise<void>((r) => {
      releaseSub = r
    })
    const primaryPrompts: string[] = []
    const subPrompts: string[] = []
    const { runtime, ws, events } = setup(async function* ({ ownerAgentId, text }) {
      const n = nonceOf(text)
      if (ownerAgentId.startsWith('subagent:')) {
        subPrompts.push(text)
        if (subPrompts.length === 1) {
          await subGate
          yield { type: 'text_delta', delta: batch(n, toolCall(n, 's1', 'update_focus', '{"focus": "sub work"}')) }
        } else {
          yield { type: 'text_delta', delta: 'All done, README included.' }
        }
        yield { type: 'turn_complete', finishReason: 'stop' }
        return
      }
      primaryPrompts.push(text)
      if (primaryPrompts.length === 1) {
        yield {
          type: 'text_delta',
          delta: batch(n, toolCall(n, 'p1', 'invoke_subagent', '{"name": "self", "prompt": "do the sub task", "async": true}'))
        }
      } else if (primaryPrompts.length === 2) {
        const subagentId = /Launched subagent (sub_[a-z0-9]+)/.exec(text)?.[1] ?? 'missing'
        await waitFor(() => subPrompts.length === 1, 'subagent first turn')
        yield {
          type: 'text_delta',
          delta: batch(
            n,
            toolCall(n, 'p2', 'send_message', JSON.stringify({ subagentId, message: 'also check the README', async: true }))
          )
        }
      } else if (primaryPrompts.length === 3) {
        yield { type: 'text_delta', delta: 'Waiting for the subagent.' }
      } else {
        yield { type: 'text_delta', delta: 'Got the subagent result.' }
      }
      yield { type: 'turn_complete', finishReason: 'stop' }
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'delegate this' })
    await waitFor(
      () => runtime.store.listMessages(conv.id).some((m) => m.content === 'Waiting for the subagent.'),
      'primary idle while the subagent works'
    )
    // Nothing claims completion while the subagent is still on its first turn
    expect(countOf(primaryPrompts, '[Subagent Completed]')).toBe(0)

    releaseSub()
    await waitFor(() => primaryPrompts.length >= 4 && finishedRuns(events) >= 1, 'completion wakeup handled')
    await new Promise((r) => setTimeout(r, 150))

    expect(primaryPrompts).toHaveLength(4)
    expect(countOf(primaryPrompts, '[Subagent Completed]')).toBe(1)
    expect(primaryPrompts[3]).toContain('All done, README included.')
    expect(subPrompts[1]).toContain('also check the README')
  })

  it('14. stopping the conversation while an async subagent runs does not wake the caller back up', async () => {
    let releaseSub: () => void = () => {}
    const subGate = new Promise<void>((r) => {
      releaseSub = r
    })
    const primaryPrompts: string[] = []
    let subTurns = 0
    const { runtime, ws } = setup(async function* ({ ownerAgentId, text }) {
      const n = nonceOf(text)
      if (ownerAgentId.startsWith('subagent:')) {
        subTurns++
        await subGate
        yield { type: 'text_delta', delta: 'late subagent text' }
        yield { type: 'turn_complete', finishReason: 'stop' }
        return
      }
      primaryPrompts.push(text)
      if (primaryPrompts.length === 1) {
        yield {
          type: 'text_delta',
          delta: batch(n, toolCall(n, 'p1', 'invoke_subagent', '{"name": "self", "prompt": "long sub task", "async": true}'))
        }
      } else {
        yield { type: 'text_delta', delta: 'Started it.' }
      }
      yield { type: 'turn_complete', finishReason: 'stop' }
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'start a background helper' })
    await waitFor(
      () => subTurns === 1 && runtime.store.listMessages(conv.id).some((m) => m.content === 'Started it.'),
      'primary idle, subagent busy'
    )

    await runtime.abortConversation(conv.id)
    releaseSub()
    await waitFor(() => runtime.store.listSubagents(conv.id)[0]?.status === 'idle', 'subagent stopped')
    await new Promise((r) => setTimeout(r, 200))

    expect(primaryPrompts).toHaveLength(2)
    expect(
      runtime.store.listMessages(conv.id).some((m) => m.content.includes('[Subagent Completed]'))
    ).toBe(false)
  })

  it('15. a subagent run that fails reports the error to its caller instead of an empty success', async () => {
    const primaryPrompts: string[] = []
    const { runtime, ws, events } = setup(({ ownerAgentId, text }) => {
      const n = nonceOf(text)
      if (ownerAgentId.startsWith('subagent:')) {
        return [{ type: 'error', code: 'RATE_LIMITED', message: 'slow down', recoverable: true, delivered: false }]
      }
      primaryPrompts.push(text)
      if (primaryPrompts.length === 1) {
        return reply(batch(n, toolCall(n, 'p1', 'invoke_subagent', '{"name": "self", "prompt": "check something"}')))
      }
      return reply('Noted the failure.')
    })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'delegate and wait' })
    await waitFor(() => finishedRuns(events) >= 1, 'primary run end')

    expect(primaryPrompts).toHaveLength(2)
    expect(primaryPrompts[1]).toContain('id="p1" name="invoke_subagent" ok="false"')
    expect(primaryPrompts[1]).toContain('RATE_LIMITED')
    expect(primaryPrompts[1]).toContain('progress is saved')
    expect(runtime.store.listSubagents(conv.id)[0]!.status).toBe('failed')
  })

  /** Records the model each actor asks the transport for */
  function spyOnAcquiredModels(bridge: ReturnType<typeof createGeminiBridgeSuite>) {
    const acquired: Array<{ owner: string; model?: string }> = []
    const t = bridge.transport
    const original = t.acquireSession.bind(t)
    t.acquireSession = async (o) => {
      acquired.push({ owner: o.ownerAgentId, model: o.model })
      return original(o)
    }
    return acquired
  }

  it('16. switching models in swarm mode moves the coordinator: effort keeps its chat, a new base model starts a fresh one', async () => {
    const prompts: string[] = []
    const { runtime, bridge, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply(`ok ${prompts.length}.`)
    })
    const acquired = spyOnAcquiredModels(bridge)

    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'swarm', model: '4-carbon@high' })
    const swarmId = runtime.store.getConversationInternal(conv.id)!.summary.swarmId!
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'first', model: '4-carbon@high' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run')
    const firstNonce = nonceOf(prompts[0]!)

    // Same base model, different effort: the coordinator keeps its chat
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'think less', model: '4-carbon@low' })
    await waitFor(() => finishedRuns(events) >= 2, 'effort switch run')
    expect(nonceOf(prompts[1]!)).toBe(firstNonce)
    expect(prompts[1]).not.toContain('# Compacted Session Handover Checkpoint')

    // Different base model: the coordinator's chat is compacted into a fresh one on the new model
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'go deeper', model: '4-neon@high' })
    await waitFor(() => finishedRuns(events) >= 3, 'base switch run')
    const member = runtime.store.getSwarmMember(swarmId, 'coordinator')!
    expect(nonceOf(prompts[2]!)).not.toBe(firstNonce)
    expect(nonceOf(prompts[2]!)).toBe(member.sessionNonce)
    expect(prompts[2]).toContain('# Compacted Session Handover Checkpoint')
    expect(prompts[2]).toContain('go deeper')

    expect(acquired.filter((a) => a.owner === 'coordinator').map((a) => a.model)).toEqual([
      '4-carbon@high',
      '4-carbon@low',
      '4-neon@high'
    ])
    expect(member.model).toBe('4-neon@high')
  })

  it('17. switching the base model outside swarm mode still compacts the primary into a fresh chat', async () => {
    const prompts: string[] = []
    const { runtime, bridge, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply(`ok ${prompts.length}.`)
    })
    const acquired = spyOnAcquiredModels(bridge)

    const conv = await runtime.createConversation({ workspacePath: ws, model: '4-carbon@high' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'first', model: '4-carbon@high' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run')
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'go deeper', model: '4-neon@high' })
    await waitFor(() => finishedRuns(events) >= 2, 'base switch run')

    expect(nonceOf(prompts[1]!)).not.toBe(nonceOf(prompts[0]!))
    expect(prompts[1]).toContain('# Compacted Session Handover Checkpoint')
    expect(acquired.filter((a) => a.owner === 'primary').map((a) => a.model)).toEqual([
      '4-carbon@high',
      '4-neon@high'
    ])
  })

  /** A primary whose first turn is held open until `releaseTurn()`, so changes can land mid-turn */
  function setupHeldFirstTurn(followUpReply: string) {
    let releaseTurn: () => void = () => {}
    const turnGate = new Promise<void>((r) => {
      releaseTurn = r
    })
    const prompts: string[] = []
    const ctx = setup(async function* ({ text }) {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) {
        await turnGate
        yield { type: 'text_delta', delta: batch(n, toolCall(n, 'c1', 'update_focus', '{"focus": "step 1"}')) }
      } else {
        yield { type: 'text_delta', delta: followUpReply }
      }
      yield { type: 'turn_complete', finishReason: 'stop' }
    })
    const acquired = spyOnAcquiredModels(ctx.bridge)
    const primarySlotBusy = (): boolean | undefined =>
      ctx.bridge.transport.listLiveSlots().find((s) => s.ownerAgentId === 'primary')?.busy
    return { ...ctx, prompts, acquired, primarySlotBusy, releaseTurn: () => releaseTurn() }
  }

  it('18. switching to another base model mid-run lets the turn in flight finish, then moves to a fresh chat', async () => {
    const { runtime, ws, events, prompts, acquired, primarySlotBusy, releaseTurn } =
      setupHeldFirstTurn('Continued on the new model.')
    const conv = await runtime.createConversation({ workspacePath: ws, model: '4-carbon@high' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'start', model: '4-carbon@high' })
    await waitFor(() => prompts.length === 1, 'first turn in flight')

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'use neon from here', model: '4-neon@high' })
    // Releasing the slot now would detach the live stream of the turn in flight
    expect(primarySlotBusy()).toBe(true)

    releaseTurn()
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(events.some((e) => e.type === 'run:status' && e.error)).toBe(false)
    expect(prompts).toHaveLength(2)
    expect(nonceOf(prompts[1]!)).not.toBe(nonceOf(prompts[0]!))
    expect(prompts[1]).toContain('# Compacted Session Handover Checkpoint')
    expect(prompts[1]).toContain('id="c1" name="update_focus" ok="true"')
    expect(prompts[1]).toContain('use neon from here')
    expect(acquired.filter((a) => a.owner === 'primary').map((a) => a.model)).toEqual([
      '4-carbon@high',
      '4-neon@high'
    ])
  })

  it('19. /compact sent mid-run is applied at the next turn boundary instead of cutting off the turn', async () => {
    const { runtime, ws, events, prompts, primarySlotBusy, releaseTurn } =
      setupHeldFirstTurn('Done in a fresh chat.')
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'start' })
    await waitFor(() => prompts.length === 1, 'first turn in flight')

    await runtime.sendUserMessage({ conversationId: conv.id, text: '/compact' })
    expect(primarySlotBusy()).toBe(true)
    expect(
      runtime.store.listMessages(conv.id).some((m) => m.role === 'system' && m.content.includes('已收到压缩请求'))
    ).toBe(true)

    releaseTurn()
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(events.some((e) => e.type === 'run:status' && e.error)).toBe(false)
    expect(prompts).toHaveLength(2)
    expect(nonceOf(prompts[1]!)).not.toBe(nonceOf(prompts[0]!))
    expect(prompts[1]).toContain('# Compacted Session Handover Checkpoint')
    expect(prompts[1]).toContain(`<ag:result:${nonceOf(prompts[1]!)} id="c1" name="update_focus" ok="true">`)
  })

  it('20. an effort-only switch mid-run applies from the next turn and keeps the same chat', async () => {
    const { runtime, ws, events, prompts, acquired, releaseTurn } = setupHeldFirstTurn('ok.')
    const conv = await runtime.createConversation({ workspacePath: ws, model: '4-carbon@high' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'start', model: '4-carbon@high' })
    await waitFor(() => prompts.length === 1, 'first turn in flight')

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'think less now', model: '4-carbon@low' })
    releaseTurn()
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(prompts).toHaveLength(2)
    expect(nonceOf(prompts[1]!)).toBe(nonceOf(prompts[0]!))
    expect(prompts[1]).not.toContain('# Compacted Session Handover Checkpoint')
    expect(prompts[1]).toContain('think less now')
    expect(acquired.filter((a) => a.owner === 'primary').map((a) => a.model)).toEqual([
      '4-carbon@high',
      '4-carbon@low'
    ])
  })
})
