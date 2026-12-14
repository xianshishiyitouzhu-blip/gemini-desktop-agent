import { describe, expect, it } from 'vitest'
import {
  parseFileUriTarget,
  renderMarkdownWithKatex,
  splitMarkdownBlocks,
  splitRichSegments
} from '@renderer/lib/markdown'

const SAMPLE = [
  '## Plan',
  '',
  'First paragraph with `inline $code$` and math $a^2 + b^2$.',
  'Second line of the same paragraph.',
  '',
  '1. one',
  '',
  '2. two (loose list)',
  '',
  '   continued inside item two',
  '',
  '```ts',
  'const price = "$5 and $6"',
  '',
  'console.log(price)',
  '```',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '$$',
  'x = y',
  '',
  'z = w',
  '$$',
  '',
  '> [!NOTE]',
  '> A note.',
  '',
  'Last words.'
].join('\n')

describe('Markdown blocks', () => {
  it('splits into top-level blocks that rebuild the source exactly and render the same HTML', () => {
    const blocks = splitMarkdownBlocks(SAMPLE)
    expect(blocks.length).toBeGreaterThan(5)
    expect(blocks.join('')).toBe(SAMPLE)
    expect(blocks.map(renderMarkdownWithKatex).join('')).toBe(renderMarkdownWithKatex(SAMPLE))
  })

  it('keeps a list item continuation and display math across blank lines in one block', () => {
    const blocks = splitMarkdownBlocks(SAMPLE)
    expect(blocks.some((b) => b.includes('2. two') && b.includes('continued inside item two'))).toBe(true)
    expect(blocks.some((b) => b.includes('x = y') && b.includes('z = w'))).toBe(true)
    // A `$` inside fenced code does not open math
    const fence = blocks.find((b) => b.startsWith('```ts'))
    expect(fence).toBeDefined()
    expect(fence).toContain('console.log(price)')
  })

  it('renders every streaming prefix like the whole text, re-rendering only the tail', () => {
    const full = splitMarkdownBlocks(SAMPLE)
    for (let cut = 1; cut <= SAMPLE.length; cut += 3) {
      const prefix = SAMPLE.slice(0, cut)
      const partial = splitMarkdownBlocks(prefix)
      expect(partial.join('')).toBe(prefix)
      expect(partial.map(renderMarkdownWithKatex).join('')).toBe(renderMarkdownWithKatex(prefix))
      // Blocks before the last two are final (bar trailing blank lines); the one right before the tail
      // can still grow, e.g. a list whose next item is not recognisable yet ("2" before "2.")
      partial.slice(0, -2).forEach((block, i) => {
        expect(full[i]!.startsWith(block)).toBe(true)
        expect(full[i]!.slice(block.length).trim()).toBe('')
      })
    }
  })

  it('keeps text with reference-style link definitions whole', () => {
    const text = 'See [the docs][d].\n\nMore text.\n\n[d]: https://example.com/docs'
    expect(splitMarkdownBlocks(text)).toEqual([text])
    expect(renderMarkdownWithKatex(text)).toContain('data-ext-href="https://example.com/docs"')
  })

  it('separates mermaid and carousel blocks from Markdown', () => {
    const segs = splitRichSegments('Intro\n\n```mermaid\ngraph TD; A-->B\n```\n\nOutro')
    expect(segs.map((s) => s.kind)).toEqual(['markdown', 'mermaid', 'markdown'])
  })
})

describe('Markdown sanitizing', () => {
  it('shows raw HTML as text', () => {
    const html = renderMarkdownWithKatex('Hi <img src=x onerror="alert(1)"> <script>alert(2)</script>')
    expect(html).not.toMatch(/<img|<script/i)
    expect(html).toContain('&lt;img')
  })

  it('drops script and relative links, keeps web, mail and file links', () => {
    const html = renderMarkdownWithKatex(
      '[a](javascript:alert(1)) [b](data:text/html,x) [c](https://example.com) [d](mailto:x@example.com) [e](file:///E:/proj/a.ts#L3)'
    )
    expect(html).not.toMatch(/href="(?:javascript|data):/i)
    expect(html).toContain('data-ext-href="https://example.com"')
    expect(html).toContain('data-ext-href="mailto:x@example.com"')
    expect(html).toContain('class="gda-file-link"')
  })

  it('never loads remote or network-share images, shows local ones', () => {
    const remote = renderMarkdownWithKatex('![chart](https://evil.example/c.png?q=secret)')
    expect(remote).not.toContain('<img')
    expect(remote).toContain('data-ext-href="https://evil.example/c.png?q=secret"')

    expect(renderMarkdownWithKatex('![s](file://server/share/x.png)')).not.toContain('<img')
    expect(renderMarkdownWithKatex('![s](file:///C:/shots/x.png)')).toContain('<img src="file:///C:/shots/x.png"')
    expect(renderMarkdownWithKatex('![p](data:image/png;base64,iVBORw0KGgo=)')).toContain('<img src="data:image/png')
    expect(renderMarkdownWithKatex('![svg](data:image/svg+xml;base64,PHN2Zz4=)')).not.toContain('<img')
  })

  it('parses file links with a line anchor', () => {
    expect(parseFileUriTarget('file:///e:/proj/src/a%20b.ts#L12')).toEqual({ filePath: 'e:/proj/src/a b.ts', line: 12 })
    expect(parseFileUriTarget('https://example.com')).toBeNull()
  })
})
