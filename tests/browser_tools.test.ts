import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApng, crc32, readPngChunks } from '@main/bridge/apng'
import { keyEventsFor } from '@main/bridge/browserKeys'
import { ControlledBrowserService } from '@main/bridge/ControlledBrowserService'
import { createBrowserTools } from '@main/tools/browserTools'
import type { RegisteredTool, ToolExecutionContext } from '@shared/index'

/** A plain RGB PNG of one colour */
function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw.set(rgb, y * (width * 3 + 1) + 1 + x * 3)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

describe('Browser keys', () => {
  it('turns key names and combinations into key events', () => {
    const [down, up] = keyEventsFor('Enter')
    expect(down).toMatchObject({ type: 'keyDown', key: 'Enter', windowsVirtualKeyCode: 13, text: '\r', modifiers: 0 })
    expect(up).toMatchObject({ type: 'keyUp', key: 'Enter' })

    // A combination with Control types nothing
    expect(keyEventsFor('Control+A')[0]).toMatchObject({ type: 'rawKeyDown', code: 'KeyA', modifiers: 2 })
    expect(keyEventsFor('Control+A')[0]).not.toHaveProperty('text')
    expect(keyEventsFor('shift+tab')[0]).toMatchObject({ key: 'Tab', modifiers: 8 })
    expect(keyEventsFor('a')[0]).toMatchObject({ type: 'keyDown', text: 'a', code: 'KeyA' })
    expect(keyEventsFor('Shift+a')[0]).toMatchObject({ text: 'A', key: 'A' })
    expect(keyEventsFor('+')[0]).toMatchObject({ text: '+' })
    expect(keyEventsFor('Control++')[0]).toMatchObject({ key: '+', modifiers: 2 })
    expect(keyEventsFor('PageDown')[0]).toMatchObject({ key: 'PageDown', windowsVirtualKeyCode: 34 })
    expect(keyEventsFor('F5')[0]).toMatchObject({ key: 'F5', windowsVirtualKeyCode: 116 })

    expect(() => keyEventsFor('Foo')).toThrow(/Unknown key/)
    expect(() => keyEventsFor('Hyper+A')).toThrow(/Unknown modifier/)
    expect(() => keyEventsFor('  ')).toThrow(/required/)
  })
})

describe('Animated PNG', () => {
  it('joins frames of one size into a valid APNG', () => {
    const red = solidPng(3, 2, [255, 0, 0])
    const blue = solidPng(3, 2, [0, 0, 255])
    const apng = buildApng([
      { png: red, delayMs: 500 },
      { png: blue, delayMs: 99999 }
    ])
    const chunks = readPngChunks(apng)
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'acTL', 'fcTL', 'IDAT', 'fcTL', 'fdAT', 'IEND'])
    expect(chunks[1]!.data.readUInt32BE(0)).toBe(2)
    // Sequence numbers run 0, 1, 2 across fcTL and fdAT
    expect(chunks[2]!.data.readUInt32BE(0)).toBe(0)
    expect(chunks[4]!.data.readUInt32BE(0)).toBe(1)
    expect(chunks[5]!.data.readUInt32BE(0)).toBe(2)
    // Delays in milliseconds, capped to what the format holds
    expect(chunks[2]!.data.readUInt16BE(20)).toBe(500)
    expect(chunks[4]!.data.readUInt16BE(20)).toBe(65535)
    // Every chunk's checksum is right
    let off = 8
    while (off < apng.length) {
      const len = apng.readUInt32BE(off)
      const crc = apng.readUInt32BE(off + 8 + len)
      expect(crc32(apng.subarray(off + 4, off + 8 + len))).toBe(crc)
      off += 12 + len
    }
  })

  it('refuses frames of different sizes', () => {
    expect(() =>
      buildApng([
        { png: solidPng(3, 2, [0, 0, 0]), delayMs: 100 },
        { png: solidPng(4, 2, [0, 0, 0]), delayMs: 100 }
      ])
    ).toThrow(/same size/)
  })
})

