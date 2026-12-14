import type { RegisteredTool, SkillSummary, ToolResultPayload } from '@shared/index'
import type { CustomizationLoader } from '../mcp/customizationLoader'
import { extractQuerySearchTokens, scoreSkillRelevance } from '../runtime/promptTemplates'

const DESKTOP_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

const MAX_FETCH_BYTES = 2 * 1024 * 1024
const MAX_MARKDOWN_CHARS = 32_000

export interface WebSearchResultItem {
  title: string
  url: string
  snippet: string
  source: string
}

/**
 * Uses Electron's Chromium `net.fetch` when running inside Electron main process (automatically
 * honoring Windows system proxy / PAC / TLS stack), and falls back cleanly to Node's global `fetch`
 * (e.g. under Vitest / CLI) with transient ECONNRESET retry.
 */
async function smartFetch(
  url: string,
  init: RequestInit & { timeoutMs?: number; parentSignal?: AbortSignal } = {}
): Promise<Response> {
  const { timeoutMs = 12_000, parentSignal, ...restInit } = init

  const doFetchOnce = async (): Promise<Response> => {
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)]
    if (parentSignal) signals.push(parentSignal)
    const combinedSignal =
      typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0]

    try {
      const electronMod = await import('electron')
      if (electronMod?.app?.isReady?.() && typeof electronMod?.net?.fetch === 'function') {
        return await electronMod.net.fetch(url, {
          ...restInit,
          signal: combinedSignal
        })
      }
    } catch {
      // Not running inside Electron runtime; use global fetch
    }

    return await fetch(url, {
      ...restInit,
      signal: combinedSignal
    })
  }

  try {
    return await doFetchOnce()
  } catch (err) {
    if (parentSignal?.aborted) throw err
    // Single fast retry on transient TLS socket reset
    return await doFetchOnce()
  }
}

export function decodeHtmlEntities(input: string): string {
  if (!input) return ''
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    hellip: '…',
    copy: '©',
    reg: '®'
  }

  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z0-9]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = parseInt(entity.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    const lower = entity.toLowerCase()
    return named[lower] ?? full
  })
}

function stripTagsToPlainText(htmlFragment: string): string {
  return decodeHtmlEntities(htmlFragment.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function unwrapRedirectUrl(rawHref: string): string {
  let href = decodeHtmlEntities(rawHref.trim())
  if (!href) return ''
  if (href.startsWith('//')) {
    href = `https:${href}`
  }

  try {
    const parsed = new URL(href, 'https://duckduckgo.com')
    // DuckDuckGo /l/?uddg=<encoded>
    const uddg = parsed.searchParams.get('uddg')
    if (uddg) {
      return decodeURIComponent(uddg)
    }
    // Bing /ck/a?...&u=a1<base64url>
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
      const uParam = parsed.searchParams.get('u')
      if (uParam && uParam.startsWith('a1')) {
        const b64 = uParam.slice(2).replace(/-/g, '+').replace(/_/g, '/')
        const decoded = Buffer.from(b64, 'base64').toString('utf8')
        if (/^https?:\/\//i.test(decoded)) {
          return decoded
        }
      }
    }
    return parsed.toString()
  } catch {
    return href
  }
}

function detectAntiBotChallengeHtml(html: string, url: string): boolean {
  const lower = html.slice(0, 16_000).toLowerCase()
  if (url.includes('/sorry/index') || lower.includes('unusual traffic from your computer network')) {
    return true
  }
  const hasChallengeMarker =
    lower.includes('cf-turnstile') ||
    lower.includes('challenge-platform') ||
    lower.includes('g-recaptcha') ||
    lower.includes('hcaptcha') ||
    (lower.includes('just a moment...') && lower.includes('_cf_chl_opt'))
  const textLen = stripTagsToPlainText(html.slice(0, 12_000)).length
  return hasChallengeMarker && textLen < 800
}

export function parseDuckDuckGoHtmlResults(html: string): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = []
  const seenUrls = new Set<string>()

  // Match result blocks containing result__a and optional result__snippet
  const blockRe =
    /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,1800}?(?:<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>)?/gi

  let m: RegExpExecArray | null
  while ((m = blockRe.exec(html)) !== null) {
    const url = unwrapRedirectUrl(m[1] ?? '')
    const title = stripTagsToPlainText(m[2] ?? '')
    const snippet = stripTagsToPlainText(m[3] ?? m[4] ?? '')

    if (!url || !/^https?:\/\//i.test(url) || !title) continue
    if (url.includes('duckduckgo.com/y.js')) continue
    if (seenUrls.has(url)) continue
    seenUrls.add(url)

    items.push({
      title,
      url,
      snippet,
      source: 'DuckDuckGo'
    })
    if (items.length >= 10) break
  }

  return items
}

