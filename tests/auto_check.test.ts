import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AUTO_CHECK_CARD_NAME,
  describeAutoCheckOutcome,
  type AgentStreamEvent,
  type AutoCheckCardInfo,
  type ChatMessageRecord,
  type RawStreamChunk
} from '@shared/index'
import { createGeminiBridgeSuite, type MockTurnResponder } from '@main/bridge'
import { completionRequest } from '@main/runtime/completion'
import { DesktopAgentRuntime } from '@main/runtime'
import {
  blankJsoncExtras,
  compareWithBaseline,
  describeSyntaxRegression,
  parseCheckOutput,
  planChecksForChanges,
  runCheckPlan,
  type CheckRunResult
} from '@main/tools/codeChecks'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
}

const hasPython = ['python', 'python3'].some((cmd) => {
  const res = spawnSync(cmd, ['-I', '-c', 'import sys;print(sys.version_info[0])'], { encoding: 'utf8' })
  return res.status === 0 && res.stdout.trim() === '3'
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore transient Windows locks
    }
  }
})

describe('Syntax check after each edit', () => {
  it('reports a TypeScript edit that breaks the syntax, with the line', async () => {
    const before = 'export function add(a: number, b: number) {\n  return a + b\n}\n'
    const after = 'export function add(a: number, b: number) {\n  return a + b\n\nexport const x = 1\n'
    const note = await describeSyntaxRegression('C:/p/src/math.ts', before, after)
    expect(note).toContain('Syntax check (TypeScript)')
    expect(note).toMatch(/math\.ts has \d+ syntax error/)
    expect(note).toMatch(/line \d+/)
  })

  it('stays quiet for valid code, TSX, and files that were already broken the same way', async () => {
    expect(await describeSyntaxRegression('a.ts', null, 'export const a: number = 1\n')).toBeNull()
    expect(
      await describeSyntaxRegression('App.tsx', null, 'export const App = () => <div className="x">{1}</div>\n')
    ).toBeNull()
    const broken = 'const a = {\n'
    expect(await describeSyntaxRegression('a.ts', broken, `${broken}// edited\n`)).toBeNull()
    expect(await describeSyntaxRegression('notes.md', null, '# {{{ not checked')).toBeNull()
  })

  it('flags TypeScript-only syntax in a .js file', async () => {
    const note = await describeSyntaxRegression('util.js', 'export const a = 1\n', 'export const a: number = 1\n')
    expect(note).toContain('Syntax check (JavaScript)')
  })

  it('checks JSON strictly, but allows comments and trailing commas in tsconfig and .vscode files', async () => {
    const note = await describeSyntaxRegression('package.json', '{"name": "x"}', '{"name": "x",}')
    expect(note).toContain('Syntax check (JSON)')
    const jsonc = '{\n  // comment\n  "compilerOptions": { "strict": true, },\n}\n'
    expect(await describeSyntaxRegression('tsconfig.json', null, jsonc)).toBeNull()
    expect(await describeSyntaxRegression('C:/p/.vscode/settings.json', null, jsonc)).toBeNull()
    expect(await describeSyntaxRegression('tsconfig.json', null, '{ "a": 1 "b": 2 }')).toContain('JSON')
    // Blanking keeps positions: strings with comment-like text are untouched
    const source = '{"u": "http://x", /* c */ "a": [1,]}'
    expect(blankJsoncExtras(source)).toBe(source.replace('/* c */', ' '.repeat(7)).replace('[1,]', '[1 ]'))
  })

  it('reports broken YAML', async () => {
    const note = await describeSyntaxRegression('ci.yml', 'a: 1\n', 'a: 1\n  b: [\n')
    expect(note).toContain('Syntax check (YAML)')
  })

  it.runIf(hasPython)('reports broken Python through the local interpreter', async () => {
    const note = await describeSyntaxRegression('tool.py', 'def f():\n    return 1\n', 'def f()\n    return 1\n')
    expect(note).toContain('Syntax check (Python)')
    expect(note).toContain('line 1')
    expect(await describeSyntaxRegression('tool.py', null, 'print("ok")\n')).toBeNull()
  })
})

