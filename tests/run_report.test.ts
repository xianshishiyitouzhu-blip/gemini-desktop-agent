import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AUTO_CHECK_CARD_NAME,
  RUN_REPORT_CARD_NAME,
  classifyCommand,
  describeAutoCheckOutcome,
  describeRunVerification,
  reportsEmptyTestRun,
  type AgentStreamEvent,
  type AutoCheckCardInfo,
  type BrowserActionSnapshot,
  type ChatMessageRecord,
  type IBrowserController,
  type RawStreamChunk,
  type RunReportInfo
} from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { findDevServerUrl, isLocalPageUrl, normalizeBrowserUrl } from '@main/bridge/browserUrls'
import { DesktopAgentRuntime } from '@main/runtime'
import { computeVerification } from '@main/runtime/runReport'
import { LOGIN_NEEDED, LOGIN_UNCONFIRMED } from '@shared/webAccount'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

describe('Sorting commands into tests and builds', () => {
  it('knows the usual test and build commands, also inside chains', () => {
    for (const c of ['npm test', 'pnpm run test:unit', 'npx vitest run', 'pytest -q', 'go test ./...', 'cargo test', 'node --test a.test.cjs', 'python -m pytest', 'python.exe -m unittest discover -s tests', 'python ./tests/test_calc.py', 'py -m unittest', 'npm.cmd test', 'node.exe --test', 'pnpm.cmd run test']) {
      expect(classifyCommand(c), c).toBe('test')
    }
    for (const c of ['npm run build', 'pnpm typecheck', 'npx tsc --noEmit', 'cargo check', 'ruff check .', 'go vet ./...']) {
      expect(classifyCommand(c), c).toBe('build')
    }
    expect(classifyCommand('cd web && npm test')).toBe('test')
    expect(classifyCommand('npm install; npm run lint')).toBe('build')
    for (const c of ['npm install', 'git status', 'node server.js', 'npm run dev', 'echo test', 'node -e "1" --test', 'node script.js --test']) {
      expect(classifyCommand(c), c).toBe('other')
    }
  })
})

describe('Browser addresses', () => {
  it('opens local servers over http and paths as files', () => {
    expect(normalizeBrowserUrl('localhost:5173')).toBe('http://localhost:5173')
    expect(normalizeBrowserUrl('127.0.0.1:8000/app')).toBe('http://127.0.0.1:8000/app')
    expect(normalizeBrowserUrl('http://0.0.0.0:3000/')).toBe('http://localhost:3000/')
    expect(normalizeBrowserUrl('example.com')).toBe('https://example.com')
    expect(normalizeBrowserUrl('https://example.com/x')).toBe('https://example.com/x')
    expect(normalizeBrowserUrl('')).toBe('about:blank')
    const abs = process.platform === 'win32' ? 'C:\\site\\index.html' : '/site/index.html'
    expect(normalizeBrowserUrl(abs)).toBe(pathToFileURL(abs).href)
  })

  it('tells local pages from others', () => {
    expect(isLocalPageUrl('http://localhost:5173/')).toBe(true)
    expect(isLocalPageUrl('http://127.0.0.1:8000')).toBe(true)
    expect(isLocalPageUrl('http://app.localhost:3000')).toBe(true)
    expect(isLocalPageUrl('file:///C:/site/index.html')).toBe(true)
    expect(isLocalPageUrl('https://example.com')).toBe(false)
    expect(isLocalPageUrl('about:blank')).toBe(false)
  })

  it('finds where a dev server serves from its output', () => {
    const vite = '\u001b[32m  VITE v5.4.0\u001b[39m  ready in 312 ms\n\n  ➜  \u001b[1mLocal\u001b[22m:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[39m\n  ➜  Network: use --host to expose\n'
    expect(findDevServerUrl(vite)).toBe('http://localhost:5173/')
    expect(findDevServerUrl('  ▲ Next.js 14.2.3\n  - Local:        http://localhost:3000\n')).toBe('http://localhost:3000')
    expect(findDevServerUrl('Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...')).toBe('http://localhost:8000/')
    expect(findDevServerUrl('proxy target http://127.0.0.1:9000\nServer running at http://localhost:4000.')).toBe(
      'http://localhost:4000'
    )
    expect(findDevServerUrl('compiled successfully')).toBeNull()
  })
})

