import type { AutoCheckPhase, TaskBudget } from './checks'

/** Name of the tool-call record that carries a run report (a system message of the transcript). */
export const RUN_REPORT_CARD_NAME = 'run_report'

export interface RunReportFile {
  filePath: string
  /** Relative to the workspace, with forward slashes */
  displayPath: string
  added: number
  removed: number
  created: boolean
  deleted: boolean
  /** Separate edits made to it during the run */
  edits: number
}

export type RunCommandKind = 'test' | 'build' | 'other'

interface RunEvidence {
  /** Results obtained before a later project edit are history, not proof of the final code. */
  stale?: boolean
  /** Working folder relative to the workspace; omitted for its root. */
  cwd?: string
}

export interface RunReportCommand extends RunEvidence {
  command: string
  kind: RunCommandKind
  /** The runner exited normally but explicitly reported no runnable cases. */
  emptySuite?: boolean
  /**
   * passed / failed: exited with code 0 / not 0; running: still running in the background;
   * stopped: a background command that was ended (a dev server, for example)
   */
  status: 'passed' | 'failed' | 'running' | 'stopped'
  exitCode: number | null
}

export interface RunReportCheck extends RunEvidence {
  label: string
  command: string
  phase: AutoCheckPhase
  /** A later, standalone run of this exact command in this folder has replaced this card as evidence. */
  superseded?: boolean
  /** Plain-language result, as on the check's card */
  outcome: string
  /** Passed, or found nothing that was not there before */
  ok: boolean
}

/** Operational proof only; never store form values, selectors or a user's page contents. */
export interface RunBrowserCheck {
  required: 'visit' | 'interact' | 'form'
  met: boolean
  visited: boolean
  clicks: number
  fills: number
  failed?: boolean
}

export interface RunReportPage extends RunEvidence {
  url: string
  title: string
  /** Console errors and failed loads seen on the page */
  errors: string[]
  screenshotPath?: string
  /** Opened by the agent itself, or automatically after its reply */
  source: 'agent' | 'auto'
}

/**
 * verified: tests, checks or page checks ran and the latest result of each passed.
 * failing: the latest result of at least one of them did not pass.
 * unverified: files that need checking changed, but nothing checked them.
 * not-needed: nothing changed, or only documents changed.
 */
export type RunVerification = 'verified' | 'failing' | 'unverified' | 'not-needed'

export interface RunReportInfo {
  budget?: TaskBudget
  /** On a continuation include earlier edits, but do not count a pause as runtime. */
  snapshotSince?: string
  startedAt: string
  finishedAt: string
  durationMs: number
  outcome: 'finished' | 'paused' | 'failed' | 'stopped'
  files: RunReportFile[]
  totalAdded: number
  totalRemoved: number
  commands: RunReportCommand[]
  checks: RunReportCheck[]
  pages: RunReportPage[]
  /** Screenshots taken during the run (absolute paths), page checks included */
  screenshots: string[]
  verification: RunVerification
  /** A generic local status, never the requested file value or prompt. */
  missingEvidence?: string
  /** Present only when requested by the user. Not a claim about business correctness. */
  browserCheck?: RunBrowserCheck
}

// Each command of a chained line is tested on its own: "cd web; npm test" counts as a test run
const TEST_COMMAND_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::\S+)?|npx\s+(?:vitest|jest|mocha|ava|playwright\s+test|cypress\s+run)|(?:vitest|jest|mocha|ava|pytest|py\.test|phpunit|rspec|ctest)|node\s+(?:--(?:no-warnings|experimental-test-isolation=none|enable-source-maps)\s+)*--test|python[0-9.]*(?:\.exe)?\s+-m\s+(?:pytest|unittest)|py\s+(?:-3\s+)?-m\s+(?:pytest|unittest)|go\s+test|cargo\s+(?:test|nextest)|dotnet\s+test|deno\s+test|mvnw?(?:\.cmd)?\s+(?:\S+\s+)*test|(?:\.[\\/])?gradlew?(?:\.bat)?\s+(?:\S+\s+)*test)(?=$|\s)/i
const BUILD_COMMAND_RE =
  /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|typecheck|type-check|check|check-types|lint|compile)(?::\S+)?|npx\s+(?:tsc|eslint|vite\s+build|next\s+build)|(?:tsc|eslint|ruff|mypy|pyright|flake8|pylint|make|msbuild)|cargo\s+(?:build|check|clippy)|go\s+(?:build|vet)|dotnet\s+build|mvnw?(?:\.cmd)?\s+(?:\S+\s+)*(?:compile|package|verify)|(?:\.[\\/])?gradlew?(?:\.bat)?\s+(?:\S+\s+)*(?:build|assemble))(?=$|\s)/i