describe('Reading check output', () => {
  it('reads tsc, ESLint, cargo, go, ruff and mypy lines', () => {
    const cwd = process.platform === 'win32' ? 'C:\\proj' : '/proj'
    const output = [
      '> app@1.0.0 typecheck',
      '> tsc --noEmit',
      '',
      "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  Type 'x' is missing the following properties.",
      'src/b.ts(3,1): error TS1005: \'}\' expected.',
      '',
      process.platform === 'win32' ? 'C:\\proj\\src\\c.ts' : '/proj/src/c.ts',
      "  4:7  error    'y' is assigned a value but never used  no-unused-vars",
      '  9:1  warning  Unexpected console statement            no-console',
      '',
      '✖ 2 problems (1 error, 1 warning)',
      'src/main.rs:2:5: error[E0425]: cannot find value `x` in this scope',
      './main.go:7:2: fmt.Printf format %d has arg s of wrong type string',
      'app/tool.py:1:8: F401 [*] `os` imported but unused',
      'app/tool.py:3: error: Incompatible return value type',
      'Found 3 errors in 2 files.'
    ].join('\n')
    const diags = parseCheckOutput(output, cwd)
    const brief = diags.map((d) => [d.code, d.line, d.severity])
    expect(brief).toEqual([
      ['TS2322', 12, 'error'],
      ['TS1005', 3, 'error'],
      ['no-unused-vars', 4, 'error'],
      ['no-console', 9, 'warning'],
      ['E0425', 2, 'error'],
      [null, 7, 'error'],
      ['F401', 1, 'error'],
      [null, 3, 'error']
    ])
    expect(diags[0]!.raw).toContain("Type 'x' is missing")
    expect(diags[0]!.file).toBe(join(cwd, 'src', 'a.ts'))
    expect(diags[2]!.file).toBe(join(cwd, 'src', 'c.ts'))
    expect(diags[6]!.message).toBe('`os` imported but unused')
  })

  it('counts only errors that were not there before, ignoring moved lines', () => {
    const cwd = '/proj'
    const result = (status: CheckRunResult['status'], lines: string[]): CheckRunResult => ({
      status,
      exitCode: status === 'passed' ? 0 : 2,
      durationMs: 1,
      output: lines.join('\n'),
      diagnostics: parseCheckOutput(lines.join('\n'), cwd)
    })
    const before = result('failed', [
      "src/old.ts(3,1): error TS2304: Cannot find name 'legacy'.",
      "src/a.ts(10,1): error TS2304: Cannot find name 'q'."
    ])
    const after = result('failed', [
      "src/old.ts(3,1): error TS2304: Cannot find name 'legacy'.",
      "src/a.ts(14,1): error TS2304: Cannot find name 'q'.",
      "src/a.ts(20,1): error TS2304: Cannot find name 'q'.",
      "src/new.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'."
    ])
    const cmp = compareWithBaseline(after, before, cwd)
    expect(cmp.baselineKnown).toBe(true)
    expect(cmp.preExistingCount).toBe(2)
    expect(cmp.newErrors!.map((d) => d.raw)).toEqual([
      "src/a.ts(20,1): error TS2304: Cannot find name 'q'.",
      "src/new.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'."
    ])

    // Output without readable errors: new if it passed before, old news if it failed before too
    const opaque = result('failed', ['Something went wrong'])
    expect(compareWithBaseline(opaque, result('passed', []), cwd).newErrors).toBeNull()
    const again = compareWithBaseline(opaque, result('failed', ['Something else']), cwd)
    expect(again.newErrors).toEqual([])
    expect(again.failedBeforeToo).toBe(true)
    // Nothing known before: every error counts, flagged as such
    const unknown = compareWithBaseline(after, undefined, cwd)
    expect(unknown.baselineKnown).toBe(false)
    expect(unknown.newErrors).toHaveLength(4)
  })
})