describe('Whether the changes were checked', () => {
  const codeFile = { filePath: 'C:/p/src/a.ts', displayPath: 'src/a.ts', added: 3, removed: 0, created: true, deleted: false, edits: 1 }
  const docFile = { ...codeFile, filePath: 'C:/p/README.md', displayPath: 'README.md' }

  it('coalesces only equivalent unfiltered Python unittest discoveries', () => {
    const run = { command: 'python -m unittest discover', kind: 'test' as const, status: 'failed' as const, exitCode: 1 }
    const pass = { ...run, status: 'passed' as const, exitCode: 0 }
    for (const command of ['python -m unittest -v', 'python -m unittest', 'python -m unittest discover -q']) {
      expect(computeVerification([codeFile], [run, { ...pass, command }], [], []), command).toBe('verified')
    }
    for (const command of ['python -m unittest -k small', 'python -m unittest discover -s tests',
      'python -m unittest tests.test_x -v', 'python3 -m unittest', 'py -m unittest', 'python -m unittest -f']) {
      expect(computeVerification([codeFile], [run, { ...pass, command }], [], []), command).toBe('failing')
    }
  })

  it('keeps suites separate, discards stale passes and never credits an unfinished or masked exit', () => {
    const pass = { command: 'npm test', kind: 'test' as const, status: 'passed' as const, exitCode: 0 }
    const fail = { ...pass, command: 'npm run test', status: 'failed' as const, exitCode: 1 }
    expect(computeVerification([codeFile], [fail, pass], [], [])).toBe('verified')
    expect(computeVerification([codeFile], [fail, { ...pass, cwd: 'other' }], [], [])).toBe('failing')
    expect(computeVerification([codeFile], [{ ...pass, stale: true }], [], [])).toBe('unverified')
    expect(computeVerification([codeFile], [pass, { ...pass, status: 'running', exitCode: null }], [], [])).toBe('unverified')
    for (const cmd of ['npm test; exit 0', 'npm test | echo ok', 'npm test --help', 'npm test --watch', 'pytest --co', 'npm test -- --listTests', 'node -e "process.exit(0)" --test', 'npm test --dry-run']) {
      expect(computeVerification([codeFile], [{ ...pass, command: cmd }], [], []), cmd).toBe('unverified')
    }
    expect(computeVerification([], [fail], [], [])).toBe('failing')
    expect(computeVerification([codeFile], [], [], [{ url: 'http://localhost/', stale: true, title: '', errors: [], source: 'agent' }])).toBe('unverified')
  })

  it('does not certify an empty or wholly skipped test run just because it exited zero', () => {
    const command = 'node --test'
    for (const output of ['# tests 0\n# pass 0', 'ℹ tests 3\nℹ pass 0\nℹ skipped 3', 'Ran 0 tests in 0.000s\nOK', 'No tests found, exiting with code 0']) {
      expect(reportsEmptyTestRun(command, output), output).toBe(true)
    }
    for (const output of ['# tests 10\n# pass 10', 'ℹ pass 1', 'Ran 3 tests in 0.000s', 'assertions ok']) {
      expect(reportsEmptyTestRun(command, output), output).toBe(false)
    }
    expect(computeVerification([codeFile], [{ command, kind: 'test', status: 'passed', exitCode: 0, emptySuite: true }], [], [])).toBe('unverified')
  })

  it('requires the changed projects to be covered, not just a green sibling folder', () => {
    const source = { ...codeFile, displayPath: 'shop/api/src/a.ts' }
    const page = { ...codeFile, displayPath: 'shop/web/index.ts' }
    const test = (cwd?: string) => ({ command: 'npm.cmd test', kind: 'test' as const, status: 'passed' as const, exitCode: 0, cwd })
    expect(computeVerification([source], [test('shop/api2')], [], [])).toBe('unverified')
    expect(computeVerification([source], [test('shop/api')], [], [])).toBe('verified')
    expect(computeVerification([source, page], [test('shop/api')], [], [])).toBe('unverified')
    expect(computeVerification([source, page], [test('shop/api'), test('shop/web')], [], [])).toBe('verified')
    expect(computeVerification([source, page], [test('shop')], [], [])).toBe('verified')
    expect(computeVerification([source, page], [test()], [], [])).toBe('verified')
    expect(computeVerification([source], [], [{ cwd: 'shop/web', label: 'Lint', command: 'npm run lint', ok: true, phase: 'passed', outcome: 'ok' }], [])).toBe('unverified')
  })

  it('counts the latest result of each test, build, check and local page', () => {
    expect(computeVerification([docFile], [], [], [])).toBe('not-needed')
    expect(computeVerification([codeFile], [], [], [])).toBe('unverified')
    // Commands that are neither tests nor builds prove nothing
    expect(
      computeVerification([codeFile], [{ command: 'node app.js', kind: 'other', status: 'passed', exitCode: 0 }], [], [])
    ).toBe('unverified')
    const failedThenFixed = [
      { command: 'npm test', kind: 'test' as const, status: 'failed' as const, exitCode: 1 },
      { command: 'npm test', kind: 'test' as const, status: 'passed' as const, exitCode: 0 }
    ]
    expect(computeVerification([codeFile], failedThenFixed, [], [])).toBe('verified')
    expect(
      computeVerification([codeFile], failedThenFixed, [], [
        { url: 'http://localhost:5173/', title: 'App', errors: ['Uncaught TypeError: x'], source: 'auto' }
      ])
    ).toBe('failing')
    // Remote pages are not the project's
    expect(
      computeVerification([codeFile], [], [], [{ url: 'https://example.com', title: '', errors: ['x'], source: 'agent' }])
    ).toBe('unverified')
    expect(describeRunVerification({ verification: 'failing' })).toBe('还有没通过的测试或检查')
  })
})

// =============================================================================================
// In the agent loop
// =============================================================================================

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

function calls(nonce: string, list: Array<[id: string, name: string, args: Record<string, unknown>]>): string {
  const body = list
    .map(
      ([id, name, args]) =>
        `<ag:call:${nonce} id="${id}" name="${name}"><ag:args:${nonce}>${JSON.stringify(args)}</ag:args:${nonce}></ag:call:${nonce}>`
    )
    .join('\n')
  return `<ag:batch:${nonce}>\n${body}\n</ag:batch:${nonce}>`
}

