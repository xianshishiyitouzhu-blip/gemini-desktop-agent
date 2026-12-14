import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  StreamingToolGateFSM,
  buildTailMicroAnchor,
  formatModelSpec,
  parseAndRepairArgsJson,
  parseModelSpec,
  type AgentStreamEvent
} from '@shared/index'
import {
  GeminiFrameStreamParser,
  MultiAccountPoolManager,
  buildChromeClientHints,
  buildCleanChromeUserAgent,
  createGeminiBridgeSuite
} from '@main/bridge'
import { DesktopAgentRuntime } from '@main/runtime'
import { diffWebReply } from '@shared/webReply'

/** Helper to encode a realistic Google StreamGenerate UTF-16 length-prefixed frame */
function makeStreamGenerateFrame(opts: {
  cid: string
  rid: string
  rcid: string
  thinking: string
  text: string
  completed?: boolean
  finalContextToken?: string
}): string {
  const cand: unknown[] = []
  cand[0] = opts.rcid
  cand[1] = [opts.text]
  cand[8] = [opts.completed ? 2 : 1]
  cand[37] = [[opts.thinking]]

  const inner: unknown[] = []
  inner[1] = [opts.cid, opts.rid]
  inner[4] = [cand]
  if (opts.finalContextToken) {
    inner[25] = opts.finalContextToken
  }

  const outerRow = [['wrb.fr', null, JSON.stringify(inner)]]
  const payload = `\n${JSON.stringify(outerRow)}\n`
  return `${payload.length}${payload}`
}