describe('Finding the project check', () => {
  it('uses a finite local test when appropriate, but never watch, hooks or shell fragments', () => {
    const ws = makeTempDir('gda-check-')
    const detect = (scripts: Record<string, string>, options = {}) => {
      writeFiles(ws, { 'package.json': JSON.stringify({ scripts }) })
      return planChecksForChanges(ws, [join(ws, 'src', 'math.cjs')], null, options)[0]
    }
    for (const test of ['node --test', 'node --test lib/foo.test.mjs', 'node verify.cjs', 'vitest run', 'jest --runInBand']) {
      expect(detect({ test })).toMatchObject({ command: 'npm run test', source: 'project-test' })
    }
    for (const test of ['node -e "console.log(1)"', 'node --test --watch', 'node --test ../test.js', 'npm i && node --test', 'vitest', 'vitest run | cmd', 'echo error', 'node scripts/e2e.test.cjs']) {
      expect(detect({ test }), test).toBeUndefined()
    }
    expect(detect({ test: 'node --test', pretest: 'node setup.js' })).toBeUndefined()
    expect(detect({ test: 'node --test', posttest: 'echo ok' })).toBeUndefined()
    expect(detect({ test: 'node --test', typecheck: 'tsc' })?.command).toBe('npm run typecheck')
    expect(detect({ test: 'node --test', typecheck: 'tsc' }, { preferTests: true })?.command).toBe('npm run test')
    expect(detect({ test: 'node --test' }, { skipTests: true })).toBeUndefined()
  })

  it('uses browser evidence only when a local implementation request explicitly asks for it', () => {
    expect(completionRequest('实现库存页面，运行 npm test。用内置浏览器打开 index.html，实点进货表单并核对数量。'))
      .toMatchObject({ require: 'test', browser: 'form' })
    expect(completionRequest('添加新物料。用受控浏览器检查更新后的页面并实际新增一种物料核对结果。').browser).toBe('interact')
    expect(completionRequest('Fix the local UI then open it in the browser and click Save.').browser).toBe('interact')
    expect(completionRequest('开发页面，用浏览器打开本地页面查看布局。').browser).toBe('visit')
    for (const q of ['修复浏览器兼容性问题，运行 npm test', '只读分析，在浏览器中测试表单', '如何实现并用浏览器点击？',
      '开发页面，但不要用浏览器点击', '修复浏览器点击问题，不需要打开浏览器', 'Fix the UI but do not use a browser',
      '实现页面，检查浏览器兼容性', '开发文档，说明如何用浏览器打开网站', '用浏览器搜索最新信息，写一个摘要']) {
      expect(completionRequest(q).browser, q).toBeUndefined()
    }
  })

  it('recognizes the direct local browser phrasing from a project signoff', () => {
    const task = '完成交付复核。单独执行 npm test；内置浏览器打开 index.html，实际提交进货 3 张，核对库存和流水。'
    expect(completionRequest(task)).toEqual({ skip: false, require: 'test', browser: 'interact' })
  })

  it('tracks a direct local browser form, including a field and submission without the word form', () => {
    for (const s of [
      '修复项目。内置浏览器打开 index.html，填写数量并提交，确认余额。',
      '完成交付，受控浏览器打开本地页面，实点进货表单并核对数量。',
      '修改样式。\n- 内置浏览器打开 ./index.html，填入数量 3，点提交。'
    ]) expect(completionRequest(s).browser, s).toBe('form')
  })

  it('separates a direct local browser visit from descriptions and opt-outs', () => {
    for (const item of ['index.html', './pages/home.htm', 'http://localhost:5173/', '本地网页', 'http://127.0.0.1:4400']) {
      expect(completionRequest('完成布局修改。内置浏览器打开 ' + item + '，核对排版。').browser, item).toBe('visit')
    }
    for (const s of [
      '修复内置浏览器打开 index.html 时的白屏问题。', '开发说明文档：内置浏览器打开 index.html 的方法。',
      '修复页面。不要让内置浏览器打开 index.html。', '修复功能，内置浏览器打开后会卡顿。',
      '修复问题，内置浏览器打开 index.html 时白屏。', '修复库存，内置浏览器打开 index.html 后请勿实际提交。', '实现页面，内置浏览器打开 https://example.org 查资料。',
      '修复项目。内置浏览器打开设置的说明需要更新。', '如何实现库存系统？内置浏览器打开 index.html。'
    ]) expect(completionRequest(s).browser, s).toBeUndefined()
  })

  it('recognises an explicit check independently of the implementation verb', () => {
    for (const verb of ['做一个', '写一个', '创建一个', '生成一个', '新建一个', '搞一个']) {
      expect(completionRequest('帮我' + verb + '加法函数，保存为 sum.cjs，并运行 node --test。').require).toBe('test')
      expect(completionRequest(verb + '页面，用内置浏览器打开 index.html 并点击保存。').browser).toBe('interact')
    }
    for (const prompt of ['请执行 node --test，告诉我失败用例。', 'Run npm test.', '请跑单元测试', 'Run the tests']) {
      expect(completionRequest(prompt).require, prompt).toBe('test')
    }
    for (const prompt of ['如何运行 node --test？', '请说明如何执行 npm test', 'Explain how to run pytest',
      '只分析问题，不要执行 npm test', '不要运行 node --test', '日志里出现了 node --test', 'What does npm test mean?',
      '帮我解释运行 npm test 的含义', '写一个教程，说明怎样运行 node --test。']) {
      expect(completionRequest(prompt).require, prompt).toBeNull()
    }
  })

  it('limits active verification to user tasks, including explicit instructions not to run', () => {
    for (const s of ['修复模块，不要改测试，跑 npm test 到通过', 'implement the parser and run the tests', '修好并跑通单测', 'fix the code and run npm.cmd test, do not change tests', "fix it; don't edit the tests. run python -m unittest", '修复功能，不要改动任何测试，跑 unittest 到通过']) {
      expect(completionRequest(s), s).toEqual({ skip: false, require: 'test' })
    }
    expect(completionRequest('请完成实现并实测').require).toBe('check')
    for (const s of ['如何修复并运行测试？', 'tell me about tests', 'write add', '只读分析，帮我看看怎么修复并验证']) {
      expect(completionRequest(s).require, s).toBeNull()
    }
    for (const s of ['修复实现但不要运行测试', '改完不用跑', 'fix code; do not run tests', 'read-only review', 'fix it but skip running the tests', 'fix and verify without executing any tests', 'Do not make changes; explain why the tests fail', '修复代码，但先别跑任何测试']) {
      expect(completionRequest(s).skip, s).toBe(true)
    }
  })

  it('finds standard-library unittest suites without assuming every Python file uses unittest', () => {
    const ws = makeTempDir('gda-py-plan-')
    const plan = (skipTests = false) => planChecksForChanges(ws, [join(ws, 'calc.py')], null, { skipTests })[0]
    const suite = 'from unittest import TestCase\nclass MathTest(TestCase):\n    def test_sum(self): pass\n'
    writeFiles(ws, { 'tests/test_plain.py': 'def test_sum(): pass\n' })
    expect(plan()).toBeUndefined()
    writeFiles(ws, { 'tests/test_sum.py': suite })
    expect(plan()).toBeUndefined() // Mixed with a free pytest-style test: unittest would miss it
    writeFiles(ws, { 'tests/test_plain.py': suite })
    expect(plan()).toMatchObject({ command: 'python -m unittest discover -s tests', source: 'project-test', cwd: ws })
    expect(plan(true)).toBeUndefined()
    writeFiles(ws, { 'tests/conftest.py': 'import pytest\n' })
    expect(plan()).toBeUndefined()
    const root = makeTempDir('gda-unittest-root-')
    writeFiles(root, { 'test_calc.py': suite })
    expect(planChecksForChanges(root, [join(root, 'calc.py')], null)[0]?.command).toBe('python -m unittest discover')
  })

  it('prefers a typecheck script, run with the package manager of the lock file', () => {
    const ws = makeTempDir('gda-check-')
    writeFiles(ws, {
      'package.json': JSON.stringify({ scripts: { typecheck: 'tsc --noEmit', lint: 'eslint . --fix' } }),
      'pnpm-lock.yaml': '',
      'tsconfig.json': '{}',
      'src/a.ts': 'export {}',
      'README.md': '# x'
    })
    const plans = planChecksForChanges(ws, [join(ws, 'src', 'a.ts'), join(ws, 'README.md')], null)
    expect(plans).toHaveLength(1)
    expect(plans[0]!.command).toBe('pnpm run typecheck')
    expect(plans[0]!.cwd).toBe(ws)
    expect(plans[0]!.files).toEqual([join(ws, 'src', 'a.ts')])
    expect(planChecksForChanges(ws, [join(ws, 'README.md')], null)).toEqual([])
    // Files under node_modules or outside the workspace never start a check
    expect(planChecksForChanges(ws, [join(ws, 'node_modules', 'x', 'i.ts'), join(tmpdir(), 'o.ts')], null)).toEqual([])
  })

  it('checks the referenced projects of a solution tsconfig, and the nearest project of a file', () => {
    const ws = makeTempDir('gda-check-')
    writeFiles(ws, {
      'web/package.json': JSON.stringify({ scripts: { build: 'tsc -b && vite build' } }),
      'web/tsconfig.json': JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }] }),
      'web/tsconfig.app.json': '{ "include": ["src"] }',
      'web/tsconfig.node.json': '{ "include": ["vite.config.ts"] }',
      'web/src/main.tsx': 'export {}',
      'api/pyproject.toml': '[tool.ruff]\nline-length = 100\n',
      'api/app/main.py': 'print(1)\n'
    })
    const plans = planChecksForChanges(ws, [join(ws, 'web', 'src', 'main.tsx'), join(ws, 'api', 'app', 'main.py')], null)
    const web = plans.find((p) => p.source === 'tsc')!
    expect(web.cwd).toBe(join(ws, 'web'))
    expect(web.command).toBe('tsc --noEmit -p tsconfig.app.json && tsc --noEmit -p tsconfig.node.json')
    expect(web.steps).toHaveLength(2)
    const api = plans.find((p) => p.source === 'ruff')!
    expect(api.cwd).toBe(join(ws, 'api'))
    expect(api.command).toBe('ruff check .')
  })

  it("uses the user's own command for the workspace instead", () => {
    const ws = makeTempDir('gda-check-')
    writeFiles(ws, { 'package.json': JSON.stringify({ scripts: { typecheck: 'tsc' } }), 'src/a.ts': '', 'docs/a.md': '' })
    const plans = planChecksForChanges(ws, [join(ws, 'src', 'a.ts'), join(ws, 'docs', 'a.md')], 'npm test')
    expect(plans).toHaveLength(1)
    expect(plans[0]!.command).toBe('npm test')
    expect(plans[0]!.source).toBe('custom')
    expect(plans[0]!.files).toEqual([join(ws, 'src', 'a.ts')])
  })
})

