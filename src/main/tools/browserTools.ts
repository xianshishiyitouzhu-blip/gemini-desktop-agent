import { randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  BrowserActionSnapshot,
  BrowserTabInfo,
  IBrowserController,
  RegisteredTool,
  ToolResultPayload
} from '@shared/index'
import { isPathInside } from '../runtime/executionPolicy'
import { resolveToolPath } from './fsTools'

/**
 * A model will usually say "index.html" or "./dist/…", not an absolute path.
 * Never treat a missing project page as an HTTPS hostname. An explicit URL,
 * host/path or absolute path still goes through the controller's URL handling.
 */
async function browserTarget(raw: string, workspaceRoot: string): Promise<string> {
  const input = raw.trim()
  if (!input || isAbsolute(input) || /^[a-z][\w+.-]*:/i.test(input)) return input
  const [, path = '', query = '', hash = ''] = /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(input) ?? []
  const localPrefix = /^\.{1,2}[\\/]/.test(path)
  if (!localPrefix && !/\.html?$/i.test(path)) return input
  const host = path.split('/')[0]!
  if (!localPrefix && path.includes('/') && (host.includes('.') || /^(?:localhost|\[.*\])(?::\d+)?$/i.test(host))) return input

  const file = resolveToolPath(path, workspaceRoot)
  const outside = () => new Error('A relative page path must stay inside the workspace.')
  if (!isPathInside(file, workspaceRoot)) throw outside()
  // Check the actual path too, so a subdirectory link cannot expand the scope.
  const [root, actual] = await Promise.all([realpath(workspaceRoot), realpath(file)]).catch(() => {
    throw new Error('Local page not found in workspace: ' + path)
  })
  if (!isPathInside(actual, root)) throw outside()
  if (!(await stat(actual)).isFile()) throw new Error('Local page is not a file: ' + path)
  const url = pathToFileURL(actual)
  url.search = query
  url.hash = hash
  return url.href
}

function formatBrowserSnapshot(snap: BrowserActionSnapshot): string {
  if (snap.captchaDetected) {
    return [
      `[CAPTCHA / Anti-Bot Gate Detected on ${snap.url}]`,
      `Title: ${snap.title}`,
      `STOP: Do NOT attempt to solve, bypass, or click through this CAPTCHA automatically. Call browser_handoff so the user can complete the verification themselves in a visible window (or report the block to the user).`
    ].join('\n')
  }

  const elements = snap.interactiveElements
    .slice(0, 80)
    .map(
      (el) =>
        `  [${el.refId}] <${el.tag}${el.role ? ` role="${el.role}"` : ''}> "${el.text.slice(0, el.tag === 'select' ? 300 : 100)}" (selector: ${el.selector})`
    )
    .join('\n')

  const errors = snap.consoleErrors ?? []
  return [
    `URL: ${snap.url}`,
    `Title: ${snap.title}`,
    errors.length > 0
      ? `Console errors (${errors.length}):\n${errors.map((e) => `  - ${e}`).join('\n')}`
      : 'Console errors: none',
    `Interactive Elements (${snap.interactiveElements.length}):`,
    elements || '  (none)',
    `Page Text Excerpt:\n${snap.textExcerpt.slice(0, 3500)}`
  ].join('\n')
}

/** The tool result for a page the controlled browser shows. */
function pageResult(snap: BrowserActionSnapshot): ToolResultPayload {
  return {
    ok: !snap.captchaDetected,
    outputText: formatBrowserSnapshot(snap),
    uiMeta: {
      browserPage: { url: snap.url, title: snap.title, consoleErrors: snap.consoleErrors ?? [] }
    }
  }
}

