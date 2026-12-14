import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { bundledTypeScript } from '../sandbox/runtimeTools'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { parseAllDocuments } from 'yaml'
import type { SandboxLaunch } from '../sandbox/commandSandbox'
import { killProcessTree, spawnSandboxedProgram, spawnShellCommand } from './shellProcess'

/*
 * Checks that run after the agent edits code (see AutoCheckSettings in @shared):
 * - quick syntax checks of a single file's text, in process (Python through the local interpreter);
 * - detection of the project's own check command, running it, and reading its errors.
 */

type TypeScriptModule = typeof import('typescript')

let typescriptPromise: Promise<TypeScriptModule | null> | undefined

/** The TypeScript compiler API, loaded on first use; null when it is not installed. */
export function loadTypeScript(): Promise<TypeScriptModule | null> {
  typescriptPromise ??= import('typescript').then(
    (mod) => (mod as { default?: TypeScriptModule }).default ?? (mod as unknown as TypeScriptModule),
    () => null
  )
  return typescriptPromise
}

function isPathInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function readTextIfExists(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// =============================================================================================
// Syntax checks of one file
// =============================================================================================

export interface SyntaxIssue {
  /** 1-based; 0 when unknown */
  line: number
  /** 1-based; 0 when unknown */
  column: number
  message: string
}

type ScriptKindName = 'TS' | 'TSX' | 'JS' | 'JSX'

type SyntaxLanguage =
  | { kind: 'script'; scriptKind: ScriptKindName; label: 'TypeScript' | 'JavaScript' }
  | { kind: 'json'; jsonc: boolean; label: 'JSON' }
  | { kind: 'yaml'; label: 'YAML' }
  | { kind: 'python'; label: 'Python' }

/** Files bigger than this are not syntax-checked (generated bundles and the like). */
const SYNTAX_CHECK_MAX_CHARS = 2_000_000

const JSONC_FILE_NAMES = new Set([
  '.babelrc',
  '.babelrc.json',
  '.devcontainer.json',
  '.eslintrc.json',
  '.swcrc',
  'api-extractor.json',
  'biome.json',
  'deno.json',
  'devcontainer.json',
  'tslint.json',
  'turbo.json'
])

/** JSON files whose tools accept comments and trailing commas. */
function isJsoncFile(filePath: string): boolean {
  const name = basename(filePath).toLowerCase()
  if (JSONC_FILE_NAMES.has(name)) return true
  if (/^(?:ts|js)config(?:\..+)?\.json$/.test(name)) return true
  return filePath.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.vscode')
}

export function syntaxLanguageOf(filePath: string): SyntaxLanguage | null {
  switch (extname(filePath).toLowerCase()) {
    case '.ts':
    case '.mts':
    case '.cts':
      return { kind: 'script', scriptKind: 'TS', label: 'TypeScript' }
    case '.tsx':
      return { kind: 'script', scriptKind: 'TSX', label: 'TypeScript' }
    case '.js':
    case '.mjs':
    case '.cjs':
      return { kind: 'script', scriptKind: 'JS', label: 'JavaScript' }
    case '.jsx':
      return { kind: 'script', scriptKind: 'JSX', label: 'JavaScript' }
    case '.json':
      return { kind: 'json', jsonc: isJsoncFile(filePath), label: 'JSON' }
    case '.jsonc':
      return { kind: 'json', jsonc: true, label: 'JSON' }
    case '.yml':
    case '.yaml':
      return { kind: 'yaml', label: 'YAML' }
    case '.py':
    case '.pyw':
      return { kind: 'python', label: 'Python' }
    default:
      return null
  }
}

async function scriptSyntaxIssues(
  fileName: string,
  text: string,
  scriptKind: ScriptKindName
): Promise<SyntaxIssue[] | null> {
  const ts = await loadTypeScript()
  if (!ts) return null
  const kind = {
    TS: ts.ScriptKind.TS,
    TSX: ts.ScriptKind.TSX,
    JS: ts.ScriptKind.JS,
    JSX: ts.ScriptKind.JSX
  }[scriptKind]
  // A one-file program without libs or imports: getSyntacticDiagnostics also reports TypeScript-only
  // syntax in .js files, which the bare parser accepts
  const virtualName = `/__gda_syntax__/file${extname(fileName).toLowerCase() || '.ts'}`
  const sourceFile = ts.createSourceFile(virtualName, text, ts.ScriptTarget.Latest, true, kind)
  const host: import('typescript').CompilerHost = {
    getSourceFile: (name) => (name === virtualName ? sourceFile : undefined),
    getDefaultLibFileName: () => '/__gda_syntax__/lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/__gda_syntax__',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: (name) => name === virtualName,
    readFile: () => undefined,
    directoryExists: () => true,
    getDirectories: () => []
  }
  const program = ts.createProgram(
    [virtualName],
    {
      noLib: true,
      noResolve: true,
      noEmit: true,
      allowJs: true,
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.Latest,
      types: []
    },
    host
  )
  return program.getSyntacticDiagnostics(sourceFile).map((d) => {
    const pos = d.start !== undefined ? sourceFile.getLineAndCharacterOfPosition(d.start) : undefined
    return {
      line: pos ? pos.line + 1 : 0,
      column: pos ? pos.character + 1 : 0,
      message: ts.flattenDiagnosticMessageText(d.messageText, ' ')
    }
  })
}

/**
 * Blanks out comments and trailing commas, keeping every other character where it was, so JSON.parse
 * positions still point into the original text.
 */
export function blankJsoncExtras(text: string): string {
  const out = text.split('')
  let i = 0
  let inString = false
  let lastSignificant = -1
  while (i < text.length) {
    const ch = text[i]!
    if (inString) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      lastSignificant = i
      i++
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') {
        if (text[i] !== '\r') out[i] = ' '
        i++
      }
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      const stop = end === -1 ? text.length : end + 2
      for (let j = i; j < stop; j++) {
        if (text[j] !== '\n' && text[j] !== '\r') out[j] = ' '
      }
      i = stop
      continue
    }
    if (ch === '}' || ch === ']') {
      if (lastSignificant >= 0 && text[lastSignificant] === ',') out[lastSignificant] = ' '
    }
    if (!/\s/.test(ch)) lastSignificant = i
    i++
  }
  return out.join('')
}