describe('Running a check', () => {
  it('reads errors from a failing command, and reports a missing command or a hang', async () => {
    const ws = makeTempDir('gda-run-')
    writeFiles(ws, {
      'fail.cjs': "console.log('src/a.ts(2,3): error TS2304: Cannot find name \\'zz\\'.'); process.exit(2)\n",
      'hang.cjs': 'setTimeout(() => {}, 60000)\n'
    })
    const failed = await runCheckPlan(
      { cwd: ws, steps: [{ type: 'shell', commandLine: 'node fail.cjs' }] },
      { timeoutMs: 30_000 }
    )
    expect(failed.status).toBe('failed')
    // PowerShell reports a native command's failure as exit code 1
    expect(failed.exitCode).not.toBe(0)
    expect(failed.diagnostics).toHaveLength(1)
    expect(failed.diagnostics[0]!.file).toBe(join(ws, 'src', 'a.ts'))

    const missing = await runCheckPlan(
      { cwd: ws, steps: [{ type: 'shell', commandLine: 'gda-no-such-tool-xyz --check' }] },
      { timeoutMs: 30_000 }
    )
    expect(missing.status).toBe('unavailable')

    const hung = await runCheckPlan(
      { cwd: ws, steps: [{ type: 'shell', commandLine: 'node hang.cjs' }] },
      { timeoutMs: 1_500 }
    )
    expect(hung.status).toBe('timeout')
  })
})

// =============================================================================================
// The whole loop: edit, reply, check, fix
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

