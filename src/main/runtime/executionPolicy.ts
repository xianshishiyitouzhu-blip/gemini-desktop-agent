import { dirname, isAbsolute, relative, resolve } from 'node:path'
import type {
  ApprovalKind,
  ExecutionPolicySettings,
  SlashCommandMode
} from '@shared/index'

/**
 * How a tool call touches the world. Drives both batch scheduling (reads and coordination run
 * concurrently, everything else runs one at a time in the order written) and approvals.
 */
export type ToolEffect =
  | 'read'
  | 'coordination'
  | 'interactive'
  | 'write'
  | 'command'
  | 'mcp'
  | 'browser'
  | 'other'

const READ_TOOLS = new Set([
  'read_file',
  'list_dir',
  'grep_search',
  'find_by_name',
  'search_skills',
  'search_web',
  'read_url_content',
  'read_board',
  'list_resources',
  'read_resource',
  'browser_snapshot',
  'browser_screenshot',
  // Records what the browser shows; hands the page to the user, who does the rest themselves
  'browser_record',
  'browser_handoff'
])

const COORDINATION_TOOLS = new Set([
  'update_focus',
  'update_steps',
  'invoke_subagent',
  'send_message',
  'define_subagent',
  'manage_subagents',
  'swarm',
  'post_message',
  'swarm_wait',
  'schedule',
  // Lessons for later conversations: the app's own notes, shown to the user in Settings
  'remember',
  'forget_memory'
])

export function classifyToolCall(name: string, args: Record<string, unknown>): ToolEffect {
  if (READ_TOOLS.has(name)) return 'read'
  if (COORDINATION_TOOLS.has(name)) return 'coordination'
  if (name === 'ask_question') return 'interactive'
  if (name === 'write_file' || name === 'edit_file') return 'write'
  if (name === 'run_command' || name === 'run_workflow') return 'command'
  if (name === 'manage_task') {
    const action = String(args.Action ?? '').toLowerCase()
    if (action === 'send_input') return 'command'
    if (action === 'kill') return 'coordination'
    return 'read'
  }
  if (name === 'call_mcp_tool' || name === 'activate_mcp_server' || name.startsWith('mcp__')) {
    return 'mcp'
  }
  if (name.startsWith('browser_')) return 'browser'
  return 'other'
}

/** Calls that may run at the same time as their neighbours in a batch. */
export function runsConcurrently(effect: ToolEffect): boolean {
  return effect === 'read' || effect === 'coordination'
}