function lineAndColumnAt(text: string, position: number): { line: number; column: number } {
  let line = 1
  let lineStart = 0
  for (let i = 0; i < position && i < text.length; i++) {
    if (text[i] === '\n') {
      line++
      lineStart = i + 1
    }
  }
  return { line, column: position - lineStart + 1 }
}

function jsonSyntaxIssues(text: string, jsonc: boolean): SyntaxIssue[] {
  const source = jsonc ? blankJsoncExtras(text) : text
  if (source.trim() === '') return jsonc ? [] : [{ line: 1, column: 1, message: 'Empty JSON document' }]
  try {
    JSON.parse(source)
    return []
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    const lineCol = /\(line (\d+) column (\d+)\)/.exec(raw)
    const position = /at position (\d+)/.exec(raw)
    const where = lineCol
      ? { line: Number(lineCol[1]), column: Number(lineCol[2]) }
      : position
        ? lineAndColumnAt(source, Number(position[1]))
        : { line: 0, column: 0 }
    const message = raw
      .replace(/\s*\(line \d+ column \d+\)/, '')
      .replace(/\s*in JSON at position \d+/, '')
      .replace(/,\s*"[\s\S]*" is not valid JSON$/, '')
    return [{ ...where, message }]
  }
}

function yamlSyntaxIssues(text: string): SyntaxIssue[] {
  const issues: SyntaxIssue[] = []
  for (const doc of parseAllDocuments(text)) {
    for (const err of doc.errors) {
      const pos = err.linePos?.[0]
      issues.push({
        line: pos?.line ?? 0,
        column: pos?.col ?? 0,
        message: err.message.split('\n')[0]!.replace(/\s+at line \d+, column \d+:?$/, '')
      })
    }
  }
  return issues
}

// ---- Python, through the local interpreter -------------------------------------------------

interface PythonCommand {
  command: string
  args: string[]
}

let pythonPromise: Promise<PythonCommand | null> | undefined

