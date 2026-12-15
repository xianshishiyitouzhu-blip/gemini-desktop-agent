import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createGeminiBridgeSuite } from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import type { RawStreamChunk } from '@shared/index'

async function probe() {
  assert(process.argv.includes('--offline-goal-exit'))
  const [kind, phase] = process.argv.slice(-2)
  assert(kind && ['confirmed', 'ambiguous', 'changed', 'stop', 'checked', 'changed-suite', 'delayed', 'setup', 'slot', 'twice'].includes(kind))
  assert(phase && ['start', 'recover', 'reopen'].includes(phase))
  const dir = join(__dirname, kind)
  await app.whenReady()
  assert.equal(resolve(app.getPath('userData')), join(dir, 'profile-' + phase))
  const ws = join(dir, 'ws')
  mkdirSync(ws, { recursive: true })
  const bridge = createGeminiBridgeSuite({
    mockMode: true, persistence: { loadPolicy: () => ({
      minInterTurnDelayMs: 1, maxInterTurnDelayMs: 2, maxConcurrentPerAccount: 1,
      autoPauseOnCaptcha: true, sanitizeUserAgent: true
    }) }
  })
  const runtime = new DesktopAgentRuntime({
    dataDir: join(dir, 'state'), defaultWorkspacePath: ws, customHomeDir: dir,
    transport: bridge.transport, browserController: bridge.browserController, transportRetryDelayMs: 5
  })
  const checked = ['checked', 'changed-suite'].includes(kind)
  const setup = kind === 'setup'
  const droppedEdit = kind === 'slot'
  const resumes = ['confirmed', 'checked', 'delayed', 'setup', 'slot'].includes(kind)
  const ref = join(dir, 'conversation.txt')
  const id = phase === 'start'
    ? (await runtime.createConversation({ mode: 'goal', workspacePath: ws, model: '4-neon@low' })).id
    : readFileSync(ref, 'utf8')
  const outbound: string[] = []
  let outcome: string | undefined
  let abortRequested = false
  runtime.subscribeStreamEvents(e => {
    if (e.type === 'run:status' && e.outcome) outcome = e.outcome
  })
  async function* interrupt(secondExit = false): AsyncIterable<RawStreamChunk> {
    if (kind !== 'ambiguous') yield { type: 'thinking_delta', delta: 'active' }
    const row = runtime.store.db.prepare('SELECT owner_pid, goal_resume FROM lead_checkpoints').get()!
    assert.equal(row.owner_pid, process.pid)
    assert.equal(!!row.goal_resume, kind !== 'ambiguous' && !secondExit)
    if (secondExit) {
      // A second process crash must not re-arm the consumed checkpoint or
      // let a future manual launch replay the original instruction.
      assert.equal(phase, 'recover')
      assert.match(outbound[0]!, /\[Goal Recovery\]/)
      assert.doesNotMatch(outbound[0]!, /SyntheticSingleRequest|one write|<ag:results:/)
      assert.equal(outbound.length, 2)
      assert.match(outbound[1]!, /one write/)
    }
    if (checked || setup) {
      const tasks = runtime.taskManager.listTasks(id)
      assert.equal(tasks.length, 1)
      assert.equal(tasks[0]!.exitCode, 0)
      assert.equal(tasks[0]!.sandboxed, true)
    }
    if (kind === 'stop') {
      abortRequested = true
      await runtime.abortConversation(id)
      return
    }
    // Intentionally skip runtime.shutdown, releaseLeadTurn, bridge disposal and SQLite close.
    app.exit(74)
    await new Promise<never>(() => {})
  }
  bridge.transport.setMockTurnResponder(({ text }) => {
    outbound.push(text)
    const n = (/\[ATCP:([a-z0-9]{4,12})/.exec(text) ?? /Session Nonce:\s*([a-z0-9]{4,12})/.exec(text))?.[1]
    assert(n)
    const answer = (delta: string): RawStreamChunk[] => [{ type: 'text_delta', delta }, { type: 'turn_complete', finishReason: 'stop' }]
    function call(name: string, args: object) {
      return answer('<ag:batch:' + n + '>\n<ag:call:' + n + ' id="op' + outbound.length + '" name="' + name +
        '"><ag:args:' + n + '>' + JSON.stringify(args) + '</ag:args:' + n + '></ag:call:' + n + '>\n</ag:batch:' + n + '>')
    }
    if (phase === 'start') {
      if (setup && outbound.length === 1) return call('run_command', {
        Cwd: '.', CommandLine: 'node -v', WaitMsBeforeAsync: 30000
      })
      if (droppedEdit && outbound.length === 1) return call('write_file', { Path: 'first.txt', Content: '$slot:s0' })
      if (droppedEdit && outbound.length === 2) {
        assert.match(text, /ATCP Protocol Error/)
        assert(!existsSync(join(ws, 'first.txt')))
      }
      if (outbound.length === (setup || droppedEdit ? 2 : 1)) return call('write_file', { Path: 'first.txt', Content: 'one write' })
      if (checked && outbound.length === 2) return call('run_command', {
        Cwd: '.', CommandLine: 'node --test proof.test.cjs', WaitMsBeforeAsync: 30000
      })
      return interrupt()
    }
    if (outbound.length === 1) return call('read_file', { Path: 'first.txt' })
    if (kind === 'twice' && phase === 'recover') return interrupt(true)
    if (outbound.length === 2) return call('write_file', { Path: 'second.txt', Content: 'resumed' })
    return answer('Both files are ready.')
  })
  const shouldRun = phase === 'recover' && (resumes || kind === 'twice')
  if (phase === 'start') {
    writeFileSync(ref, id, { flag: 'wx' })
    if (checked) writeFileSync(join(ws, 'proof.test.cjs'),
      "require('node:test')('first write',()=>require('node:assert/strict').equal(require('node:fs').readFileSync('first.txt','utf8'),'one write'))", { flag: 'wx' })
    const text = 'Budget: 6 sends, 20 minutes\nCreate two files. SyntheticSingleRequest.' +
      (checked ? ' Run node --test proof.test.cjs after the first write.' : setup ? ' Run node -v first.' : '')
    await runtime.sendUserMessage({ conversationId: id, text })
  } else if (phase === 'recover' && kind === 'delayed') {
    let authCalls = 0
    let original: string | undefined
    bridge.transport.confirmGoalAccount = async account => {
      original = account
      return ++authCalls > 1
    }
    await runtime.orchestrator.resumeInterruptedGoals()
    assert(original)
    assert.equal(authCalls, 1)
    assert.equal(outbound.length, 0)
    runtime.orchestrator.onGoalAccountReady(original + '-other')
    assert.equal(authCalls, 1)
    runtime.orchestrator.onGoalAccountReady(original)
    runtime.orchestrator.onGoalAccountReady(original)
    assert.equal(authCalls, 2)
  } else {
    await runtime.orchestrator.resumeInterruptedGoals()
  }
  const until = Date.now() + 15000
  while (!outcome && (phase === 'start' || shouldRun || runtime.orchestrator.isConversationRunning(id)) && Date.now() < until) {
    await new Promise(r => setTimeout(r, 30))
  }
  if (phase === 'start') {
    assert.equal(kind, 'stop')
    assert(abortRequested)
    assert.equal(outcome, 'stopped')
  } else {
    assert.equal(outbound.length, shouldRun ? 3 : 0)
    if (shouldRun) {
      assert.equal(outcome, 'finished')
      assert.match(outbound[0]!, /\[Goal Recovery\]/)
      assert.doesNotMatch(outbound[0]!, /SyntheticSingleRequest|one write|<ag:results:/)
    }
    assert.equal(readFileSync(join(ws, 'first.txt'), 'utf8'), kind === 'changed' ? 'manual edit' : 'one write')
    assert.equal(existsSync(join(ws, 'second.txt')), resumes)
    if (resumes) assert.equal(readFileSync(join(ws, 'second.txt'), 'utf8'), 'resumed')
    const messages = runtime.store.listMessages(id)
    assert.equal(messages.filter(m => m.role === 'user').length, 1)
    const calls = messages.flatMap(m => m.toolCalls ?? [])
    const writes = calls.filter(c => c.name === 'write_file')
    assert.equal(writes.length, droppedEdit ? 3 : resumes ? 2 : 1)
    assert.equal(writes.filter(c => c.status === 'done').length, resumes ? 2 : 1)
    if (droppedEdit) {
      assert.equal(writes[0]?.status, 'error')
      assert.equal(writes[0]?.goalRejectedEdit, 'unresolved_slot')
      assert(!outbound.some(text => /\$slot:s0|ATCP Protocol Error/.test(text)))
    }
    if (kind === 'twice') {
      assert.equal(phase, 'reopen')
      assert.equal(calls.filter(t => t.name === 'read_file' && t.status === 'done').length, 1)
    }
    assert.equal(calls.filter(t => t.name === 'run_command').length, checked || setup ? 1 : 0)
    if (shouldRun) {
      const report = calls.find(t => t.runReport)?.runReport
      assert.equal(report?.budget?.webSends, checked || setup || droppedEdit ? 6 : 5)
      if (droppedEdit) assert.match(outbound[0]!, /\[Desktop budget\] 3\/6 web sends used/)
      assert.equal(report?.budget?.maxWebSends, 6)
      if (setup) {
        assert.notEqual(report?.verification, 'verified')
        assert(calls.find(t => t.name === 'run_command')?.goalNodeVersion)
      }
      if (checked) {
        assert.equal(report?.verification, 'verified')
        assert.equal(report?.commands.length, 1)
        assert.equal(report?.commands[0]?.exitCode, 0)
      }
    }
  }
  await runtime.shutdown()
  bridge.dispose()
}
probe().then(() => app.exit(0), err => { console.error(err); app.exit(1) })