function callBatch(nonce: string, id: string, name: string, args: Record<string, unknown>): string {
  return `<ag:batch:${nonce}>\n<ag:call:${nonce} id="${id}" name="${name}"><ag:args:${nonce}>${JSON.stringify(args)}</ag:args:${nonce}></ag:call:${nonce}>\n</ag:batch:${nonce}>`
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

function checkCards(messages: ChatMessageRecord[]): AutoCheckCardInfo[] {
  return messages
    .filter((m) => m.role === 'system')
    .flatMap((m) => m.toolCalls ?? [])
    .filter((t) => t.name === AUTO_CHECK_CARD_NAME && t.autoCheck)
    .map((t) => t.autoCheck!)
}

/** Prints a tsc-style error for every line of src/*.ts that contains BROKEN; exits 2 if any. */
const MARKER_CHECK = `const fs = require('fs')
const path = require('path')
let bad = 0
const dir = path.join(__dirname, 'src')
for (const f of fs.readdirSync(dir).sort()) {
  fs.readFileSync(path.join(dir, f), 'utf8').split('\\n').forEach((line, i) => {
    if (line.includes('BROKEN')) {
      console.log('src/' + f + '(' + (i + 1) + ',1): error TS9999: Broken marker in ' + f + '.')
      bad++
    }
  })
}
process.exit(bad ? 2 : 0)
`

describe('Auto check in the agent loop', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  })

  function setup(responder: MockTurnResponder, files: Record<string, string>) {
    const root = makeTempDir('gda-autocheck-')
    const ws = join(root, 'ws')
    mkdirSync(ws, { recursive: true })
    writeFiles(ws, files)
    const bridge = createGeminiBridgeSuite({ mockMode: true, persistence: { loadPolicy: () => FAST_POLICY } })
    bridge.transport.setMockTurnResponder(responder)
    const runtime = new DesktopAgentRuntime({
      dataDir: join(root, 'data'),
      defaultWorkspacePath: ws,
      transport: bridge.transport,
      browserController: bridge.browserController,
      customHomeDir: root,
      transportRetryDelayMs: 5
    })
    const events: AgentStreamEvent[] = []
    runtime.subscribeStreamEvents((e) => events.push(e))
    cleanups.push(async () => {
      await runtime.shutdown()
      bridge.dispose()
    })
    return { runtime, ws, events }
  }

  it.runIf(process.platform === 'win32')('does not auto-approve a custom check with Windows COM automation', async () => {
    const { runtime, ws } = setup(() => reply('Done.'), {})
    await runtime.updateAutoCheckSettings({ customCommands: { [ws]: 'New-Object -ComObject Test.Nonexistent' } })
    expect(await runtime.describeWorkspaceCheck(ws)).toMatchObject({ source: 'custom', runsWithoutAsking: false })
  })

  const testProject = {
    'app/package.json': JSON.stringify({ name: 'tiny', scripts: { test: 'node verify.cjs' } }),
    'app/lib.cjs': 'module.exports = (a,b) => a-b\n',
    'app/verify.cjs': [
      "const calc = require('./lib.cjs')",
      "require('node:fs').appendFileSync('checks.txt',String(calc(6,4))+';')",
      "require('node:assert/strict').equal(calc(6,4), 10, 'addition contract')",
      "console.log('verified addition')"
    ].join('\n')
  }

  it.runIf(process.platform === 'win32')('repairs the original red test even when a wrong first fix claims completion', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      switch (prompts.length) {
        case 1: return reply(callBatch(n, 'edit1', 'edit_file', { Path: 'app/lib.cjs', Target: 'a-b', Replacement: 'a*b' }))
        case 2: return reply('Done, this is fixed.')
        case 3: return reply(callBatch(n, 'edit2', 'edit_file', { Path: 'app/lib.cjs', Target: 'a*b', Replacement: 'a+b' }))
        default: return reply('Fixed the addition.')
      }
    }, testProject)
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '修复 app 里的加法，运行测试到通过，不要改测试。' })
    await waitFor(() => finishedRuns(events) >= 1, 'repair + verify', 100_000)
    const messages = runtime.store.listMessages(conv.id)
    expect(checkCards(messages).map(c => c.phase)).toEqual(['failed', 'passed'])
    expect(prompts).toHaveLength(4)
    expect(prompts[2]).toContain('The requested test is still failing')
    expect(prompts[2]).toContain('addition contract')
    expect(readFileSync(join(ws, 'app', 'checks.txt'), 'utf8')).toBe('2;24;10;')
    expect(readFileSync(join(ws, 'app', 'verify.cjs'), 'utf8')).toBe(testProject['app/verify.cjs'])
    expect(messages.flatMap(m => m.toolCalls ?? []).find(c => c.runReport)?.runReport).toMatchObject({
      verification: 'verified', outcome: 'finished'
    })
  }, 120_000)

  it.runIf(process.platform === 'win32')('recovers a silent project checkpoint with one edit and a real passing test', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      switch (prompts.length) {
        case 1: return reply(callBatch(n, 'read', 'read_file', { Path: 'app/lib.cjs' }))
        case 2: return [{ type: 'thinking_delta', delta: '…' }, { type: 'turn_complete', finishReason: 'stop' }]
        case 3: return reply(callBatch(n, 'fix', 'edit_file', { Path: 'app/lib.cjs', Target: 'a-b', Replacement: 'a+b' }))
        case 4: return reply(callBatch(n, 'verify', 'run_command', {
          Cwd: 'app', CommandLine: 'npm test', toolSummary: 'test', WaitMsBeforeAsync: 30000
        }))
        default: return reply('Passed after fixing the addition.')
      }
    }, testProject)
    const conv = await runtime.createConversation({ workspacePath: ws, mode: 'goal' })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '修复加法，运行 npm test。marker-recover-once' })
    await waitFor(() => finishedRuns(events) >= 1, 'recovered with evidence', 100_000)
    expect(prompts).toHaveLength(5)
    expect(prompts[2]).toContain('[Missing Reply]')
    expect(prompts[2]).toContain('[Completion Check]')
    expect(prompts[2]).not.toMatch(/marker-recover-once|module.exports|id="read"/)
    const messages = runtime.store.listMessages(conv.id)
    expect(messages.filter(m => m.role === 'user')).toHaveLength(1)
    expect(checkCards(messages)).toHaveLength(0)
    expect(readFileSync(join(ws, 'app/verify.cjs'), 'utf8')).toBe(testProject['app/verify.cjs'])
    expect(readFileSync(join(ws, 'app/checks.txt'), 'utf8')).toBe('2;10;')
    expect(messages.flatMap(m => m.toolCalls ?? []).find(c => c.runReport)?.runReport).toMatchObject({
      verification: 'verified', outcome: 'finished',
      commands: [{ command: 'npm test', cwd: 'app', exitCode: 0, status: 'passed' }]
    })
  }, 120_000)

  it.runIf(process.platform === 'win32')('does not run npm test twice when the agent already tested the latest edit in that subproject', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      const test = (id: string) => reply(callBatch(n, id, 'run_command', { Cwd: 'app', CommandLine: 'npm test', toolSummary: 'test', WaitMsBeforeAsync: 10000 }))
      switch (prompts.length) {
        case 1: return test('red')
        case 2: return reply(callBatch(n, 'fix', 'edit_file', { Path: 'app/lib.cjs', Target: 'a-b', Replacement: 'a+b' }))
        case 3: return test('green')
        default: return reply('Passed after fixing.')
      }
    }, testProject)
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Fix the addition and run npm test before and after.' })
    await waitFor(() => finishedRuns(events) >= 1, 'manual checks', 100_000)
    const messages = runtime.store.listMessages(conv.id)
    expect(readFileSync(join(ws, 'app', 'checks.txt'), 'utf8')).toBe('2;10;')
    expect(checkCards(messages)).toHaveLength(0)
    expect(prompts).toHaveLength(4)
    const report = messages.flatMap(m => m.toolCalls ?? []).find(c => c.runReport)?.runReport
    expect(report?.commands).toMatchObject([{ cwd: 'app', stale: true, status: 'failed' }, { cwd: 'app', status: 'passed' }])
    expect(report?.verification).toBe('verified')
    expect(messages.at(-1)?.content).toContain('测试通过')
  }, 120_000)

  it.runIf(process.platform === 'win32' && hasPython)('does not repeat an already passed default unittest discovery because of -v', async () => {
    let turn = 0
    const suite = [
      'import unittest',
      'from calc import apply',
      'class TestCalc(unittest.TestCase):',
      '    def test_value(self):',
      '        with open("calls.log", "a") as log: log.write(str(apply(3,2))+";")',
      '        self.assertEqual(apply(3,2), 5)'
    ].join('\n')
    const { runtime, ws, events } = setup(({ text }) => {
      turn++
      const n = nonceOf(text)
      if (turn === 1) return reply(callBatch(n, 'fix', 'edit_file', { Path: 'payout/calc.py', Target: 'a-b', Replacement: 'a+b' }))
      if (turn === 2) return reply(callBatch(n, 'run', 'run_command', {
        Cwd: 'payout', CommandLine: 'python -m unittest -v', toolSummary: 'unit tests', WaitMsBeforeAsync: 10000
      }))
      return reply('Tests passed.')
    }, { 'payout/calc.py': 'def apply(a,b): return a-b\n', 'payout/test_calc.py': suite })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '修复 calc.py，再运行 python -m unittest -v。' })
    await waitFor(() => finishedRuns(events) >= 1, 'actual python test', 100_000)
    const messages = runtime.store.listMessages(conv.id)
    expect(readFileSync(join(ws, 'payout/calls.log'), 'utf8')).toBe('1;5;')
    expect(checkCards(messages)).toHaveLength(0)
    expect(messages.flatMap(m => m.toolCalls ?? []).find(c => c.runReport)?.runReport).toMatchObject({
      outcome: 'finished', verification: 'verified', commands: [{ cwd: 'payout', status: 'passed', exitCode: 0 }]
    })
  }, 120_000)

  it.runIf(process.platform === 'win32' && hasPython)('runs unittest in the right project and corrects the bad edit instead of believing a premature answer', async () => {
    const prompts: string[] = []
    const suite = [
      'import unittest',
      'from calc import apply',
      'class TestCalc(unittest.TestCase):',
      '    def test_result(self):',
      '        with open("history.log", "a") as log: log.write(str(apply(8,3))+";")',
      '        self.assertEqual(apply(8,3), 11, "addition mismatch")'
    ].join('\n')
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const edit = (id: string, target: string, replacement: string) => reply(callBatch(nonceOf(text), id, 'edit_file', {
        Path: '后端/calc.py', Target: target, Replacement: replacement
      }))
      if (prompts.length === 1) return edit('try', 'a-b', 'a*b')
      if (prompts.length === 3) return edit('repair', 'a*b', 'a+b')
      return reply('All tests passed.')
    }, { '后端/calc.py': 'def apply(a,b): return a-b\n', '后端/tests/test_calc.py': suite })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: "Fix calc.py and run unittest, don't change the tests." })
    await waitFor(() => finishedRuns(events) >= 1, 'python fix and verify', 110_000)
    const messages = runtime.store.listMessages(conv.id)
    expect(checkCards(messages).map(c => [c.command, c.phase])).toEqual([
      ['python -m unittest discover -s tests', 'failed'], ['python -m unittest discover -s tests', 'passed']
    ])
    expect(prompts[2]).toContain('addition mismatch')
    expect(prompts[2]).toContain('The requested test is still failing')
    expect(readFileSync(join(ws, '后端/history.log'), 'utf8')).toBe('5;24;11;')
    expect(readFileSync(join(ws, '后端/tests/test_calc.py'), 'utf8')).toBe(suite)
    expect(existsSync(join(ws, '后端/__pycache__'))).toBe(false)
    expect(messages.flatMap(m => m.toolCalls ?? []).find(c => c.runReport)?.runReport).toMatchObject({
      verification: 'verified', outcome: 'finished'
    })
  }, 130_000)

  it.runIf(process.platform === 'win32')('never treats an empty test command as proof and accepts a later run of the corrected suite', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      const n = nonceOf(text)
      if (prompts.length === 1) return reply(callBatch(n, 'change', 'edit_file', { Path: 'app/lib.cjs', Target: 'a-b', Replacement: 'a+b' }))
      if (prompts.length === 3) return reply(callBatch(n, 'rerun', 'run_command', { Cwd: 'app', CommandLine: 'npm.cmd test', WaitMsBeforeAsync: 30000, toolSummary: 'test' }))
      return reply('Finished.')
    }, {
      ...testProject,
      'app/verify.cjs': [
        "const fs = require('node:fs')",
        "const count = fs.existsSync('trial.log') ? fs.readFileSync('trial.log','utf8').length : 0",
        "fs.appendFileSync('trial.log', 'x')",
        "if (count === 1) console.log('# tests 0')",
        "else require('node:assert').equal(require('./lib.cjs')(2,3), 5)"
      ].join('\n')
    })
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Fix app and run npm test.' })
    await waitFor(() => finishedRuns(events) >= 1, 'rerun after empty result', 95_000)
    const messages = runtime.store.listMessages(conv.id)
    expect(prompts[2]).toContain('[Completion Check]')
    expect(checkCards(messages)[0]).toMatchObject({ phase: 'unavailable', detail: expect.stringContaining('没有实际运行用例') })
    const report = messages.flatMap(m => m.toolCalls ?? []).find(c => c.runReport)?.runReport
    expect(report?.checks[0]).toMatchObject({ superseded: true })
    expect(report?.commands).toMatchObject([{ command: 'npm.cmd test', status: 'passed', cwd: 'app' }])
    expect(readFileSync(join(ws, 'app/trial.log'), 'utf8')).toBe('xxx')
    expect(report).toMatchObject({ verification: 'verified', outcome: 'finished' })
  }, 120_000)

  it('never runs a detected test when the user opts out or the sandbox is not active', async () => {
    let turn = 0
    const { runtime, ws, events } = setup(({ text }) => {
      if (!turn++) return reply(callBatch(nonceOf(text), 'w', 'edit_file', { Path: 'app/lib.cjs', Target: 'a-b', Replacement: 'a+b' }))
      return reply('Edited without running.')
    }, testProject)
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '改完不要运行测试。' })
    await waitFor(() => finishedRuns(events) >= 1, 'opt out')
    expect(checkCards(runtime.store.listMessages(conv.id))).toHaveLength(0)
    expect(existsSync(join(ws, 'app', 'checks.txt'))).toBe(false)
    await runtime.updateExecutionPolicy({ sandboxCommands: false })
    expect((await runtime.describeWorkspaceCheck(join(ws, 'app'))).runsWithoutAsking).toBe(false)
  })

  it('oversight prompts are bounded, and prose alone never proves the requested verification', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      return reply('The implementation is complete, all tests passed.')
    }, {})
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'Implement the helper and run npm test.' })
    await waitFor(() => finishedRuns(events) >= 1, 'bounded end')
    expect(prompts).toHaveLength(3)
    expect(prompts[1]).toContain('[Completion Check]')
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'paused' }))
    expect(runtime.store.listMessages(conv.id).at(-1)?.content).toContain('未标为完成')
  })

  it.each(['pending', 'failed'])('pauses /goal instead of closing out a %s step', async status => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(({ text }) => {
      prompts.push(text)
      if (prompts.length === 1) return reply(callBatch(nonceOf(text), 'steps', 'update_steps', {
        steps: [{ title: 'Review files', status: 'done' }, { title: 'Find notes', status: 'skipped' }, { title: 'Verify output', status }]
      }))
      return reply('This is done.')
    }, {})
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: '/goal Review this folder.' })
    await waitFor(() => finishedRuns(events) >= 1, 'guardian pause')
    expect(prompts.filter(p => p.includes('[Goal Guardian Verification'))).toHaveLength(3)
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'paused' }))
    expect(runtime.store.listMessages(conv.id).at(-1)?.content).toContain('还有未完成的步骤')
  })

  it('hands new errors back to the agent, leaves older ones alone, and checks again after the fix', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      ({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        switch (prompts.length) {
          case 1:
            return reply(
              `Adding the helper.\n${callBatch(n, 'w1', 'write_file', { Path: 'src/helper.ts', Content: 'export const helper = 1 // BROKEN\n' })}`
            )
          case 2:
            return reply('Done: helper added.')
          case 3:
            return reply(
              `Fixing it.\n${callBatch(n, 'e1', 'edit_file', { Path: 'src/helper.ts', Target: ' // BROKEN', Replacement: '' })}`
            )
          default:
            return reply('Fixed the error.')
        }
      },
      { 'check.cjs': MARKER_CHECK, 'src/legacy.ts': 'export const legacy = 0 // BROKEN\n' }
    )
    await runtime.updateAutoCheckSettings({ customCommands: { [ws]: 'node check.cjs' } })
    const described = await runtime.describeWorkspaceCheck(ws)
    expect(described).toMatchObject({ command: 'node check.cjs', source: 'custom', runsWithoutAsking: true })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'add a helper' })
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(prompts).toHaveLength(4)
    // The fix request lists only the agent's error, not the one legacy.ts already had
    expect(prompts[2]).toContain('[Auto Check]')
    expect(prompts[2]).toContain('src/helper.ts(1,1): error TS9999')
    expect(prompts[2]).not.toContain('src/legacy.ts(1,1)')
    expect(prompts[2]).toContain('Another 1 error(s) existed before your changes')
    expect(prompts[2]).toContain('fix round 1 of 2')
    expect(readFileSync(join(ws, 'src', 'helper.ts'), 'utf8')).toBe('export const helper = 1\n')

    const cards = checkCards(runtime.store.listMessages(conv.id))
    expect(cards.map((c) => c.phase)).toEqual(['failed', 'passed'])
    expect(cards[0]).toMatchObject({ newErrorCount: 1, preExistingErrorCount: 1, followUp: { kind: 'fixing', round: 1, maxRounds: 2 } })
    expect(cards[0]!.changedFiles).toEqual(['src/helper.ts'])
    expect(cards[1]).toMatchObject({ newErrorCount: 0, preExistingErrorCount: 1 })
    expect(describeAutoCheckOutcome(cards[1]!)).toBe('没有新错误（另有 1 个改动前就有的错误）')
    expect(events.some((e) => e.type === 'run:status' && e.error)).toBe(false)
  })

  it('stops asking when a fix round changes nothing, and only reports when set to', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      ({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (prompts.length === 1 || prompts.length === 4) {
          return reply(callBatch(n, `w${prompts.length}`, 'write_file', { Path: `src/f${prompts.length}.ts`, Content: '// BROKEN\n' }))
        }
        return reply('I cannot fix that marker.')
      },
      { 'check.cjs': MARKER_CHECK, 'src/ok.ts': 'export {}\n' }
    )
    await runtime.updateAutoCheckSettings({ customCommands: { [ws]: 'node check.cjs' } })
    const conv = await runtime.createConversation({ workspacePath: ws })

    await runtime.sendUserMessage({ conversationId: conv.id, text: 'first' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run')
    // write, "done", told to fix, "cannot", same errors again: no further round
    expect(prompts).toHaveLength(3)
    let cards = checkCards(runtime.store.listMessages(conv.id))
    expect(cards.map((c) => c.followUp?.kind)).toEqual(['fixing', 'gave-up'])
    expect(cards[1]!.followUp).toMatchObject({ reason: 'no-progress' })
    expect(events).toContainEqual(expect.objectContaining({ type: 'run:status', outcome: 'paused' }))
    expect(runtime.store.listMessages(conv.id).at(-1)?.content).toContain('暂停时的进度')

    await runtime.updateAutoCheckSettings({ maxFixRounds: 0 })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'second' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run')
    // The errors left from the first run count as known; only f4's error is new, and only reported
    expect(prompts).toHaveLength(5)
    cards = checkCards(runtime.store.listMessages(conv.id))
    expect(cards[2]).toMatchObject({ phase: 'failed', newErrorCount: 1, preExistingErrorCount: 1, followUp: { kind: 'report-only' } })
  })

  it('does not run a check the approval settings would ask about, and says why once', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      ({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (prompts.length === 1 || prompts.length === 3) {
          return reply(callBatch(n, `w${prompts.length}`, 'write_file', { Path: `src/f${prompts.length}.ts`, Content: '// BROKEN\n' }))
        }
        return reply('Done.')
      },
      { 'check.cjs': MARKER_CHECK }
    )
    await runtime.updateAutoCheckSettings({ customCommands: { [ws]: 'node check.cjs' } })
    await runtime.updateExecutionPolicy({ commandDenyList: ['check.cjs'] })
    expect(await runtime.describeWorkspaceCheck(ws)).toMatchObject({ runsWithoutAsking: false })

    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'one' })
    await waitFor(() => finishedRuns(events) >= 1, 'first run')
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'two' })
    await waitFor(() => finishedRuns(events) >= 2, 'second run')

    expect(prompts).toHaveLength(4)
    const messages = runtime.store.listMessages(conv.id)
    expect(checkCards(messages)).toEqual([])
    const hints = messages.filter((m) => m.role === 'system' && m.content.includes('没有自动检查'))
    expect(hints).toHaveLength(1)
    expect(hints[0]!.content).toContain('node check.cjs')
  })

  it('tells the model at once about syntax errors an edit made, and hints once when no check exists', async () => {
    const prompts: string[] = []
    const { runtime, ws, events } = setup(
      ({ text }) => {
        prompts.push(text)
        const n = nonceOf(text)
        if (prompts.length === 1) {
          return reply(callBatch(n, 'w1', 'write_file', { Path: 'calc.ts', Content: 'export function f( {\n  return 1\n}\n' }))
        }
        return reply('Done.')
      },
      {}
    )
    const conv = await runtime.createConversation({ workspacePath: ws })
    await runtime.sendUserMessage({ conversationId: conv.id, text: 'write calc' })
    await waitFor(() => finishedRuns(events) >= 1, 'run end')

    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('Syntax check (TypeScript)')
    expect(prompts[1]).toContain('calc.ts has')
    const messages = runtime.store.listMessages(conv.id)
    expect(messages.filter((m) => m.role === 'system' && m.content.includes('没在这个项目里找到检查命令'))).toHaveLength(1)
  })
})