function runProcessCollect(
  command: string,
  args: string[],
  input: string | null,
  timeoutMs: number
): Promise<{ code: number | null; stdout: string } | null> {
  return new Promise((resolvePromise) => {
    let child: ChildProcessWithoutNullStreams
    try {
      // A neutral working folder: Python must not import modules from the user's project
      child = spawn(command, args, { cwd: tmpdir(), windowsHide: true })
    } catch {
      resolvePromise(null)
      return
    }
    let stdout = ''
    let settled = false
    const finish = (value: { code: number | null; stdout: string } | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(value)
    }
    const timer = setTimeout(() => {
      void killProcessTree(child.pid)
      finish(null)
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.resume()
    child.on('error', () => finish(null))
    child.on('close', (code) => finish({ code, stdout }))
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
  })
}

/** A working Python 3 interpreter (the Windows Store alias that only prints a hint does not count). */
function findPython(): Promise<PythonCommand | null> {
  pythonPromise ??= (async () => {
    const candidates: PythonCommand[] =
      process.platform === 'win32'
        ? [
            { command: 'python', args: [] },
            { command: 'py', args: ['-3'] },
            { command: 'python3', args: [] }
          ]
        : [
            { command: 'python3', args: [] },
            { command: 'python', args: [] }
          ]
    for (const candidate of candidates) {
      const res = await runProcessCollect(
        candidate.command,
        [...candidate.args, '-I', '-c', 'import sys;print(sys.version_info[0])'],
        null,
        8_000
      )
      if (res && res.code === 0 && res.stdout.trim() === '3') return candidate
    }
    return null
  })()
  return pythonPromise
}

// -I keeps the project folder and PYTHON* variables out of the import path
const PYTHON_SYNTAX_SCRIPT = [
  'import ast, json, sys',
  "texts = json.loads(sys.stdin.buffer.read().decode('utf-8'))",
  'out = []',
  'for text in texts:',
  '    if text is None:',
  '        out.append(None)',
  '        continue',
  '    try:',
  "        ast.parse(text, filename='<edited file>')",
  '        out.append([])',
  '    except SyntaxError as e:',
  "        out.append([[e.lineno or 0, e.offset or 0, e.msg or 'invalid syntax']])",
  '    except Exception as e:',
  '        out.append([[0, 0, str(e)]])',
  'sys.stdout.write(json.dumps(out))'
].join('\n')

async function pythonSyntaxIssues(texts: Array<string | null>): Promise<Array<SyntaxIssue[] | null>> {
  const python = await findPython()
  if (!python) return texts.map(() => null)
  const res = await runProcessCollect(
    python.command,
    [...python.args, '-I', '-c', PYTHON_SYNTAX_SCRIPT],
    JSON.stringify(texts),
    10_000
  )
  if (!res || res.code !== 0) return texts.map(() => null)
  try {
    const parsed = JSON.parse(res.stdout) as Array<Array<[number, number, string]> | null>
    return parsed.map((entry) =>
      entry ? entry.map(([line, column, message]) => ({ line, column, message })) : null
    )
  } catch {
    return texts.map(() => null)
  }
}

/** Syntax issues of each text (null entries stay null; null results mean "could not check"). */
async function checkSyntaxOfTexts(
  lang: SyntaxLanguage,
  filePath: string,
  texts: Array<string | null>
): Promise<Array<SyntaxIssue[] | null>> {
  if (lang.kind === 'python') return pythonSyntaxIssues(texts)
  const results: Array<SyntaxIssue[] | null> = []
  for (const text of texts) {
    if (text === null) {
      results.push(null)
      continue
    }
    if (lang.kind === 'script') results.push(await scriptSyntaxIssues(filePath, text, lang.scriptKind))
    else if (lang.kind === 'json') results.push(jsonSyntaxIssues(text, lang.jsonc))
    else results.push(yamlSyntaxIssues(text))
  }
  return results
}

/** Syntax issues of one file's text, or null when the type is not checked or the checker is missing. */
export async function checkFileSyntax(filePath: string, text: string): Promise<SyntaxIssue[] | null> {
  const lang = syntaxLanguageOf(filePath)
  if (!lang || text.length > SYNTAX_CHECK_MAX_CHARS) return null
  const [result] = await checkSyntaxOfTexts(lang, filePath, [text])
  return result ?? null
}

const SYNTAX_NOTE_MAX_ISSUES = 6

/**
 * A note for the model when an edit left a file with more syntax errors than it had before, or null.
 * Files that were already broken in the same way stay quiet, so templates and unusual dialects do
 * not get flagged on every edit.
 */
export async function describeSyntaxRegression(
  filePath: string,
  beforeText: string | null,
  afterText: string
): Promise<string | null> {
  const lang = syntaxLanguageOf(filePath)
  if (!lang || afterText.length > SYNTAX_CHECK_MAX_CHARS) return null
  const before = beforeText !== null && beforeText.length <= SYNTAX_CHECK_MAX_CHARS ? beforeText : null
  let results: Array<SyntaxIssue[] | null>
  try {
    results = await checkSyntaxOfTexts(lang, filePath, [before, afterText])
  } catch {
    return null
  }
  const after = results[1]
  if (!after || after.length === 0) return null
  const beforeCount = results[0]?.length ?? 0
  if (after.length <= beforeCount) return null
  const shown = after
    .slice(0, SYNTAX_NOTE_MAX_ISSUES)
    .map((i) => `  line ${i.line || '?'}${i.column ? `, col ${i.column}` : ''}: ${i.message}`)
  if (after.length > SYNTAX_NOTE_MAX_ISSUES) {
    shown.push(`  ...and ${after.length - SYNTAX_NOTE_MAX_ISSUES} more`)
  }
  const had = beforeCount > 0 ? ` (it had ${beforeCount} before this edit)` : ''
  return [
    `Syntax check (${lang.label}): after this edit ${basename(filePath)} has ${after.length} syntax error(s)${had}:`,
    ...shown,
    'The change was saved as written. Fix these errors before building on it.'
  ].join('\n')
}

// =============================================================================================
// Project checks
// =============================================================================================

export type CheckStep =
  | { type: 'shell'; commandLine: string }
  /** A Node.js script, run with this app's own runtime */
  | { type: 'node'; script: string; args: string[]; display: string }

export type CheckSource = 'custom' | 'script' | 'project-test' | 'tsc' | 'ruff' | 'cargo' | 'go'

export interface DetectedCheck {
  command: string
  label: string
  source: CheckSource
  steps: CheckStep[]
  /** What to add to the allow list so it runs without asking in strict mode */
  allowPrefix: string
  covers: (filePath: string) => boolean
}

export interface CheckPlan {
  /** The same check in the same folder has the same key across runs */
  key: string
  cwd: string
  command: string
  label: string
  source: CheckSource
  steps: CheckStep[]
  allowPrefix: string
  /** Changed files this check covers */
  files: string[]
}

const SCRIPT_EXTS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.astro',
  '.json'
])
const PYTHON_EXTS = new Set(['.py', '.pyi', '.pyw'])

/** Changes to these never start a user-defined check: docs, data and media. */
const NON_CODE_EXTS = new Set([
  '.md',
  '.mdx',
  '.markdown',
  '.txt',
  '.rst',
  '.adoc',
  '.log',
  '.csv',
  '.tsv',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.svg',
  '.pdf',
  '.lock',
  '.zip',
  '.mp3',
  '.mp4',
  '.wav'
])

/** Extensions that count as program code when telling the user no check was found. */
const CODE_EXTS = new Set([
  ...SCRIPT_EXTS,
  ...PYTHON_EXTS,
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.kts',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.php',
  '.rb',
  '.swift',
  '.dart',
  '.lua',
  '.scala'
])
CODE_EXTS.delete('.json')

/** Folders whose files never start a check (dependencies, caches, build output). */
const IGNORED_SEGMENTS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', 'dist', 'target'])

/** Whether changing this file calls for testing or checking (anything but docs, data and media). */
export function needsVerification(filePath: string): boolean {
  return !NON_CODE_EXTS.has(extname(filePath).toLowerCase())
}

export function isCodeFile(filePath: string): boolean {
  return CODE_EXTS.has(extname(filePath).toLowerCase())
}

