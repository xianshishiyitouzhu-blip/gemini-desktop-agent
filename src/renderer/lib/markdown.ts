import { Marked } from 'marked'
import katex from 'katex'

// Markdown -> HTML for model output. Pure (no DOM, no React) so it can be tested in Node.

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function parseFileUriTarget(href: string): { filePath: string; line?: number } | null {
  if (!href.toLowerCase().startsWith('file://')) return null
  try {
    const withoutScheme = href.slice('file://'.length)
    const hashIdx = withoutScheme.indexOf('#')
    const rawPathPart = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme
    const hashPart = hashIdx >= 0 ? withoutScheme.slice(hashIdx + 1) : ''

    let decodedPath = decodeURIComponent(rawPathPart)
    // Normalize Windows leading slash like /e:/project/foo.ts -> e:/project/foo.ts
    if (/^\/[a-zA-Z]:\//.test(decodedPath)) {
      decodedPath = decodedPath.slice(1)
    }

    let line: number | undefined
    const lineMatch = /^L(\d+)/i.exec(hashPart)
    if (lineMatch) {
      line = Number.parseInt(lineMatch[1]!, 10)
    }

    return { filePath: decodedPath, line }
  } catch {
    return null
  }
}

const ALERT_META: Record<
  string,
  { label: string; className: string; iconSvg: string }
> = {
  NOTE: {
    label: '说明',
    className: 'gda-alert-note',
    iconSvg:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>'
  },
  TIP: {
    label: '建议',
    className: 'gda-alert-tip',
    iconSvg:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/></svg>'
  },
  IMPORTANT: {
    label: '重要',
    className: 'gda-alert-important',
    iconSvg:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 9v4"/><path d="M12 17h.01"/><rect x="3" y="3" width="18" height="18" rx="4"/></svg>'
  },
  WARNING: {
    label: '警告',
    className: 'gda-alert-warning',
    iconSvg:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>'
  },
  CAUTION: {
    label: '高危',
    className: 'gda-alert-caution',
    iconSvg:
      '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
  }
}