describe('Gemini Desktop Agent — Full System Verification', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        // ignore Windows transient file lock cleanup
      }
    }
  })

  it('captures each revision in one packet and does not append an answer to a progress label', () => {
    const parser = new GeminiFrameStreamParser()
    const frames = ['正在分析', '74', '743', '7431', '743'].map((text, i) => makeStreamGenerateFrame({
      cid: 'c_case', rid: 'r_case', rcid: 'rc_case', text, thinking: '', completed: i === 4
    }))
    const deltas = parser.feed(")]}'\n" + frames.join(''))
    const snapshots = deltas.map(d => d.textSnapshot)
    expect(snapshots).toEqual(['正在分析', '74', '743', '7431', '743'])
    const output = snapshots.map((text, i) => diffWebReply(snapshots[i - 1] ?? '', text!))
    expect(output[1]).toEqual({ type: 'text_replace', text: '74' })
    expect(output[2]).toEqual({ type: 'text_delta', delta: '3' })
    expect(output[4]).toEqual({ type: 'text_replace', text: '743' })
    expect(diffWebReply('743', '743')).toBeUndefined()
  })

  it('1. parses StreamGenerate UTF-16 frames (with Emoji + Deep Thinking) & intercepts ATCP parallel tool calls with zero leak', () => {
    const frameParser = new GeminiFrameStreamParser()
    const nonce = 'k7x9p2'
    let proseOutput = ''
    const readyCalls: Array<{ callId: string; name: string; arguments: Record<string, unknown> }> = []

    const gate = new StreamingToolGateFSM(nonce, {
      onProseDelta: (d) => {
        proseOutput += d
      },
      onToolCallReady: (c) => {
        readyCalls.push(c)
      }
    })

    const b64Payload = Buffer.from('Write-Output "Base64 Payload OK 🚀"', 'utf8').toString('base64')
    const fullReply = [
      '正在执行修复 🚀。\n',
      `<ag:batch:${nonce}>`,
      `<ag:call:${nonce} id="c1" name="edit_file">`,
      `<ag:args:${nonce}>[cite: 1]{"Path": "e:\\demo\\server.ts", "Target": "$slot:t0", "Replacement": "$slot:r0"}</ag:args:${nonce}>`,
      `<ag:slot:${nonce} name="t0">`,
      '  const host = "localhost";',
      '  const port = 3000;',
      `</ag:slot:${nonce}>`,
      `<ag:slot:${nonce} name="r0">`,
      '  const host = "0.0.0.0";',
      '  const port = 8080;',
      `</ag:slot:${nonce}>`,
      `</ag:call:${nonce}>`,
      `<ag:call:${nonce} id="c2" name="run_command">`,
      `<ag:args:${nonce}>{"CommandLine": "$slot:cmd", "WaitMsBeforeAsync": 5000, "toolSummary": "Test"}</ag:args:${nonce}>`,
      `<ag:slot:${nonce} name="cmd" encoding="base64">`,
      b64Payload,
      `</ag:slot:${nonce}>`,
      `</ag:call:${nonce}>`,
      `</ag:batch:${nonce}>`
    ].join('\n')

    const rawStream =
      ")]}'\n" +
      makeStreamGenerateFrame({
        cid: 'c_abc123',
        rid: 'r_001',
        rcid: 'rc_001',
        thinking: '先思考如何修改端口...',
        text: fullReply.slice(0, 29),
        completed: false
      }) +
      makeStreamGenerateFrame({
        cid: 'c_abc123',
        rid: 'r_001',
        rcid: 'rc_001',
        thinking: '先思考如何修改端口...确认使用 8080。',
        text: fullReply,
        completed: true,
        finalContextToken: 'ctx_tok_99'
      })

    let thinkingAcc = ''
    // Feed in tiny 7-char chunks to torture-test boundary conditions
    for (let i = 0; i < rawStream.length; i += 7) {
      const deltas = frameParser.feed(rawStream.slice(i, i + 7))
      for (const d of deltas) {
        thinkingAcc += d.thinkingDelta
        gate.push(d.textDelta)
      }
    }
    const finalCalls = gate.finalize()

    expect(thinkingAcc).toBe('先思考如何修改端口...确认使用 8080。')
    expect(proseOutput.trim()).toBe('正在执行修复 🚀。')
    expect(proseOutput).not.toContain('<ag:batch')
    expect(finalCalls).toHaveLength(2)
    expect(readyCalls).toHaveLength(2)
    expect(finalCalls[0]?.arguments.Path).toBe('e:\\demo\\server.ts')
    expect(finalCalls[0]?.arguments.Target).toBe('  const host = "localhost";\n  const port = 3000;')
    expect(finalCalls[1]?.arguments.CommandLine).toBe('Write-Output "Base64 Payload OK 🚀"')
    expect(parseAndRepairArgsJson(String.raw`[cite_start]{"a": "C:\Users\demo"}`)).toEqual({
      a: 'C:\\Users\\demo'
    })

    // Gemini 4 Web official models & Thinking level (Low / Medium / High) verification
    const spec1 = parseModelSpec('4-carbon@high')
    expect(spec1.baseModel).toBe('4-carbon')
    expect(spec1.effort).toBe('high')
    expect(spec1.pillLabel).toBe('Carbon High')

    const specNeon = parseModelSpec(formatModelSpec('4-neon', 'medium'))
    expect(specNeon.baseModel).toBe('4-neon')
    expect(specNeon.effort).toBe('medium')
    expect(specNeon.pillLabel).toBe('Neon Medium')

    const specAuto = parseModelSpec('auto')
    expect(specAuto.supportsThinking).toBe(false)
    expect(specAuto.pillLabel).toBe('Auto')
  })

  it('2. enforces Anti-Ban stealth headers, multi-account concurrency overflow & CAPTCHA circuit breaker', async () => {
    const ua = buildCleanChromeUserAgent('136')
    expect(ua).not.toContain('Electron')
    expect(ua).toContain('Chrome/136.0.0.0')
    const hints = buildChromeClientHints('136')
    expect(hints['Sec-CH-UA']).toContain('"Google Chrome"')

    const captchaAlerts: string[] = []
    const pool = new MultiAccountPoolManager(
      {
        loadPolicy: () => ({
          minInterTurnDelayMs: 5,
          maxInterTurnDelayMs: 10,
          maxConcurrentPerAccount: 1,
          autoPauseOnCaptcha: true,
          sanitizeUserAgent: true
        })
      },
      {
        onCaptchaAlert: (a) => captchaAlerts.push(a.accountId)
      }
    )

    const a1 = pool.listAccounts()[0]!
    const a2 = pool.addAccount('Secondary Account')
    pool.updateAccountAuth(a1.id, true, 'one@example.com')
    pool.updateAccountAuth(a2.id, true, 'two@example.com')

    const lease1 = await pool.acquireAccountLease({ conversationId: 'conv_1' })
    const lease2 = await pool.acquireAccountLease({ conversationId: 'conv_2' })
    expect(lease1.account.id).not.toBe(lease2.account.id)

    lease1.release()
    lease2.release()

    pool.reportCaptcha(a1.id, 'Verify you are human')
    expect(captchaAlerts).toContain(a1.id)
    expect(pool.getAccount(a1.id)?.status).toBe('captcha_required')

    const leaseAfterCaptcha = await pool.acquireAccountLease({ conversationId: 'conv_3' })
    expect(leaseAfterCaptcha.account.id).toBe(a2.id)
    leaseAfterCaptcha.release()
    pool.dispose()
  })

  it('4. coordinates /swarm multi-agent board messaging and Race-Free swarm_wait wakeup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gda-swarm-'))
    tempDirs.push(root)
    const dataDir = join(root, 'data')
    const workspaceDir = join(root, 'ws')
    mkdirSyncSafe(workspaceDir)

    const bridge = createGeminiBridgeSuite({ mockMode: true })
    let coordTurns = 0

    bridge.transport.setMockTurnResponder(async function* ({ text }) {
      const nonceMatch =
        /\[ATCP:([a-z0-9]{4,12})/.exec(text) ?? /Session Nonce:\s*([a-z0-9]{4,12})/.exec(text)
      const nonce = nonceMatch?.[1] ?? 'sw99aa'
      yield {
        type: 'session_bound',
        accountId: 'default',
        geminiChatId: `c_swarm_${Math.random().toString(36).slice(2, 7)}`,
        chatUrl: 'https://gemini.google.com/app/c_swarm'
      }

      if (text.includes('你是 Worker') || text.includes('@helper-bot')) {
        // Worker turn: post result back to @coordinator
        const reply = [
          'Worker 正在提交计算结果。\n',
          `<ag:batch:${nonce}>`,
          `<ag:call:${nonce} id="w1" name="post_message">`,
          `<ag:args:${nonce}>{"text": "@coordinator [done] 子模块校验通过 42"}</ag:args:${nonce}>`,
          `</ag:call:${nonce}>`,
          `</ag:batch:${nonce}>`
        ].join('\n')
        yield { type: 'text_delta', delta: reply }
        yield { type: 'turn_complete', finishReason: 'stop' }
        return
      }

      coordTurns++
      if (coordTurns === 1) {
        const reply = [
          '启动 Swarm Worker 并进入零轮询等待。\n',
          `<ag:batch:${nonce}>`,
          `<ag:call:${nonce} id="c1" name="swarm">`,
          `<ag:args:${nonce}>{"action": "add", "name": "helper-bot", "brief": "你是 Worker，完成后 @coordinator"}</ag:args:${nonce}>`,
          `</ag:call:${nonce}>`,
          `<ag:call:${nonce} id="c2" name="swarm_wait">`,
          `<ag:args:${nonce}>{"since": 1, "mentions_only": true}</ag:args:${nonce}>`,
          `</ag:call:${nonce}>`,
          `</ag:batch:${nonce}>`
        ].join('\n')
        yield { type: 'text_delta', delta: reply }
        yield { type: 'turn_complete', finishReason: 'stop' }
      } else {
        yield { type: 'text_delta', delta: 'Coordinator 已收到 helper-bot 汇报：42！Swarm 圆满完成。' }
        yield { type: 'turn_complete', finishReason: 'stop' }
      }
    })

    const runtime = new DesktopAgentRuntime({
      dataDir,
      defaultWorkspacePath: workspaceDir,
      // Empty home: the developer's real ~/.gemini config (MCP servers, hooks) must not leak into the test
      customHomeDir: join(root, 'home'),
      transport: bridge.transport,
      browserController: bridge.browserController
    })

    const conv = await runtime.createConversation({
      title: 'Swarm Test',
      workspacePath: workspaceDir,
      mode: 'swarm'
    })

    await runtime.sendUserMessage({
      conversationId: conv.id,
      text: '/swarm 请派一个 helper-bot 帮我校验子模块'
    })

    await waitForCondition(() => {
      const msgs = runtime.store.listMessages(conv.id)
      return msgs.some((m) => m.content.includes('Swarm 圆满完成'))
    }, 15000)

    const detail = await runtime.getConversationDetail(conv.id)
    expect(detail.swarm).toBeDefined()
    expect(detail.swarm?.recentMessages.some((m) => m.text.includes('子模块校验通过 42'))).toBe(true)

    await runtime.shutdown()
    bridge.dispose()
  })

  it('3. executes end-to-end ReAct loop: inherits ~/.gemini/config, edits CRLF file with Tier-3 indent tolerance, runs UTF-8 PowerShell, creates Artifact & rolls back CAS snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gda-e2e-'))
    tempDirs.push(root)
    const dataDir = join(root, 'data')
    const workspaceDir = join(root, 'workspace')
    mkdirSyncSafe(workspaceDir)

    const sampleFile = join(workspaceDir, 'config.ts')
    writeFileSync(
      sampleFile,
      'export class AppConfig {\r\n    readonly retries = 1;\r\n    readonly timeout = 1000;\r\n}\r\n',
      'utf8'
    )

    const bridge = createGeminiBridgeSuite({ mockMode: true })
    let turnCounter = 0

    bridge.transport.setMockTurnResponder(async function* ({ text }) {
      turnCounter++
      const nonceMatch = /\[ATCP:([a-z0-9]{4,12})/.exec(text) ?? /Session Nonce:\s*([a-z0-9]{4,12})/.exec(text)
      const nonce = nonceMatch?.[1] ?? 'm0ck99'

      yield {
        type: 'session_bound',
        accountId: 'default',
        geminiChatId: 'c_mock_e2e_01',
        chatUrl: 'https://gemini.google.com/app/c_mock_e2e_01'
      }

      if (turnCounter === 1) {
        yield { type: 'thinking_delta', delta: '规划修改配置并执行 PowerShell 验证...' }
        const planPath = join(dataDir, 'artifacts', 'plan.md').replace(/\\/g, '/')
        const cfgPath = sampleFile.replace(/\\/g, '/')
        const batchPayload = [
          '开始执行配置升级与终端测试。\n',
          `<ag:batch:${nonce}>`,
          `<ag:call:${nonce} id="t1" name="update_focus">`,
          `<ag:args:${nonce}>{"focus": "升级配置参数并校验 UTF-8 终端"}</ag:args:${nonce}>`,
          `</ag:call:${nonce}>`,
          `<ag:call:${nonce} id="t2" name="edit_file">`,
          // Deliberately pass unindented Target to test Tier-3 elastic indentation matching!
          `<ag:args:${nonce}>{"Path": "${cfgPath}", "Target": "$slot:old", "Replacement": "$slot:new"}</ag:args:${nonce}>`,
          `<ag:slot:${nonce} name="old">`,
          'readonly retries = 1;',
          'readonly timeout = 1000;',
          `</ag:slot:${nonce}>`,
          `<ag:slot:${nonce} name="new">`,
          'readonly retries = 5;',
          'readonly timeout = 5000;',
          `</ag:slot:${nonce}>`,
          `</ag:call:${nonce}>`,
          `<ag:call:${nonce} id="t3" name="write_file">`,
          `<ag:args:${nonce}>{"Path": "${planPath}", "Overwrite": true, "Content": "# 升级报告\\n已完成配置调整。", "ArtifactMetadata": {"Summary": "配置升级报告", "UserFacing": true, "RequestFeedback": false}}</ag:args:${nonce}>`,
          `</ag:call:${nonce}>`,
          `<ag:call:${nonce} id="t4" name="run_command">`,
          `<ag:args:${nonce}>{"CommandLine": "Write-Output '你好，桌面智能体 2026'", "WaitMsBeforeAsync": 8000, "toolSummary": "Verify UTF-8 PowerShell"}</ag:args:${nonce}>`,
          `</ag:call:${nonce}>`,
          `</ag:batch:${nonce}>`
        ].join('\n')

        yield { type: 'text_delta', delta: batchPayload }
        yield { type: 'turn_complete', finishReason: 'stop' }
      } else {
        expect(text).toContain('你好，桌面智能体 2026')
        yield { type: 'text_delta', delta: '全部工具执行成功，验证完毕！' }
        yield { type: 'turn_complete', finishReason: 'stop' }
      }
    })

    // A home of its own with one global skill, instead of the developer's real ~/.gemini config
    const homeDir = join(root, 'home')
    const skillDir = join(homeDir, '.gemini', 'config', 'skills', 'e2e-demo-skill')
    mkdirSyncSafe(skillDir)
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: e2e-demo-skill\ndescription: Skill planted in the test home\n---\n# Guide\n',
      'utf8'
    )

    const runtime = new DesktopAgentRuntime({
      dataDir,
      defaultWorkspacePath: workspaceDir,
      customHomeDir: homeDir,
      transport: bridge.transport,
      browserController: bridge.browserController,
      accountPoolAdapter: {
        listAccounts: () => bridge.accountPool.listAccounts()
      }
    })

    const events: AgentStreamEvent[] = []
    runtime.subscribeStreamEvents((e) => events.push(e))

    // Global ~/.gemini/config customizations are inherited
    const customs = await runtime.getCustomizations(workspaceDir)
    expect(Array.isArray(customs.mcpServers)).toBe(true)
    expect(customs.skills.map((s) => s.name)).toContain('e2e-demo-skill')

    const conv = await runtime.createConversation({
      title: 'E2E Verification',
      workspacePath: workspaceDir
    })

    await runtime.sendUserMessage({
      conversationId: conv.id,
      text: '请升级 config.ts 并测试终端中文输出'
    })

    // Wait for async orchestrator run completion
    await waitForCondition(
      () => events.some((e) => e.type === 'run:status' && !e.running),
      15000
    )

    const editedContent = readFileSync(sampleFile, 'utf8')
    expect(editedContent).toContain('    readonly retries = 5;\r\n    readonly timeout = 5000;\r\n')

    const detail = await runtime.getConversationDetail(conv.id)
    expect(detail.artifacts.length).toBeGreaterThanOrEqual(1)
    expect(detail.snapshots.length).toBeGreaterThanOrEqual(1)
    const assistantMsgs = detail.messages.filter((m) => m.role === 'assistant')
    expect(assistantMsgs.some((m) => m.content.includes('全部工具执行成功'))).toBe(true)

    // Roll back config.ts via CAS Snapshot Time Machine
    const configSnap = detail.snapshots.find((s) => s.filePath.endsWith('config.ts'))!
    expect(configSnap).toBeDefined()
    await runtime.rollbackToSnapshot(configSnap.id)

    const rolledBack = readFileSync(sampleFile, 'utf8')
    expect(rolledBack).toBe(
      'export class AppConfig {\r\n    readonly retries = 1;\r\n    readonly timeout = 1000;\r\n}\r\n'
    )

    await runtime.shutdown()
    bridge.dispose()
  })

  it('4. parses Gemini 4 WebChannel Base64 Protobuf processSession frames (thinking + markdown + completion + no-newline framing)', () => {
    const encodeVarint = (n: number): number[] => {
      const out: number[] = []
      let v = n >>> 0
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80)
        v >>>= 7
      }
      out.push(v)
      return out
    }
    const pbVarint = (field: number, val: number): Buffer =>
      Buffer.from([...encodeVarint((field << 3) | 0), ...encodeVarint(val)])
    const pbBytes = (field: number, payload: Buffer): Buffer =>
      Buffer.from([...encodeVarint((field << 3) | 2), ...encodeVarint(payload.length), ...payload])
    const pbStr = (field: number, s: string): Buffer => pbBytes(field, Buffer.from(s, 'utf8'))
    const wrapEnvelope = (partBuf: Buffer, doneFlag = 0): string => {
      const f4Inner = pbBytes(4, partBuf)
      const f4Outer = pbBytes(4, f4Inner)
      const f1 = pbBytes(1, Buffer.concat([pbVarint(1, doneFlag), f4Outer]))
      const f7 = pbBytes(7, f1)
      const root = pbBytes(2, Buffer.concat([pbVarint(1, 3), f7]))
      return root.toString('base64')
    }
    const makeWcFrame = (seq: number, b64: string): string => {
      const row = JSON.stringify([[seq, [b64]]])
      return `${row.length}\n${row}`
    }

    const frame1Init = makeWcFrame(1, 'CgA=')
    const frame2Cid = makeWcFrame(
      2,
      wrapEnvelope(pbBytes(2, pbStr(1, 'c_98fa485526d8d3c6')))
    )
    const frame3Delta = makeWcFrame(
      3,
      wrapEnvelope(
        Buffer.concat([
          pbBytes(2, Buffer.concat([pbStr(1, 'c_98fa485526d8d3c6'), pbStr(2, 'r_turn1')])),
          pbBytes(
            5,
            Buffer.concat([
              pbStr(1, 'rc_cand1'),
              pbBytes(2, pbStr(1, '2 + 3 等于 **5**。\n\n```python\nprint(5)\n```')),
              pbBytes(9, pbVarint(1, 1)),
              pbBytes(38, pbBytes(1, pbStr(1, '先心算 2 加 3 等于 5。')))
            ])
          )
        ]),
        0
      )
    )
    const frame4Done = makeWcFrame(
      4,
      wrapEnvelope(
        Buffer.concat([
          pbBytes(2, Buffer.concat([pbStr(1, 'c_98fa485526d8d3c6'), pbStr(2, 'r_turn1')])),
          pbBytes(
            5,
            Buffer.concat([
              pbStr(1, 'rc_cand1'),
              pbBytes(2, pbStr(1, '2 + 3 等于 **5**。\n\n```python\nprint(5)\n```')),
              pbBytes(9, pbVarint(1, 2)),
              pbBytes(38, pbBytes(1, pbStr(1, '先心算 2 加 3 等于 5。再输出 Python 代码。')))
            ])
          )
        ]),
        1
      )
    )
    const frame5Ctx = makeWcFrame(
      5,
      wrapEnvelope(
        Buffer.concat([
          pbBytes(2, Buffer.concat([pbStr(1, 'c_98fa485526d8d3c6'), pbStr(2, 'r_turn1')])),
          pbStr(26, 'AwAAAAAAAAAQANM7mBjXKZSZuxIlJBo')
        ])
      )
    )

    // Concatenate frames with ZERO newline between them (exact Gemini 4 processSession wire format)
    const wireStream = frame1Init + frame2Cid + frame3Delta + frame4Done + frame5Ctx

    const parser = new GeminiFrameStreamParser()
    let cidBound = ''
    let rcidBound = ''
    let thinkingAcc = ''
    let textAcc = ''
    let sawCompleted = false
    let sawFinalChunk = false

    // Feed in 11-char chunks to test length-boundary alignment across Classic vs WebChannel counts
    for (let i = 0; i < wireStream.length; i += 11) {
      const deltas = parser.feed(wireStream.slice(i, i + 11), 'rpc_stream')
      for (const d of deltas) {
        if (d.cid) cidBound = d.cid
        if (d.rcid) rcidBound = d.rcid
        thinkingAcc += d.thinkingDelta
        textAcc += d.textDelta
        if (d.isCompleted) sawCompleted = true
        if (d.isFinalChunk) sawFinalChunk = true
      }
    }

    expect(cidBound).toBe('c_98fa485526d8d3c6')
    expect(rcidBound).toBe('rc_cand1')
    expect(thinkingAcc).toBe('先心算 2 加 3 等于 5。再输出 Python 代码。')
    expect(textAcc).toBe('2 + 3 等于 **5**。\n\n```python\nprint(5)\n```')
    expect(sawCompleted).toBe(true)
    expect(sawFinalChunk).toBe(true)
  })
})

function mkdirSyncSafe(dir: string): void {
  const { mkdirSync } = require('node:fs') as typeof import('node:fs')
  mkdirSync(dir, { recursive: true })
}

async function waitForCondition(pred: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
}
