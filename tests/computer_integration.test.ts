import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import type { WindowDriver, WindowFrame } from '@main/computer/windowsDriver'
import { DesktopAgentRuntime } from '@main/runtime'
import type { AgentStreamEvent } from '@shared/index'

// Exercise the real prompt → parser → policy → approval → tool → next turn wiring.
// Neither end can reach a real browser, desktop or developer configuration.
const target = { id: 'fake-window', app: 'Fixture', title: 'Synthetic' }
const marker = 'fixture-only-control'
const image = Buffer.from('mock-image')
const frame: WindowFrame = {
  width: 150, height: 80, clientWidth: 300, clientHeight: 160,
  png: image.toString('base64'), controls: ['30,40 Button ' + marker]
}
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function setup(clickAfterSnapshot = false, maxReactIterationsPerRun?: number) {
  const root = mkdtempSync(join(tmpdir(), 'gda-computer-integration-'))
  const ws = join(root, 'workspace')
  mkdirSync(ws)
  const bridge = createGeminiBridgeSuite({
    mockMode: true,
    persistence: { loadPolicy: () => ({
      minInterTurnDelayMs: 1, maxInterTurnDelayMs: 2, maxConcurrentPerAccount: 2,
      autoPauseOnCaptcha: false, sanitizeUserAgent: true
    }) }
  })
  type Turn = Parameters<MockTurnResponder>[0]
  const outbound: Turn[] = []
  bridge.transport.setMockTurnResponder((input) => {
    outbound.push(input)
    const index = outbound.filter((t) => t.conversationId === input.conversationId).length
    const n = /(?:\[ATCP:|Session Nonce:\s*)([a-z0-9]{4,12})/.exec(input.text)?.[1]
    const args = index === 1 ? { action: 'snapshot' } : index === 2 && clickAfterSnapshot
      ? { action: 'click', x: 30, y: 40, frame: /frame=([\w-]+)/.exec(input.text)?.[1] }
      : undefined
    const delta = args ? [
      `<ag:batch:${n}>`,
      `<ag:call:${n} id="c${index}" name="computer_use">`,
      `<ag:args:${n}>${JSON.stringify(args)}</ag:args:${n}>`,
      `</ag:call:${n}>`,
      `</ag:batch:${n}>`
    ].join('\n') : 'Done.'
    return [{ type: 'text_delta', delta }, { type: 'turn_complete', finishReason: 'stop' }]
  })
  const run = vi.fn<WindowDriver['run']>().mockResolvedValue(frame)
  const runtime = new DesktopAgentRuntime({
    dataDir: join(root, 'data'), customHomeDir: join(root, 'home'), defaultWorkspacePath: ws,
    transport: bridge.transport, browserController: bridge.browserController, transportRetryDelayMs: 5,
    windowDriver: { list: async () => [target], run }, maxReactIterationsPerRun
  })
  cleanups.push(async () => {
    try { await runtime.shutdown() } finally {
      bridge.dispose()
      rmSync(root, { recursive: true, force: true, maxRetries: 4 })
    }
  })
  const events: AgentStreamEvent[] = []
  runtime.subscribeStreamEvents((e) => events.push(e))
  const { id } = await runtime.createConversation({ workspacePath: ws, mode: 'normal' })
  const grant = async () => {
    await runtime.computer({ action: 'list' })
    await runtime.computer({ action: 'start', conversationId: id, windowId: target.id })
  }
  const send = (conversationId = id) => runtime.sendUserMessage({ conversationId, text: 'Check the selected window.' })
  const wait = { timeout: 6000, interval: 20 }
  const approvals = () => events.flatMap((e) => e.type === 'approval:requested' ? [e.request] : [])
  const approval = (i: number) => vi.waitFor(() => {
    const request = approvals()[i]
    expect(request).toMatchObject({ conversationId: id, toolName: 'computer_use', agentName: 'primary' })
    return request!
  }, wait)
  const finished = (conversationId = id) => vi.waitFor(() => {
    expect(events.some((e) => e.type === 'run:status' && e.conversationId === conversationId && !e.running)).toBe(true)
  }, wait)
  return { runtime, ws, id, run, outbound, send, grant, approvals, approval, finished }
}

it('hides and rejects forged calls without a grant and from another conversation', async () => {
  const { runtime, ws, id, run, outbound, send, grant, approvals, finished } = await setup()
  await send()
  await finished()
  expect(run).not.toHaveBeenCalled()
  await grant()
  const other = await runtime.createConversation({ workspacePath: ws, mode: 'normal' })
  await send(other.id)
  await finished(other.id)
  for (const actor of [id, other.id]) {
    const prompts = outbound.filter((t) => t.conversationId === actor)
    expect(prompts[0]!.text).not.toContain('computer_use')
    expect(prompts[1]!.text).toContain('name="computer_use" ok="false"')
  }
  expect(approvals()).toHaveLength(0)
  expect(run).toHaveBeenCalledTimes(1) // only the local preview for id
  expect(outbound.flatMap((t) => t.attachments ?? [])).toEqual([])
})

it('requires separate screenshot and click approvals and only forwards approved frames to the next turn', async () => {
  const { runtime, id, run, outbound, grant, send, approval, finished } = await setup(true)
  await grant()
  await send()
  const first = await approval(0)
  expect(first.command).toBe('查看窗口')
  expect(first.rememberLabel).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(1)
  expect(outbound).toHaveLength(1)
  expect(outbound[0]!.text).toContain('computer_use')
  expect(outbound[0]!.attachments ?? []).toEqual([])
  await runtime.respondToApproval(first.requestId, { approved: true })
  const second = await approval(1)
  expect(second.command).toContain('单击')
  expect(run).toHaveBeenCalledTimes(2)
  expect(outbound[1]!.text).toContain(marker)
  const file = outbound[1]!.attachments![0]!
  expect(file.mimeType).toBe('image/png')
  expect(readFileSync(file.filePath)).toEqual(image)
  await runtime.respondToApproval(second.requestId, { approved: true })
  await finished()
  expect(run).toHaveBeenCalledTimes(3)
  expect(run).toHaveBeenLastCalledWith(target.id, expect.objectContaining({ action: 'click', x: 61, y: 81 }), expect.anything())
  expect(outbound[2]!.attachments).toHaveLength(1)
  expect(outbound[2]!.attachments![0]!.filePath).not.toBe(file.filePath)
  const saved = JSON.stringify(runtime.store.listMessages(id))
  expect(saved).not.toContain(marker)
  expect(saved).not.toContain(file.displayName)
  expect(saved).not.toContain('gda-computer-')
  await runtime.computer({ action: 'stop', conversationId: id })
  await vi.waitFor(() => expect(existsSync(file.filePath)).toBe(false))
})

it('does not carry a screenshot or control labels across a run pause even if still granted', async () => {
  const { runtime, id, outbound, grant, send, approval, finished } = await setup(false, 1)
  await grant()
  await send()
  await runtime.respondToApproval((await approval(0)).requestId, { approved: true })
  await finished()
  expect(outbound).toHaveLength(1)
  await runtime.sendUserMessage({ conversationId: id, text: '继续' })
  await vi.waitFor(() => expect(outbound).toHaveLength(2))
  expect(outbound[1]!.attachments ?? []).toEqual([])
  expect(outbound[1]!.text).not.toContain(marker)
  expect(outbound[1]!.text).toContain('Window frame expired')
})

it.each(['reject', 'stop', 'cancel'] as const)('no upload when the pending approval ends with %s', async (end) => {
  const { runtime, id, run, outbound, grant, send, approval, finished } = await setup()
  await grant()
  await send()
  const request = await approval(0)
  if (end === 'reject') await runtime.respondToApproval(request.requestId, { approved: false })
  if (end === 'stop') await runtime.computer({ action: 'stop', conversationId: id })
  if (end === 'cancel') await runtime.abortConversation(id)
  await finished()
  expect(runtime.orchestrator.listPendingApprovals(id)).toHaveLength(0)
  expect(runtime.computerController.enabled(id)).toBe(false)
  expect(run).toHaveBeenCalledTimes(1)
  expect(outbound.flatMap((turn) => turn.attachments ?? [])).toEqual([])
  expect(outbound.every((turn) => !turn.text.includes(marker))).toBe(true)
})

it('drops a driver result that arrives after the user revokes an approved capture', async () => {
  const { runtime, id, run, outbound, grant, send, approval, finished } = await setup()
  await grant()
  let deliver!: (result: WindowFrame) => void
  const delayed = new Promise<WindowFrame>((resolve) => { deliver = resolve })
  run.mockReturnValueOnce(delayed)
  await send()
  const request = await approval(0)
  await runtime.respondToApproval(request.requestId, { approved: true })
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2), { timeout: 5000 })
  const stopping = runtime.computer({ action: 'stop', conversationId: id })
  expect(run.mock.calls[1]![2].aborted).toBe(true)
  deliver(frame)
  await stopping
  await finished()
  expect(runtime.computerController.owner).toBeUndefined()
  expect(outbound).toHaveLength(1)
  expect(outbound[0]!.attachments ?? []).toEqual([])
  expect(JSON.stringify(runtime.store.listMessages(id))).not.toContain(marker)
})