function reply(text: string): RawStreamChunk[] {
  return [
    { type: 'text_delta', delta: text },
    { type: 'turn_complete', finishReason: 'stop' }
  ]
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

const finishedRuns = (events: AgentStreamEvent[]): number =>
  events.filter((e) => e.type === 'run:status' && !e.running).length

function reports(messages: ChatMessageRecord[]): RunReportInfo[] {
  return messages
    .filter((m) => m.role === 'system')
    .flatMap((m) => m.toolCalls ?? [])
    .filter((t) => t.name === RUN_REPORT_CARD_NAME && t.runReport)
    .map((t) => t.runReport!)
}

function pageCards(messages: ChatMessageRecord[]): AutoCheckCardInfo[] {
  return messages
    .filter((m) => m.role === 'system')
    .flatMap((m) => m.toolCalls ?? [])
    .filter((t) => t.name === AUTO_CHECK_CARD_NAME && t.autoCheck?.kind === 'page')
    .map((t) => t.autoCheck!)
}

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

/** A browser whose pages show the errors `errorsFor` returns for their URL. */
class FakeBrowser implements IBrowserController {
  public readonly navigations: string[] = []
  private readonly current = new Map<string, string>()

  constructor(private readonly errorsFor: (url: string) => string[]) {}

  private page(url: string): BrowserActionSnapshot {
    return {
      url,
      title: url.startsWith('file:') ? 'Local page' : 'Dev app',
      interactiveElements: [],
      textExcerpt: 'Hello',
      captchaDetected: false,
      consoleErrors: this.errorsFor(url)
    }
  }

  async navigate(sessionId: string, url: string): Promise<BrowserActionSnapshot> {
    this.navigations.push(url)
    this.current.set(sessionId, url)
    return this.page(url)
  }

  async snapshot(sessionId: string): Promise<BrowserActionSnapshot> {
    return this.page(this.current.get(sessionId) ?? 'about:blank')
  }

  click(sessionId: string): Promise<BrowserActionSnapshot> {
    return this.snapshot(sessionId)
  }

  fill(sessionId: string): Promise<BrowserActionSnapshot> {
    return this.snapshot(sessionId)
  }

  scroll(sessionId: string): Promise<BrowserActionSnapshot> {
    return this.snapshot(sessionId)
  }

  async captureScreenshot(_sessionId: string, savePath: string): Promise<{ savedPath: string }> {
    mkdirSync(dirname(savePath), { recursive: true })
    writeFileSync(savePath, PNG_1PX)
    return { savedPath: savePath }
  }

  async closeSession(): Promise<void> {}
}

describe('Run report and page check in the agent loop', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  })

  function setup(responder: MockTurnResponder, browser?: IBrowserController, verificationWaitMs?: number) {
    const root = makeTempDir('gda-report-')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    const bridge = createGeminiBridgeSuite({ mockMode: true, persistence: { loadPolicy: () => FAST_POLICY } })
    bridge.transport.setMockTurnResponder(responder)
    const runtime = new DesktopAgentRuntime({
      dataDir: join(root, 'data'),
      defaultWorkspacePath: ws,
      transport: bridge.transport,
      browserController: browser ?? bridge.browserController,
      customHomeDir: root,
      transportRetryDelayMs: 5,
      verificationWaitMs,
      pageCheckSettleMs: 5
    })
    const events: AgentStreamEvent[] = []
    runtime.subscribeStreamEvents((e) => events.push(e))
    cleanups.push(async () => {
      await runtime.shutdown()
      bridge.dispose()
    })
    return { runtime, ws, events, bridge }
  }

  it.each(['做', '写', '创建', '生成', '新建'])('requires evidence even for “%s一个” when a model claims success', async verb => {
    let turns = 0
    const { runtime, ws, events } = setup(({ text }) => {
      if (++turns === 1) return reply(calls(nonceOf(text), [['w', 'write_file', {
        Path: 'sum.cjs', Content: 'module.exports = (a,b) => a-b'
      }]]))
      return reply('已完成，测试通过。')
    })
    writeFileSync(join(ws, 'proof.test.cjs'), "require('node:assert').equal(require('./sum.cjs')(40,2), 42)")
    const conv = await runtime.createConversation({ mode: 'goal', workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '帮我' + verb + '一个加法函数，保存为 sum.cjs，并运行 node --test。' })
    await waitFor(() => finishedRuns(events) >= 1, 'missing evidence')
    expect(turns).toBe(4)
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'paused' }))
    expect(reports(runtime.store.listMessages(conv.id))[0]).toMatchObject({ outcome: 'paused', verification: 'unverified' })
  })

  it.each(['absent', 'wrong path', 'wrong content', 'correct'])('checks a concrete requested artifact: %s', async scenario => {
    let turns = 0
    const { runtime, ws, events } = setup(({ text }) => {
      if (++turns === 1 && scenario !== 'absent') return reply(calls(nonceOf(text), [['w', 'write_file', {
        Path: scenario === 'wrong path' ? 'other.txt' : 'result.txt', Content: scenario === 'wrong content' ? '41' : '42\n'
      }]]))
      return reply('已完成。')
    })
    if (scenario === 'absent') writeFileSync(join(ws, 'result.txt'), '41')
    const conv = await runtime.createConversation({ mode: 'goal', workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '帮我做一个结果文件 result.txt，内容为 42。' })
    await waitFor(() => finishedRuns(events) >= 1, 'artifact verification')
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: scenario === 'correct' ? 'finished' : 'paused' }))
    if (scenario !== 'correct') expect(reports(runtime.store.listMessages(conv.id))[0]).toMatchObject({ outcome: 'paused', verification: 'unverified' })
  })

  it.each(['pending', 'user-stop', 'disabled', 'unknown', 'signed-out', 'outside', 'console-error',
    'no-recovery', 'with-attachment', 'still-pending', 'edited-login'] as const)(
    'bound local preview: only the proven unsent text gets another login check (%s)', async scenario => {
      const browser = new FakeBrowser(() => scenario === 'console-error' ? ['page error'] : [])
      const prompts: string[] = []
      let checks = 0
      const { runtime, ws, events, bridge } = setup(({ text }) => {
        prompts.push(text)
        const turn = prompts.length
        const n = nonceOf(text)
        if (turn === 1) return reply(calls(n, [
          ['w', 'write_file', { Path: 'index.html', Content: '<input id="q"><button>Save</button>' }],
          ['b', 'browser_navigate', { url: scenario === 'outside' ? 'https://example.org/' : pathToFileURL(join(ws,'index.html')).href }],
          ['f', 'browser_fill', { selectorOrRef: '#q', value: 'single-entry' }],
          ['c', 'browser_click', { selectorOrRef: 'button' }],
          ['s', 'browser_snapshot', {}],
          ['p', 'browser_screenshot', {}]
        ]))
        if (turn === 2 && scenario !== 'with-attachment') {
          return reply(calls(n, [['doc', 'write_file', { Path: 'README.md', Content: 'Saved once.' }]]))
        }
        if (turn === 3 && scenario === 'no-recovery') return [
          { type:'error', code:'NETWORK_ERROR', message:'silent', delivered:true, recoverable:true, confirmedStall:true }]
        if (turn <= 3 || scenario === 'still-pending') return [
          { type:'error', code:'AUTH_REQUIRED', recoverable:false,
            ...(scenario === 'unknown' ? {} : { delivered:false }),
            message:scenario === 'signed-out' ? LOGIN_NEEDED : LOGIN_UNCONFIRMED }]
        return reply('Checked the form once.')
      }, browser)
      const auth = bridge.transport.checkAccountAuth.bind(bridge.transport)
      bridge.transport.checkAccountAuth = async id => {
        checks++
        if (scenario === 'edited-login') await runtime.updateAutoCheckSettings({ autoResumeGoals:false })
        return auth(id)
      }
      if (scenario === 'disabled') await runtime.updateAutoCheckSettings({ autoResumeGoals:false })
      const conv = await runtime.createConversation({ mode:'goal', workspacePath:ws, model:'4-neon@low' })
      await runtime.sendUserMessage({ conversationId:conv.id,
        text:'做一个本地网页，用内置浏览器打开并填写表单、点击提交。' + (scenario === 'user-stop' ? '出错就停止。' : '') })
      await waitFor(() => finishedRuns(events) === 1,'local preview login preflight')
      const messages = runtime.store.listMessages(conv.id)
      const records = messages.flatMap(m => m.toolCalls ?? [])
      for (const name of ['browser_fill','browser_click','browser_screenshot']) {
        expect(records.filter(t => t.name === name && t.status === 'done')).toHaveLength(1)
      }
      expect(prompts.every(t => !t.includes('[Goal Recovery]'))).toBe(true)
      expect(messages.filter(m => m.role === 'user')).toHaveLength(1)
      const retry = scenario === 'pending' || scenario === 'still-pending'
      expect(checks).toBe(retry || scenario === 'edited-login' ? 1 : 0)
      expect(prompts).toHaveLength(retry ? 4 : scenario === 'with-attachment' ? 2 : 3)
      if (retry) expect(prompts[3]).toBe(prompts[2])
      if (scenario === 'pending') {
        expect(reports(messages)[0]).toMatchObject({
          outcome:'finished', budget:{webSends:3}, browserCheck:{met:true, clicks:1, fills:1} })
      } else expect(reports(messages)[0]?.outcome).not.toBe('finished')
    }, 60_000
  )

  it('a green page cannot verify a failed goal with a stale requested test', async () => {
    if (process.platform !== 'win32') return
    let turn = 0
    const { runtime, ws, events } = setup(({ text }) => {
      const n = nonceOf(text)
      if (++turn === 1) return reply(calls(n, [
        ['w', 'write_file', { Path:'core.test.cjs', Content:"require('node:test')('ok',()=>require('node:assert').ok(true))" }],
        ['check', 'run_command', {CommandLine:'node --test',WaitMsBeforeAsync:30000}]
      ]))
      if (turn === 2) return reply(calls(n, [
        ['page', 'write_file', {Path:'index.html', Content:'<h1>ready</h1>'}],
        ['view', 'browser_navigate', {url:pathToFileURL(join(ws,'index.html')).href}]
      ]))
      return [{type:'error',code:'AUTH_REQUIRED',message:LOGIN_NEEDED,delivered:false,recoverable:false}]
    }, new FakeBrowser(() => []))
    const conv = await runtime.createConversation({ workspacePath:ws, mode:'goal' })
    await runtime.sendUserMessage({ conversationId:conv.id, text:'实现本地网页，执行 node --test。用内置浏览器打开 index.html。' })
    await waitFor(() => finishedRuns(events) === 1,'failed after preview',50_000)
    const [report] = reports(runtime.store.listMessages(conv.id))
    expect(report).toMatchObject({outcome:'failed',commands:[{status:'passed',stale:true}],pages:[{errors:[]}]})
    expect(report?.verification).toBe('unverified')
    expect(report?.missingEvidence).toMatch(/指定命令/)
  },60_000)

  it('a different green command does not prove the named test ran', async () => {
    let turns = 0
    const { runtime, ws, events } = setup(({ text }) => {
      if (++turns === 1) return reply(calls(nonceOf(text), [['test', 'run_command', {
        Cwd: '.', CommandLine: 'node verify.cjs', WaitMsBeforeAsync: 30000, toolSummary: 'test'
      }]]))
      return reply('测试通过。')
    })
    writeFileSync(join(ws, 'verify.cjs'), "require('node:assert').ok(true)")
    const conv = await runtime.createConversation({ mode: 'goal', workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '请执行 node --test。' })
    await waitFor(() => finishedRuns(events) >= 1, 'named test')
    expect(reports(runtime.store.listMessages(conv.id))[0]).toMatchObject({
      outcome: 'paused', verification: 'unverified', commands: [{ command: 'node verify.cjs', exitCode: 0 }]
    })
  }, 60_000)

  it('reports the files with their net line counts and the commands with their results', async () => {
    let turn = 0
    const { runtime, ws, events } = setup(({ text }) => {
      turn++
      const n = nonceOf(text)
      switch (turn) {
        case 1:
          return reply(
            `Writing it.\n${calls(n, [
              ['w1', 'write_file', { Path: 'lib/math.cjs', Content: 'exports.add = function (a, b) {\n  return a+b\n}\n' }],
              [
                'w2',
                'write_file',
                {
                  Path: 'math.test.cjs',
                  Content: "const test = require('node:test')\nconst assert = require('node:assert')\ntest('add', () => assert.equal(require('./lib/math.cjs').add(1, 2), 3))\n"
                }
              ]
            ])}`
          )
        case 2:
          return reply(
            `Tidying.\n${calls(n, [['e1', 'edit_file', { Path: 'lib/math.cjs', Target: 'return a+b', Replacement: 'return a + b' }]])}`
          )
        case 3:
          return reply(
            `Testing.\n${calls(n, [
              ['c1', 'run_command', { CommandLine: 'node --test math.test.cjs', WaitMsBeforeAsync: 60000, toolSummary: 'test' }],
              ['c2', 'run_command', { CommandLine: 'node -e "process.exit(3)"', WaitMsBeforeAsync: 60000, toolSummary: 'fail' }]
            ])}`
          )
        default:
          return reply('Done: add() with a test.')
      }
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write add' })
    await waitFor(() => finishedRuns(events) >= 1, 'run end', 90_000)

    expect(readFileSync(join(ws, 'lib', 'math.cjs'), 'utf8')).toContain('return a + b')
    const messages = runtime.store.listMessages(conv.id)
    const [report] = reports(messages)
    expect(report).toBeDefined()
    expect(report!.outcome).toBe('finished')
    // Two edits of one new file count once, as the file's net change
    expect(report!.files.map((f) => [f.displayPath, f.created, f.added, f.removed, f.edits])).toEqual([
      ['lib/math.cjs', true, 3, 0, 2],
      ['math.test.cjs', true, 3, 0, 1]
    ])
    expect(report!.totalAdded).toBe(6)
    expect(report!.commands).toHaveLength(2)
    expect(report!.commands[0]).toEqual({ command: 'node --test math.test.cjs', kind: 'test', status: 'passed', exitCode: 0 })
    expect(report!.commands[1]).toMatchObject({ kind: 'other', status: 'failed' })
    expect(report!.commands[1]!.exitCode).not.toBe(0)
    // The test passed; the other failing command proves nothing either way
    expect(report!.verification).toBe('verified')
    const reportMessage = messages.find((m) => m.toolCalls?.[0]?.name === RUN_REPORT_CARD_NAME)!
    expect(reportMessage.content).toBe('完工报告：改了 2 个文件（+6 −0），跑了 2 个命令，测试通过')
    // Posted before the run is reported as finished
    const reportEvent = events.findIndex(
      (e) => e.type === 'message:created' && e.message.toolCalls?.[0]?.name === RUN_REPORT_CARD_NAME
    )
    const endEvent = events.findIndex((e) => e.type === 'run:status' && !e.running)
    expect(reportEvent).toBeGreaterThanOrEqual(0)
    expect(reportEvent).toBeLessThan(endEvent)

    // A run that changes nothing and runs nothing gets no report
    turn = 99
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'thanks' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(reports(runtime.store.listMessages(conv.id))).toHaveLength(1)
  }, 120_000)

  it('rechecks the final edit, waiting for the real background result instead of claiming the earlier pass', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      const test = (id: string, wait: number) => reply(calls(n, [[id, 'run_command', {
        CommandLine: 'node verify.cjs', WaitMsBeforeAsync: wait, toolSummary: 'verify'
      }]]))
      switch (prompts.length) {
        case 1: return test('before', 10000)
        case 2: return reply(calls(n, [['edit', 'edit_file', { Path: 'main.cjs', Target: 'true', Replacement: '1' }]]))
        case 3: return reply('I have finished. Test passed.')
        case 4: return test('after', 500)
        default: return reply('It is done.')
      }
    })
    writeFileSync(join(ws, 'main.cjs'), 'module.exports = true\n')
    writeFileSync(join(ws, 'verify.cjs'), [
      "const value = require('./main.cjs')",
      "require('node:assert').ok(value)",
      "setTimeout(() => console.log('checked-value=' + value), value === 1 ? 1800 : 0)"
    ].join('\n'))
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Update main.cjs and run the tests.' })
    await waitFor(() => finishedRuns(events) >= 1, 'verification ended', 90_000)
    const [report] = reports(runtime.store.listMessages(conv.id))
    expect(prompts[3]).toContain('[Completion Check]')
    expect(prompts.filter(p => p.includes('[Completion Check]'))).toHaveLength(1)
    expect(prompts.at(-1)).toContain('[Background Task Finished]')
    expect(prompts.at(-1)).toContain('checked-value=1')
    expect(report?.outcome).toBe('finished')
    expect(report?.commands).toMatchObject([{ status: 'passed', stale: true }, { status: 'passed', exitCode: 0 }])
    expect(report?.verification).toBe('verified')
  }, 120_000)

  it('requires the agent to test the correct directory after a green result in a sibling', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) return reply(calls(n, [['edit', 'edit_file', { Path: 'api/calc.cjs', Target: 'false', Replacement: 'true' }]]))
      if (prompts.length === 2 || prompts.length === 4) {
        const dir = prompts.length === 2 ? 'api2' : 'api'
        return reply(calls(n, [[dir, 'run_command', { Cwd: dir, CommandLine: 'node verify.cjs', WaitMsBeforeAsync: 30000, toolSummary: 'check' }]]))
      }
      return reply('Tests passed.')
    })
    for (const dir of ['api', 'api2']) {
      mkdirSync(join(ws, dir))
      writeFileSync(join(ws, dir, 'calc.cjs'), 'module.exports = ' + (dir === 'api2'))
      writeFileSync(join(ws, dir, 'verify.cjs'), "require('node:assert').equal(require('./calc.cjs'), true)")
    }
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Fix api/calc.cjs and run tests.' })
    await waitFor(() => finishedRuns(events) >= 1, 'sibling proof', 90_000)
    expect(prompts[3]).toContain('[Completion Check]')
    const [report] = reports(runtime.store.listMessages(conv.id))
    expect(report?.commands).toMatchObject([{ cwd: 'api2', status: 'passed' }, { cwd: 'api', status: 'passed' }])
    expect(report).toMatchObject({ verification: 'verified', outcome: 'finished' })
  }, 120_000)

  it.each([false, true])('reconnects a slow background test to its report without duplication (progress notice: %s)', async progress => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) return reply(calls(n, [['fix', 'edit_file', { Path: 'main.cjs', Target: 'false', Replacement: 'true' }]]))
      if (prompts.length === 2) return reply(calls(n, [['verify', 'run_command', {
        CommandLine: 'node verify.cjs', WaitMsBeforeAsync: 500, toolSummary: 'slow check',
        ...(progress ? { NotificationTimeoutSeconds: 1 } : {})
      }]]))
      return reply('Done.')
    }, undefined, 40)
    writeFileSync(join(ws, 'main.cjs'), 'module.exports = false\n')
    writeFileSync(join(ws, 'verify.cjs'), "require('node:assert').ok(require('./main.cjs')); setTimeout(()=>console.log('slow-green'),2200)")
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Fix the helper and run the tests.' })
    await waitFor(() => finishedRuns(events) >= 1, 'paused while waiting', 80_000)
    const first = reports(runtime.store.listMessages(conv.id))[0]!
    expect(first).toMatchObject({ outcome: 'paused', verification: 'unverified', commands: [{ status: 'running' }] })
    const expected = progress ? 3 : 2
    await waitFor(() => finishedRuns(events) >= expected, 'late verified result', 30_000)
    const history = reports(runtime.store.listMessages(conv.id))
    expect(history).toHaveLength(expected)
    for (const pending of history.slice(0, -1)) {
      expect(pending).toMatchObject({ outcome: 'paused', verification: 'unverified', commands: [{ status: 'running' }] })
    }
    expect(history.at(-1)).toMatchObject({ outcome: 'finished', verification: 'verified',
      files: [{ displayPath: 'main.cjs' }], commands: [{ status: 'passed', exitCode: 0 }] })
    expect(prompts.at(-1)).toContain('slow-green')
    expect(runtime.taskManager.listTasks(conv.id)).toHaveLength(1)
  }, 120_000)

  it('never wakes a stopped agent from a late test completion or still-running timer', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      if (prompts.length !== 1) return reply('Finished.')
      return reply(calls(nonceOf(text), [['slow', 'run_command', {
        CommandLine: 'node verify.cjs', WaitMsBeforeAsync: 500, NotificationTimeoutSeconds: 1, toolSummary: 'slow test'
      }]]))
    })
    writeFileSync(join(ws, 'verify.cjs'), "setTimeout(()=>console.log('late-green'),2400)")
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Fix the issue and run the tests.' })
    await waitFor(() => prompts.length === 2 && runtime.taskManager.listTasks(conv.id)[0]?.status === 'running',
      'test promoted to background', 60_000)
    await runtime.abortConversation(conv.id)
    const id = runtime.taskManager.listTasks(conv.id)[0]!.taskId
    await runtime.taskManager.waitForChecks([id], new AbortController().signal, 20_000)
    expect(runtime.taskManager.getTask(id)?.status).not.toBe('running')
    expect(runtime.store.listMessages(conv.id).filter(m => m.role === 'system' && m.content.includes('[Background Task'))).toHaveLength(0)
    expect(prompts).toHaveLength(2)
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'stopped' }))
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'New unrelated question.' })
    await waitFor(() => prompts.length >= 3, 'normal send after stop')
    expect(prompts[2]).not.toContain('late-green')
  }, 100_000)

  it('does not label a red run done just because the assistant said it passed', async () => {
    let turn = 0
    const { runtime, ws, events } = setup(({ text }) => {
      if (turn++) return reply('Done, passed.')
      return reply(calls(nonceOf(text), [['bad', 'run_command', {
        CommandLine: 'node verify.cjs', WaitMsBeforeAsync: 10000, toolSummary: 'verify'
      }]]))
    })
    writeFileSync(join(ws, 'verify.cjs'), "require('node:assert').strictEqual(4+5, 10)\n")
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '修复程序，再跑测试。' })
    await waitFor(() => finishedRuns(events) >= 1, 'bad verification', 90_000)
    const messages = runtime.store.listMessages(conv.id)
    expect(reports(messages)[0]).toMatchObject({ outcome: 'paused', verification: 'failing' })
    expect(messages.at(-1)?.content).toMatch(/^暂停时的进度：.*测试没通过/)
    expect(turn).toBe(4)
  }, 120_000)

  it('opens the changed page after the reply, hands errors back with a screenshot, and checks the fix', async () => {
    const prompts: Array<{ text: string; images: string[] }> = []
    let ws = ''
    const browser = new FakeBrowser(() => {
      const script = readFileSync(join(ws, 'app.js'), 'utf8')
      return script.includes('missingFn(') ? ['Uncaught ReferenceError: missingFn is not defined (app.js:1)'] : []
    })
    const ctx = setup(({ text, attachments }) => {
      prompts.push({ text, images: (attachments ?? []).map((a) => a.filePath) })
      const n = nonceOf(text)
      switch (prompts.length) {
        case 1:
          return reply(
            `Building the page.\n${calls(n, [
              ['w1', 'write_file', { Path: 'index.html', Content: '<!doctype html>\n<title>Demo</title>\n<script src="app.js"></script>\n' }],
              ['w2', 'write_file', { Path: 'app.js', Content: 'missingFn()\n' }]
            ])}`
          )
        case 2:
          return reply('Done: the page is ready.')
        case 3:
          return reply(
            `Fixing.\n${calls(n, [['e1', 'edit_file', { Path: 'app.js', Target: 'missingFn()', Replacement: "console.log('ok')" }]])}`
          )
        default:
          return reply('Fixed the page error.')
      }
    }, browser)
    ws = ctx.ws
    const { runtime, events } = ctx
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'make a page' })
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    const pageUrl = pathToFileURL(join(ws, 'index.html')).href
    expect(browser.navigations).toEqual([pageUrl, pageUrl])
    expect(prompts).toHaveLength(4)
    expect(prompts[2]!.text).toContain('[Page Check]')
    expect(prompts[2]!.text).toContain('missingFn is not defined')
    expect(prompts[2]!.text).toContain('fix round 1 of 2')
    // The screenshot goes to the model with the errors
    expect(prompts[2]!.images).toHaveLength(1)
    expect(prompts[2]!.images[0]).toMatch(/page-check-.*\.png$/)

    const messages = runtime.store.listMessages(conv.id)
    const cards = pageCards(messages)
    expect(cards.map((c) => c.phase)).toEqual(['failed', 'passed'])
    expect(cards[0]!.followUp).toEqual({ kind: 'fixing', round: 1, maxRounds: 2 })
    expect(describeAutoCheckOutcome(cards[0]!)).toContain('网页有 1 个报错')
    expect(describeAutoCheckOutcome(cards[1]!)).toBe('网页打开正常，没有报错')
    for (const c of cards) expect(existsSync(c.screenshotPath!)).toBe(true)
    // The card shows the screenshot
    const cardView = messages.flatMap((m) => m.toolCalls ?? []).find((t) => t.autoCheck?.kind === 'page')!
    expect(cardView.images).toEqual([cards[0]!.screenshotPath])

    const [report] = reports(messages)
    expect(report!.pages).toHaveLength(1)
    expect(report!.pages[0]).toMatchObject({ url: pageUrl, errors: [], source: 'auto' })
    expect(report!.screenshots).toHaveLength(2)
    expect(report!.verification).toBe('verified')
  }, 120_000)

  it('stops when the errors stay the same, and later counts them as already there', async () => {
    let turn = 0
    const browser = new FakeBrowser((url) => (url.startsWith('file:') ? ['Uncaught TypeError: x is undefined'] : []))
    const { runtime, ws, events } = setup(({ text }) => {
      turn++
      const n = nonceOf(text)
      switch (turn) {
        case 1:
          return reply(`Page.\n${calls(n, [['w1', 'write_file', { Path: 'index.html', Content: '<p>one</p>\n' }]])}`)
        case 4:
          return reply(`Again.\n${calls(n, [['e2', 'edit_file', { Path: 'index.html', Target: 'one', Replacement: 'two' }]])}`)
        default:
          return reply('Done.')
      }
    }, browser)
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'page' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')
    // Reply, fix round 1 that changed nothing, then it gives up
    expect(turn).toBe(3)
    let cards = pageCards(runtime.store.listMessages(conv.id))
    expect(cards.map((c) => c.followUp?.kind)).toEqual(['fixing', 'gave-up'])
    expect(describeAutoCheckOutcome(cards[1]!)).toContain('网页有 1 个报错')

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'change the text' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(turn).toBe(5)
    cards = pageCards(runtime.store.listMessages(conv.id))
    expect(cards[2]!.followUp).toEqual({ kind: 'pre-existing' })
    expect(describeAutoCheckOutcome(cards[2]!)).toContain('不算这次的新问题')
  }, 120_000)

  it('does not certify a direct local browser form on just a successful navigation', async () => {
    let turn = 0, reminders = 0
    const { runtime, ws, events } = setup(({ text }) => {
      if (text.includes('[Browser Check]')) reminders++
      if (turn++ === 0) return reply(calls(nonceOf(text), [
        ['w', 'write_file', { Path: 'index.html', Content: '<input><button>submit</button>' }],
        ['n', 'browser_navigate', { url: 'http://localhost:5173/' }],
        ['s', 'browser_snapshot', {}]
      ]))
      return reply('已完成，界面已检查。')
    }, new FakeBrowser(() => []))
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id,
      text: '实现库存页面。内置浏览器打开 index.html，填写数量并实际提交，核对库存。' })
    await waitFor(() => finishedRuns(events) === 1, 'direct browser proof run')
    const [r] = reports(runtime.store.listMessages(conv.id))
    expect(reminders).toBeGreaterThan(0)
    expect(reminders).toBeLessThanOrEqual(2)
    expect(r).toMatchObject({ outcome: 'paused',
      browserCheck: { required: 'form', met: false, visited: true, fills: 0, clicks: 0 } })
    expect(r!.verification).not.toBe('verified')
  }, 65_000)

  it.each(['repair','ignore','edit-after','outside','snapshot'] as const)(
    'explicit browser form check cannot be replaced by a screenshot or a green claim: %s', async scenario => {
      let turn = 0, reminders = 0, checks = 0
      const browser = new FakeBrowser(() => [])
      const { runtime, ws, events } = setup(({ text }) => {
        const n = nonceOf(text)
        turn++
        if (text.includes('[Browser Check]')) reminders++
        const exercise = (url = 'http://localhost:5173/'): Array<[string,string,Record<string, unknown>]> => [
          ['b', 'browser_navigate', { url }],
          ['f', 'browser_fill', { selectorOrRef: '#qty', value: 'private-value' }],
          ['c', 'browser_click', { selectorOrRef: '#save' }]
        ]
        if (turn === 1) {
          const start: Array<[string,string,Record<string, unknown>]> = [
            ['w', 'write_file', { Path: 'index.html', Content: '<input id="qty"><button id="save">ok</button>' }]
          ]
          if (scenario === 'edit-after') start.push(...exercise(), ['later','write_file',{Path:'app.js',Content:'const changed=true'}])
          else if (scenario === 'outside') start.push(...exercise('https://example.org/'))
          else if (scenario === 'snapshot') start.push(['b', 'browser_navigate', {url:'http://localhost:5173/'}],['snap','browser_snapshot',{}])
          else start.push(['b', 'browser_navigate', {url:'http://localhost:5173/'}], ['c','browser_click',{}])
          return reply(calls(n,start))
        }
        if (scenario === 'repair' && reminders && !checks++) return reply(calls(n, exercise()))
        return reply('Done. I tested everything.')
      }, browser)
      const conv = await runtime.createConversation({ workspacePath: ws })
      await runtime.sendUserMessage({ conversationId: conv.id, text:'实现页面，用受控浏览器打开并填写表单、点击提交，检查结果。' })
      await waitFor(() => finishedRuns(events) === 1, 'UI proof run')
      const [r] = reports(runtime.store.listMessages(conv.id))
      expect(reminders).toBeGreaterThan(0)
      expect(reminders).toBeLessThanOrEqual(2)
      expect(JSON.stringify(r!.browserCheck)).not.toContain('private-value')
      if (scenario === 'repair') {
        expect(r).toMatchObject({ outcome:'finished', verification:'verified',
          browserCheck:{ required:'form', met:true, clicks:1, fills:1 } })
        expect(describeRunVerification(r!)).toContain('表单')
      } else {
        expect(r).toMatchObject({ outcome:'paused', browserCheck:{ required:'form', met:false } })
        expect(r!.verification).not.toBe('verified')
        expect(describeRunVerification(r!)).toContain('浏览器')
      }
    }, 65_000
  )

  it("checks the local page the agent opened itself, and nothing when it is turned off", async () => {
    let turn = 0
    const browser = new FakeBrowser(() => [])
    const { runtime, ws, events } = setup(({ text }) => {
      turn++
      const n = nonceOf(text)
      if (turn === 1 || turn === 3) {
        return reply(
          `Change.\n${calls(n, [
            ['w', 'write_file', { Path: `src/App${turn}.tsx`, Content: 'export const App = () => null\n' }],
            ['b', 'browser_navigate', { url: 'http://localhost:5173/' }]
          ])}`
        )
      }
      return reply('Done.')
    }, browser)
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'go' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run end')
    // The agent's own visit, then the check after its reply
    expect(browser.navigations).toEqual(['http://localhost:5173/', 'http://localhost:5173/'])
    expect(pageCards(runtime.store.listMessages(conv.id)).map((c) => c.phase)).toEqual(['passed'])
    const [report] = reports(runtime.store.listMessages(conv.id))
    expect(report!.pages.map((p) => [p.url, p.errors.length])).toEqual([['http://localhost:5173/', 0]])

    await runtime.updateAutoCheckSettings({ pageCheck: false })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'again' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run end')
    expect(browser.navigations).toHaveLength(3)
    expect(pageCards(runtime.store.listMessages(conv.id))).toHaveLength(1)
  }, 120_000)
})