describe('Browser tools — tabs, keys, recording, handoff (mock browser)', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function setup(): { tools: Map<string, RegisteredTool>; ctx: ToolExecutionContext; progress: string[] } {
    const dir = mkdtempSync(join(tmpdir(), 'gda-browser-tools-'))
    dirs.push(dir)
    const service = new ControlledBrowserService({ sessionFactory: {} as never, mockMode: true })
    const tools = new Map(createBrowserTools(service, dir).map((t) => [t.name, t]))
    const progress: string[] = []
    const ctx = {
      conversationId: 'conv1',
      turnIndex: 1,
      callId: 'c1',
      agentName: 'lead',
      workspaceRoot: dir,
      artifactDir: join(dir, 'artifacts'),
      abortSignal: new AbortController().signal,
      emitProgress: (p: { title?: string }) => {
        if (p.title) progress.push(p.title)
      },
      notifyReactiveWakeup: () => {},
      requestUserQuestions: async () => ({})
    } as ToolExecutionContext
    return { tools, ctx, progress }
  }

  it('resolves local HTML in both navigation tools without changing HTTP targets', async () => {
    const { tools, ctx } = setup()
    const dir = join(ctx.workspaceRoot, 'sample')
    mkdirSync(dir)
    writeFileSync(join(dir, '首页.html'), '<title>sample</title>')
    const expected = pathToFileURL(join(dir, '首页.html')).href + '?v=2#form'
    const open = (url: string) => tools.get('browser_navigate')!.execute({ url }, ctx)
    expect((await open('sample/首页.html?v=2#form')).uiMeta?.browserPage?.url).toBe(expected)
    const tab = await tools.get('browser_tabs')!.execute({ action: 'new', url: './sample/首页.html?v=2#form' }, ctx)
    expect(tab.uiMeta?.browserPage?.url).toBe(expected)
    expect((await open('https://example.org/view.html')).uiMeta?.browserPage?.url).toBe('https://example.org/view.html')
    expect((await open('example.org/view.html')).uiMeta?.browserPage?.url).toBe('https://example.org/view.html')
    expect((await open('localhost:5173/index.html')).uiMeta?.browserPage?.url).toBe('http://localhost:5173/index.html')
  })

  it('never sends a missing project HTML name or a workspace traversal to the internet', async () => {
    const { tools, ctx } = setup()
    const open = (url: string) => tools.get('browser_navigate')!.execute({ url }, ctx)
    await expect(open('index.html')).rejects.toThrow(/not found/i)
    await expect(open('../file.html')).rejects.toThrow(/workspace/i)
    await expect(open('./missing.html?rev=1')).rejects.toThrow(/not found/i)
    await expect(open('./other')).rejects.toThrow(/not found/i)
    await expect(tools.get('browser_tabs')!.execute({ action: 'new', url: 'report.htm' }, ctx)).rejects.toThrow(/not found/i)
  })

  it('opens, lists, switches and closes tabs', async () => {
    const { tools, ctx } = setup()
    const run = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args, ctx)

    await run('browser_navigate', { url: 'https://example.com' })
    const opened = await run('browser_tabs', { action: 'new', url: 'https://example.org' })
    expect(opened.ok).toBe(true)
    expect(opened.outputText).toContain('[0]')
    expect(opened.outputText).toMatch(/\* \[1\].*example\.org/)

    const switched = await run('browser_tabs', { action: 'switch', index: 0 })
    expect(switched.outputText).toMatch(/\* \[0\].*example\.com/)
    expect(switched.uiMeta?.browserPage?.url).toContain('example.com')

    const closed = await run('browser_tabs', { action: 'close', index: 1 })
    expect(closed.outputText).toContain('Closed tab 1')
    expect(closed.outputText).not.toContain('example.org')
    await expect(run('browser_tabs', { action: 'switch', index: 5 })).rejects.toThrow(/没有第 5 个标签页/)
  })

  it('checks key names before pressing', async () => {
    const { tools, ctx } = setup()
    await expect(tools.get('browser_press_key')!.execute({ key: 'Foo' }, ctx)).rejects.toThrow(/Unknown key/)
    expect((await tools.get('browser_press_key')!.execute({ key: 'Enter' }, ctx)).ok).toBe(true)
    expect((await tools.get('browser_hover')!.execute({ selectorOrRef: 'e1' }, ctx)).ok).toBe(true)
  })

  it('records a replay shown to the user, not sent to the model', async () => {
    const { tools, ctx } = setup()
    const run = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args, ctx)

    expect((await run('browser_record', { action: 'stop' })).ok).toBe(false)
    await run('browser_navigate', { url: 'https://example.com' })
    expect((await run('browser_record', { action: 'start' })).outputText).toContain('Recording started')
    await run('browser_click', { selectorOrRef: 'e1' })
    const stopped = await run('browser_record', { action: 'stop' })
    expect(stopped.ok).toBe(true)
    expect(stopped.attachments).toBeUndefined()
    const path = stopped.uiMeta?.userImages?.[0]
    expect(path).toBeTruthy()
    expect(path).toContain(join(ctx.artifactDir, 'recordings'))
    const types = readPngChunks(readFileSync(path!)).map((c) => c.type)
    expect(types).toContain('acTL')
  })

  it('hands the page to the user and says what to do', async () => {
    const { tools, ctx, progress } = setup()
    await tools.get('browser_navigate')!.execute({ url: 'https://example.com/login' }, ctx)
    const res = await tools.get('browser_handoff')!.execute({ reason: 'Sign in to Example' }, ctx)
    expect(res.ok).toBe(true)
    expect(res.outputText).toContain('The user closed the window')
    expect(progress[0]).toContain('Sign in to Example')
  })
})