export function createBrowserTools(
  browserController: IBrowserController,
  dataDir: string
): RegisteredTool[] {
  const getBrowserSessionId = (conversationId: string, agentName: string): string =>
    `bsess_${conversationId}_${agentName}`

  const navigateTool: RegisteredTool = {
    name: 'browser_navigate',
    source: 'builtin',
    tier: 'lazy',
    description:
      'Open a URL in the controlled browser and return the page: its interactive elements, text and console errors. Local dev servers (localhost:5173) open over http; a file path opens the local file. Use it to check web pages you changed.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'URL to open, e.g. https://example.com, http://localhost:5173, or a project .html path such as ./index.html.'
        }
      },
      required: ['url']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const url = String(args.url ?? '').trim()
      if (!url) return { ok: false, outputText: 'Error: url is required.' }
      const snap = await browserController.navigate(
        getBrowserSessionId(ctx.conversationId, ctx.agentName),
        await browserTarget(url, ctx.workspaceRoot)
      )
      return pageResult(snap)
    }
  }

  const snapshotTool: RegisteredTool = {
    name: 'browser_snapshot',
    source: 'builtin',
    tier: 'lazy',
    description: 'Capture the current interactive element list and visible text of the controlled browser.',
    parametersJsonSchema: {
      type: 'object',
      properties: {}
    },
    execute: async (_args, ctx): Promise<ToolResultPayload> => {
      const snap = await browserController.snapshot(
        getBrowserSessionId(ctx.conversationId, ctx.agentName)
      )
      return pageResult(snap)
    }
  }

  const clickTool: RegisteredTool = {
    name: 'browser_click',
    source: 'builtin',
    tier: 'lazy',
    description: 'Click an interactive element in the controlled browser by refId or CSS selector.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        selectorOrRef: {
          type: 'string',
          description: 'Element refId from browser_snapshot (e.g. "e1") or CSS selector.'
        }
      },
      required: ['selectorOrRef']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const ref = String(args.selectorOrRef ?? '').trim()
      if (!ref) return { ok: false, outputText: 'Error: selectorOrRef is required.' }
      const snap = await browserController.click(
        getBrowserSessionId(ctx.conversationId, ctx.agentName),
        ref
      )
      return pageResult(snap)
    }
  }

  const fillTool: RegisteredTool = {
    name: 'browser_fill',
    source: 'builtin',
    tier: 'lazy',
    description: 'Fill an editable field or choose one enabled <select> option by its exact value or label. Check the returned selection before submitting.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        selectorOrRef: { type: 'string', description: 'Element refId or CSS selector.' },
        value: { type: 'string', description: 'Text to fill or the exact option value / visible label to select.' }
      },
      required: ['selectorOrRef', 'value']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const ref = String(args.selectorOrRef ?? '').trim()
      const value = String(args.value ?? '')
      if (!ref) return { ok: false, outputText: 'Error: selectorOrRef is required.' }
      const snap = await browserController.fill(
        getBrowserSessionId(ctx.conversationId, ctx.agentName),
        ref,
        value
      )
      return pageResult(snap)
    }
  }

  const scrollTool: RegisteredTool = {
    name: 'browser_scroll',
    source: 'builtin',
    tier: 'lazy',
    description: 'Scroll the controlled browser viewport up or down.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down'] },
        pixels: { type: 'integer', description: 'Pixels to scroll (default 600).' }
      },
      required: ['direction']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const dir = args.direction === 'up' ? 'up' : 'down'
      const px = typeof args.pixels === 'number' ? Math.floor(args.pixels) : 600
      const snap = await browserController.scroll(
        getBrowserSessionId(ctx.conversationId, ctx.agentName),
        dir,
        px
      )
      return pageResult(snap)
    }
  }

  const screenshotTool: RegisteredTool = {
    name: 'browser_screenshot',
    source: 'builtin',
    tier: 'lazy',
    description:
      'Capture a PNG screenshot of the controlled browser and attach it for multimodal visual analysis.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        savePath: {
          type: 'string',
          description: 'Optional destination file path for the PNG screenshot.'
        }
      }
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      let dest: string
      if (args.savePath) {
        dest = resolveToolPath(String(args.savePath), ctx.workspaceRoot)
      } else {
        const shotDir = ctx.artifactDir ? join(ctx.artifactDir, 'screenshots') : join(resolve(dataDir), 'screenshots')
        await mkdir(shotDir, { recursive: true })
        dest = join(shotDir, `browser_${randomUUID().slice(0, 8)}.png`)
      }

      const { savedPath } = await browserController.captureScreenshot(
        getBrowserSessionId(ctx.conversationId, ctx.agentName),
        dest
      )

      return {
        ok: true,
        outputText: `Captured browser screenshot to ${savedPath}.`,
        attachments: [
          {
            filePath: savedPath,
            mimeType: 'image/png',
            displayName: basename(savedPath)
          }
        ]
      }
    }
  }

  const unsupported = (what: string): ToolResultPayload => ({
    ok: false,
    outputText: `Error: this browser cannot ${what}.`
  })

  const pressKeyTool: RegisteredTool = {
    name: 'browser_press_key',
    source: 'builtin',
    tier: 'lazy',
    description:
      'Press a key or key combination in the controlled browser, e.g. "Enter" to submit, "Escape" to close a dialog, "Tab", "ArrowDown", "PageDown", "Control+A". Optionally focus an element first.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'A key name (Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, F1-F12), a single character, or a combination like "Control+A", "Shift+Tab".'
        },
        selectorOrRef: { type: 'string', description: 'Optional element refId or CSS selector to focus before pressing.' }
      },
      required: ['key']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      if (!browserController.pressKey) return unsupported('press keys')
      const key = String(args.key ?? '').trim()
      if (!key) return { ok: false, outputText: 'Error: key is required.' }
      const ref = typeof args.selectorOrRef === 'string' ? args.selectorOrRef : undefined
      const snap = await browserController.pressKey(getBrowserSessionId(ctx.conversationId, ctx.agentName), key, ref)
      return pageResult(snap)
    }
  }

  const hoverTool: RegisteredTool = {
    name: 'browser_hover',
    source: 'builtin',
    tier: 'lazy',
    description: 'Move the mouse over an element in the controlled browser (opens hover menus and tooltips).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        selectorOrRef: { type: 'string', description: 'Element refId from browser_snapshot or CSS selector.' }
      },
      required: ['selectorOrRef']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      if (!browserController.hover) return unsupported('hover')
      const ref = String(args.selectorOrRef ?? '').trim()
      if (!ref) return { ok: false, outputText: 'Error: selectorOrRef is required.' }
      const snap = await browserController.hover(getBrowserSessionId(ctx.conversationId, ctx.agentName), ref)
      return pageResult(snap)
    }
  }

  const describeTabs = (tabs: BrowserTabInfo[]): string =>
    tabs.length === 0
      ? 'No tabs open.'
      : tabs.map((t) => `${t.active ? '*' : ' '} [${t.index}] ${t.title || '(untitled)'} — ${t.url}`).join('\n')

  const tabsTool: RegisteredTool = {
    name: 'browser_tabs',
    source: 'builtin',
    tier: 'lazy',
    description:
      'Work with several tabs in the controlled browser: "list" them, open a "new" one (optionally at a url), "switch" to one, or "close" one. Other browser tools act on the active tab; links that open a new window open a new tab.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'switch', 'close'] },
        url: { type: 'string', description: 'For "new": the URL to open (blank tab when left out).' },
        index: { type: 'integer', description: 'For "switch" and "close": the tab index from "list".' }
      },
      required: ['action']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const c = browserController
      if (!c.listTabs || !c.newTab || !c.switchTab || !c.closeTab) return unsupported('use several tabs')
      const sid = getBrowserSessionId(ctx.conversationId, ctx.agentName)
      const action = String(args.action ?? 'list')
      const index = typeof args.index === 'number' ? Math.floor(args.index) : NaN
      if (action === 'new') {
        const snap = await c.newTab(sid, typeof args.url === 'string' ? await browserTarget(args.url, ctx.workspaceRoot) : undefined)
        const page = pageResult(snap)
        return { ...page, outputText: `Tabs:\n${describeTabs(await c.listTabs(sid))}\n\n${page.outputText}` }
      }
      if (action === 'switch') {
        if (Number.isNaN(index)) return { ok: false, outputText: 'Error: index is required for "switch".' }
        const snap = await c.switchTab(sid, index)
        const page = pageResult(snap)
        return { ...page, outputText: `Tabs:\n${describeTabs(await c.listTabs(sid))}\n\n${page.outputText}` }
      }
      if (action === 'close') {
        if (Number.isNaN(index)) return { ok: false, outputText: 'Error: index is required for "close".' }
        return { ok: true, outputText: `Closed tab ${index}.\nTabs:\n${describeTabs(await c.closeTab(sid, index))}` }
      }
      return { ok: true, outputText: `Tabs:\n${describeTabs(await c.listTabs(sid))}` }
    }
  }

  const recordTool: RegisteredTool = {
    name: 'browser_record',
    source: 'builtin',
    tier: 'lazy',
    description:
      'Record what the controlled browser shows: "start" before a flow you want to show the user (a test of a page, a sign-up path), "stop" afterwards. The replay (an animated picture) is shown to the user on this call\'s card; you get its path.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop'] }
      },
      required: ['action']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const c = browserController
      if (!c.startRecording || !c.stopRecording) return unsupported('record')
      const sid = getBrowserSessionId(ctx.conversationId, ctx.agentName)
      if (args.action === 'start') {
        if (c.isRecording?.(sid)) return { ok: true, outputText: 'Already recording. Call browser_record with action "stop" when done.' }
        await c.startRecording(sid)
        return { ok: true, outputText: 'Recording started (a frame a second and after each browser action). Call browser_record with action "stop" when done.' }
      }
      const dir = ctx.artifactDir ? join(ctx.artifactDir, 'recordings') : join(resolve(dataDir), 'recordings')
      const dest = join(dir, `browser_${randomUUID().slice(0, 8)}.png`)
      const result = await c.stopRecording(sid, dest)
      if (!result) return { ok: false, outputText: 'Nothing was recording (or the browser showed nothing). Start with action "start" first.' }
      return {
        ok: true,
        outputText: `Saved the recording (${result.frames} frames, ${result.seconds}s${result.truncated ? ', the end was cut: a recording keeps a limited number of frames' : ''}) to ${result.savedPath}. The user sees it on this call's card.`,
        uiMeta: { userImages: [result.savedPath] }
      }
    }
  }

  const handoffTool: RegisteredTool = {
    name: 'browser_handoff',
    source: 'builtin',
    tier: 'lazy',
    description:
      'Hand the current browser page to the user in a window of its own and wait until they close it: for signing in (passwords, one-time codes, "Sign in with Google" pop-ups), a CAPTCHA or human check, or anything only they should do. Sign-ins are kept for later browser calls. Returns the page as they left it.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: 'What the user should do, shown in the window title, e.g. "Sign in to GitHub, then close this window".'
        }
      },
      required: ['reason']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      if (!browserController.showForUser) return unsupported('show a page to the user')
      const reason = String(args.reason ?? '').trim() || '请在这个窗口里完成操作，完成后关掉窗口'
      const message = `${reason.slice(0, 120)}（完成后关掉这个窗口，Agent 会接着做）`
      ctx.emitProgress({ title: `等你在弹出的浏览器窗口里操作：${reason.slice(0, 60)}` })
      const snap = await browserController.showForUser(getBrowserSessionId(ctx.conversationId, ctx.agentName), {
        message,
        signal: ctx.abortSignal
      })
      if (ctx.abortSignal.aborted) return { ok: false, outputText: 'The run was stopped while the page was with the user.' }
      const page = pageResult(snap)
      return {
        ...page,
        outputText: `The user closed the window. The page now:\n${page.outputText}`
      }
    }
  }

  return [
    navigateTool,
    snapshotTool,
    clickTool,
    fillTool,
    scrollTool,
    screenshotTool,
    pressKeyTool,
    hoverTool,
    tabsTool,
    recordTool,
    handoffTool
  ]
}