function isIgnoredPath(filePath: string, workspaceRoot: string): boolean {
  return relative(workspaceRoot, filePath)
    .split(/[\\/]/)
    .some((segment) => IGNORED_SEGMENTS.has(segment.toLowerCase()))
}

const coversScripts = (filePath: string): boolean => SCRIPT_EXTS.has(extname(filePath).toLowerCase())
const coversPython = (filePath: string): boolean => PYTHON_EXTS.has(extname(filePath).toLowerCase())
const coversRust = (filePath: string): boolean =>
  extname(filePath).toLowerCase() === '.rs' || basename(filePath).toLowerCase() === 'cargo.toml'
const coversGo = (filePath: string): boolean =>
  extname(filePath).toLowerCase() === '.go' || ['go.mod', 'go.sum'].includes(basename(filePath).toLowerCase())
const coversAnyCode = (filePath: string): boolean => !NON_CODE_EXTS.has(extname(filePath).toLowerCase())

/** package.json scripts that only check, in order of preference */
const TYPECHECK_SCRIPT_NAMES = ['typecheck', 'type-check', 'check-types', 'check:types', 'types:check', 'check']

function readJsonObject(filePath: string, jsonc = false): Record<string, unknown> | null {
  const text = readTextIfExists(filePath)
  if (text === null) return null
  try {
    const parsed: unknown = JSON.parse(jsonc ? blankJsoncExtras(text) : text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Scripts that would not exit on their own or would rewrite files are left out. */
function isUsableCheckScript(script: string): boolean {
  return !/(?:^|\s)(?:--watch|-w|--fix)(?:\s|=|$)/.test(script)
}

/** A narrow, finite fallback for small JS projects without static checks.
 * A script still runs project code: AutoCheck only admits this inside the sandbox. */
function hasLocalTest(scripts: Record<string, unknown>): boolean {
  if ('pretest' in scripts || 'posttest' in scripts || typeof scripts.test !== 'string') return false
  const s = scripts.test.trim()
  if (!s || s.length > 512 || !/^[\w./ *-]+$/.test(s) || /(?:\.\.|\/\/|e2e|integration|install|watch)/i.test(s)) return false
  if (/^(?:vitest run|jest --runInBand)$/.test(s)) return true
  if (/^node (?:\.\/)?(?:[\w-]+\/)*(?:(?:tests?|verify|check)|[\w.-]+\.(?:test|spec))\.[cm]?js$/.test(s)) return true
  return /^node --test(?: (?:\.\/)?[\w*][\w./*-]*\.[cm]?js)*$/.test(s)
}

type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm'

/** From the project folder up to the workspace root: packageManager field, then lock files. */
export function detectPackageManager(dir: string, workspaceRoot: string): PackageManager {
  let current = resolve(dir)
  const root = resolve(workspaceRoot)
  for (;;) {
    const declared = readJsonObject(join(current, 'package.json'))?.packageManager
    if (typeof declared === 'string') {
      const name = declared.split('@')[0]
      if (name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'npm') return name
    }
    if (existsSync(join(current, 'pnpm-lock.yaml')) || existsSync(join(current, 'pnpm-workspace.yaml'))) {
      return 'pnpm'
    }
    if (existsSync(join(current, 'yarn.lock'))) return 'yarn'
    if (existsSync(join(current, 'bun.lockb')) || existsSync(join(current, 'bun.lock'))) return 'bun'
    if (existsSync(join(current, 'package-lock.json'))) return 'npm'
    const parent = dirname(current)
    if (parent === current || !isPathInside(parent, root)) break
    current = parent
  }
  return 'npm'
}

/** The project's own TypeScript compiler (nearest node_modules up to the workspace root), else this app's. */
function findTscScript(dir: string, workspaceRoot: string): string | null {
  let current = resolve(dir)
  const root = resolve(workspaceRoot)
  for (;;) {
    const candidate = join(current, 'node_modules', 'typescript', 'lib', 'tsc.js')
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current || !isPathInside(parent, root)) break
    current = parent
  }
  return bundledTypeScript()
}

/**
 * The tsconfig files to check. A "solution" tsconfig (empty files list, only references, as in Vite's
 * templates) checks nothing by itself, so its referenced projects are checked instead.
 */
function tsconfigTargets(tsconfigPath: string): string[] {
  const config = readJsonObject(tsconfigPath, true)
  const references = Array.isArray(config?.references) ? config.references : []
  const solutionOnly =
    Array.isArray(config?.files) && config.files.length === 0 && config.include === undefined
  if (!solutionOnly || references.length === 0) return [tsconfigPath]
  const targets: string[] = []
  for (const ref of references) {
    if (!isRecord(ref) || typeof ref.path !== 'string') continue
    let target = resolve(dirname(tsconfigPath), ref.path)
    try {
      if (statSync(target).isDirectory()) target = join(target, 'tsconfig.json')
    } catch {
      continue
    }
    if (existsSync(target) && !targets.includes(target)) targets.push(target)
    if (targets.length >= 6) break
  }
  return targets.length > 0 ? targets : [tsconfigPath]
}

function toPosix(p: string): string {
  return p.split(sep).join('/')
}

// Only discover a small, conventional unittest suite. Never interpolate an
// entry name into a shell command, import the project in the host process or
// follow a link outside the selected workspace to decide what to run.
function unittestCommand(dir: string, root: string, pyproject: string): string | undefined {
  if (/^\s*\[tool\.pytest\b/m.test(pyproject) || existsSync(join(dir, 'pytest.ini')) || existsSync(join(dir, 'conftest.py'))) return
  try {
    const realRoot = realpathSync.native(root)
    if (!isPathInside(realpathSync.native(dir), realRoot)) return
    for (const folder of ['tests', 'test', '']) {
      const start = join(dir, folder)
      if (!existsSync(start) || !lstatSync(start).isDirectory()) continue
      if (!isPathInside(realpathSync.native(start), realRoot) || existsSync(join(start, 'conftest.py'))) return
      const tests = readdirSync(start, { withFileTypes: true }).filter(e => /^test[\w]*\.py$/.test(e.name))
      if (!tests.length) continue
      if (tests.length > 24) return
      let found = false
      for (const item of tests) {
        if (!item.isFile() || /e2e|integration/i.test(item.name)) return
        const file = join(start, item.name)
        const info = lstatSync(file)
        if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024) return
        const code = readTextIfExists(file)
        if (!code || /^\s*(?:import pytest|from pytest\b)/m.test(code)) return
        if (/^(?:import unittest\b|from unittest import .*TestCase\b)/m.test(code) &&
            /^class \w+\s*\(\s*(?:unittest\.)?TestCase\s*\)/m.test(code) &&
            /^[ \t]+def test\w*\s*\(/m.test(code)) found = true
        else if (/^def test\w*\s*\(/m.test(code)) return  // pytest-style functions would be silently skipped
      }
      if (found) return 'python -m unittest discover' + (folder ? ' -s ' + folder : '')
    }
  } catch { /* disappeared or not readable: leave it for a manual check */ }
}

/** Every check the folder offers, best first. */
export function detectChecksInDir(dir: string, workspaceRoot: string, discoverPython = true): DetectedCheck[] {
  const found: DetectedCheck[] = []
  const pkg = readJsonObject(join(dir, 'package.json'))
  const scripts = isRecord(pkg?.scripts) ? pkg.scripts : {}
  const scriptCheck = (name: string, label: string): DetectedCheck => {
    const pm = detectPackageManager(dir, workspaceRoot)
    const command = `${pm} run ${name}`
    return {
      command,
      label,
      source: 'script',
      steps: [{ type: 'shell', commandLine: command }],
      allowPrefix: command,
      covers: coversScripts
    }
  }

  const typecheckScript = TYPECHECK_SCRIPT_NAMES.find((name) => {
    const script = scripts[name]
    return typeof script === 'string' && isUsableCheckScript(script)
  })
  if (typecheckScript) {
    found.push(scriptCheck(typecheckScript, '类型检查'))
  } else if (existsSync(join(dir, 'tsconfig.json'))) {
    const tsc = findTscScript(dir, workspaceRoot)
    if (tsc) {
      const targets = tsconfigTargets(join(dir, 'tsconfig.json'))
      const steps: CheckStep[] = targets.map((target) => {
        const shown = toPosix(relative(dir, target)) || 'tsconfig.json'
        return {
          type: 'node',
          script: tsc,
          args: ['--noEmit', '--pretty', 'false', '-p', target],
          display: `tsc --noEmit -p ${shown}`
        }
      })
      found.push({
        command: steps.map((s) => (s.type === 'node' ? s.display : s.commandLine)).join(' && '),
        label: 'TypeScript 类型检查',
        source: 'tsc',
        steps,
        allowPrefix: 'tsc --noEmit',
        covers: coversScripts
      })
    }
  }
  const lint = scripts.lint
  if (typeof lint === 'string' && isUsableCheckScript(lint)) {
    found.push(scriptCheck('lint', '代码检查（lint）'))
  }

  if (hasLocalTest(scripts)) {
    found.push({ ...scriptCheck('test', '项目测试'), source: 'project-test' })
  }

  const pyproject = readTextIfExists(join(dir, 'pyproject.toml')) ?? ''
  if (
    existsSync(join(dir, 'ruff.toml')) ||
    existsSync(join(dir, '.ruff.toml')) ||
    /^\s*\[tool\.ruff\b/m.test(pyproject)
  ) {
    found.push({
      command: 'ruff check .',
      label: 'Ruff 检查',
      source: 'ruff',
      steps: [{ type: 'shell', commandLine: 'ruff check .' }],
      allowPrefix: 'ruff check',
      covers: coversPython
    })
  }
  const unittest = discoverPython && unittestCommand(dir, workspaceRoot, pyproject)
  if (unittest) {
    found.push({
      command: unittest,
      label: 'Python 单元测试',
      source: 'project-test',
      steps: [{ type: 'shell', commandLine: unittest }],
      allowPrefix: unittest,
      covers: coversPython
    })
  }
  if (existsSync(join(dir, 'Cargo.toml'))) {
    found.push({
      command: 'cargo check --message-format=short',
      label: 'cargo check',
      source: 'cargo',
      steps: [{ type: 'shell', commandLine: 'cargo check --message-format=short' }],
      allowPrefix: 'cargo check',
      covers: coversRust
    })
  }
  if (existsSync(join(dir, 'go.mod'))) {
    found.push({
      command: 'go vet ./...',
      label: 'go vet',
      source: 'go',
      steps: [{ type: 'shell', commandLine: 'go vet ./...' }],
      allowPrefix: 'go vet',
      covers: coversGo
    })
  }
  return found
}

export function customCheck(command: string): DetectedCheck {
  return {
    command,
    label: '自定义检查',
    source: 'custom',
    steps: [{ type: 'shell', commandLine: command }],
    allowPrefix: command,
    covers: coversAnyCode
  }
}

/** Most project checks one pass runs; more projects touched at once are left out. */
const MAX_PLANS_PER_PASS = 3

/**
 * Which checks cover the changed files: the user's command for the workspace, else for each file
 * the nearest folder (up to the workspace root) whose project offers a check for that kind of file.
 */
export function planChecksForChanges(
  workspaceRoot: string,
  changedFiles: string[],
  customCommand: string | null,
  options: { preferTests?: boolean; skipTests?: boolean } = {}
): CheckPlan[] {
  const root = resolve(workspaceRoot)
  const relevant = Array.from(new Set(changedFiles.map((f) => resolve(f)))).filter(
    (f) => isPathInside(f, root) && f !== root && !isIgnoredPath(f, root)
  )
  if (relevant.length === 0) return []

  if (customCommand && customCommand.trim()) {
    const check = customCheck(customCommand.trim())
    const files = relevant.filter(check.covers)
    if (files.length === 0) return []
    return [{ key: `${root}|${check.command}`, cwd: root, ...withoutCovers(check), files }]
  }

  const discoverPython = !options.skipTests && relevant.some(coversPython)
  const detectedByDir = new Map<string, DetectedCheck[]>()
  const plans = new Map<string, CheckPlan>()
  for (const file of relevant) {
    let dir = dirname(file)
    while (isPathInside(dir, root)) {
      let checks = detectedByDir.get(dir)
      if (!checks) {
        checks = detectChecksInDir(dir, root, discoverPython)
        if (options.skipTests) checks = checks.filter(c => c.source !== 'project-test')
        else if (options.preferTests) checks.sort((a, b) => Number(b.source === 'project-test') - Number(a.source === 'project-test'))
        detectedByDir.set(dir, checks)
      }
      const hit = checks.find((c) => c.covers(file))
      if (hit) {
        const key = `${dir}|${hit.command}`
        const existing = plans.get(key)
        if (existing) existing.files.push(file)
        else plans.set(key, { key, cwd: dir, ...withoutCovers(hit), files: [file] })
        break
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return Array.from(plans.values())
    .sort((a, b) => b.files.length - a.files.length)
    .slice(0, MAX_PLANS_PER_PASS)
}

function withoutCovers(check: DetectedCheck): Omit<DetectedCheck, 'covers'> {
  const { covers: _covers, ...rest } = check
  return rest
}

// =============================================================================================
// Running a check and reading its errors
// =============================================================================================

export interface CheckDiagnostic {
  /** Absolute path, when the line names a file */
  file: string | null
  line: number | null
  column: number | null
  severity: 'error' | 'warning'
  code: string | null
  message: string
  /** The output line(s) it came from */
  raw: string
}

export interface CheckRunResult {
  status: 'passed' | 'failed' | 'timeout' | 'unavailable' | 'aborted'
  exitCode: number | null
  durationMs: number
  /** Combined stdout/stderr, colour codes removed, long output trimmed in the middle */
  output: string
  diagnostics: CheckDiagnostic[]
  /** Why it could not run (unavailable) */
  detail?: string
}

/** Keeps the start and the end of long output. */
class OutputCollector {
  private head = ''
  private tail = ''
  private skipped = 0

  constructor(
    private readonly headMax = 48_000,
    private readonly tailMax = 200_000
  ) {}

  push(text: string): void {
    if (!text) return
    let rest = text
    if (this.skipped === 0 && this.tail.length === 0 && this.head.length < this.headMax) {
      const take = Math.min(rest.length, this.headMax - this.head.length)
      this.head += rest.slice(0, take)
      rest = rest.slice(take)
    }
    if (!rest) return
    this.tail += rest
    if (this.tail.length > this.tailMax) {
      this.skipped += this.tail.length - this.tailMax
      this.tail = this.tail.slice(this.tail.length - this.tailMax)
    }
  }

  toString(): string {
    return this.skipped > 0
      ? `${this.head}\n... [${this.skipped} characters of output skipped] ...\n${this.tail}`
      : this.head + this.tail
  }
}

export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
}

const CHECK_ENV = { FORCE_COLOR: '0', NO_COLOR: '1', CI: '1' }

type StepOutcome =
  | { kind: 'exited'; exitCode: number }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'spawn-error'; message: string }

function runStep(
  step: CheckStep,
  cwd: string,
  timeoutMs: number,
  collector: OutputCollector,
  signal?: AbortSignal,
  sandbox?: SandboxLaunch
): Promise<StepOutcome> {
  return new Promise((resolvePromise) => {
    let child: ChildProcessWithoutNullStreams
    try {
      const nodeEnv = { ...process.env, ...CHECK_ENV, ELECTRON_RUN_AS_NODE: '1' }
      const script = step.type === 'node' && sandbox?.nodeExe && step.script === bundledTypeScript()
        ? join(dirname(sandbox.nodeExe), 'node_modules', 'typescript', 'lib', 'tsc.js') : undefined
      child =
        step.type === 'shell'
          ? spawnShellCommand(step.commandLine, cwd, CHECK_ENV, sandbox)
          : sandbox
            ? spawnSandboxedProgram(sandbox.nodeExe ?? process.execPath, [script ?? step.script, ...step.args], cwd, nodeEnv, sandbox)
            : spawn(process.execPath, [step.script, ...step.args], { cwd, windowsHide: true, env: nodeEnv })
    } catch (err) {
      resolvePromise({ kind: 'spawn-error', message: err instanceof Error ? err.message : String(err) })
      return
    }
    const outDecoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    child.stdout.on('data', (chunk: Buffer) => collector.push(outDecoder.write(chunk)))
    child.stderr.on('data', (chunk: Buffer) => collector.push(errDecoder.write(chunk)))

    let settled = false
    const finish = (outcome: StepOutcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      collector.push(outDecoder.end())
      collector.push(errDecoder.end())
      resolvePromise(outcome)
    }
    const stop = (outcome: StepOutcome): void => {
      void killProcessTree(child.pid).finally(() => finish(outcome))
    }
    const timer = setTimeout(() => stop({ kind: 'timeout' }), Math.max(1, timeoutMs))
    const onAbort = (): void => stop({ kind: 'aborted' })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => finish({ kind: 'spawn-error', message: err.message }))
    child.on('close', (code) => finish({ kind: 'exited', exitCode: code ?? 1 }))
  })
}

const MISSING_COMMAND_RE =
  /is not recognized as (?:the name of )?(?:a |an )?(?:cmdlet|internal or external command)|无法将.{0,80}识别为|command not found|: not found\b|CommandNotFoundException|ERR_PNPM_NO_SCRIPT|Missing script:|ENOENT/i

export async function runCheckPlan(
  plan: Pick<CheckPlan, 'cwd' | 'steps'>,
  /** `sandbox`: run the steps in the command sandbox */
  opts: { timeoutMs: number; signal?: AbortSignal; sandbox?: SandboxLaunch }
): Promise<CheckRunResult> {
  const started = Date.now()
  const deadline = started + opts.timeoutMs
  const collector = new OutputCollector()
  let exitCode = 0
  const done = (
    status: CheckRunResult['status'],
    extra: Partial<CheckRunResult> = {}
  ): CheckRunResult => {
    const output = stripAnsi(collector.toString())
    return {
      status,
      exitCode: status === 'passed' || status === 'failed' ? exitCode : null,
      durationMs: Date.now() - started,
      output,
      diagnostics: status === 'failed' || status === 'passed' ? parseCheckOutput(output, plan.cwd) : [],
      ...extra
    }
  }

  for (const step of plan.steps) {
    if (plan.steps.length > 1) {
      collector.push(`> ${step.type === 'node' ? step.display : step.commandLine}\n`)
    }
    const outcome = await runStep(step, plan.cwd, deadline - Date.now(), collector, opts.signal, opts.sandbox)
    if (outcome.kind === 'aborted') return done('aborted')
    if (outcome.kind === 'timeout') return done('timeout')
    if (outcome.kind === 'spawn-error') return done('unavailable', { detail: outcome.message })
    if (outcome.exitCode !== 0 && exitCode === 0) exitCode = outcome.exitCode
  }
  if (exitCode === 0) return done('passed')
  const result = done('failed')
  if (result.diagnostics.length === 0 && MISSING_COMMAND_RE.test(result.output)) {
    const lastLines = result.output.trim().split('\n').slice(-4).join('\n')
    return { ...result, status: 'unavailable', detail: lastLines.slice(0, 600) }
  }
  return result
}

// ---- Reading diagnostics -------------------------------------------------------------------

/** tsc: `src/a.ts(12,5): error TS2322: ...` */
const TSC_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s*(.*)$/
/** gcc style, also go, cargo --message-format=short, ruff: `path:12:5: message` */
const FILE_LINE_COL_RE = /^((?:[A-Za-z]:)?[^:<>"|?*\n]*?\.[A-Za-z0-9]{1,10}):(\d+):(\d+):?\s*(.*)$/
/** mypy style: `path:12: error: message` */
const FILE_LINE_SEVERITY_RE = /^((?:[A-Za-z]:)?[^:<>"|?*\n]*?\.[A-Za-z0-9]{1,10}):(\d+):\s*(error|warning|note)\s*:\s*(.*)$/i
/** ESLint "stylish": a file path alone on a line, then indented `12:5  error  message  rule` rows */
const ESLINT_FILE_RE = /^((?:[A-Za-z]:)?[\\/]?[^\s<>"|?*:][^<>"|?*\n]*\.[A-Za-z0-9]{1,10})$/
const ESLINT_ROW_RE = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?\s*$/

function severityAndCode(rest: string): { severity: 'error' | 'warning'; code: string | null; message: string } {
  const tagged = /^(error|warning|warn|note|info|help)(?:\[([^\]]+)\])?\s*:?\s*(.*)$/i.exec(rest)
  if (tagged) {
    const word = tagged[1]!.toLowerCase()
    return {
      severity: word === 'error' ? 'error' : 'warning',
      code: tagged[2] ?? null,
      message: tagged[3] ?? ''
    }
  }
  const coded = /^([A-Z]{1,4}\d{2,5})\b\s*(?:\[\*\]\s*)?(.*)$/.exec(rest)
  if (coded) return { severity: 'error', code: coded[1]!, message: coded[2] ?? '' }
  return { severity: 'error', code: null, message: rest }
}

export function parseCheckOutput(output: string, cwd: string): CheckDiagnostic[] {
  const diagnostics: CheckDiagnostic[] = []
  const toAbs = (file: string): string => (isAbsolute(file) ? resolve(file) : resolve(cwd, file))
  let eslintFile: string | null = null
  let last: CheckDiagnostic | null = null

  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    if (!line) {
      eslintFile = null
      last = null
      continue
    }

    if (eslintFile) {
      const row = ESLINT_ROW_RE.exec(line)
      if (row) {
        last = {
          file: eslintFile,
          line: Number(row[1]),
          column: Number(row[2]),
          severity: row[3] === 'error' ? 'error' : 'warning',
          code: row[5] ?? null,
          message: row[4]!.trim(),
          raw: `${toPosix(relative(cwd, eslintFile))}:${row[1]}:${row[2]} ${row[3]} ${row[4]!.trim()}${row[5] ? ` (${row[5]})` : ''}`
        }
        diagnostics.push(last)
        continue
      }
      eslintFile = null
    }

    const tsc = TSC_RE.exec(line)
    if (tsc) {
      last = {
        file: toAbs(tsc[1]!.trim()),
        line: Number(tsc[2]),
        column: Number(tsc[3]),
        severity: tsc[4] === 'error' ? 'error' : 'warning',
        code: tsc[5]!,
        message: tsc[6]!.trim(),
        raw: line
      }
      diagnostics.push(last)
      continue
    }

    const withSeverity = FILE_LINE_SEVERITY_RE.exec(line)
    if (withSeverity) {
      const word = withSeverity[3]!.toLowerCase()
      last = {
        file: toAbs(withSeverity[1]!.trim()),
        line: Number(withSeverity[2]),
        column: null,
        severity: word === 'error' ? 'error' : 'warning',
        code: null,
        message: withSeverity[4]!.trim(),
        raw: line
      }
      diagnostics.push(last)
      continue
    }

    const located = FILE_LINE_COL_RE.exec(line)
    if (located && !/^\s/.test(line)) {
      const parts = severityAndCode(located[4]!.trim())
      last = {
        file: toAbs(located[1]!.trim()),
        line: Number(located[2]),
        column: Number(located[3]),
        severity: parts.severity,
        code: parts.code,
        message: parts.message.trim(),
        raw: line
      }
      diagnostics.push(last)
      continue
    }

    // Indented lines after a diagnostic continue its message (tsc's "Type 'x' is not assignable...")
    if (last && /^\s+\S/.test(line) && !ESLINT_ROW_RE.test(line)) {
      if (last.raw.split('\n').length < 4) last.raw += `\n${line}`
      continue
    }
    last = null

    const fileOnly = ESLINT_FILE_RE.exec(line)
    if (fileOnly && /[\\/.]/.test(fileOnly[1]!)) {
      eslintFile = toAbs(fileOnly[1]!)
    }
  }
  return diagnostics
}

export function diagnosticKey(d: CheckDiagnostic, cwd: string): string {
  const file = d.file ? toPosix(relative(cwd, d.file)) : ''
  const normalizedFile = process.platform === 'win32' ? file.toLowerCase() : file
  return `${normalizedFile}|${d.code ?? ''}|${d.message.replace(/\s+/g, ' ').trim().slice(0, 300)}`
}

export interface CheckComparison {
  /**
   * Errors that were not there before. null when the check failed with output that does not list
   * errors in a known form while it did not fail before (or nothing is known about before).
   */
  newErrors: CheckDiagnostic[] | null
  /** Errors that were there before the changes too */
  preExistingCount: number
  /** It failed without listing errors, and failed before the changes too */
  failedBeforeToo: boolean
  /** Whether a result from before the changes was available */
  baselineKnown: boolean
}

/** Errors in `current` that `baseline` did not have (counted per error, ignoring line numbers). */
export function compareWithBaseline(
  current: CheckRunResult,
  baseline: CheckRunResult | undefined,
  cwd: string
): CheckComparison {
  const baselineKnown = baseline?.status === 'passed' || baseline?.status === 'failed'
  if (current.status !== 'failed') {
    return { newErrors: [], preExistingCount: 0, failedBeforeToo: false, baselineKnown }
  }
  const errors = current.diagnostics.filter((d) => d.severity === 'error')
  if (errors.length === 0) {
    const failedBeforeToo = baseline?.status === 'failed'
    return { newErrors: failedBeforeToo ? [] : null, preExistingCount: 0, failedBeforeToo, baselineKnown }
  }
  if (!baseline || baseline.status !== 'failed') {
    return { newErrors: errors, preExistingCount: 0, failedBeforeToo: false, baselineKnown }
  }
  const remaining = new Map<string, number>()
  for (const d of baseline.diagnostics) {
    if (d.severity !== 'error') continue
    const key = diagnosticKey(d, cwd)
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  const fresh: CheckDiagnostic[] = []
  let preExisting = 0
  for (const d of errors) {
    const key = diagnosticKey(d, cwd)
    const left = remaining.get(key) ?? 0
    if (left > 0) {
      remaining.set(key, left - 1)
      preExisting++
    } else {
      fresh.push(d)
    }
  }
  return { newErrors: fresh, preExistingCount: preExisting, failedBeforeToo: false, baselineKnown: true }
}

/** Unique diagnostic lines for people and the model, at most `maxItems` and about `maxChars`. */
export function formatDiagnostics(diagnostics: CheckDiagnostic[], maxItems: number, maxChars: number): string {
  const unique = Array.from(new Set(diagnostics.map((d) => d.raw)))
  const lines: string[] = []
  let size = 0
  for (const raw of unique) {
    if (lines.length >= maxItems) break
    if (lines.length > 0 && size + raw.length > maxChars) break
    const text = raw.length > maxChars ? `${raw.slice(0, maxChars)}…` : raw
    lines.push(text)
    size += text.length + 1
  }
  if (unique.length > lines.length) lines.push(`... and ${unique.length - lines.length} more`)
  return lines.join('\n')
}

/** The last lines of a check's output. */
export function outputTail(output: string, maxLines: number, maxChars: number): string {
  const lines = output.trimEnd().split('\n')
  let tail = lines.slice(-maxLines).join('\n')
  if (tail.length > maxChars) tail = tail.slice(tail.length - maxChars)
  return tail
}