function createScopedMarked(): Marked {
  const instance = new Marked({
    gfm: true,
    breaks: true
  })

  instance.use({
    renderer: {
      code({ text, lang }) {
        const cleanLang = (lang || 'plaintext').trim().split(/\s+/)[0] || 'plaintext'
        const encoded = encodeURIComponent(text)
        return `<div class="gda-code-wrap"><div class="gda-code-header"><span class="gda-code-lang">${escapeHtml(cleanLang)}</span><button type="button" class="gda-code-copy-btn" data-copy-code="${encoded}">复制</button></div><pre><code>${escapeHtml(text)}</code></pre></div>`
      },
      blockquote(token) {
        const innerHtml = this.parser.parse(token.tokens)
        const alertMatch = /^\s*<p>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br\s*\/?>|\n)?([\s\S]*)$/i.exec(
          innerHtml
        )
        if (alertMatch) {
          const kind = alertMatch[1]!.toUpperCase()
          const meta = ALERT_META[kind]
          if (meta) {
            const bodyRest = `<p>${alertMatch[2]}`
            return `<div class="gda-alert ${meta.className}"><div class="gda-alert-title">${meta.iconSvg}<span>${meta.label}</span></div><div class="gda-alert-body">${bodyRest}</div></div>`
          }
        }
        return `<blockquote>${innerHtml}</blockquote>`
      },
      // Model output can carry text planted in web pages or files: raw HTML is shown as text, never
      // injected into the page (an <img onerror> here would run with the app's privileges).
      html({ text }) {
        return escapeHtml(text)
      },
      link({ href, title, tokens }) {
        const labelHtml = this.parser.parseInline(tokens)
        const safeHref = (href || '').trim()
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
        if (safeHref.toLowerCase().startsWith('file://')) {
          return `<a href="${escapeHtml(safeHref)}" class="gda-file-link" data-file-href="${escapeHtml(safeHref)}"${titleAttr}>${labelHtml}</a>`
        }
        if (/^https?:\/\//i.test(safeHref) || /^mailto:/i.test(safeHref)) {
          return `<a href="${escapeHtml(safeHref)}" data-ext-href="${escapeHtml(safeHref)}"${titleAttr}>${labelHtml}</a>`
        }
        if (safeHref.startsWith('#')) {
          return `<a href="${escapeHtml(safeHref)}"${titleAttr}>${labelHtml}</a>`
        }
        // javascript:, data:, vbscript:, relative paths…: keep the text, drop the link
        return `<span title="${escapeHtml(`已屏蔽的链接：${safeHref}`)}">${labelHtml}</span>`
      },
      image({ href, title, text }) {
        const src = (href || '').trim()
        const alt = escapeHtml(text || '')
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : ''
        if (/^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i.test(src)) {
          return `<img src="${escapeHtml(src)}" alt="${alt}"${titleAttr}>`
        }
        // Remote images are not fetched on their own: a URL like https://x/?q=<secret> would leak data
        // the moment it renders. Show a link the user can choose to open instead.
        if (/^https?:\/\//i.test(src)) {
          return `<a href="${escapeHtml(src)}" data-ext-href="${escapeHtml(src)}" title="${escapeHtml(`远程图片（未自动加载）：${src}`)}">[图片${alt ? `：${alt}` : ''}]</a>`
        }
        // Local screenshots (walkthroughs) stay inline; UNC paths (file://host/share) would make Windows
        // connect to that host and offer the user's credentials, so they only become links.
        if (/^file:\/\/\/[a-z]:\//i.test(src)) {
          return `<img src="${escapeHtml(src)}" alt="${alt}"${titleAttr}>`
        }
        if (/^file:\/\//i.test(src)) {
          return `<span title="${escapeHtml(`已屏蔽的网络路径图片：${src}`)}">[图片${alt ? `：${alt}` : ''}]</span>`
        }
        return alt ? `<span>[图片：${alt}]</span>` : ''
      }
    }
  })

  return instance
}

const scopedMarked = createScopedMarked()

export function renderMarkdownWithKatex(markdown: string): string {
  if (!markdown) return ''

  const mathTokens: string[] = []
  const codeProtector: string[] = []

  // 1. Temporarily shield fenced code blocks & inline code spans so math regex won't touch code
  let protectedText = markdown.replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
    const idx = codeProtector.push(match) - 1
    return `@@GDACODE_${idx}@@`
  })

  // 2. Extract block math $$...$$ or \[...\]
  protectedText = protectedText.replace(
    /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g,
    (_m, g1: string | undefined, g2: string | undefined) => {
      const formula = (g1 ?? g2 ?? '').trim()
      if (!formula) return _m
      const rendered = katex.renderToString(formula, {
        displayMode: true,
        throwOnError: false,
        strict: 'ignore'
      })
      const idx = mathTokens.push(`<div class="gda-katex-block">${rendered}</div>`) - 1
      return `\n\n@@GDAMATH_${idx}@@\n\n`
    }
  )

  // 3. Extract inline math $...$ (avoid matching plain currency like $100 or $50) or \(...\)
  protectedText = protectedText.replace(
    /\\\(([^\n]+?)\\\)|(?<!\$)\$(?!\s)((?:\\.|[^$\n\\])+?)(?<!\s)\$(?!\d)/g,
    (_m, g1: string | undefined, g2: string | undefined) => {
      const formula = (g1 ?? g2 ?? '').trim()
      if (!formula) return _m
      const rendered = katex.renderToString(formula, {
        displayMode: false,
        throwOnError: false,
        strict: 'ignore'
      })
      const idx = mathTokens.push(rendered) - 1
      return `@@GDAMATH_${idx}@@`
    }
  )

  // 4. Restore code blocks prior to Marked parsing
  protectedText = protectedText.replace(/@@GDACODE_(\d+)@@/g, (_m, idxStr: string) => {
    return codeProtector[Number(idxStr)] ?? ''
  })

  // 5. Parse with Marked synchronously
  let html = scopedMarked.parse(protectedText, { async: false }) as string

  // 6. Restore KaTeX HTML fragments
  html = html.replace(/<p>\s*@@GDAMATH_(\d+)@@\s*<\/p>|@@GDAMATH_(\d+)@@/g, (_m, bIdx, iIdx) => {
    const idx = Number(bIdx ?? iIdx)
    return mathTokens[idx] ?? ''
  })

  return html
}

