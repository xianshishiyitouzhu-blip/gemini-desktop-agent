import { spawn } from 'node:child_process'
import { existsSync, type Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import type { RegisteredTool, ToolResultPayload } from '@shared/index'
import { resolveToolPath } from './fsTools'

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'out',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv'
])

const MAX_GREP_MATCHES = 120
const MAX_FIND_RESULTS = 150

function globToRegExp(glob: string, caseInsensitive = true): RegExp {
  let reStr = '^'
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        reStr += '.*'
        i++
      } else {
        reStr += '[^/\\\\]*'
      }
    } else if (c === '?') {
      reStr += '[^/\\\\]'
    } else if ('\\^$+?.()|{}[]'.includes(c)) {
      reStr += '\\' + c
    } else {
      reStr += c
    }
  }
  reStr += '$'
  return new RegExp(reStr, caseInsensitive ? 'i' : '')
}

async function runRipgrepJson(opts: {
  searchPath: string
  query: string
  isRegex: boolean
  caseInsensitive: boolean
  includes?: string[]
  signal?: AbortSignal
}): Promise<{ available: boolean; matches: Array<{ file: string; line: number; text: string }>; truncated: boolean }> {
  return new Promise((resolvePromise) => {
    const rgArgs = ['--json', '--line-number', '--max-columns', '400', '--color', 'never']
    if (!opts.isRegex) rgArgs.push('--fixed-strings')
    if (opts.caseInsensitive) rgArgs.push('--ignore-case')
    else rgArgs.push('--smart-case')

    if (opts.includes && opts.includes.length > 0) {
      for (const glob of opts.includes) {
        if (glob.trim()) {
          rgArgs.push('--glob', glob.trim())
        }
      }
    }

    rgArgs.push('--', opts.query, opts.searchPath)

    const child = spawn('rg', rgArgs, {
      windowsHide: true,
      signal: opts.signal
    })

    const matches: Array<{ file: string; line: number; text: string }> = []
    let truncated = false
    let buf = ''
    let spawnFailed = false

    child.on('error', () => {
      spawnFailed = true
      resolvePromise({ available: false, matches: [], truncated: false })
    })

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let nlIdx: number
      while ((nlIdx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nlIdx).trim()
        buf = buf.slice(nlIdx + 1)
        if (!line) continue
        try {
          const evt = JSON.parse(line) as {
            type?: string
            data?: {
              path?: { text?: string }
              line_number?: number
              lines?: { text?: string }
            }
          }
          if (evt.type === 'match' && evt.data) {
            if (matches.length < MAX_GREP_MATCHES) {
              matches.push({
                file: evt.data.path?.text ?? opts.searchPath,
                line: evt.data.line_number ?? 1,
                text: (evt.data.lines?.text ?? '').replace(/\r?\n$/, '')
              })
            } else {
              truncated = true
              child.kill()
              break
            }
          }
        } catch {
          // ignore malformed json line
        }
      }
    })

    child.on('close', () => {
      if (!spawnFailed) {
        resolvePromise({ available: true, matches, truncated })
      }
    })
  })
}

async function fallbackNodeGrep(opts: {
  searchPath: string
  query: string
  isRegex: boolean
  caseInsensitive: boolean
  includes?: string[]
}): Promise<{ matches: Array<{ file: string; line: number; text: string }>; truncated: boolean }> {
  const matches: Array<{ file: string; line: number; text: string }> = []
  let truncated = false

  const flags = opts.caseInsensitive ? 'i' : ''
  const matcher = opts.isRegex
    ? new RegExp(opts.query, flags)
    : new RegExp(opts.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)

  const includeRegexes =
    opts.includes && opts.includes.length > 0
      ? opts.includes.map((g) => globToRegExp(g, true))
      : null

  async function inspectFile(filePath: string): Promise<void> {
    if (matches.length >= MAX_GREP_MATCHES) {
      truncated = true
      return
    }
    if (includeRegexes) {
      const rel = relative(opts.searchPath, filePath).replace(/\\/g, '/')
      const base = basename(filePath)
      if (!includeRegexes.some((re) => re.test(rel) || re.test(base))) {
        return
      }
    }

    try {
      const st = await stat(filePath)
      if (st.size > 2 * 1024 * 1024) return
      const buf = await readFile(filePath)
      for (let i = 0; i < Math.min(buf.length, 4096); i++) {
        if (buf[i] === 0) return
      }
      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let idx = 0; idx < lines.length; idx++) {
        if (matcher.test(lines[idx])) {
          if (matches.length < MAX_GREP_MATCHES) {
            matches.push({
              file: filePath,
              line: idx + 1,
              text: lines[idx].slice(0, 400)
            })
          } else {
            truncated = true
            return
          }
        }
      }
    } catch {
      // skip unreadable files
    }
  }

  async function walk(currPath: string): Promise<void> {
    if (truncated) return
    let st: Awaited<ReturnType<typeof stat>>
    try {
      st = await stat(currPath)
    } catch {
      return
    }
    if (st.isFile()) {
      await inspectFile(currPath)
      return
    }
    if (!st.isDirectory()) return

    let entries: Dirent[]
    try {
      entries = await readdir(currPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (truncated) return
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue
        await walk(join(currPath, ent.name))
      } else if (ent.isFile()) {
        await inspectFile(join(currPath, ent.name))
      }
    }
  }

  await walk(opts.searchPath)
  return { matches, truncated }
}