/** Calls that still run after an earlier call in the same batch failed or was rejected. */
export function survivesEarlierFailure(effect: ToolEffect): boolean {
  return effect === 'read'
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

interface RiskPattern {
  re: RegExp
  reason: string
}

/**
 * Commands that ask first in auto mode. Heuristics over the command text (PowerShell, cmd and
 * POSIX spellings), so they catch the common destructive and outward-facing operations, not every
 * possible one.
 */
const RISKY_COMMAND_PATTERNS: RiskPattern[] = [
  {
    re: /\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b[^\n;|&]*?\s(?:-r\w*|-fo\w*|-rf|-fr|\/s|\/q|\/f)\b/i,
    reason: '递归或强制删除文件'
  },
  {
    re: /(?:^|[;&|]\s*)format(?:\.com)?\s+[a-z]:|\b(?:format-volume|clear-disk|initialize-disk|diskpart|bcdedit)\b|\bcipher(?:\.exe)?\s+\/w|\bvssadmin(?:\.exe)?\s+delete\b/i,
    reason: '磁盘或系统级操作'
  },
  {
    re: /\b(?:stop-computer|restart-computer)\b|\bshutdown(?:\.exe)?\s+[/-]/i,
    reason: '关机或重启'
  },
  {
    re: /\breg(?:\.exe)?\s+(?:add|delete|import|load|unload|restore|copy)\b|\b(?:set|new|remove|rename|clear)-itemproperty\b[^\n]*\bhk(?:lm|cu|cr|u|cc)\b|\bremove-item\b[^\n]*\bhk(?:lm|cu|cr|u|cc):/i,
    reason: '修改注册表'
  },
  {
    re: /\bset-executionpolicy\b|\btakeown\b|\bicacls\b[^\n]*\/(?:grant|setowner|reset|deny)|\b(?:set|add)-mppreference\b|\bnetsh(?:\.exe)?\s+(?:advfirewall|firewall)\b|\bnew-netfirewallrule\b/i,
    reason: '修改安全设置或文件权限'
  },
  {
    re: /\bgit\s+push\b|\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-[a-z]*f|\bgit\s+checkout\s+(?:--\s+)?\.(?:\s|$|;)|\bgit\s+restore\s+(?:--\S+\s+)*\.(?:\s|$|;)|\bgit\s+branch\s+-D\b|\bgit\s+filter-branch\b|\bgit\s+stash\s+(?:drop|clear)\b/i,
    reason: '推送到远端，或可能丢掉未提交的改动'
  },
  {
    re: /\b(?:npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bdocker\s+push\b|\bgh\s+release\s+create\b|\bdotnet\s+nuget\s+push\b/i,
    reason: '发布到外部仓库'
  },
  {
    re: /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|curl|wget)\b[^\n]*\|\s*(?:iex|invoke-expression|sh|bash|powershell|pwsh|python)\b|\biex\s*\(\s*(?:new-object\s+(?:system\.)?net\.webclient|\(?\s*(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b)|\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-e(?:nc\w*)?\s+[a-z0-9+/=]{16,}/i,
    reason: '下载并直接执行远程代码，或执行编码过的命令'
  },
  {
    re: /\bstop-process\b[^\n]*-name\b|\btaskkill(?:\.exe)?\b[^\n]*\/im\b|\bkillall\b|\bpkill\b/i,
    reason: '按名称结束进程（可能误杀其他程序）'
  },
  {
    re: /\b(?:npm|pnpm)\s+(?:i|install|add|uninstall|remove|rm|un)\b[^\n]*\s(?:-g|--global)\b|\byarn\s+global\b|\b(?:winget|choco|scoop)\s+(?:install|uninstall|upgrade|update)\b|\bmsiexec(?:\.exe)?\b/i,
    reason: '全局安装或卸载软件'
  },
  {
    re: /\b(?:copy-item|move-item|set-content|add-content|out-file|new-item|remove-item|copy|move|xcopy|robocopy|del|cp|mv|rm)\b[^\n]*[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata)\\/i,
    reason: '写入系统目录'
  },
  {
    re: /\bschtasks(?:\.exe)?\s+\/(?:create|change|delete)\b|\b(?:register|set|unregister)-scheduledtask\b|\bnew-service\b|\bsc(?:\.exe)?\s+(?:create|delete|config)\b|\bset-service\b/i,
    reason: '创建或修改计划任务、系统服务'
  },
  {
    re: /\bnet(?:\.exe)?\s+(?:user|localgroup)\b[^\n]*\s\/(?:add|delete)\b|\b(?:new|remove|set)-localuser\b|\badd-localgroupmember\b/i,
    reason: '修改系统账户'
  },
  {
    re: /\\(?:google\\chrome|microsoft\\edge|bravesoftware\\brave-browser)\\user data\\|\bcmdkey(?:\.exe)?\b|\bvaultcmd(?:\.exe)?\b/i,
    reason: '访问浏览器数据或系统凭据'
  },
  {
    re: /hooks\.json|mcp_config\.json|\.mcp\.json|\.gemini[\\/]+(?:config\b|settings\.json|mcp\.json)/i,
    reason: '涉及 agent 自身的 hooks / MCP / 全局配置'
  }
]

/** Python workflow scripts get a narrower check (the command patterns above are shell-specific). */
const RISKY_SCRIPT_PATTERNS: RiskPattern[] = [
  { re: /\bshutil\.rmtree\b|\bos\.removedirs\b/, reason: '递归删除目录' },
  { re: /hooks\.json|mcp_config\.json|\.mcp\.json/i, reason: '涉及 agent 自身的 hooks / MCP 配置' }
]

export function findCommandRisk(commandText: string): string | undefined {
  for (const p of RISKY_COMMAND_PATTERNS) {
    if (p.re.test(commandText)) return p.reason
  }
  return undefined
}

function findScriptRisk(scriptText: string): string | undefined {
  for (const p of RISKY_SCRIPT_PATTERNS) {
    if (p.re.test(scriptText)) return p.reason
  }
  return undefined
}

const READ_ONLY_COMMANDS = new Set([
  'ls',
  'dir',
  'gci',
  'get-childitem',
  'cat',
  'type',
  'gc',
  'get-content',
  'select-string',
  'sls',
  'findstr',
  'rg',
  'grep',
  'where',
  'where.exe',
  'which',
  'get-command',
  'gcm',
  'test-path',
  'get-item',
  'gi',
  'resolve-path',
  'pwd',
  'get-location',
  'echo',
  'write-output',
  'write-host',
  'measure-object',
  'sort-object',
  'select-object',
  'format-table',
  'format-list',
  'ft',
  'fl',
  'out-string',
  'get-date',
  'tree',
  'get-filehash',
  'get-process',
  'get-service'
])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'ls-files',
  'blame',
  'grep',
  'describe',
  'shortlog',
  'remote'
])

const VERSION_QUERY_RE = /^[\w.-]+(?:\.exe)?\s+(?:-v|--version|-version|version)$/i

/**
 * True for commands that only read (listing, searching, git status/diff/log, `--version`). Any
 * redirection, sub-expression or unknown program makes it not read-only.
 */
export function isReadOnlyCommand(commandText: string): boolean {
  const text = commandText.trim()
  if (!text) return false
  if (/[<>`]|\$\(|@\(/.test(text)) return false
  const segments = text.split(/\|\||&&|[;|&\n]/).map((s) => s.trim()).filter(Boolean)
  if (segments.length === 0) return false
  return segments.every((seg) => {
    if (VERSION_QUERY_RE.test(seg)) return true
    const tokens = seg.split(/\s+/)
    const program = (tokens[0] ?? '').toLowerCase().replace(/^&\s*/, '')
    if (program === 'git') {
      const sub = (tokens[1] ?? '').toLowerCase()
      if (!READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false
      // `git remote add`, `git branch -D` and friends write
      return !tokens.slice(2).some((t) => /^(?:add|remove|rm|rename|set-url|prune|-d|-D|--delete)$/.test(t))
    }
    return READ_ONLY_COMMANDS.has(program)
  })
}

/** The command's program plus its subcommand, e.g. "npm test", "git status", "python". */
export function deriveCommandPrefix(commandText: string): string {
  const tokens = commandText.trim().split(/\s+/).filter(Boolean)
  const first = tokens[0] ?? ''
  const second = tokens[1]
  if (second && /^[a-z][\w:.-]*$/i.test(second) && !/[\\/]/.test(second)) {
    return `${first} ${second}`
  }
  return first
}

function commandStartsWith(commandText: string, prefix: string): boolean {
  const cmd = commandText.trim().toLowerCase()
  const p = prefix.trim().toLowerCase()
  if (!p) return false
  return cmd === p || cmd.startsWith(`${p} `) || cmd.startsWith(`${p}\t`)
}

/**
 * Splits a command line into the simple commands it chains (`&&`, `||`, `;`, `|`, `&`, newlines),
 * respecting quotes. Returns null when the line has sub-expressions (`$(…)`, `@(…)`, backticks)
 * whose contents cannot be judged from the outside.
 */
export function splitCommandSegments(commandText: string): string[] | null {
  const text = commandText.trim()
  if (!text) return []
  if (/`|\$\(|@\(/.test(text)) return null
  const segments: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (quote) {
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
      continue
    }
    if (ch === '&' && (text[i - 1] === '>' || text[i + 1] === '>')) {
      current += ch // `2>&1`, `&>` are redirections, not separators
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      // `&&`, `||` and single separators all end the current segment
      if ((ch === '|' || ch === '&') && text[i + 1] === ch) i += 1
      segments.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (quote) return null // unbalanced quotes: cannot tell where commands start
  segments.push(current)
  return segments.map((s) => s.trim()).filter(Boolean)
}

/**
 * True when every simple command in the line starts with one of the prefixes (or, if
 * `readOnlyCounts`, is read-only). `npm test && git push` is NOT covered by an "npm test" rule.
 */
export function coveredByPrefixes(commandText: string, prefixes: string[], readOnlyCounts: boolean): boolean {
  if (prefixes.length === 0) return false
  const segments = splitCommandSegments(commandText)
  if (!segments || segments.length === 0) return false
  return segments.every(
    (seg) => prefixes.some((p) => commandStartsWith(seg, p)) || (readOnlyCounts && isReadOnlyCommand(seg))
  )
}

/** A deny entry is a substring, or a /regex/flags literal. */
export function matchesPattern(text: string, pattern: string): boolean {
  const trimmed = pattern.trim()
  if (!trimmed) return false
  const regexLiteral = /^\/(.+)\/([a-z]*)$/i.exec(trimmed)
  if (regexLiteral) {
    try {
      return new RegExp(regexLiteral[1]!, regexLiteral[2]!.includes('i') ? regexLiteral[2] : `${regexLiteral[2]}i`).test(text)
    } catch {
      return false
    }
  }
  return text.toLowerCase().includes(trimmed.toLowerCase())
}

// ---------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------

export function isPathInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/** Commands that delete what their arguments name, and commands that move it away. */
const REMOVE_COMMANDS = new Set(['remove-item', 'ri', 'rm', 'rmdir', 'rd', 'del', 'erase', 'rimraf'])
const MOVE_COMMANDS = new Set(['move-item', 'mi', 'mv', 'move'])
/** Shells and launchers that run a command line handed to them as arguments */
const SHELL_WRAPPERS = new Set([
  'cmd',
  'powershell',
  'pwsh',
  'bash',
  'sh',
  'wsl',
  'iex',
  'invoke-expression',
  'start-process',
  'saps',
  'start',
  'invoke-command',
  'icm'
])
const CD_COMMANDS = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd', 'push-location'])
const PATH_PARAMS = new Set(['-path', '-literalpath', '-lp', '-pspath'])
/** Parameters whose value is not something taken away */
const VALUE_PARAMS = new Set([
  '-filter',
  '-include',
  '-exclude',
  '-stream',
  '-credential',
  '-destination',
  '-erroraction',
  '-ea',
  '-warningaction',
  '-wa',
  '-errorvariable',
  '-ev',
  '-outvariable',
  '-ov'
])
/** PowerShell takes any unambiguous start of a parameter's name: -Dest is -Destination */
function isParam(params: Set<string>, name: string): boolean {
  if (params.has(name)) return true
  if (name.length < 3) return false
  for (const p of params) if (p.startsWith(name)) return true
  return false
}
/** Deleting or moving from code written into the command line: .NET calls, node -e, python -c */
const INLINE_REMOVAL_RE =
  /\[(?:system\.)?io\.(?:file|directory)\]::(?:delete|move)\b|\.(?:delete|moveto)\s*\(|\b(?:rmsync|rmdirsync|unlinksync|renamesync|rmtree|removedirs)\b|\bfs(?:\.promises)?\.(?:rm|rmdir|unlink|rename)\b|\bos\.(?:remove|unlink|rmdir|rename|replace)\s*\(|\bshutil\.move\b/i
const UNKNOWN_PART = '（命令里有事先看不出来的部分）'

/** A simple command's words, quotes kept around quoted words. */
function commandWords(segment: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const ch of segment) {
    if (quote) {
      current += ch
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") {
      current += ch
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) words.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current) words.push(current)
  return words
}

function unquote(word: string): string {
  const w = word.trim()
  return w.length >= 2 && (w[0] === '"' || w[0] === "'") && w[w.length - 1] === w[0] ? w.slice(1, -1) : w
}

function looksLikePath(word: string): boolean {
  const w = unquote(word)
  return !w.startsWith('-') && (/[\\/]/.test(w) || /^[a-z]:/i.test(w) || /^[~$]/.test(w) || w.startsWith('..'))
}

/** The program a command's first word starts: "rm" for rm.exe and C:\tools\rm.exe alike. */
function programName(word: string): string {
  return unquote(word).toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '')
}

/** A path argument without its PowerShell provider prefix (FileSystem::C:\x is C:\x). */
function plainPath(word: string): string {
  return unquote(word).trim().replace(/^.*::/, '')
}

/** Variables, ~, environment references and PowerShell drives (HKCU:, Env:) resolve only when run. */
function resolvesOnlyWhenRun(path: string): boolean {
  return /[$%`]/.test(path) || path.startsWith('~') || /^[a-z][\w-]+:/i.test(path)
}

/** The path arguments of a simple command, given the words after its name. */
function pathArguments(args: string[]): string[] {
  const paths: string[] = []
  let skipValue = false
  for (const word of args) {
    if (skipValue) {
      skipValue = false
      continue
    }
    if (/^-[a-z]/i.test(word)) {
      const colon = word.indexOf(':')
      const name = (colon > 0 ? word.slice(0, colon) : word).toLowerCase()
      if (isParam(PATH_PARAMS, name)) {
        if (colon > 0 && word.slice(colon + 1)) paths.push(word.slice(colon + 1))
      } else if (isParam(VALUE_PARAMS, name) && colon < 0) {
        skipValue = true
      }
      continue
    }
    // cmd switches (/s /q /d), not Unix-style paths
    if (/^\/[a-z?]$/i.test(word)) continue
    paths.push(word)
  }
  return paths
}

export interface OutsideRemoval {
  /** The outside path, or what could not be judged */
  target: string
  /** False when where it points is only known once the command runs */
  certain: boolean
}

const UNKNOWN_REMOVAL: OutsideRemoval = { target: UNKNOWN_PART, certain: false }

/**
 * The first thing a delete or move command would take away from outside the given folders, or
 * that cannot be judged beforehand (variables, ~, environment references, code written into the
 * command line); undefined when there is none. The sandbox does not stop every delete (not in
 * folders other sandboxed commands may change), so these commands ask instead. A heuristic over the command text: programs and scripts that delete things
 * on their own are not seen.
 */
export function findOutsideRemoval(commandText: string, cwd: string, allowedRoots: string[]): OutsideRemoval | undefined {
  return scanRemoval(commandText, resolve(cwd), allowedRoots, 0)
}

/** `cwd` is null once a `cd` made the current folder unknown. */
function scanRemoval(commandText: string, cwd: string | null, roots: string[], depth: number): OutsideRemoval | undefined {
  // PowerShell's backtick escapes (`n, `", line continuations) are text, not sub-commands
  const text = commandText.replace(/`([\s\S])/g, (_, c: string) =>
    c === '"' ? "'" : c === "'" ? '"' : /\s/.test(c) ? ' ' : c
  )
  const segments = splitCommandSegments(text)
  if (segments === null) {
    // Sub-expressions ($(…), @(…)) cannot be judged: ask when a delete command starts somewhere in
    // the line, or code in it deletes
    const removes =
      /(?:^|[;|&({\n]\s*)(?:remove-item|ri|rm|rmdir|rd|del|erase|rimraf|move-item|mi|mv|move|robocopy)(?:\.exe)?\s/i
    return removes.test(text) || INLINE_REMOVAL_RE.test(text) ? UNKNOWN_REMOVAL : undefined
  }
  const outside = (path: string): boolean => !roots.some((root) => isPathInside(path, root))
  let here = cwd
  /** What a path argument takes away, when that is outside or cannot be told beforehand */
  const judge = (word: string): OutsideRemoval | undefined => {
    const path = plainPath(word)
    if (!path) return undefined
    if (resolvesOnlyWhenRun(path) || (here === null && !isAbsolute(path))) return { target: path, certain: false }
    const absolute = resolve(here ?? '', path)
    return outside(absolute) ? { target: absolute, certain: true } : undefined
  }

  for (const segment of segments) {
    const words = commandWords(segment)
    // Later words keep their quotes: a quoted "rm" is text, not a command
    const names = words.map((w, i) => (i === 0 ? programName(w) : w.toLowerCase().replace(/\.exe$/, '')))
    const head = names[0] ?? ''
    if (head === 'git') continue // git rm / git mv stay inside the repository
    if (INLINE_REMOVAL_RE.test(segment)) return UNKNOWN_REMOVAL
    if (CD_COMMANDS.has(head)) {
      const dest = plainPath(pathArguments(words.slice(1))[0] ?? '')
      if (dest) {
        here =
          /^[-+]$/.test(dest) || resolvesOnlyWhenRun(dest) || (here === null && !isAbsolute(dest))
            ? null
            : resolve(here ?? '', dest)
      }
      continue
    }
    if (head === 'popd' || head === 'pop-location') {
      here = null
      continue
    }
    // The command may come after a runner or a wrapper: npx rimraf …, cmd /c del …
    const at = names.findIndex(
      (n) => REMOVE_COMMANDS.has(n) || MOVE_COMMANDS.has(n) || SHELL_WRAPPERS.has(n) || n === 'robocopy'
    )
    if (at < 0) continue
    const name = names[at]!
    const args = words.slice(at + 1)
    if (SHELL_WRAPPERS.has(name)) {
      // A shell given a command line of its own (cmd /c …, powershell -Command "…"): judge that line.
      // An encoded one cannot be read
      if ((name === 'powershell' || name === 'pwsh') && args.some((a) => /^-(?:e|ec|enc\w*)$/i.test(a))) {
        return UNKNOWN_REMOVAL
      }
      const line = args.map(unquote).join(' ')
      // Folder changes in there are not followed: relative paths in such a line count as unknown
      const changesFolder =
        /(?:^|[\s;&|])(?:cd|chdir|set-location|sl|pushd|push-location|popd|pop-location)(?:\s|$)|\s-(?:workingdirectory|wd)\b|\s--cd\b/i.test(
          ` ${line}`
        )
      const inner = depth < 3 ? scanRemoval(line, changesFolder ? null : here, roots, depth + 1) : UNKNOWN_REMOVAL
      if (inner) return inner
      continue
    }
    let taken: string[]
    if (name === 'robocopy') {
      // Mirroring and purging delete from the destination, moving takes from the source
      if (!args.some((a) => /^\/(?:mir|purge|mov|move)$/i.test(a))) continue
      taken = args.filter((a) => !a.startsWith('/')).slice(0, 2)
    } else {
      const targets = pathArguments(args)
      // A move's last plain argument is where things go
      taken = MOVE_COMMANDS.has(name) && targets.length > 1 ? targets.slice(0, -1) : targets
    }
    if (taken.length === 0) {
      // Nothing named: it takes what the pipeline hands it (judge the paths the other commands of
      // the line name; a cd's folder is already followed), or works in the current folder
      taken = segments
        .filter((s) => s !== segment)
        .map(commandWords)
        .filter((w) => !CD_COMMANDS.has(programName(w[0] ?? '')))
        .flatMap((w) => w.slice(1))
        .filter(looksLikePath)
      if (taken.length === 0) {
        if (here === null) return UNKNOWN_REMOVAL
        if (outside(here)) return { target: here, certain: true }
        continue
      }
    }
    for (const target of taken.flatMap((t) => t.split(','))) {
      const found = judge(target)
      if (found) return found
    }
  }
  return undefined
}

/**
 * A workspace is trusted when it is, or sits inside, a folder the user trusted. Only trusted
 * workspaces may contribute hooks.json / MCP server configs, which start programs on their own.
 */
export function isWorkspaceTrusted(workspacePath: string, trustedRoots: string[]): boolean {
  const ws = workspacePath.trim()
  if (!ws) return false
  return trustedRoots.some((root) => root.trim() !== '' && isPathInside(ws, root.trim()))
}

/** Files and folders that steer the agent itself; writes to them always ask. */
export function listProtectedPaths(homeDir: string, workspaceRoot: string): string[] {
  const home = resolve(homeDir)
  const ws = resolve(workspaceRoot)
  return [
    resolve(home, '.gemini', 'config'),
    resolve(home, '.gemini', 'settings.json'),
    resolve(home, '.agents'),
    resolve(ws, 'hooks.json'),
    resolve(ws, '.gemini', 'hooks.json'),
    resolve(ws, '.agents', 'hooks.json'),
    resolve(ws, '.mcp.json'),
    resolve(ws, '.gemini', 'mcp.json'),
    resolve(ws, '.gemini', 'mcp_config.json'),
    resolve(ws, '.gemini', 'settings.json')
  ]
}

// ---------------------------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------------------------

/** "Allow for this conversation" rules the user granted from an approval card. */
export interface ConversationApprovalRule {
  kind: 'command_prefix' | 'write_dir' | 'tool'
  value: string
}

export interface PolicyEvaluationContext {
  settings: ExecutionPolicySettings
  conversationMode: SlashCommandMode
  workspaceRoot: string
  artifactDir: string
  /** Extra folders writes may go to without asking in auto mode (e.g. the OS temp folder). */
  extraWritableRoots: string[]
  protectedPaths: string[]
  conversationRules: ConversationApprovalRule[]
  /** The command sandbox is on (Windows): RunOutsideSandbox asks, in every mode. */
  sandboxActive?: boolean
}

export interface ApprovalAsk {
  action: 'ask'
  kind: ApprovalKind
  reason: string
  command?: string
  cwd?: string
  filePath?: string
  /** The rule "allow for this conversation" would add; absent when not offered. */
  rememberRule?: ConversationApprovalRule
  rememberLabel?: string
  /** Leaving the sandbox: "always" adds this prefix to the commands that skip the sandbox. */
  sandboxBypassPrefix?: string
}

export type PolicyDecision = { action: 'allow' } | ApprovalAsk | { action: 'deny'; reason: string }

const ALLOW: PolicyDecision = { action: 'allow' }

function resolveArgPath(raw: unknown, workspaceRoot: string): string | undefined {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return undefined
  return isAbsolute(text) ? resolve(text) : resolve(workspaceRoot, text)
}

// A policy backstop for explicit desktop automation requests. This text check
// cannot isolate child processes, imported code or commands loaded from disk.
function requestsComAutomation(text: string): boolean {
  return /(?:^|\s)-ComObject\b|(?:\.|::)\s*(?:GetTypeFromProgID|GetTypeFromCLSID|GetActiveObject|CoCreateInstance)\s*\(|\b(?:win32com\.client|comtypes\.client)\b|\b(?:CreateObject|ActiveXObject)\s*\(/i.test(text)
}

function commandTextOf(name: string, args: Record<string, unknown>): string {
  if (name === 'run_command') return String(args.CommandLine ?? '')
  if (name === 'manage_task') return String(args.Input ?? '')
  if (name === 'run_workflow') {
    if (typeof args.Script === 'string' && args.Script.trim()) return args.Script
    return `python ${String(args.ScriptPath ?? '')}`.trim()
  }
  return ''
}

function ruleAllows(rules: ConversationApprovalRule[], kind: ConversationApprovalRule['kind'], test: (value: string) => boolean): boolean {
  return rules.some((r) => r.kind === kind && test(r.value))
}

export function evaluateToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx: PolicyEvaluationContext
): PolicyDecision {
  // Unlike a general MCP call, the window controller requires a non-rememberable
  // confirmation for each action, including in full mode. Never double-prompt.
  if (name === 'computer_use') {
    return ctx.conversationMode === 'plan'
      ? { action: 'deny', reason: '计划模式不能操作电脑。' }
      : ALLOW
  }
  const effect = classifyToolCall(name, args)
  if (effect === 'read' || effect === 'coordination' || effect === 'interactive') return ALLOW

  const mode = ctx.settings.approvalMode
  const planGate = ctx.conversationMode === 'plan'

  if (effect === 'write') {
    const target = resolveArgPath(args.Path, ctx.workspaceRoot)
    if (!target) return ALLOW // the tool reports the missing path itself
    const inArtifacts = isPathInside(target, ctx.artifactDir)
    if (planGate && !inArtifacts) {
      return {
        action: 'deny',
        reason:
          'Plan mode: project files cannot be changed until the user approves the plan. Write the plan to the artifact directory (implementation_plan.md with RequestFeedback=true) and wait for approval.'
      }
    }
    if (ctx.protectedPaths.some((p) => isPathInside(target, p))) {
      return {
        action: 'ask',
        kind: 'write',
        reason: '修改 agent 自身的 hooks / MCP / 全局规则配置',
        filePath: target
      }
    }
    if (mode === 'full' || inArtifacts) return ALLOW
    const writeDirRule: ConversationApprovalRule = { kind: 'write_dir', value: dirname(target) }
    const rememberLabel = `「${dirname(target)}」下的文件`
    if (ruleAllows(ctx.conversationRules, 'write_dir', (dir) => isPathInside(target, dir))) {
      return ALLOW
    }
    const inWorkspace =
      isPathInside(target, ctx.workspaceRoot) ||
      ctx.extraWritableRoots.some((root) => isPathInside(target, root))
    if (mode === 'strict') {
      return {
        action: 'ask',
        kind: 'write',
        reason: inWorkspace ? '严格模式：修改文件前需要确认' : '写入工作区之外的文件',
        filePath: target,
        rememberRule: writeDirRule,
        rememberLabel
      }
    }
    if (inWorkspace) return ALLOW
    return {
      action: 'ask',
      kind: 'write',
      reason: '写入工作区之外的文件',
      filePath: target,
      rememberRule: writeDirRule,
      rememberLabel
    }
  }

  if (effect === 'command') {
    const text = commandTextOf(name, args)
    // Check before full access, prefix exemptions or an outside-sandbox retry.
    if (ctx.sandboxActive && requestsComAutomation(text)) {
      return {
        action: 'deny',
        reason: '命令包含 Windows COM 自动化调用，可能操作工作区以外的程序。沙箱开启时已拦截，未执行。'
      }
    }
    const cwd =
      name === 'run_command' && typeof args.Cwd === 'string' && args.Cwd.trim()
        ? resolveArgPath(args.Cwd, ctx.workspaceRoot)
        : name === 'run_workflow' && typeof args.Cwd === 'string' && args.Cwd.trim()
          ? resolveArgPath(args.Cwd, ctx.workspaceRoot)
          : undefined
    const isScript = name === 'run_workflow'
    const base = { action: 'ask' as const, kind: 'command' as const, command: text, cwd }

    // Running outside the command sandbox is the user's call in every mode, unless they already
    // chose "always" for these commands
    const leavesSandbox =
      ctx.sandboxActive === true &&
      args.RunOutsideSandbox === true &&
      (isScript || !coveredByPrefixes(text, ctx.settings.sandboxBypassCommands ?? [], false))

    const denyHit = ctx.settings.commandDenyList.find((p) => matchesPattern(text, p))
    if (denyHit) {
      return {
        ...base,
        reason: `命中你设置的“总是询问”规则：${denyHit}${leavesSandbox ? '，而且要在沙箱外运行' : ''}`
      }
    }
    if (leavesSandbox) {
      const risk = isScript ? findScriptRisk(text) : findCommandRisk(text)
      const prefix = isScript ? '' : deriveCommandPrefix(text)
      return {
        ...base,
        reason: risk
          ? `要在沙箱外运行，而且可能有风险：${risk}`
          : '要在沙箱外运行：这样命令可以改项目文件夹以外的东西',
        sandboxBypassPrefix: !risk && prefix ? prefix : undefined
      }
    }
    // The sandbox does not stop every delete (see findOutsideRemoval): taking things away from
    // outside the workspace asks, in every mode while the sandbox is on
    const removal = isScript
      ? undefined
      : findOutsideRemoval(text, cwd ?? ctx.workspaceRoot, [ctx.workspaceRoot, ctx.artifactDir, ...ctx.extraWritableRoots])
    const removalAsk = removal
      ? {
          ...base,
          reason: `${removal.certain ? '要删除或移走项目文件夹以外的东西' : '要删除或移走的东西可能在项目文件夹以外'}${
            ctx.sandboxActive === true ? '（沙箱挡不住所有删除）' : ''
          }：${removal.target}`
        }
      : undefined
    if (removalAsk && ctx.sandboxActive === true) return removalAsk
    if (mode === 'full') return ALLOW
    // Every chained command must be on the allow list: "npm test && git push" is not "npm test"
    if (!isScript && coveredByPrefixes(text, ctx.settings.commandAllowList, false)) {
      return ALLOW
    }
    if (removalAsk) return removalAsk
    const risk = isScript ? findScriptRisk(text) : findCommandRisk(text)
    if (risk) {
      return { ...base, reason: `可能有风险：${risk}` }
    }
    const readOnly = !isScript && isReadOnlyCommand(text)
    if (planGate && !readOnly) {
      return { ...base, reason: '计划模式：方案批准前运行会改动东西的命令需要确认' }
    }
    if (mode === 'strict' && !readOnly) {
      const prefix = isScript ? '' : deriveCommandPrefix(text)
      const rememberedPrefixes = ctx.conversationRules.filter((r) => r.kind === 'command_prefix').map((r) => r.value)
      if (!isScript && coveredByPrefixes(text, rememberedPrefixes, true)) {
        return ALLOW
      }
      return {
        ...base,
        reason: '严格模式：运行命令前需要确认',
        rememberRule: prefix ? { kind: 'command_prefix', value: prefix } : undefined,
        rememberLabel: prefix ? `以「${prefix}」开头的命令` : undefined
      }
    }
    return ALLOW
  }

  // MCP tools, browser actions and anything unclassified
  const kind: ApprovalKind = effect === 'mcp' ? 'mcp' : effect === 'browser' ? 'browser' : 'other'
  if (planGate) {
    return { action: 'ask', kind, reason: '计划模式：方案批准前执行这个操作需要确认' }
  }
  if (mode !== 'strict') return ALLOW
  if (ruleAllows(ctx.conversationRules, 'tool', (t) => t === name)) return ALLOW
  return {
    action: 'ask',
    kind,
    reason:
      effect === 'mcp'
        ? '严格模式：调用 MCP 工具前需要确认'
        : effect === 'browser'
          ? '严格模式：操作浏览器前需要确认'
          : '严格模式：执行这个工具前需要确认',
    rememberRule: { kind: 'tool', value: name },
    rememberLabel: `工具 ${name}`
  }
}