export function parseDuckDuckGoLiteResults(html: string): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = []
  const seenUrls = new Set<string>()

  const linkRe =
    /<a[^>]*rel="nofollow"[^>]*href="([^"]+)"[^>]*class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>|<a[^>]*class=['"]result-link['"][^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  const snippetRe = /<td[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi

  const links: Array<{ url: string; title: string }> = []
  let lm: RegExpExecArray | null
  while ((lm = linkRe.exec(html)) !== null) {
    const rawHref = lm[1] ?? lm[3] ?? ''
    const rawTitle = lm[2] ?? lm[4] ?? ''
    const url = unwrapRedirectUrl(rawHref)
    const title = stripTagsToPlainText(rawTitle)
    if (url && /^https?:\/\//i.test(url) && title) {
      links.push({ url, title })
    }
  }

  const snippets: string[] = []
  let sm: RegExpExecArray | null
  while ((sm = snippetRe.exec(html)) !== null) {
    snippets.push(stripTagsToPlainText(sm[1] ?? ''))
  }

  for (let i = 0; i < links.length && items.length < 10; i++) {
    const { url, title } = links[i]!
    if (seenUrls.has(url)) continue
    seenUrls.add(url)
    items.push({
      title,
      url,
      snippet: snippets[i] ?? '',
      source: 'DuckDuckGo Lite'
    })
  }

  return items
}

export function parseBingHtmlResults(html: string): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = []
  const seenUrls = new Set<string>()

  const blockRe = /<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi
  let bm: RegExpExecArray | null
  while ((bm = blockRe.exec(html)) !== null) {
    const block = bm[1] ?? ''
    const h2Match = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(
      block
    )
    if (!h2Match) continue

    const url = unwrapRedirectUrl(h2Match[1] ?? '')
    const title = stripTagsToPlainText(h2Match[2] ?? '')
    if (!url || !/^https?:\/\//i.test(url) || !title) continue
    if (seenUrls.has(url)) continue

    const pMatch =
      /<div[^>]*class="[^"]*b_caption[^"]*"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i.exec(block) ??
      /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    const snippet = pMatch ? stripTagsToPlainText(pMatch[1] ?? '') : ''

    seenUrls.add(url)
    items.push({
      title,
      url,
      snippet,
      source: 'Bing'
    })
    if (items.length >= 10) break
  }

  return items
}

export function convertHtmlToCleanMarkdown(html: string, baseUrl: string): {
  title: string
  description: string
  markdown: string
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch ? stripTagsToPlainText(titleMatch[1] ?? '') : ''

  const descMatch =
    /<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["'][^>]*>/i.exec(html) ??
    /<meta[^>]*content=["']([^"']*)["'][^>]*name=["']description["'][^>]*>/i.exec(html)
  const description = descMatch ? decodeHtmlEntities(descMatch[1] ?? '').trim() : ''

  // Prefer <main> or <article> when sufficiently rich, otherwise <body>
  const mainMatch =
    /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html) ??
    /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(html)
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)

  let working = bodyMatch ? (bodyMatch[1] ?? html) : html
  if (mainMatch && stripTagsToPlainText(mainMatch[1] ?? '').length >= 240) {
    working = mainMatch[1]!
  }

  // Remove non-content elements
  working = working
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|canvas|form|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  // Preserve fenced <pre> blocks via placeholders so whitespace inside code is intact
  const codeBlocks: string[] = []
  working = working.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const langMatch = /class=["'][^"']*language-([a-zA-Z0-9_-]+)/i.exec(inner)
    const lang = langMatch?.[1] ?? ''
    const rawCode = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).trim()
    const idx = codeBlocks.length
    codeBlocks.push(`\n\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`)
    return `@@GDA_CODE_BLOCK_${idx}@@`
  })

  // Inline code
  working = working.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = stripTagsToPlainText(inner)
    return text ? `\`${text}\`` : ''
  })

  // Headings h1..h6
  working = working.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
    const text = stripTagsToPlainText(inner)
    if (!text) return ''
    return `\n\n${'#'.repeat(Number(level))} ${text}\n\n`
  })

  // Links <a href="...">text</a>
  working = working.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, rawHref: string, inner: string) => {
      const label = stripTagsToPlainText(inner)
      if (!label) return ''
      const trimmedHref = rawHref.trim()
      if (!trimmedHref || /^(javascript|mailto|tel|#):?/i.test(trimmedHref)) {
        return label
      }
      try {
        const resolved = new URL(decodeHtmlEntities(trimmedHref), baseUrl).toString()
        return `[${label}](${resolved})`
      } catch {
        return label
      }
    }
  )

  // Lists, paragraphs, line breaks, table cells/rows
  working = working
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => `\n- ${stripTagsToPlainText(inner)}`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|blockquote|tr|ul|ol|table)>/gi, '\n\n')
    .replace(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _tag, inner: string) => ` ${stripTagsToPlainText(inner)} |`)

  // Strip remaining HTML tags and decode entities
  working = decodeHtmlEntities(working.replace(/<[^>]+>/g, ''))

  // Collapse horizontal whitespace while keeping newlines
  working = working
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  // Restore preserved code blocks
  working = working.replace(/@@GDA_CODE_BLOCK_(\d+)@@/g, (_m, idxStr: string) => {
    return codeBlocks[Number(idxStr)] ?? ''
  })

  return {
    title,
    description,
    markdown: working.replace(/\n{3,}/g, '\n\n').trim()
  }
}