async function runRipgrepFiles(searchDir: string, signal?: AbortSignal): Promise<string[] | null> {
  return new Promise((resolvePromise) => {
    const child = spawn('rg', ['--files', '--color', 'never', searchDir], {
      windowsHide: true,
      signal
    })
    let failed = false
    const files: string[] = []
    let buf = ''

    child.on('error', () => {
      failed = true
      resolvePromise(null)
    })

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) files.push(resolve(line))
      }
    })

    child.on('close', (code) => {
      if (failed || (code !== 0 && files.length === 0)) {
        resolvePromise(null)
        return
      }
      if (buf.trim()) files.push(resolve(buf.trim()))
      resolvePromise(files)
    })
  })
}

export function createSearchTools(): RegisteredTool[] {
  const grepSearchTool: RegisteredTool = {
    name: 'grep_search',
    source: 'builtin',
    tier: 'core',
    description:
      'Fast exact or regex text search across files or directories powered by ripgrep (rg) with pure-Node fallback. Returns file paths, 1-based line numbers, and matching lines.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Query: { type: 'string', description: 'Literal text or regex pattern to search for.' },
        SearchPath: {
          type: 'string',
          description: 'Directory or file path to search within (defaults to workspace root).'
        },
        IsRegex: { type: 'boolean', description: 'Treat Query as regular expression if true.' },
        CaseInsensitive: { type: 'boolean', description: 'Ignore case when matching if true.' },
        Includes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional glob filters, e.g. ["*.ts", "src/**"].'
        }
      },
      required: ['Query']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const query = String(args.Query ?? '')
      if (!query) {
        return { ok: false, outputText: 'Error: Query cannot be empty.' }
      }
      const searchPath = args.SearchPath
        ? resolveToolPath(String(args.SearchPath), ctx.workspaceRoot)
        : resolve(ctx.workspaceRoot)

      if (!existsSync(searchPath)) {
        return { ok: false, outputText: `Error: SearchPath does not exist: ${searchPath}` }
      }

      const isRegex = Boolean(args.IsRegex)
      const caseInsensitive = Boolean(args.CaseInsensitive)
      const includes = Array.isArray(args.Includes)
        ? args.Includes.map((item) => String(item))
        : undefined

      const rgRes = await runRipgrepJson({
        searchPath,
        query,
        isRegex,
        caseInsensitive,
        includes,
        signal: ctx.abortSignal
      })

      const finalRes = rgRes.available
        ? { matches: rgRes.matches, truncated: rgRes.truncated }
        : await fallbackNodeGrep({
            searchPath,
            query,
            isRegex,
            caseInsensitive,
            includes
          })

      if (finalRes.matches.length === 0) {
        return {
          ok: true,
          outputText: `No matches found for "${query}" in ${searchPath}.`
        }
      }

      const formatted = finalRes.matches
        .map((m) => `${m.file}:${m.line}: ${m.text}`)
        .join('\n')
      const suffix = finalRes.truncated
        ? `\n...(capped at ${MAX_GREP_MATCHES} matches; refine Query or SearchPath for narrower results)`
        : ''

      return {
        ok: true,
        outputText: `Found ${finalRes.matches.length}${finalRes.truncated ? '+' : ''} match(es):\n${formatted}${suffix}`
      }
    }
  }

  const findByNameTool: RegisteredTool = {
    name: 'find_by_name',
    source: 'builtin',
    tier: 'core',
    description:
      'Search for files and directories by glob pattern, substring, or file extension within a target directory.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        SearchDirectory: {
          type: 'string',
          description: 'Root directory to search (defaults to workspace root).'
        },
        Pattern: {
          type: 'string',
          description: 'Optional glob or substring pattern to match file/folder names.'
        },
        Extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extensions without leading dot, e.g. ["ts", "tsx"].'
        },
        Type: {
          type: 'string',
          enum: ['file', 'directory', 'any'],
          description: 'Filter by entry type (default "any").'
        },
        MaxDepth: {
          type: 'integer',
          description: 'Optional maximum recursion depth.'
        }
      }
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const searchDir = args.SearchDirectory
        ? resolveToolPath(String(args.SearchDirectory), ctx.workspaceRoot)
        : resolve(ctx.workspaceRoot)

      if (!existsSync(searchDir)) {
        return { ok: false, outputText: `Error: SearchDirectory does not exist: ${searchDir}` }
      }

      const rawPattern = args.Pattern ? String(args.Pattern).trim() : ''
      const patternRe = rawPattern
        ? rawPattern.includes('*') || rawPattern.includes('?')
          ? globToRegExp(rawPattern, true)
          : new RegExp(rawPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
        : null

      const extSet =
        Array.isArray(args.Extensions) && args.Extensions.length > 0
          ? new Set(
              args.Extensions.map((e) =>
                String(e).trim().replace(/^\./, '').toLowerCase()
              )
            )
          : null

      const entryType = typeof args.Type === 'string' ? args.Type : 'any'
      const maxDepth =
        typeof args.MaxDepth === 'number' && args.MaxDepth >= 0
          ? Math.floor(args.MaxDepth)
          : undefined

      // Fast path via ripgrep when searching files without directory results
      if (entryType === 'file' && maxDepth === undefined) {
        const rgFiles = await runRipgrepFiles(searchDir, ctx.abortSignal)
        if (rgFiles) {
          const matched: string[] = []
          let truncated = false
          for (const f of rgFiles) {
            const base = basename(f)
            const rel = relative(searchDir, f).replace(/\\/g, '/')
            if (extSet) {
              const ext = extname(base).replace(/^\./, '').toLowerCase()
              if (!extSet.has(ext)) continue
            }
            if (patternRe && !patternRe.test(base) && !patternRe.test(rel)) {
              continue
            }
            if (matched.length < MAX_FIND_RESULTS) {
              matched.push(f)
            } else {
              truncated = true
              break
            }
          }
          if (matched.length === 0) {
            return { ok: true, outputText: `No files matched in ${searchDir}.` }
          }
          return {
            ok: true,
            outputText: `Found ${matched.length}${truncated ? '+' : ''} file(s):\n${matched.join('\n')}`
          }
        }
      }

      const results: string[] = []
      let truncated = false

      async function walkDir(dir: string, depth: number): Promise<void> {
        if (truncated) return
        if (maxDepth !== undefined && depth > maxDepth) return

        let entries: Dirent[]
        try {
          entries = await readdir(dir, { withFileTypes: true })
        } catch {
          return
        }

        for (const ent of entries) {
          if (truncated) return
          if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue

          const fullPath = join(dir, ent.name)
          const relPath = relative(searchDir, fullPath).replace(/\\/g, '/')
          const isDir = ent.isDirectory()
          const isFile = ent.isFile()

          const typeOk =
            entryType === 'any' ||
            (entryType === 'file' && isFile) ||
            (entryType === 'directory' && isDir)

          if (typeOk) {
            let extOk = true
            if (extSet) {
              if (!isFile) extOk = false
              else {
                const ext = extname(ent.name).replace(/^\./, '').toLowerCase()
                extOk = extSet.has(ext)
              }
            }
            const patOk = !patternRe || patternRe.test(ent.name) || patternRe.test(relPath)

            if (extOk && patOk) {
              if (results.length < MAX_FIND_RESULTS) {
                results.push(isDir ? `${fullPath}\\` : fullPath)
              } else {
                truncated = true
                return
              }
            }
          }

          if (isDir) {
            await walkDir(fullPath, depth + 1)
          }
        }
      }

      await walkDir(searchDir, 1)

      if (results.length === 0) {
        return { ok: true, outputText: `No matching entries found in ${searchDir}.` }
      }

      return {
        ok: true,
        outputText: `Found ${results.length}${truncated ? '+' : ''} entry(ies):\n${results.join('\n')}`
      }
    }
  }

  return [grepSearchTool, findByNameTool]
}