/** A reference-style link definition (`[id]: https://…`) applies to the whole message. */
const LINK_DEFINITION_RE = /^ {0,3}\[[^\]\n]+\]:[ \t]*\S/m

function countOccurrences(text: string, needle: string): number {
  let count = 0
  for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + needle.length)) count++
  return count
}

/** Whether `text` opens a `$$` or `\[` display-math block it does not close. */
function hasOpenDisplayMath(text: string): boolean {
  const prose = text.replace(/`[^`\n]+`/g, '')
  return (
    countOccurrences(prose, '$$') % 2 === 1 || countOccurrences(prose, '\\[') > countOccurrences(prose, '\\]')
  )
}

/**
 * Splits Markdown into its top-level blocks (paragraphs, lists, tables, fenced code…), so a message
 * that is still streaming re-renders only the block being written instead of the whole reply on every
 * update. Display math that spans blank lines stays in one block; text with reference-style link
 * definitions, or anything the split would not reproduce exactly, stays whole.
 */
export function splitMarkdownBlocks(markdown: string): string[] {
  if (!markdown.trim() || LINK_DEFINITION_RE.test(markdown)) return [markdown]
  let tokens: Array<{ type: string; raw: string }>
  try {
    tokens = scopedMarked.lexer(markdown)
  } catch {
    return [markdown]
  }

  const blocks: string[] = []
  let pending = ''
  let pendingProse = ''
  for (const token of tokens) {
    // Blank lines never make a block of their own
    if (token.type === 'space' && !pending && blocks.length > 0) {
      blocks[blocks.length - 1] += token.raw
      continue
    }
    pending += token.raw
    if (token.type === 'space') continue
    if (token.type !== 'code') pendingProse += token.raw
    if (hasOpenDisplayMath(pendingProse)) continue
    blocks.push(pending)
    pending = ''
    pendingProse = ''
  }
  if (pending) {
    if (!pending.trim() && blocks.length > 0) blocks[blocks.length - 1] += pending
    else blocks.push(pending)
  }

  const normalized = markdown.replace(/\r\n?/g, '\n')
  return blocks.length > 0 && blocks.join('') === normalized ? blocks : [markdown]
}

export type RichBlockSegment =
  | { kind: 'markdown'; content: string }
  | { kind: 'mermaid'; code: string }
  | { kind: 'carousel'; slides: string[] }

export function splitRichSegments(raw: string): RichBlockSegment[] {
  if (!raw) return []
  const normalized = raw.replace(/\r\n/g, '\n')
  const segments: RichBlockSegment[] = []

  // Match 4+ backtick carousel blocks OR 3-backtick mermaid blocks
  const blockRe = /(`{4,})carousel\s*\n([\s\S]*?)\n\1|```mermaid\s*\n([\s\S]*?)```/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = blockRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        kind: 'markdown',
        content: normalized.slice(lastIndex, match.index)
      })
    }

    if (match[2] !== undefined) {
      const slides = match[2]
        .split(/<!--\s*slide\s*-->/i)
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
      if (slides.length > 0) {
        segments.push({ kind: 'carousel', slides })
      }
    } else if (match[3] !== undefined) {
      segments.push({
        kind: 'mermaid',
        code: match[3].trim()
      })
    }

    lastIndex = match.index + match[0].length
  }

  if (lastIndex < normalized.length) {
    segments.push({
      kind: 'markdown',
      content: normalized.slice(lastIndex)
    })
  }

  return segments
}