/** Whether a command line runs tests, a build or check, or something else. */
export function classifyCommand(commandLine: string): RunCommandKind {
  const parts = commandLine
    .split(/\s*(?:;|&&|\|\||\|)\s*/)
    .map((p) => p.trim().replace(/^&\s*/, '').replace(/^["']|["']$/g, ''))
    .map((p) => p.replace(/^([\w.-]+)\.(?:exe|cmd|bat)(?=\s)/i, '$1'))
    .filter(Boolean)
  if (parts.some((p) => TEST_COMMAND_RE.test(p) ||
    /^(?:python[0-9.]*|py)\s+["']?(?:[\w.~-]+[\\/])*(?:test_[\w.-]+|[\w.-]+_test|tests?)\.py(?:["']?\s|$)/i.test(p) ||
    /^node(?:\.exe)?\s+["']?(?:[\w.~-]+[\\/])*(?:(?:verify|tests?|check)|[\w.-]+\.(?:test|spec))\.[cm]?js(?:["']?\s|$)/i.test(p))) return 'test'
  if (parts.some((p) => BUILD_COMMAND_RE.test(p))) return 'build'
  return 'other'
}

/** Only a check whose own exit status we can see is proof. A mixed pipeline
 * or a later "exit 0" can mask a failure, even though the UI labels it a test. */
export function isDirectCheck(command: string): boolean {
  return !/[;&|<>\r\n\$\x60]/.test(command) &&
    !/(?:^|\s)(?:--watch(?:All)?|--help|--version|--listTests|--collect-only|--co|--dry-run|--dryRun|--if-present|--passWithNoTests|--no-tests|--list|--showConfig|--show-config|--help-all|-h)(?:\s|=|$)/i.test(command) &&
    classifyCommand(command) !== 'other'
}

/** A zero exit code is not evidence when the runner explicitly says zero tests
 * ran. Don't guess from the absence of a summary (e.g. a project assertion script). */
export function reportsEmptyTestRun(command: string, output: string): boolean {
  if (classifyCommand(command) !== 'test') return false
  const tail = output.slice(-12_000).replace(/\x1b\[[0-9;]*m/g, '')
  return /^\s*(?:(?:#|ℹ)\s+(?:tests|pass)\s+0|Ran 0 tests? in [\d.]+s|No tests found(?:, exiting with code 0)?)\s*$/im.test(tail)
}

/** One line on how well the run's changes were checked. */
export function describeRunVerification(info: Pick<RunReportInfo, 'verification' | 'browserCheck' | 'missingEvidence'>): string {
  if (info.missingEvidence) return info.missingEvidence + '，尚未完成验收'
  const browser = info.browserCheck
  if (browser && !browser.met) {
    return browser.failed ? '浏览器操作失败，尚未完成验收' : '缺少要求的浏览器操作记录，尚未完成验收'
  }
  if (browser && info.verification === 'verified') {
    if (browser.required === 'form') return `检查通过 · 浏览器填写表单 ${browser.fills} 次，点击或按键 ${browser.clicks} 次`
    return browser.required === 'interact' ? '检查通过 · 已记录浏览器交互' : '检查通过 · 已打开本地页面'
  }
  switch (info.verification) {
    case 'verified':
      return '改动后运行的检查已通过'
    case 'failing':
      return '还有没通过的测试或检查'
    case 'unverified':
      return '改动后还没有完整的验证结果'
    default:
      return ''
  }
}

/** Plain-language outcome of the run, for the report's title. */
export function describeRunOutcome(info: Pick<RunReportInfo, 'outcome'>): string {
  switch (info.outcome) {
    case 'finished':
      return '完工报告'
    case 'paused':
      return '暂停时的进度'
    case 'failed':
      return '出错前的进度'
    default:
      return '停止前的进度'
  }
}