export function createWebAndSkillTools(deps: {
  customizationLoader: CustomizationLoader
}): RegisteredTool[] {
  const searchSkillsTool: RegisteredTool = {
    name: 'search_skills',
    source: 'builtin',
    tier: 'core',
    description:
      'Search all locally installed Skills (~295+ workspace, global, and builtin skills) by keyword or domain, returning matching skill names, descriptions, and exact SKILL.md paths to read via read_file.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'Keyword or phrase to search skill names and descriptions (e.g. "solidworks", "security", "xiaohongshu", "windows", "dingtalk", or "*" to list).'
        },
        scope: {
          type: 'string',
          enum: ['all', 'workspace', 'global', 'agents-global', 'builtin'],
          description: 'Optional skill scope filter (default "all").'
        },
        limit: {
          type: 'integer',
          description: 'Max matching skills to return (default 25, max 60).'
        }
      },
      required: ['query']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const rawQuery = String(args.query ?? '').trim()
      const scopeFilter = typeof args.scope === 'string' ? args.scope : 'all'
      const limit =
        typeof args.limit === 'number' && args.limit > 0
          ? Math.min(60, Math.floor(args.limit))
          : 25

      const allSkills = await deps.customizationLoader.loadSkills(ctx.workspaceRoot)
      const scopedSkills =
        scopeFilter === 'all'
          ? allSkills
          : allSkills.filter((s) => s.scope === scopeFilter)

      if (scopedSkills.length === 0) {
        return {
          ok: true,
          outputText: `No skills found in scope="${scopeFilter}".`
        }
      }

      let matched: SkillSummary[]
      if (!rawQuery || rawQuery === '*') {
        matched = scopedSkills.slice(0, limit)
      } else {
        const tokens = extractQuerySearchTokens(rawQuery)
        const scored = scopedSkills
          .map((s) => ({
            skill: s,
            score: scoreSkillRelevance(s, tokens, rawQuery)
          }))
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))

        matched = scored.slice(0, limit).map((item) => item.skill)
      }

      if (matched.length === 0) {
        return {
          ok: true,
          outputText: `No skills matched query "${rawQuery}" across ${scopedSkills.length} installed skills. Try broader English or Chinese keywords (e.g. "ui", "cad", "security", "video", "wechat").`
        }
      }

      const lines = matched.map(
        (s, idx) =>
          `${idx + 1}. **${s.name}** [scope=${s.scope}]\n   Path: ${s.skillFilePath}\n   Description: ${s.description.replace(/\s+/g, ' ')}`
      )

      return {
        ok: true,
        outputText: [
          `Found ${matched.length} matching skill(s) (searched ${scopedSkills.length} total skills for "${rawQuery || '*'}"):`,
          `Tip: Call read_file({"Path": "<SKILL.md Path>"}) before applying a skill's workflow.`,
          '',
          ...lines
        ].join('\n')
      }
    }
  }

  const searchWebTool: RegisteredTool = {
    name: 'search_web',
    source: 'builtin',
    tier: 'core',
    description:
      'Perform a live API-key-free web search for a given query (with optional domain filter). Returns ranked titles, URLs, and summary snippets.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query keywords.'
        },
        domain: {
          type: 'string',
          description: 'Optional domain to scope or prioritize results (e.g. "github.com", "electronjs.org").'
        }
      },
      required: ['query']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const rawQuery = String(args.query ?? '').trim()
      if (!rawQuery) {
        return { ok: false, outputText: 'Error: query parameter cannot be empty.' }
      }

      let cleanDomain = ''
      if (typeof args.domain === 'string' && args.domain.trim()) {
        cleanDomain = args.domain
          .trim()
          .replace(/^https?:\/\//i, '')
          .replace(/\/.*$/, '')
          .trim()
      }

      const effectiveQuery =
        cleanDomain && !rawQuery.toLowerCase().includes(`site:${cleanDomain.toLowerCase()}`)
          ? `site:${cleanDomain} ${rawQuery}`
          : rawQuery

      const commonHeaders: Record<string, string> = {
        'User-Agent': DESKTOP_BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7'
      }

      const errors: string[] = []
      let results: WebSearchResultItem[] = []

      // Provider 1: DuckDuckGo HTML endpoint
      try {
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(effectiveQuery)}`
        const resp = await smartFetch(ddgUrl, {
          method: 'GET',
          headers: commonHeaders,
          timeoutMs: 10_000,
          parentSignal: ctx.abortSignal
        })
        if (resp.ok) {
          const html = await resp.text()
          if (!detectAntiBotChallengeHtml(html, ddgUrl)) {
            results = parseDuckDuckGoHtmlResults(html)
          } else {
            errors.push('DuckDuckGo HTML gated by anti-bot verification')
          }
        } else {
          errors.push(`DuckDuckGo HTML HTTP ${resp.status}`)
        }
      } catch (err) {
        errors.push(`DuckDuckGo HTML error: ${(err as Error).message}`)
      }

      // Provider 2: DuckDuckGo Lite fallback
      if (results.length === 0 && !ctx.abortSignal.aborted) {
        try {
          const liteBody = new URLSearchParams({ q: effectiveQuery }).toString()
          const resp = await smartFetch('https://lite.duckduckgo.com/lite/', {
            method: 'POST',
            headers: {
              ...commonHeaders,
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: liteBody,
            timeoutMs: 10_000,
            parentSignal: ctx.abortSignal
          })
          if (resp.ok) {
            const html = await resp.text()
            results = parseDuckDuckGoLiteResults(html)
          } else {
            errors.push(`DuckDuckGo Lite HTTP ${resp.status}`)
          }
        } catch (err) {
          errors.push(`DuckDuckGo Lite error: ${(err as Error).message}`)
        }
      }

      // Provider 3: Bing Web Search fallback (works across both CN direct & global networks)
      if (results.length === 0 && !ctx.abortSignal.aborted) {
        for (const bingHost of ['https://www.bing.com', 'https://cn.bing.com']) {
          try {
            const bingUrl = `${bingHost}/search?q=${encodeURIComponent(effectiveQuery)}&count=10`
            const resp = await smartFetch(bingUrl, {
              method: 'GET',
              headers: commonHeaders,
              timeoutMs: 10_000,
              parentSignal: ctx.abortSignal
            })
            if (resp.ok) {
              const html = await resp.text()
              if (html.length > 0 && !detectAntiBotChallengeHtml(html, bingUrl)) {
                results = parseBingHtmlResults(html)
                if (results.length > 0) break
              }
            } else {
              errors.push(`${bingHost} HTTP ${resp.status}`)
            }
          } catch (err) {
            errors.push(`${bingHost} error: ${(err as Error).message}`)
          }
        }
      }

      if (results.length === 0) {
        const diag = errors.length > 0 ? ` (Diagnostics: ${errors.join('; ')})` : ''
        return {
          ok: errors.length === 0,
          outputText: `No web search results found for "${effectiveQuery}"${diag}.`
        }
      }

      const formatted = results
        .map(
          (item, idx) =>
            `${idx + 1}. [${item.title}](${item.url})\n   URL: ${item.url}\n   Snippet: ${item.snippet || '(no snippet)'}`
        )
        .join('\n\n')

      return {
        ok: true,
        outputText: `Web search results for "${effectiveQuery}" (${results.length} results via ${results[0]!.source}):\n\n${formatted}`
      }
    }
  }

  const readUrlContentTool: RegisteredTool = {
    name: 'read_url_content',
    source: 'builtin',
    tier: 'core',
    description:
      'Fetch an HTTP/HTTPS URL and extract its readable content as clean Markdown or plain text (with timeout, size cap, and anti-bot gate detection).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Full HTTP or HTTPS URL to fetch and convert to readable text/Markdown.'
        }
      },
      required: ['url']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const rawUrl = String(args.url ?? (args as Record<string, unknown>).Url ?? '').trim()
      if (!rawUrl) {
        return { ok: false, outputText: 'Error: url parameter is required.' }
      }

      let parsedUrl: URL
      try {
        parsedUrl = new URL(rawUrl)
      } catch {
        return { ok: false, outputText: `Error: Invalid URL "${rawUrl}". Must include http:// or https://.` }
      }

      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return {
          ok: false,
          outputText: `Error: Unsupported URL protocol "${parsedUrl.protocol}". Only http:// and https:// are supported.`
        }
      }

      try {
        const resp = await smartFetch(parsedUrl.toString(), {
          method: 'GET',
          headers: {
            'User-Agent': DESKTOP_BROWSER_UA,
            Accept:
              'text/markdown, text/html, application/xhtml+xml, application/json, text/plain;q=0.9, */*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7'
          },
          timeoutMs: 15_000,
          parentSignal: ctx.abortSignal
        })

        if (!resp.ok) {
          return {
            ok: false,
            outputText: `Error fetching ${parsedUrl.toString()}: HTTP ${resp.status} ${resp.statusText}`
          }
        }

        const contentType = (resp.headers.get('content-type') ?? '').toLowerCase()
        if (
          contentType.startsWith('image/') ||
          contentType.startsWith('video/') ||
          contentType.startsWith('audio/') ||
          contentType.includes('application/octet-stream') ||
          contentType.includes('application/pdf')
        ) {
          return {
            ok: false,
            outputText: `URL returned binary/media content (${contentType}). Download via run_command if local file inspection is needed.`
          }
        }

        const arrayBuf = await resp.arrayBuffer()
        const slicedBuf =
          arrayBuf.byteLength > MAX_FETCH_BYTES
            ? Buffer.from(arrayBuf.slice(0, MAX_FETCH_BYTES))
            : Buffer.from(arrayBuf)
        const rawText = slicedBuf.toString('utf8')
        const finalUrl = resp.url || parsedUrl.toString()

        if (contentType.includes('application/json') || contentType.includes('+json')) {
          let pretty = rawText
          try {
            pretty = JSON.stringify(JSON.parse(rawText), null, 2)
          } catch {
            // keep raw
          }
          const truncated =
            pretty.length > MAX_MARKDOWN_CHARS
              ? `${pretty.slice(0, MAX_MARKDOWN_CHARS)}\n\n...[Truncated JSON at ${MAX_MARKDOWN_CHARS} chars]...`
              : pretty
          return {
            ok: true,
            outputText: `URL: ${finalUrl}\nContent-Type: ${contentType}\n\n\`\`\`json\n${truncated}\n\`\`\``
          }
        }

        const looksLikeHtml =
          contentType.includes('text/html') ||
          contentType.includes('application/xhtml+xml') ||
          (!contentType && /<!doctype html|<html\b|<body\b/i.test(rawText.slice(0, 1000)))

        if (looksLikeHtml) {
          if (detectAntiBotChallengeHtml(rawText, finalUrl)) {
            return {
              ok: false,
              outputText: `[CAPTCHA / Anti-Bot Verification Gate Detected on ${finalUrl}]\nStopped per security guidelines without attempting to solve or bypass the challenge. Inform the user or ask them to open the page directly.`
            }
          }

          const converted = convertHtmlToCleanMarkdown(rawText, finalUrl)
          const bodyMd =
            converted.markdown.length > MAX_MARKDOWN_CHARS
              ? `${converted.markdown.slice(0, MAX_MARKDOWN_CHARS)}\n\n...[Truncated page content at ${MAX_MARKDOWN_CHARS} chars]...`
              : converted.markdown

          const headerLines = [`URL: ${finalUrl}`]
          if (converted.title) headerLines.push(`Title: ${converted.title}`)
          if (converted.description) headerLines.push(`Description: ${converted.description}`)

          return {
            ok: true,
            outputText: `${headerLines.join('\n')}\n\n${bodyMd || '(Page contained no extractable readable text — it may require client-side JS rendering via the browser subagent.)'}`
          }
        }

        // Plain text / markdown / source code
        const plainOut =
          rawText.length > MAX_MARKDOWN_CHARS
            ? `${rawText.slice(0, MAX_MARKDOWN_CHARS)}\n\n...[Truncated text at ${MAX_MARKDOWN_CHARS} chars]...`
            : rawText
        return {
          ok: true,
          outputText: `URL: ${finalUrl}\nContent-Type: ${contentType || 'text/plain'}\n\n${plainOut}`
        }
      } catch (err) {
        return {
          ok: false,
          outputText: `Failed to fetch URL "${parsedUrl.toString()}": ${(err as Error).message}`
        }
      }
    }
  }

  return [searchSkillsTool, searchWebTool, readUrlContentTool]
}
