import { ipcRenderer, webFrame } from 'electron'
import {
  COMPOSER_RESERVE_MS, LOGIN_NEEDED, LOGIN_UNCONFIRMED, accountHomeForChat, pageIsSignedIn, webLoginState,
  type HomeAccountReading, type WebAccountControl
} from '@shared/webAccount'
import { confirmWebModel, isEffortSubmenu, readEffortChoice, readPickerModel } from '@shared/modelPicker'
import {
  type ComposerGuard,
  chooseComposer,
  composerButtonIntent,
  extractChatIdFromUrl,
  isGeminiFailureMessage,
  isGeminiRetryMessage,
  joinComposerParagraphs,
  matchesComposerTarget,
  matchesPostedPrompt,
  plainPromptBlocks,
  requireBlankDraft,
  requireIntactPrompt,
  submitOnce
} from '@shared/composerGuard'
import {
  parseModelSpec,
  type DiscoveredWebModel,
  type GeminiModelTier,
  type WebModelCheck,
  type ThinkingEffortLevel
} from '@shared/contracts/transport'
import {
  WEB_TAP_IPC,
  type HarvestedWebImage,
  type PreloadCommandRequest,
  type PreloadCommandResponse,
  type WebTapStreamEventPayload
} from '../main/bridge/webTapProtocol'

/**
 * Isolated-World Preload Script for `gemini.google.com` WebContentsView slots.
 *
 * Security & Anti-Ban Architecture:
 * 1. Injects a minimal, zero-footprint passive XHR/fetch clone tap into the MAIN world
 *    at `document_start` using a random one-time secret token (`__gdaTapSecret`) so page scripts
 *    never see custom globals on `window` and outgoing requests are 100% untouched.
 * 2. Executes all DOM inspection, human-like pointer/input dispatch, model switching, image
 *    extraction, CAPTCHA detection, and MutationObserver DOM fallback strictly inside Electron's
 *    Isolated World.
 */

const TAP_SECRET = `gda_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`
const SEARCH_THUMB_RE = /gstatic\.com|encrypted-tbn|images\.unsplash\.com|\.unsplash\.com/i

// A compact editor can exist in a parked document with no subsequent paint.
// Report only a layout bit. Do not inspect, alter or fake page visibility.
let framePending = false
if (location.origin === 'https://gemini.google.com') {
  framePending = true
  requestAnimationFrame(() => requestAnimationFrame(() => { framePending = false }))
}

let activeTurnNetFramesSeen = 0
const activeStreamRollingBuf = new Map<string, string>()
let activeFallbackAbort: (() => void) | null = null
let baselineImageSrcSet = new Set<string>()
let lastReportedUrl = ''
let lastCaptchaReported = false
let submissionEpoch = 0
// The compact pill can hide the effort even though the submenu shows its checked value.
// Carry only one fresh, same-page readback to submit_prompt. A user's menu edit invalidates it.
let selectionProof: { spec: string; url: string; at: number; check: WebModelCheck } | undefined
document.addEventListener('click', event => {
  if (!selectionProof || !event.isTrusted || !(event.target instanceof Element)) return
  if (event.target.closest('[role="menuitemradio"],[role="option"],[role="radio"],mat-button-toggle') ||
      findModelPickerButton()?.contains(event.target)) selectionProof = undefined
}, true)

function sendTapEvent(payload: WebTapStreamEventPayload): void {
  ipcRenderer.send(WEB_TAP_IPC.STREAM_EVENT, payload)
}

/**
 * Checks whether a decoded network chunk (or rolling per-stream window) genuinely contains
 * readable Gemini candidate response payload rather than an empty WebChannel handshake
 * (`ofs=0` / `[[0,["c",...]]]`), keepalive noop, or raw binary protobuf bytes.
 *
 * Only verified candidate chunks increment `activeTurnNetFramesSeen` to suppress DOM fallback.
 */
function chunkContainsCandidateSignature(streamId: string, delta: string): boolean {
  if (!delta) return false

  // Reject binary protobuf streams that decode into heavy U+FFFD replacement noise
  let replacementCount = 0
  const sampleLen = Math.min(delta.length, 512)
  for (let i = 0; i < sampleLen; i++) {
    if (delta.charCodeAt(i) === 0xfffd) replacementCount++
  }
  if (sampleLen >= 16 && replacementCount / sampleLen > 0.12) {
    return false
  }

  const prev = activeStreamRollingBuf.get(streamId) ?? ''
  const combined = (prev + delta).slice(-8192)
  activeStreamRollingBuf.set(streamId, combined)

  // Pattern 1: Classic or WebChannel-wrapped `wrb.fr` frame carrying a candidate (`rc_` id or inner candidate array)
  if (combined.includes('"wrb.fr"')) {
    if (
      combined.includes('\\"rc_') ||
      combined.includes('"rc_') ||
      /\\"wrb\.fr\\"\s*,\s*null\s*,\s*\\"\[/.test(combined) ||
      /"wrb\.fr"\s*,\s*null\s*,\s*"\[(?:null|\[|"c_)/.test(combined)
    ) {
      return true
    }
  }

  // Pattern 2: Unwrapped WebChannel `processSession` length-prefixed JSON frame containing a candidate (`rc_` id)
  if (/(?:^|\n)\d+\n\[\[/.test(combined) || combined.trimStart().startsWith('[[')) {
    if (combined.includes('"rc_') || /\[\[\s*"rc_/.test(combined)) {
      return true
    }

    // Pattern 3: Gemini 4 WebChannel Base64-encoded Protobuf candidate frame `[[seq,["<base64>"]]]`
    // Only match substantial payloads (>= 220 base64 chars) whose decoded bytes include an `rc_` candidate ID,
    // never handshake/session-init frames (`CgA=`, `c_...`, `r_...`).
    const b64FrameRe = /\[\[\d+,\["([A-Za-z0-9+/=_-]{220,})"\]\]\]/g
    let match: RegExpExecArray | null
    while ((match = b64FrameRe.exec(combined)) !== null) {
      try {
        const normalized = match[1]!.replace(/-/g, '+').replace(/_/g, '/')
        const decodedPrefix = atob(normalized.slice(0, 400))
        if (decodedPrefix.includes('rc_')) {
          return true
        }
      } catch {
        // Ignore malformed or partial base64 slices
      }
    }
  }

  return false
}

/**
 * Builds the passive stream tap installed STRICTLY on `gemini.google.com` (NEVER on `accounts.google.com`!).
 *
 * IMPORTANT: Never monkey-patch `Function.prototype.toString`, `Navigator.prototype`, or
 * `NavigatorUAData.prototype` in the page MAIN world — Chromium's `--disable-blink-features=AutomationControlled`
 * and `session.setUserAgent(...)` already configure browser identity natively, whereas JS prototype
 * tampering breaks Google's `waa-pa.clients6.google.com` token verification and stalls `processSession`.
 */
function buildGeminiStreamTapSource(secret: string): string {
  return `(() => {
    "use strict";

    const SECRET = ${JSON.stringify(secret)};
    const TARGET_RE = /\\/(StreamGenerate|processSession)(?:\\b|\\?|\\/|$)/;

    const post = (data) => {
      try {
        window.postMessage(Object.assign({ __gdaSecret: SECRET }, data), window.location.origin);
      } catch (_) {}
    };

    // 1. Passive read-only XMLHttpRequest tap with safe responseType inspection
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    const tracked = new WeakMap();

    XMLHttpRequest.prototype.open = function open(method, url) {
      try {
        const u = String(url || "");
        if (TARGET_RE.test(u)) {
          tracked.set(this, { url: u, method: String(method || "POST").toUpperCase() });
        }
      } catch (_) {}
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function send() {
      const meta = tracked.get(this);
      if (meta) {
        const streamId = "xhr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
        let textCursor = 0;
        let byteCursor = 0;
        let ended = false;
        let binDecoder = null;

        post({ kind: "net_stream_start", streamId, transportType: "xhr", url: meta.url });

        const flushReadableDelta = (isFinalState) => {
          try {
            const rt = this.responseType || "";
            if (rt === "" || rt === "text") {
              const txt = typeof this.responseText === "string" ? this.responseText : "";
              if (txt.length > textCursor) {
                const delta = txt.slice(textCursor);
                textCursor = txt.length;
                post({ kind: "net_stream_chunk", streamId, chunk: delta });
              }
            } else if (rt === "arraybuffer" && this.response instanceof ArrayBuffer) {
              const buf = this.response;
              if (buf.byteLength > byteCursor) {
                if (!binDecoder) binDecoder = new TextDecoder("utf-8");
                const slice = new Uint8Array(buf, byteCursor);
                byteCursor = buf.byteLength;
                const decoded = binDecoder.decode(slice, { stream: !isFinalState });
                if (decoded) {
                  post({ kind: "net_stream_chunk", streamId, chunk: decoded });
                }
              } else if (isFinalState && binDecoder) {
                const tail = binDecoder.decode();
                if (tail) {
                  post({ kind: "net_stream_chunk", streamId, chunk: tail });
                }
              }
            }
          } catch (_) {}
        };

        this.addEventListener("progress", () => {
          if (this.readyState >= 3) {
            flushReadableDelta(false);
          }
        });

        this.addEventListener("readystatechange", () => {
          if (this.readyState === 3) {
            flushReadableDelta(false);
          } else if (this.readyState === 4) {
            flushReadableDelta(true);
            if (!ended) {
              ended = true;
              let status = 0;
              try { status = this.status || 0; } catch (_) {}
              post({ kind: "net_stream_end", streamId, status });
            }
          }
        });

        this.addEventListener("error", () => {
          if (!ended) {
            ended = true;
            post({ kind: "net_stream_error", streamId, error: "xhr_network_error" });
          }
        });

        this.addEventListener("abort", () => {
          if (!ended) {
            ended = true;
            post({ kind: "net_stream_error", streamId, error: "xhr_aborted" });
          }
        });
      }
      return origSend.apply(this, arguments);
    };

    // 2. Ephemeral silent <input type="file"> click interceptor (prevents native OS file dialog
    //    when clicking "Upload files / 上传文件" menu item and attaches detached inputs for CDP)
    const origInputClick = HTMLInputElement.prototype.click;
    let silentFileCaptureUntil = 0;

    HTMLInputElement.prototype.click = function click() {
      if (
        silentFileCaptureUntil > Date.now() &&
        this instanceof HTMLInputElement &&
        String(this.type || "").toLowerCase() === "file"
      ) {
        silentFileCaptureUntil = 0;
        try {
          for (const prev of Array.from(document.querySelectorAll('input[data-gda-upload-target="1"]'))) {
            prev.removeAttribute("data-gda-upload-target");
          }
          this.setAttribute("data-gda-upload-target", "1");
          if (!this.isConnected && document.body) {
            this.style.setProperty("display", "none", "important");
            document.body.appendChild(this);
          }
        } catch (_) {}
        return;
      }
      return origInputClick.apply(this, arguments);
    };

    window.addEventListener("message", (ev) => {
      if (ev.source !== window) return;
      const d = ev.data;
      if (!d || d.__gdaSecret !== SECRET) return;
      if (d.kind === "arm_silent_file_input") {
        silentFileCaptureUntil = Date.now() + (Number(d.durationMs) || 3000);
      }
    });
  })();`
}

// Install passive read-only stream tap STRICTLY on gemini.google.com (never on accounts.google.com)
if (typeof window !== 'undefined' && window.location.protocol === 'https:') {
  const host = window.location.hostname
  if (host === 'gemini.google.com') {
    void webFrame.executeJavaScript(buildGeminiStreamTapSource(TAP_SECRET), true).catch(() => {})
  }
}

function armSilentFileInputCapture(durationMs = 3000): void {
  try {
    window.postMessage(
      { __gdaSecret: TAP_SECRET, kind: 'arm_silent_file_input', durationMs },
      window.location.origin
    )
  } catch {
    // Ignore if origin unavailable
  }
}

// Relay MAIN-world stream messages to Electron main process over IPC
window.addEventListener('message', (event: MessageEvent) => {
  if (event.source !== window) return
  const data = event.data as Record<string, unknown> | null
  if (!data || data.__gdaSecret !== TAP_SECRET) return

  const kind = data.kind
  if (kind === 'net_stream_start') {
    // Never increment activeTurnNetFramesSeen on bare stream open (short handshake requests open before real streams)
    const streamId = String(data.streamId)
    activeStreamRollingBuf.set(streamId, '')
    sendTapEvent({
      kind: 'net_stream_start',
      streamId,
      transportType: data.transportType === 'fetch' ? 'fetch' : 'xhr',
      url: String(data.url)
    })
  } else if (kind === 'net_stream_chunk') {
    const streamId = String(data.streamId)
    const chunk = String(data.chunk)
    if (chunkContainsCandidateSignature(streamId, chunk)) {
      activeTurnNetFramesSeen++
    }
    sendTapEvent({
      kind: 'net_stream_chunk',
      streamId,
      chunk
    })
  } else if (kind === 'net_stream_end') {
    const streamId = String(data.streamId)
    activeStreamRollingBuf.delete(streamId)
    sendTapEvent({
      kind: 'net_stream_end',
      streamId,
      status: Number(data.status) || 0
    })
  } else if (kind === 'net_stream_error') {
    const streamId = String(data.streamId)
    activeStreamRollingBuf.delete(streamId)
    sendTapEvent({
      kind: 'net_stream_error',
      streamId,
      error: String(data.error)
    })
  }
})

// Monitor SPA route transitions to detect `/app/<geminiChatId>` binding immediately
function checkUrlTransition(): void {
  const href = window.location.href
  if (href && href !== lastReportedUrl) {
    lastReportedUrl = href
    sendTapEvent({
      kind: 'url_changed',
      url: href,
      geminiChatId: extractChatIdFromUrl(href)
    })
  }
}

window.addEventListener('popstate', () => checkUrlTransition())
window.addEventListener('hashchange', () => checkUrlTransition())

setInterval(() => {
  checkUrlTransition()
  const cap = detectCaptchaChallenge()
  if (cap.detected && cap.reason) {
    if (!lastCaptchaReported) {
      lastCaptchaReported = true
      sendTapEvent({
        kind: 'captcha_detected',
        reason: cap.reason,
        url: window.location.href
      })
    }
  } else {
    lastCaptchaReported = false
  }
}, 800)

// ---------------- DOM Helper Utilities (Isolated World) ----------------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function isVisible(el: Element | null): el is HTMLElement {
  if (!el || !(el instanceof HTMLElement)) return false
  const style = getComputedStyle(el)
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
    return false
  }
  if (el.offsetParent === null && style.position !== 'fixed' && style.position !== 'sticky') {
    return false
  }
  const rect = el.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

function isButtonDisabled(btn: HTMLElement): boolean {
  if (btn instanceof HTMLButtonElement && btn.disabled) return true
  if (btn.getAttribute('aria-disabled') === 'true') return true
  if (
    btn.classList.contains('mdc-button--disabled') ||
    btn.classList.contains('mat-mdc-button-disabled')
  ) {
    return true
  }
  return false
}

function isInsideSidenavHistory(el: Element): boolean {
  // Note: `<bard-sidenav>` wraps the ENTIRE Gemini 4 app (including `<bard-sidenav-content>` and `<main>`),
  // so anything inside main chat / composer is NEVER sidenav history.
  if (el.closest('bard-sidenav-content, main, chat-window, input-container, rich-textarea')) {
    return false
  }
  return Boolean(
    el.closest(
      'side-navigation-v2, conversations-list, .conversations-container, mat-sidenav, [role="navigation"]'
    )
  )
}

async function waitFor<T>(
  predicate: () => T | null | undefined | false,
  timeoutMs = 12_000,
  intervalMs = 180
): Promise<T | null> {
  const start = Date.now()
  while (Date.now() - start <= timeoutMs) {
    const val = predicate()
    if (val) return val
    await sleep(intervalMs)
  }
  return null
}

/**
 * Strictly read-only detection of CAPTCHA / anti-bot gates.
 * NEVER clicks or attempts to bypass any verification element.
 */
function detectCaptchaChallenge(): { detected: boolean; reason?: string } {
  if (!document.body) return { detected: false }

  const captchaSelectors = [
    'iframe[src*="recaptcha/api2"]',
    'iframe[src*="recaptcha/enterprise/bframe"]',
    'iframe[src*="hcaptcha.com"]',
    'iframe[src*="challenges.cloudflare.com"]',
    '#captcha-form',
    'form[action*="Captcha"]',
    '[id*="cf-turnstile"]'
  ]

  for (const sel of captchaSelectors) {
    const node = document.querySelector(sel)
    if (node && isVisible(node)) {
      return { detected: true, reason: `Matched challenge element: ${sel}` }
    }
  }

  const host = window.location.hostname
  if (host.includes('google.com') && window.location.pathname.includes('/sorry/')) {
    return { detected: true, reason: 'Google /sorry/ unusual traffic verification page' }
  }

  return { detected: false }
}

const OTHER_EDITOR = 'dialog, [role="dialog"], [role="search"], [role="navigation"], aside, nav, user-query, model-response, message-content, [inert], [aria-hidden="true"]'
const COMPOSER_ROOT = 'input-container, input-area-v2, .input-area, [data-test-id="input-area"], form'

function findComposerElement(checkingDraft = false): HTMLElement | null {
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(
    'textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'
  )).filter((el) => {
    if (!isVisible(el) || isInsideSidenavHistory(el) || el.closest(OTHER_EDITOR)) return false
    if (el.matches(':disabled, [readonly], [aria-disabled="true"], [aria-readonly="true"]')) return false
    const label = ['aria-label', 'placeholder', 'aria-placeholder', 'data-placeholder']
      .map((k) => el.getAttribute(k) ?? '').join(' ')
    if (/search|rename|feedback|搜索|搜尋|重命名|反馈/i.test(label)) return false
    if (el.closest('rich-textarea, input-container, input-area-v2') || el.matches('.ql-editor')) return true
    if (/ask gemini|enter a prompt|message gemini|输入提示|向 Gemini 提问|问问 Gemini|輸入提示|輸入 @|输入 @/i.test(label)) return true
    // Lexical capsule: require either a prompt label or a form with an identifiable send control.
    return el.matches('[data-lexical-editor="true"], [role="textbox"], textarea') &&
      !!el.closest(COMPOSER_ROOT) && !!findSendButton(el, true)
  })
  return chooseComposer(candidates, checkingDraft)
}

function composerText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement) return el.value
  // innerText inserts two newlines between <p> blocks; both Quill and Lexical use one
  // paragraph per source line. Preserve real empty paragraphs rather than flattening the code.
  if (el.childElementCount && el.childNodes.length === el.childElementCount &&
      Array.from(el.children).every(child => child.tagName === 'P')) {
    return joinComposerParagraphs(Array.from(el.children, child =>
      child.childElementCount === 0 ? child.textContent ?? '' : (child as HTMLElement).innerText
    ))
  }
  return el.innerText
}

function attachmentCount(composer: HTMLElement): number {
  const root = composer.closest(COMPOSER_ROOT) ?? composer.parentElement ?? composer
  const files = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .reduce((sum, input) => sum + (input.files?.length ?? 0), 0)
  const previews = Array.from(root.querySelectorAll(
    'file-preview, image-preview, attachment-preview, [data-test-id="file-preview"], [data-testid="attachment-preview"]'
  )).filter(isVisible)
  const removeButtons = Array.from(root.querySelectorAll('button[aria-label]')).filter(button =>
    isVisible(button) && /(?:remove|delete) (?:file|image|attachment)|(?:移除|删除|移除已上传的)(?:文件|附件|图片)/i.test(button.getAttribute('aria-label') ?? ''))
  return Math.max(files, previews.length, removeButtons.length)
}

function assertBlank(composer: HTMLElement, uploaded = 0): void {
  const chips = composer.querySelectorAll('img, [contenteditable="false"]')
  requireBlankDraft(composerText(composer), chips.length > uploaded, attachmentCount(composer), uploaded)
}

function findSendButton(composer: HTMLElement, includeDisabled = false): HTMLButtonElement | null {
  const root = composer.closest(COMPOSER_ROOT) ?? composer.closest('chat-window, main') ?? document
  const intent = (b: HTMLButtonElement) => composerButtonIntent(b.getAttribute('aria-label'), b.getAttribute('mattooltip'))
  const buttons = Array.from(root.querySelectorAll('button')).filter(
    (b) => isVisible(b) && (includeDisabled || !isButtonDisabled(b)) && !b.closest(OTHER_EDITOR) &&
      !isInsideSidenavHistory(b) && b.closest('form') === composer.closest('form') && intent(b) !== 'stop'
  )

  // Prefer the actual send action over a sibling sharing a send-button CSS class.
  const byLabel = buttons.find((b) => intent(b) === 'send')
  if (byLabel) return byLabel

  // Explicit data-test-id / class match on Gemini Web composer send button
  const byClassOrTestId = buttons.find((b) => {
    const clsAndId = [b.className, b.getAttribute('data-test-id'), b.getAttribute('data-testid')].join(' ')
    return /send-button|submit-button/i.test(clsAndId)
  })
  if (byClassOrTestId) return byClassOrTestId

  // Material icon fallback
  const byIcon = buttons.find((b) => {
    const icon = b.querySelector('mat-icon, [data-mat-icon-name]')
    if (!icon) return false
    const name = (
      icon.getAttribute('fonticon') ||
      icon.getAttribute('data-mat-icon-name') ||
      icon.textContent ||
      ''
    )
      .trim()
      .toLowerCase()
    return name === 'send' || name === 'arrow_upward' || name === 'north'
  })
  return byIcon ?? null
}

function findStopButton(): HTMLButtonElement | null {
  const buttons = Array.from(document.querySelectorAll('button')).filter(
    (b) => isVisible(b) && !isInsideSidenavHistory(b)
  )
  return (
    buttons.find((b) => {
      if (composerButtonIntent(b.getAttribute('aria-label'), b.getAttribute('mattooltip')) === 'stop') return true
      const icon = b.querySelector('mat-icon, [data-mat-icon-name]')
      const fi = (
        icon?.getAttribute('fonticon') ||
        icon?.getAttribute('data-mat-icon-name') ||
        icon?.textContent ||
        ''
      )
        .trim()
        .toLowerCase()
      return fi === 'stop' || fi === 'stop_circle'
    }) ?? null
  )
}

function getResponseContainers(): HTMLElement[] {
  // A conversation can mix old bare model-response nodes and newer nested
  // message-content nodes. Picking the first nonempty selector for the whole
  // document loses old turns when a new layout appears, so a real reply can
  // look like the same count as before. Group by turn, preserving DOM order.
  const turns = new Map<Element, HTMLElement>()
  const selector = 'model-response, message-content, .model-response-text'
  for (const el of document.querySelectorAll(selector)) {
    if (el.closest('pending-response, user-query, [data-test-id="user-query"]') || !isVisible(el)) continue
    let turn: Element = el
    for (let outer = el.parentElement?.closest(selector); outer; outer = outer.parentElement?.closest(selector)) {
      turn = outer
    }
    const previous = turns.get(turn)
    if (!previous || previous.tagName !== 'MESSAGE-CONTENT' || el.tagName === 'MESSAGE-CONTENT') {
      turns.set(turn, el)
    }
  }
  return [...turns.values()]
}

function lastPostedPrompt(): Element | undefined {
  return Array.from(document.querySelectorAll('user-query, [data-test-id="user-query"]')).at(-1)
}

/** The same check is used for early page-error cards and a silent goal.
 * Never confuse old, quoted, truncated or merely typed text with a new post. */
function matchingPost(previous: Element | undefined, text: string): Element | undefined {
  const posted = lastPostedPrompt()
  if (!posted || posted === previous) return
  const bubble = posted.querySelector('.query-text, [data-test-id="query-text"]') ?? posted
  const editor = findComposerElement()
  if (editor && !composerText(editor).trim() && (matchesPostedPrompt(bubble.textContent ?? '', text) ||
      (bubble instanceof HTMLElement && matchesPostedPrompt(bubble.innerText, text)))) return posted
}

// Isolated renderer only. A new send, cancellation or navigation supersedes the
// proof. Never persist or return the posted text to the main process.
let idleGoal: { token: string; current: () => Element | undefined } | undefined
let idleExpiry: ReturnType<typeof setTimeout> | undefined

function forgetIdleGoal(): void {
  clearTimeout(idleExpiry)
  idleExpiry = undefined
  idleGoal = undefined
}

const STOPPED_REPLY = /^(?:你已让系统停止这条回答|你已停止生成此回答|You stopped this response|You stopped this answer)[.。]?$/i
const NONEMPTY_REPLY = 'pre, code, blockquote, img, video, audio, canvas, iframe'

function emptyGenerationAfter(posted: Element, stopped = false): boolean {
  const following = (el: Element) => !!(posted.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
  if (currentPageFailures().some(following)) return false
  for (const body of document.querySelectorAll('message-content, .markdown, .model-response-text')) {
    if (!following(body) || !isVisible(body) || body.closest('user-query, [data-test-id="user-query"]')) continue
    const text = body.innerText.replace(/\s+/g, ' ').trim()
    if (body.querySelector(NONEMPTY_REPLY) || (text && (!stopped || !STOPPED_REPLY.test(text)))) return false
  }
  return true
}

function stoppedAfter(posted: Element): boolean {
  // A missing button alone can just mean another layout pass. Require the
  // service's stop marker AFTER the exact new prompt, never user-supplied text.
  for (const el of document.querySelectorAll('model-response, model-response :is(span, p, div), message-content, [role="status"], .response-container, .response-footer, .stopped-response')) {
    if (!isVisible(el) || el.closest('user-query, [data-test-id="user-query"], pre, code, blockquote, [contenteditable="true"]') ||
        !(posted.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) || el.querySelector(NONEMPTY_REPLY)) continue
    const text = el.innerText.replace(/\s+/g, ' ').trim()
    if (STOPPED_REPLY.test(text)) return true
  }
  return false
}

async function stopIdleGoal(token: string): Promise<boolean> {
  const proof = idleGoal
  if (!proof || proof.token !== token) return false
  forgetIdleGoal()
  const query = proof.current()
  const button = findStopButton()
  if (!query || !button || isButtonDisabled(button) || !emptyGenerationAfter(query) || stoppedAfter(query)) return false
  activeFallbackAbort?.()
  activeFallbackAbort = null
  simulateHumanClick(button)
  const stopped = await waitFor(() => !findStopButton() && proof.current() === query && stoppedAfter(query) ? true : null,
    1_850, 120)
  if (!stopped || !emptyGenerationAfter(query, true)) return false
  // A response can arrive while the click is being acknowledged. A footer
  // next to partial text is not a receipt for an empty generation. Require
  // both the clean response and the stop marker after the next layout, too.
  await sleep(150)
  if (findStopButton() || proof.current() !== query || !stoppedAfter(query) ||
      !emptyGenerationAfter(query, true)) return false
  submissionEpoch++
  return true
}

function currentPageFailures(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(
    'model-response p, model-response message-content, model-response .markdown, [role="alert"], [data-test-id="response-error"]'
  )).filter(el => !el.closest('user-query, pre, code, blockquote, [contenteditable="true"]') &&
    isVisible(el) && isGeminiFailureMessage(el.innerText))
}

/**
 * Dispatches realistic human-like PointerEvent + MouseEvent coordinates within the middle 30..70% box.
 */
function simulateHumanClick(el: HTMLElement): void {
  const rect = el.getBoundingClientRect()
  const clientX = Math.round(rect.left + rect.width * (0.35 + Math.random() * 0.3))
  const clientY = Math.round(rect.top + rect.height * (0.35 + Math.random() * 0.3))
  const screenX = Math.round(window.screenX + clientX)
  const screenY = Math.round(window.screenY + clientY)

  const common = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    detail: 1,
    clientX,
    clientY,
    screenX,
    screenY,
    button: 0
  }

  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        ...common,
        buttons: 1,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        pressure: 0.5
      })
    )
  }
  el.dispatchEvent(new MouseEvent('mousedown', { ...common, buttons: 1 }))
  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        ...common,
        buttons: 0,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        pressure: 0
      })
    )
  }
  el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }))
  el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }))
}

function* visibleAccountControls(): Generator<WebAccountControl> {
  for (const el of Array.from(document.querySelectorAll('a,button,[role="button"]'))) {
    if (el.closest('user-query,model-response,message-content,rich-textarea,[contenteditable="true"],[aria-hidden="true"],.markdown,.conversation-items-container,conversations-list,.conversations-container')) continue
    const label = el.getAttribute('aria-label')
    const href = el instanceof HTMLAnchorElement ? el.href : undefined
    const text = el.textContent
    // Limit reflows when checking a long conversation.
    if (!label && !href && (text?.length ?? 0) > 40) continue
    if (!isVisible(el)) continue
    const icon = el.querySelector('img[src^="https://"][src*=".googleusercontent.com/ogw/"]')
    yield { label, href, text, profileImage: Boolean(icon && isVisible(icon)) }
  }
}

function probeAuthenticationState(reading?: HomeAccountReading): NonNullable<PreloadCommandResponse['auth']> {
  const url = window.location.href
  const state = webLoginState(url, visibleAccountControls())
  return {
    authenticated: pageIsSignedIn(state, url, reading),
    signedOut: state === 'signed-out',
    hasComposer: Boolean(findComposerElement()),
    ...(framePending ? { framePending: true } : {}),
    waitingForControls: state === 'signed-in' && matchesComposerTarget(url, {}) &&
      document.readyState !== 'complete' && !findModelPickerButton(),
    url
  }
}

async function waitForAccount(needEditor = false, reading?: HomeAccountReading): Promise<NonNullable<PreloadCommandResponse['auth']>> {
  const deadline = Date.now() + 3_600
  let state = probeAuthenticationState(reading)
  while (location.origin === 'https://gemini.google.com' && (!state.authenticated || (needEditor && !state.hasComposer)) &&
    !state.signedOut && Date.now() < deadline) {
    // No avatar in a loaded conversation header. The main process checks an independent
    // account homepage instead of guessing from a composer, URL or cached login.
    if (state.hasComposer && accountHomeForChat(state.url)) break
    await sleep(180)
    state = probeAuthenticationState(reading)
  }
  return state
}

function requireVerifiedAccount(reading?: HomeAccountReading, requiredMs = 0): void {
  const state = webLoginState(location.href, visibleAccountControls())
  if (!pageIsSignedIn(state, location.href, reading, Date.now(), requiredMs)) throw new Error(state === 'signed-out' ? LOGIN_NEEDED : LOGIN_UNCONFIRMED)
}

/**
 * Matches Gemini 4 model & mode labels across English and Chinese UIs.
 * IMPORTANT: Never wrap Chinese characters inside ASCII `\b` word boundaries!
 */
const PILL_MODEL_KEYWORD_RE =
  /(?:^|[^a-z])(carbon|neon|hydrogen|auto|pro|flash|thinking)(?:$|[^a-z])|2\.5|3\.\d|自动|自動|思考|快速/i

function findModelPickerButton(): HTMLElement | null {
  const pickerSelectors = [
    'button[aria-label*="当前模式为"], [role="button"][aria-label*="当前模式为"]',
    'button[aria-label*="目前模式為"], button[aria-label*="current mode" i]',
    'button[aria-label*="current model" i], button[aria-label*="mode picker" i]',
    'button[data-test-id="bard-mode-menu-button"]',
    'button[data-test-id*="model-selector"]',
    'bard-mode-switcher button',
    'model-switcher button',
    '[data-test-id="model-mode-menu-button"]'
  ]

  for (const sel of pickerSelectors) {
    const el = Array.from(document.querySelectorAll(sel)).filter(isVisible)
      .find(b => !b.closest(OTHER_EDITOR) && !isInsideSidenavHistory(b))
    if (el) return el
  }

  // Match Gemini 4 top-left pill button (e.g. "Carbon High" / "Carbon 高" / "Neon Medium" / "Neon 中" / "Hydrogen Low" / "Hydrogen 低" / "Auto" / "自动")
  const allButtons = Array.from(document.querySelectorAll('button, [role="button"]'))
    .filter(isVisible)
    .filter((b) => !isInsideSidenavHistory(b))
  const topLeftMatch = allButtons.find((b) => {
    const rect = b.getBoundingClientRect()
    if (rect.top > 160 || !b.hasAttribute('aria-haspopup') || b.closest(OTHER_EDITOR)) return false
    const txt = `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`.trim()
    if (!txt || txt.length > 64) return false
    return PILL_MODEL_KEYWORD_RE.test(txt)
  })
  if (topLeftMatch) return topLeftMatch

  const menuButtons = Array.from(
    document.querySelectorAll('button[aria-haspopup="menu"], button[aria-haspopup="listbox"]')
  )
    .filter(isVisible)
    .filter((b) => !isInsideSidenavHistory(b))

  return (
    menuButtons.find((b) => {
      const txt = `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`.trim()
      return PILL_MODEL_KEYWORD_RE.test(txt)
    }) ?? null
  )
}

function collectOpenModelMenuItems(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll(
      [
        '.cdk-overlay-container [role="menuitemradio"]',
        '.cdk-overlay-container [role="menuitem"]',
        '.cdk-overlay-container [role="option"]',
        '.cdk-overlay-container [role="radio"]',
        '.cdk-overlay-container button.mat-mdc-menu-item',
        '.cdk-overlay-container button.mat-button-toggle-button',
        '.cdk-overlay-container .bard-mode-list-button',
        '.mat-mdc-menu-content button',
        '[role="menu"] [role="menuitemradio"]',
        '[role="menu"] [role="menuitem"]',
        '[role="listbox"] [role="option"]'
      ].join(', ')
    )
  ).filter(isVisible)
}

function closeOpenMenuSafely(): void {
  // IMPORTANT: Angular Material transparent backdrops (`.cdk-overlay-transparent-backdrop`) use
  // `opacity: 0`, so never gate backdrop clicking on `isVisible()` (which rejects opacity 0)!
  const backdrops = Array.from(
    document.querySelectorAll('.cdk-overlay-backdrop')
  ) as HTMLElement[]
  let clickedBackdrop = false
  for (const backdrop of backdrops) {
    const style = getComputedStyle(backdrop)
    const rect = backdrop.getBoundingClientRect()
    if (style.display !== 'none' && rect.width > 0 && rect.height > 0) {
      backdrop.click()
      clickedBackdrop = true
    }
  }
  if (clickedBackdrop) return

  const escInit: KeyboardEventInit = {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    which: 27,
    bubbles: true,
    cancelable: true,
    composed: true
  }
  const activePane = document.querySelector('.cdk-overlay-pane')
  if (activePane) {
    activePane.dispatchEvent(new KeyboardEvent('keydown', escInit))
  }
  document.dispatchEvent(new KeyboardEvent('keydown', escInit))
  document.body.dispatchEvent(new KeyboardEvent('keydown', escInit))
}

const MENU_NOISE_LINE_RE =
  /^(check|✓|expand_less|expand_more|chevron_right|keyboard_arrow_down|keyboard_arrow_up|new|beta|新|预览|预览版|實驗)$/i

function extractMenuItemTitleAndSubtitle(item: HTMLElement): {
  title: string
  subtitle?: string
  isSelected: boolean
} {
  const lines = (item.innerText || item.textContent || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !MENU_NOISE_LINE_RE.test(l))

  let title = lines[0] ?? ''
  const subtitle = lines.length > 1 ? lines.slice(1).join(' · ') : undefined

  title = title.replace(/\s+(?:New|NEW|Beta|预览版?|新)$/i, '').trim()

  const toggleHost = item.closest('mat-button-toggle')
  const isSelected = item.getAttribute('aria-checked') !== 'false' && (
    item.getAttribute('aria-checked') === 'true' ||
    item.getAttribute('aria-selected') === 'true' ||
    item.getAttribute('aria-pressed') === 'true' ||
    item.classList.contains('is-selected') ||
    item.classList.contains('mdc-list-item--selected') ||
    item.classList.contains('mat-button-toggle-checked') ||
    Boolean(toggleHost?.classList.contains('mat-button-toggle-checked')) ||
    Boolean(
      item.querySelector(
        'mat-icon[fonticon="check"], mat-icon[data-mat-icon-name="check"], svg.check-icon'
      )
    ) ||
    /^(?:✓|已选中|已選中|已選取|selected\b)/i.test((item.getAttribute('aria-label') ?? '').trim()) ||
    /^(?:✓|已选中|已選中|已選取|selected\b)/i.test((item.textContent ?? '').trim()))

  return { title, subtitle, isSelected }
}

function isThinkingSectionOrLevelItem(title: string, subtitle?: string): boolean {
  const cleanTitle = title.trim()
  const combined = `${cleanTitle} ${subtitle ?? ''}`.trim()
  if (isEffortSubmenu(cleanTitle) || readEffortChoice(cleanTitle, combined)) return true
  if (/^(?:low|medium|high|低|中|中等|高)$/i.test(cleanTitle)) return true
  if (
    /(?:^|[^a-z])(?:fast and efficient|balanced depth|extra thorough)(?:$|[^a-z])|快速高效|快速且高效|均衡深度|平衡深度|格外深入|更全面深入/i.test(
      combined
    )
  ) {
    return true
  }
  return false
}

async function discoverWebModelsInUi(): Promise<DiscoveredWebModel[]> {
  const pickerBtn = await waitFor(findModelPickerButton, 6_000, 180)
  if (!pickerBtn) return []

  simulateHumanClick(pickerBtn)
  const items =
    (await waitFor(
      () => {
        const list = collectOpenModelMenuItems()
        return list.length > 0 ? list : null
      },
      2_500,
      120
    )) ?? []
  const discovered: DiscoveredWebModel[] = []
  const seenIds = new Set<string>()

  for (const item of items) {
    const { title, subtitle, isSelected } = extractMenuItemTitleAndSubtitle(item)
    if (!title || title.length > 64) continue
    if (isThinkingSectionOrLevelItem(title, subtitle)) continue
    if (
      /^(?:upgrade|manage subscription|help|settings|升级|管理订阅|设置|帮助|升級|管理訂閱)$/i.test(
        title
      )
    ) {
      continue
    }

    // In Gemini 4 Web UI, title is e.g. "Code & complex work" / "代码与复杂工作" and subtitle is "4 Carbon"
    const modelLabel =
      subtitle && /(?:4\s*(?:carbon|neon|hydrogen)|2\.5|3\.\d)/i.test(subtitle) ? subtitle : title
    const descLabel = modelLabel === subtitle ? title : subtitle

    const id = `web:${modelLabel}`
    if (seenIds.has(id.toLowerCase())) continue
    seenIds.add(id.toLowerCase())

    discovered.push({
      id,
      title: modelLabel,
      subtitle: descLabel,
      isSelected,
      supportsThinking: !/^(?:auto|自动|自動)$/i.test(modelLabel)
    })
  }

  closeOpenMenuSafely()
  await sleep(120)
  return discovered
}

function readModelPill(parsed: ReturnType<typeof parseModelSpec>, picker = findModelPickerButton()) {
  if (!picker?.isConnected || !isVisible(picker)) return null
  return readPickerModel(parsed, picker.getAttribute('aria-label') ?? '', picker.innerText || picker.textContent || '')
}

function effortOf(item: HTMLElement): ThinkingEffortLevel | undefined {
  const { title, subtitle } = extractMenuItemTitleAndSubtitle(item)
  if (isEffortSubmenu(title) || item.getAttribute('aria-haspopup') === 'menu') return
  const labels = [title, subtitle ?? '', item.innerText ?? '', item.getAttribute('aria-label') ?? '']
  // A narrow Material overlay may put the title and description on a single line.
  for (const child of item.querySelectorAll('span, div')) {
    if (!child.childElementCount && child.textContent && child.textContent.length <= 12) labels.push(child.textContent)
  }
  return readEffortChoice(...labels)
}

function selectedEffort(): ThinkingEffortLevel | undefined {
  const selected = new Set<ThinkingEffortLevel>()
  for (const item of collectOpenModelMenuItems()) {
    const level = effortOf(item)
    if (level && extractMenuItemTitleAndSubtitle(item).isSelected) selected.add(level)
  }
  if (selected.size > 1) throw new Error('MODEL_UNAVAILABLE: 网页思考档位状态冲突，未发送。')
  return Array.from(selected)[0]
}

class WaitingForModelPicker extends Error {}

async function switchModelInUi(targetSpec: GeminiModelTier, verify: () => void): Promise<WebModelCheck> {
  const parsed = parseModelSpec(targetSpec)
  const unavailable = (reason = '选择器未就绪') => new Error('MODEL_UNAVAILABLE: 网页无法确认 ' + parsed.displayName + ' 已选中（' + reason + '），未发送。')
  // The welcome screen may replace its temporary editor after the first focus.
  // Observe the replacement, not just the old element. Never seed the input or
  // send a key; check the target and any restored draft before touching each editor.
  // On a long resumed conversation the empty editor may be ready well
  // before the header redraws. Wait for a real picker, never infer a model.
  const deadline = Date.now() + (extractChatIdFromUrl(location.href) ? 28_000 : 16_000)
  let picker = findModelPickerButton()
  const focused = new Set<HTMLElement>()
  while (!picker && Date.now() < deadline) {
    const editor = findComposerElement(true)
    if (editor && focused.size < 3 && !focused.has(editor)) {
      verify()
      assertBlank(editor)
      focused.add(editor)
      editor.focus({ preventScroll: true })
      picker = await waitFor(findModelPickerButton, 450, 90)
      if (!picker && editor.isConnected && findComposerElement(true) === editor) {
        verify()
        assertBlank(editor)
        editor.click()
      }
    }
    if (!picker) {
      await sleep(180)
      picker = findModelPickerButton()
    }
  }
  verify()
  if (!picker) throw new WaitingForModelPicker(unavailable().message)
  let reading = readModelPill(parsed)
  if (reading && (!parsed.supportsThinking || reading.effort === parsed.effort)) {
    return confirmWebModel(parsed, reading)
  }

  let openedMenu = false
  const openMenu = async (button: HTMLElement) => {
    if (isButtonDisabled(button)) throw unavailable('选择器不可用')
    // A cold or just-resized page can still be replacing the header. Retry *opening the
    // picker only*, before any text or attachment has been entered. Never guess a level.
    const hasItems = () => collectOpenModelMenuItems().length > 0
    for (let attempt = 0; attempt < 2; attempt++) {
      verify()
      const current = attempt ? findModelPickerButton() : button
      if (!current || !current.isConnected || isButtonDisabled(current)) throw unavailable('选择器尚未稳定')
      if (Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(isVisible)) {
        throw unavailable('网页有待处理的弹窗')
      }
      if (current.getAttribute('aria-expanded') === 'true' && await waitFor(hasItems, 400, 80)) {
        openedMenu = true
        return
      }
      if (hasItems()) throw unavailable('网页有其他菜单打开')
      openedMenu = true
      simulateHumanClick(current)
      if (await waitFor(hasItems, 1_700, 90)) return
      if (!attempt) await sleep(260)
    }
    throw unavailable('模型列表未展开')
  }
  const closeMenu = async () => {
    if (!openedMenu) return
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!collectOpenModelMenuItems().length) break
      closeOpenMenuSafely()
      await waitFor(() => !collectOpenModelMenuItems().length, 650, 70)
    }
    // Angular may keep an invisible backdrop while the radio menu is animating out.
    await waitFor(() => !document.querySelector('.cdk-overlay-backdrop-showing'), 480, 60)
    openedMenu = false
  }

  try {
    if (!reading) {
      await openMenu(picker)
      const findTargets = () => collectOpenModelMenuItems().filter(item => {
        if (isButtonDisabled(item)) return false
        const { title, subtitle } = extractMenuItemTitleAndSubtitle(item)
        if (isThinkingSectionOrLevelItem(title, subtitle)) return false
        const accessibleName = (item.getAttribute('aria-label') ?? '').replace(/^(?:select |switch to |选择|切换到)\s*/i, '')
        return !!readPickerModel(parsed, title, subtitle ?? '', accessibleName)
      })
      // At desktop width the menu shell and the model list mount in separate frames.
      await waitFor(() => findTargets().length === 1, 1_500, 100)
      const targets = findTargets()
      if (targets.length !== 1) throw unavailable(targets.length ? '选项不唯一' : '未找到可用选项')
      const item = targets[0]!
      if (!readModelPill(parsed)) simulateHumanClick(item)
      // Do not touch the thinking selector until a fresh read proves the model really changed.
      reading = await waitFor(() => readModelPill(parsed), 2_200, 100)
      if (!reading) throw unavailable('点击后仍未切换')
      await closeMenu()
    }

    const readLevelMenu = async () => {
      const active = findModelPickerButton()
      if (!active || !readModelPill(parsed, active)) throw unavailable('档位菜单未就绪')
      const checkActive = () => {
        verify()
        const current = active.isConnected ? active : findModelPickerButton()
        if (!readModelPill(parsed, current)) throw unavailable('选择档位时模型已变化')
      }
      await openMenu(active)
      const trigger = () => collectOpenModelMenuItems().find(item =>
        [extractMenuItemTitleAndSubtitle(item).title, item.getAttribute('aria-label') ?? '', item.innerText ?? '']
          .some(isEffortSubmenu))
      const choices = () => collectOpenModelMenuItems().filter(item =>
        effortOf(item) === parsed.effort && !isButtonDisabled(item))
      // The submenu trigger and its radio options can mount well after the first model row.
      await waitFor(() => trigger() || choices().length > 0, 1_300, 90)
      if (!choices().length) {
        const submenu = trigger()
        if (!submenu || isButtonDisabled(submenu)) throw unavailable('未找到思考等级菜单')
        checkActive()
        simulateHumanClick(submenu)
      }
      await waitFor(() => choices().length === 1 && selectedEffort(), 1_500, 100)
      checkActive()
      const items = choices()
      if (items.length !== 1) throw unavailable(items.length ? '档位选项不唯一' : '未找到所选思考等级')
      return { selected: selectedEffort(), option: items[0]!, checkActive }
    }

    let observedEffort: ThinkingEffortLevel | undefined
    if (parsed.supportsThinking && reading.effort !== parsed.effort) {
      const { selected, option, checkActive } = await readLevelMenu()
      observedEffort = selected
      if (selected !== parsed.effort) {
        checkActive()
        simulateHumanClick(option)
        await waitFor(() => readModelPill(parsed)?.effort === parsed.effort ||
          selectedEffort() === parsed.effort || !option.isConnected, 1_400, 90)
        // Angular frequently closes the radio menu immediately on click. Read the resulting
        // selection in a new menu, not the disappearing DOM or a remembered requested value.
        await closeMenu()
        await sleep(180)
        const pill = await waitFor(() => readModelPill(parsed), 1_100, 100)
        if (!pill) throw unavailable('选择档位后模型已变化')
        observedEffort = pill.effort === parsed.effort ? pill.effort : (await readLevelMenu()).selected
      }
      await closeMenu()
    }
    return confirmWebModel(parsed, await waitFor(() => readModelPill(parsed), 1_200, 100), observedEffort)
  } finally {
    await closeMenu()
  }
}

async function prepareFileInputSelector(): Promise<string> {
  const attrName = 'data-gda-upload-target'
  const clearOldTags = (): void => {
    for (const old of Array.from(document.querySelectorAll(`input[${attrName}="1"]`))) {
      old.removeAttribute(attrName)
    }
  }

  const tagExisting = (): string | null => {
    const marked = document.querySelector(`input[type="file"][${attrName}="1"]`) as HTMLInputElement | null
    if (marked) return `input[${attrName}="1"]`

    const candidates = Array.from(document.querySelectorAll('input[type="file"]')) as HTMLInputElement[]
    const existing = candidates[candidates.length - 1] ?? null
    if (existing) {
      clearOldTags()
      existing.setAttribute(attrName, '1')
      return `input[${attrName}="1"]`
    }
    return null
  }

  const immediate = tagExisting()
  if (immediate) return immediate

  // Click the `+` / upload menu trigger in composer area so Gemini mounts `<input type="file">` or opens upload menu
  const triggerButtons = Array.from(document.querySelectorAll('button, [role="button"]'))
    .filter(isVisible)
    .filter((b) => !isInsideSidenavHistory(b))
  const uploadTrigger = triggerButtons.find((b) => {
    const label = `${b.getAttribute('aria-label') ?? ''} ${b.getAttribute('mattooltip') ?? ''} ${b.getAttribute('data-test-id') ?? ''} ${b.textContent ?? ''}`
    if (
      /open upload file menu|upload|add files|add content|attach|打开上传文件菜单|上传文件|上传|添加文件|添加内容|添加附件|附件|上傳檔案|新增檔案/i.test(
        label
      )
    ) {
      return true
    }
    const icon = b.querySelector('mat-icon, [data-mat-icon-name]')
    const fi = (
      icon?.getAttribute('fonticon') ||
      icon?.getAttribute('data-mat-icon-name') ||
      icon?.textContent ||
      ''
    )
      .trim()
      .toLowerCase()
    return fi === 'add' || fi === 'add_2' || fi === 'add_circle' || fi === 'attach_file' || fi === 'upload_file'
  })

  if (uploadTrigger) {
    // Arm silent file-input interceptor BEFORE clicking in case `+` directly invokes `input.click()`
    armSilentFileInputCapture(3500)
    simulateHumanClick(uploadTrigger)
    await sleep(260)

    const afterPlus = tagExisting()
    if (afterPlus) {
      closeOpenMenuSafely()
      return afterPlus
    }

    // Gemini 4 popup menu: locate "Upload files / 上传文件" item and trigger hidden `<input type="file">`
    // while keeping the silent `HTMLInputElement.prototype.click` guard armed so NO OS dialog pops up!
    const menuItems = Array.from(
      document.querySelectorAll(
        '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container button, .cdk-overlay-container label, [role="menuitem"], label'
      )
    ).filter(isVisible)
    const uploadFilesItem = menuItems.find((m) =>
      /upload\s*files?|upload\s*images?|upload\s*from\s*computer|local\s*files?|上传文件|上传图片|从电脑上传|本地文件|上傳檔案|從電腦上傳/i.test(
        `${m.textContent ?? ''} ${m.getAttribute('aria-label') ?? ''} ${m.getAttribute('data-test-id') ?? ''}`
      )
    )
    if (uploadFilesItem) {
      const nestedInput = uploadFilesItem.querySelector('input[type="file"]') as HTMLInputElement | null
      if (nestedInput) {
        clearOldTags()
        nestedInput.setAttribute(attrName, '1')
        closeOpenMenuSafely()
        return `input[${attrName}="1"]`
      }

      // Click menu item with silent `HTMLInputElement.prototype.click` interception active
      armSilentFileInputCapture(3500)
      simulateHumanClick(uploadFilesItem)
      await sleep(220)

      const captured = tagExisting()
      if (captured) return captured
    }
  }

  const waited = await waitFor(tagExisting, 2500, 150)
  if (!waited) {
    throw new Error('Could not locate <input type="file"> in Gemini Web composer.')
  }
  return waited
}

function collectCurrentGeneratedImages(): HTMLImageElement[] {
  const isGenImg = (img: HTMLImageElement): boolean => {
    if (!isVisible(img) || img.naturalWidth < 180 || img.naturalHeight < 180) return false
    const src = img.currentSrc || img.src || ''
    if (!src || SEARCH_THUMB_RE.test(src)) return false
    return src.startsWith('blob:') || src.startsWith('data:') || src.includes('googleusercontent.com')
  }

  const singleImgs = Array.from(document.querySelectorAll('single-image img')) as HTMLImageElement[]
  const matched = singleImgs.filter(isGenImg)
  if (matched.length > 0) return matched
  return (
    Array.from(document.querySelectorAll('model-response img, message-content img')) as HTMLImageElement[]
  ).filter(isGenImg)
}

/**
 * Use literal paragraphs for Quill: its paste handler can interpret Markdown fences
 * and drop literal protocol characters. Other editors keep their native paste path.
 * The caller verifies the entire editor again immediately before submitting.
 */
async function injectTextIntoComposer(composer: HTMLElement, text: string, uploaded = 0): Promise<void> {
  assertBlank(composer, uploaded)
  composer.focus()
  if (document.activeElement !== composer) throw new Error('COMPOSER_CHANGED: 网页输入框已失焦，未发送。')
  assertBlank(composer, uploaded)

  if (composer instanceof HTMLTextAreaElement) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    if (setter) setter.call(composer, text)
    else composer.value = text
    composer.dispatchEvent(new Event('input', { bubbles: true }))
    composer.dispatchEvent(new Event('change', { bubbles: true }))
    return
  }

  const shouldUseFastPaste = text.length > 600 || text.includes('\n') || composer.hasAttribute('data-lexical-editor')
  if (shouldUseFastPaste && composer.matches('.ql-editor') &&
      !composer.querySelector('img, [contenteditable="false"]')) {
    const blocks = plainPromptBlocks(composer.ownerDocument, text)
    assertBlank(composer, uploaded)
    // A single DOM transaction allows Quill's observer to update the editing model.
    // Do not fall through to a second paste if it rejects or normalizes the update.
    composer.replaceChildren(blocks)
    const caret = document.createRange()
    caret.selectNodeContents(composer.lastElementChild ?? composer)
    caret.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(caret)
    composer.dispatchEvent(new InputEvent('input', {
      inputType: 'insertText', bubbles: true, composed: true
    }))
    await sleep(60)
    return
  }
  if (
    shouldUseFastPaste &&
    typeof DataTransfer === 'function' &&
    typeof ClipboardEvent === 'function'
  ) {
    try {
      // Ensure caret is anchored inside composer before dispatching paste
      const sel = window.getSelection()
      if (sel) {
        const caretRange = document.createRange()
        caretRange.selectNodeContents(composer)
        caretRange.collapse(true)
        sel.removeAllRanges()
        sel.addRange(caretRange)
      }

      const dt = new DataTransfer()
      dt.setData('text/plain', text)
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clipboardData: dt
      })
      composer.dispatchEvent(pasteEvent)

      // Allow the editor's paste pipeline to commit its changes.
      await sleep(60)

      if (composerText(composer).replace(/[\u200b\ufeff]/g, '').trim()) {
        composer.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
        return
      }
    } catch {
      // Fall through to execCommand('insertText') fallback
    }
  }

  // Fallback path for short single-line prompts or when synthetic paste did not populate editor
  if (!composer.isConnected || document.activeElement !== composer || findComposerElement() !== composer) {
    throw new Error('COMPOSER_CHANGED: 网页输入框已更改，未发送。')
  }
  assertBlank(composer, uploaded)
  const selection = window.getSelection()
  if (!selection || !composer.contains(selection.anchorNode) || !composer.contains(selection.focusNode)) {
    throw new Error('COMPOSER_CHANGED: 光标已经离开输入框，未发送。')
  }
  document.execCommand('insertText', false, text)
  composer.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
}

const CODE_LANG_NOISE_RE =
  /^(?:copy|copied|copy code|use code with caution|复制|已复制|复制代码|请谨慎使用代码|請謹慎使用程式碼)$/i

function extractLanguageFromCodeBlock(el: HTMLElement): string {
  // 1. Check `<code class="language-xxx">`
  const codeNode = el.tagName.toLowerCase() === 'code' ? el : el.querySelector('code')
  if (codeNode) {
    const clsMatch = /\blanguage-([a-zA-Z0-9_+#.-]+)/i.exec(codeNode.className || '')
    if (clsMatch?.[1]) return clsMatch[1].toLowerCase()
  }

  // 2. Check Gemini `<code-block>` header decoration label before stripping UI buttons
  const header = el.querySelector('.code-block-decoration, .code-block-header, [data-language]')
  if (header instanceof HTMLElement) {
    const attrLang = header.getAttribute('data-language')?.trim()
    if (attrLang && /^[a-zA-Z0-9_+#.-]{1,24}$/.test(attrLang)) return attrLang.toLowerCase()

    const spans = Array.from(header.querySelectorAll('span, div'))
    for (const sp of spans) {
      if (sp.querySelector('button, mat-icon')) continue
      const candidate = (sp.textContent ?? '').trim()
      if (
        candidate &&
        candidate.length <= 24 &&
        !CODE_LANG_NOISE_RE.test(candidate) &&
        /^[a-zA-Z0-9_+#.-]+$/.test(candidate)
      ) {
        return candidate.toLowerCase()
      }
    }
  }

  return ''
}

function serializeElementAttributes(el: Element): string {
  let out = ''
  for (const attr of Array.from(el.attributes)) {
    const escapedVal = attr.value.replace(/"/g, '&quot;')
    out += ` ${attr.name}="${escapedVal}"`
  }
  return out
}

/**
 * Reconstructs custom `<ag:batch:...>`, `<ag:call:...>`, `<ag:args:...>`, `<ag:slot:...>` elements
 * that HTML5 parsed as unknown custom tags back into exact literal ATCP XML without HTML-escaping
 * raw code characters (`<`, `>`, `&`) inside text nodes!
 */
function reconstructAgElementSubtree(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.nodeValue ?? ''
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return ''
  }
  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()

  if (tag.startsWith('ag:')) {
    const attrs = serializeElementAttributes(el)
    let inner = ''
    for (const child of Array.from(el.childNodes)) {
      inner += reconstructAgElementSubtree(child)
    }
    return `<${tag}${attrs}>${inner}</${tag}>`
  }

  if (tag === 'br') return '\n'

  let inner = ''
  for (const child of Array.from(el.childNodes)) {
    inner += reconstructAgElementSubtree(child)
  }
  if (tag === 'p' || tag === 'div') {
    return inner.endsWith('\n') ? inner : `${inner}\n`
  }
  return inner
}

function hasNestedAgCustomElement(root: Element): boolean {
  const all = root.getElementsByTagName('*')
  for (let i = 0; i < all.length; i++) {
    if (all[i]!.tagName.toLowerCase().startsWith('ag:')) return true
  }
  return false
}

function wrapCodeWithSafeFence(rawCode: string, lang: string): string {
  let fence = '```'
  while (rawCode.includes(fence)) {
    fence += '`'
  }
  const cleanCode = rawCode.replace(/\r\n/g, '\n').replace(/\n$/, '')
  return `\n${fence}${lang}\n${cleanCode}\n${fence}\n`
}

/**
 * Walks a cloned Gemini response DOM subtree and produces Markdown-faithful text:
 * - Restores `<code-block>` / `<pre><code>` as fenced ```` ```lang ... ``` ```` blocks using
 *   `textContent` so indentation and whitespace are 100% preserved (never mangled by detached `innerText`).
 * - Restores any browser-parsed `<ag:batch:...>` / `<ag:call:...>` / `<ag:slot:...>` custom elements
 *   with full attributes and unescaped body text so ATCP tool calls never lose XML tags on DOM fallback.
 */
function serializeDomResponseTree(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return node.nodeValue ?? ''
  }
  if (node.nodeType !== Node.ELEMENT_NODE) {
    return ''
  }

  const el = node as HTMLElement
  const tag = el.tagName.toLowerCase()

  // 1. Preserve ATCP custom XML tags (`<ag:batch:...>`, `<ag:call:...>`, `<ag:args:...>`, `<ag:slot:...>`) verbatim!
  if (tag.startsWith('ag:')) {
    return reconstructAgElementSubtree(el)
  }

  // 2. Skip UI chrome / decorative elements
  if (
    tag === 'button' ||
    tag === 'mat-icon' ||
    tag === 'script' ||
    tag === 'style' ||
    tag === 'svg' ||
    el.classList.contains('code-block-decoration') ||
    el.classList.contains('code-block-header') ||
    el.classList.contains('citation-marker') ||
    (el.getAttribute('aria-hidden') === 'true' && !el.classList.contains('katex-html'))
  ) {
    return ''
  }

  // 3. Fenced code blocks (`<code-block>` custom element or `<pre>`)
  if (tag === 'code-block' || tag === 'pre') {
    if (tag === 'pre' && el.closest('code-block')) {
      // Handled at outer `<code-block>` level
    } else {
      const lang = extractLanguageFromCodeBlock(el)
      const codeTarget = el.querySelector('pre code, code, pre') ?? el
      const rawCode = hasNestedAgCustomElement(codeTarget)
        ? reconstructAgElementSubtree(codeTarget)
        : (codeTarget.textContent ?? '')
      return wrapCodeWithSafeFence(rawCode, lang)
    }
  }

  // 4. Inline `<code>` (outside `<pre>`)
  if (tag === 'code' && !el.closest('pre')) {
    if (hasNestedAgCustomElement(el)) {
      return reconstructAgElementSubtree(el)
    }
    const inlineTxt = el.textContent ?? ''
    const tick = inlineTxt.includes('`') ? '``' : '`'
    return `${tick}${inlineTxt}${tick}`
  }

  if (tag === 'br') return '\n'
  if (tag === 'hr') return '\n---\n'

  let childrenText = ''
  if (tag === 'ol') {
    let idx = Number(el.getAttribute('start') || '1') || 1
    for (const child of Array.from(el.childNodes)) {
      if (child instanceof HTMLElement && child.tagName.toLowerCase() === 'li') {
        const liBody = Array.from(child.childNodes).map(serializeDomResponseTree).join('').trim()
        childrenText += `${idx++}. ${liBody}\n`
      } else {
        childrenText += serializeDomResponseTree(child)
      }
    }
    return `\n${childrenText}\n`
  }

  if (tag === 'ul') {
    for (const child of Array.from(el.childNodes)) {
      if (child instanceof HTMLElement && child.tagName.toLowerCase() === 'li') {
        const liBody = Array.from(child.childNodes).map(serializeDomResponseTree).join('').trim()
        childrenText += `- ${liBody}\n`
      } else {
        childrenText += serializeDomResponseTree(child)
      }
    }
    return `\n${childrenText}\n`
  }

  for (const child of Array.from(el.childNodes)) {
    childrenText += serializeDomResponseTree(child)
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]) || 2
    return `\n${'#'.repeat(level)} ${childrenText.trim()}\n\n`
  }

  if (tag === 'p' || tag === 'blockquote' || tag === 'table') {
    return `${childrenText}\n\n`
  }

  if (tag === 'tr') {
    return `${childrenText}\n`
  }

  if (tag === 'td' || tag === 'th') {
    return `${childrenText.trim()} | `
  }

  if (tag === 'div' || tag === 'section' || tag === 'article') {
    return childrenText.endsWith('\n') ? childrenText : `${childrenText}\n`
  }

  return childrenText
}

/**
 * Extracts clean markdown-faithful text and `<ag:batch:...>` XML from a DOM response container
 * (used as automatic fallback if the passive network stream tap yields zero candidate frames).
 */
function extractCleanDomResponse(container: HTMLElement): { text: string; thinking: string } {
  let thinking = ''
  const thoughtNode = container.closest('model-response')?.querySelector(
    'model-thoughts, [data-test-id*="thought"], .thoughts-content, .thought-panel'
  )
  if (thoughtNode instanceof HTMLElement) {
    const thoughtClone = thoughtNode.cloneNode(true) as HTMLElement
    for (const uiNoise of Array.from(
      thoughtClone.querySelectorAll('button, mat-icon, [aria-hidden="true"]')
    )) {
      uiNoise.remove()
    }
    thinking = (thoughtClone.innerText || thoughtClone.textContent || '')
      .replace(/^(?:Show thinking|Hide thinking|显示思路|隐藏思路|顯示思路|隱藏思路)\s*/i, '')
      .trim()
  }

  const markdownRoot = (container.querySelector('.markdown') as HTMLElement | null) ?? container
  const clone = markdownRoot.cloneNode(true) as HTMLElement
  const serialized = serializeDomResponseTree(clone)
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()

  return {
    text: serialized,
    thinking
  }
}

function startDomFallbackObserver(baselineCount: number, turnToken: string): void {
  activeFallbackAbort?.()
  let cancelled = false
  activeFallbackAbort = () => {
    cancelled = true
  }

  void (async () => {
    // Wait 2.4s to give primary passive network stream tap priority
    await sleep(2400)
    if (cancelled || activeTurnNetFramesSeen > 0) return

    // Deep-thinking Gemini 4 Carbon High turns can think server-side for 30-150s before mounting `<message-content>`
    const appeared = await waitFor(
      () => {
        if (cancelled || activeTurnNetFramesSeen > 0) return 'aborted'
        checkUrlTransition()
        return getResponseContainers().length > baselineCount ? 'ready' : null
      },
      210_000,
      300
    )
    if (appeared !== 'ready' || cancelled || activeTurnNetFramesSeen > 0) return

    let prevText = ''
    let prevThinking = ''
    let stableTicks = 0
    const startedAt = Date.now()

    while (!cancelled && activeTurnNetFramesSeen === 0) {
      checkUrlTransition()
      const containers = getResponseContainers()
      const latest = containers.length > baselineCount ? containers[containers.length - 1] : undefined
      if (!latest) stableTicks = 0
      if (latest) {
        const { text, thinking } = extractCleanDomResponse(latest)
        if ((text && text !== prevText) || (thinking && thinking !== prevThinking)) {
          prevText = text
          prevThinking = thinking
          stableTicks = 0
          sendTapEvent({
            kind: 'dom_fallback_delta',
            turnToken,
            fullText: text,
            fullThinking: thinking
          })
        } else if (text) {
          stableTicks++
        }

        const stopPresent = Boolean(findStopButton())
        if (text && !stopPresent && stableTicks >= 5) {
          checkUrlTransition()
          sendTapEvent({
            kind: 'dom_fallback_complete',
            turnToken,
            fullText: text,
            fullThinking: thinking
          })
          return
        }
      }

      if (Date.now() - startedAt > 300_000) {
        sendTapEvent({
          kind: 'dom_fallback_complete',
          turnToken,
          interrupted: true,
          fullText: prevText,
          fullThinking: prevThinking
        })
        return
      }
      await sleep(300)
    }
  })()
}

async function harvestNewGeneratedImages(): Promise<HarvestedWebImage[]> {
  const candidates = collectCurrentGeneratedImages().filter((img) => {
    const src = img.currentSrc || img.src || ''
    return src && !baselineImageSrcSet.has(src)
  })

  const out: HarvestedWebImage[] = []
  for (const img of candidates) {
    const src = img.currentSrc || img.src || ''
    try {
      if (src.startsWith('blob:') || src.startsWith('data:')) {
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        const ctx = canvas.getContext('2d')
        if (ctx) {
          ctx.drawImage(img, 0, 0)
          const dataUrl = canvas.toDataURL('image/png')
          const b64 = dataUrl.split(',')[1]
          if (b64) {
            out.push({ mimeType: 'image/png', base64Data: b64, alt: img.alt || undefined })
            baselineImageSrcSet.add(src)
            continue
          }
        }
      }

      const resp = await fetch(src, { credentials: 'include' })
      if (!resp.ok) continue
      const blob = await resp.blob()
      const arrayBuf = await blob.arrayBuffer()
      const bytes = new Uint8Array(arrayBuf)
      let binary = ''
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      out.push({
        mimeType: blob.type || 'image/png',
        base64Data: btoa(binary),
        alt: img.alt || undefined
      })
      baselineImageSrcSet.add(src)
    } catch {
      // Ignore cross-origin tainted image if fetch also fails
    }
  }
  return out
}

async function clickStartNewChat(): Promise<boolean> {
  const priorChatId = extractChatIdFromUrl(window.location.href)
  const navigationControl = (el: HTMLElement): boolean =>
    !el.closest('user-query,model-response,message-content,.markdown,[contenteditable="true"],[role="dialog"],[role="menu"]') &&
    !isButtonDisabled(el) && (!(el instanceof HTMLAnchorElement) ||
      (el.origin === location.origin && /^\/(?:u\/\d+\/)?app\/?$/.test(el.pathname)))

  // Always filter by `isVisible` BEFORE picking a candidate so collapsed sidenav anchors never short-circuit!
  const visibleNewChatTargets = [
    ...Array.from(
      document.querySelectorAll(
        'a[data-test-id*="new-chat"], button[data-test-id*="new-chat"], a[href="/app"], a[href="https://gemini.google.com/app"]'
      )
    ).filter(isVisible),
    ...Array.from(document.querySelectorAll('button, a, [role="button"]'))
      .filter(isVisible)
      .filter((el) => {
        const label = `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('mattooltip') ?? ''} ${el.textContent ?? ''}`.trim()
        if (/new\s*chat|发起新对话|开启新对话|新建对话|^新对话$|新增對話|開啟新對話/i.test(label)) {
          return true
        }
        const icon = el.querySelector('mat-icon, [data-mat-icon-name]')
        const fi = (
          icon?.getAttribute('fonticon') ||
          icon?.getAttribute('data-mat-icon-name') ||
          icon?.textContent ||
          ''
        )
          .trim()
          .toLowerCase()
        return fi === 'edit_square' || fi === 'add_comment' || fi === 'chat_add_on'
      })
  ]

  const target = visibleNewChatTargets.find(navigationControl) ?? null
  if (!target) {
    return false
  }

  simulateHumanClick(target)
  await sleep(450)
  checkUrlTransition()

  if (priorChatId) {
    const transitioned = await waitFor(
      () => (extractChatIdFromUrl(window.location.href) !== priorChatId ? true : null),
      2_000,
      120
    )
    checkUrlTransition()
    return Boolean(transitioned)
  }

  return true
}

// ---------------- IPC Command Dispatcher ----------------

ipcRenderer.on(WEB_TAP_IPC.COMMAND_REQ, (_event, req: PreloadCommandRequest & ComposerGuard) => {
  void (async (): Promise<PreloadCommandResponse> => {
    let attempted = false
    let dispatchRoute = 'UNKNOWN'
    let receiptHint = ''
    try {
      const checkTarget = (): void => {
        if (req.expectedTarget && !matchesComposerTarget(window.location.href, req.expectedTarget)) {
          throw new Error('CHAT_CHANGED: 网页已切换对话，未发送。请在 Live Web 中核对。')
        }
      }
      const checkDraft = (requireEditor = false) => {
        if (!req.checkDraft) return
        const editor = findComposerElement(true)
        if (editor) assertBlank(editor, req.uploadedCount)
        if (findStopButton()) throw new Error('GENERATION_BUSY: 网页仍在生成回复。')
        if (requireEditor && !editor) throw new Error('COMPOSER_CHANGED: 网页编辑框未就绪，无法确认是否有草稿，未操作。')
      }
      if (req.action === 'probe_auth') {
        // A guest deep link redirects to /app. Report login first, not a misleading CHAT_CHANGED.
        // A guest composer is not a usable editor; callers must not navigate away from it, either.
        const auth = await waitForAccount(req.checkDraft, req.homeReading)
        if (auth.authenticated) {
          checkTarget()
          checkDraft(true)
        }
        return { requestId: req.requestId, ok: true, auth }
      }
      if (req.action === 'peek_model_picker') {
        // Passive visibility only. Do not focus the editor, open a menu, use a
        // stale selection or extend an account reading while a header paints.
        const home = req.goalHome && req.expectedTarget && !req.expectedTarget.geminiChatId && !req.expectedTarget.gemId
        if ((!req.expectedTarget?.geminiChatId && !home) || !req.checkDraft) {
          throw new Error('CHAT_CHANGED: 未绑定会话，未操作。')
        }
        const login = webLoginState(location.href, visibleAccountControls())
        if (login === 'signed-out') throw new Error(LOGIN_NEEDED)
        checkTarget()
        if (home && login !== 'signed-in') throw new Error(LOGIN_UNCONFIRMED)
        checkDraft(true)
        if (detectCaptchaChallenge().detected) throw new Error('MODEL_UNAVAILABLE: 网页正在等待人工验证，未操作。')
        return { requestId: req.requestId, ok: true, pickerVisible: Boolean(findModelPickerButton()) }
      }
      if (req.action === 'switch_model') await waitForAccount(req.checkDraft, req.homeReading)
      if (req.action === 'switch_model' || req.action === 'submit_prompt' ||
        req.action === 'prepare_file_input' || req.action === 'start_new_chat' || req.action === 'discover_models') {
        requireVerifiedAccount(req.homeReading)
      }
      checkTarget()
      checkDraft(true)
      switch (req.action) {
        case 'check_captcha': {
          return {
            requestId: req.requestId,
            ok: true,
            captcha: detectCaptchaChallenge()
          }
        }

        case 'discover_models': {
          const discoveredModels = await discoverWebModelsInUi()
          return { requestId: req.requestId, ok: true, discoveredModels }
        }

        case 'switch_model': {
          selectionProof = undefined
          try {
            const verify = () => { requireVerifiedAccount(req.homeReading); checkTarget(); checkDraft() }
            const modelCheck = await switchModelInUi(req.model, verify)
            verify()
            requireVerifiedAccount(req.homeReading)
            selectionProof = { spec: req.model, url: location.href, check: modelCheck, at: Date.now() }
            return { requestId: req.requestId, ok: true, modelCheck }
          } catch (err) {
            const error = err instanceof Error && /^(AUTH_REQUIRED|MODEL_UNAVAILABLE|DRAFT_PRESENT|CHAT_CHANGED|GENERATION_BUSY):/.test(err.message)
              ? err.message : 'MODEL_UNAVAILABLE: 网页模型选择器读回失败，未发送。'
            return { requestId: req.requestId, ok: false, error,
              ...(err instanceof WaitingForModelPicker ? { modelPickerPending: true as const } : {}) }
          }
        }

        case 'prepare_file_input': {
          const selector = await prepareFileInputSelector()
          requireVerifiedAccount(req.homeReading)
          checkTarget()
          checkDraft(true)
          return {
            requestId: req.requestId,
            ok: true,
            fileInputSelector: selector
          }
        }

        case 'start_new_chat': {
          const switched = await clickStartNewChat()
          return { requestId: req.requestId, ok: switched }
        }

        case 'submit_prompt': {
          forgetIdleGoal()
          const epoch = ++submissionEpoch
          const expectedModel = req.expectedModel ? parseModelSpec(req.expectedModel) : undefined
          const verifyTurn = () => {
            requireVerifiedAccount(req.homeReading)
            checkTarget()
            if (expectedModel) {
              const proof = selectionProof
              if (!proof || proof.spec !== req.expectedModel || proof.url !== location.href || Date.now() - proof.at > 120_000) {
                throw new Error('MODEL_UNAVAILABLE: 模型核对已过期或网页发生了变化，未发送。')
              }
              confirmWebModel(expectedModel, readModelPill(expectedModel), proof.check.effort)
            }
            if (epoch !== submissionEpoch || findStopButton()) {
              throw new Error('GENERATION_BUSY: 已停止或网页正在生成回复，未发送。')
            }
          }
          const cap = detectCaptchaChallenge()
          if (cap.detected) {
            return {
              requestId: req.requestId,
              ok: false,
              error: `CAPTCHA_BLOCKED: ${cap.reason ?? 'Verification required'}`
            }
          }

          if (Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(isVisible)) {
            throw new Error('COMPOSER_CHANGED: 网页有待处理的弹窗，请先在实况 Web 核对，未发送。')
          }
          // A cold homepage can restore a draft or replace the empty editor just
          // after the model picker becomes available. Wait for one stable, blank
          // editor *before* writing. Never inject into more than one editor.
          let candidate: HTMLElement | null = null
          let steadyAfter = 0
          const composer = await waitFor(() => {
            if (epoch !== submissionEpoch) throw new Error('COMPOSER_CHANGED: 本次发送已取消。')
            checkTarget()
            const editor = findComposerElement()
            if (candidate !== editor) {
              candidate = editor
              steadyAfter = Date.now() + (req.expectedTarget?.geminiChatId ? 180 : 900)
            }
            if (!editor) return null
            assertBlank(editor, req.uploadedCount)
            return Date.now() >= steadyAfter ? editor : null
          }, 12_000, 120)
          if (!composer) {
            return {
              requestId: req.requestId,
              ok: false,
              error: 'DOM_CHANGED: Gemini prompt composer textbox not found on page.'
            }
          }

          verifyTurn()
          const baselineCount = getResponseContainers().length
          const lastQuery = lastPostedPrompt()
          const priorErrors = new Set(currentPageFailures())
          baselineImageSrcSet = new Set(
            collectCurrentGeneratedImages()
              .map((i) => i.currentSrc || i.src || '')
              .filter(Boolean)
          )
          activeTurnNetFramesSeen = 0
          activeStreamRollingBuf.clear()

          // Do not strand a results block in the editor if the compact-header
          // evidence expires during the final send-button check.
          requireVerifiedAccount(req.homeReading, COMPOSER_RESERVE_MS - 12_000)
          await injectTextIntoComposer(composer, req.text, req.uploadedCount)

          // Human micro-pause between typing/pasting and pressing Send (140..320ms)
          await sleep(140 + Math.floor(Math.random() * 180))

          const verifyEditor = () => {
            verifyTurn()
            if (Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(isVisible)) {
              throw new Error('COMPOSER_CHANGED: 网页出现了待处理的弹窗，请先核对，未发送。')
            }
            if (!composer.isConnected || findComposerElement() !== composer || activeTurnNetFramesSeen > 0) {
              throw new Error('COMPOSER_CHANGED: 编辑框内容有变化或不完整，已保留输入内容，未发送。')
            }
            try {
              requireIntactPrompt(composerText(composer), req.text)
            } catch (err) {
              const kind = composer.matches('.ql-editor') ? 'Quill' :
                composer.hasAttribute('data-lexical-editor') ? 'Lexical' : composer.tagName
              const shape = Array.from(composer.children).slice(0, 4).map(c => c.tagName).join(',')
              throw new Error((err as Error).message + '（' + kind + '，' + composer.childElementCount + ' 块：' + shape + '）')
            }
            if (attachmentCount(composer) > (req.uploadedCount ?? 0)) {
              throw new Error('DRAFT_PRESENT: 编辑区出现其他附件，未发送。')
            }
          }
          const sendBtn = await waitFor(() => {
            verifyEditor()
            return findSendButton(composer)
          }, 8_000, 100)
          // A follow-up can race the previous turn's button transition. Wait for the
          // enabled control to settle, then revalidate both the prompt and the button.
          if (sendBtn) await sleep(650)
          let pageFailure: HTMLElement | undefined
          await submitOnce({
            verify: () => {
              verifyEditor()
              if (sendBtn ? findSendButton(composer) !== sendBtn :
                  document.activeElement !== composer || findSendButton(composer, true)) {
                throw new Error('COMPOSER_CHANGED: 发送按钮不可用或输入框已失焦，未发送。')
              }
            },
            dispatch: () => {
              dispatchRoute = sendBtn ? 'CLICK' : 'ENTER'
              attempted = true
              if (sendBtn) sendBtn.click()
              else composer.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, composed: true
              }))
            },
            onSlowReceipt: () => {
              if (epoch !== submissionEpoch) return
              sendTapEvent({ kind: 'slow_receipt', turnToken: req.turnToken })
            },
            acknowledged: () => {
              if (epoch !== submissionEpoch) throw new Error('Cancelled')
              if (req.expectedTarget?.geminiChatId) checkTarget()
              const posted = matchingPost(lastQuery, req.text)
              if (posted) {
                pageFailure = currentPageFailures().find(el => !priorErrors.has(el) &&
                  Boolean(posted.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))
                return true
              }
              if (activeTurnNetFramesSeen > 0 || findStopButton() || getResponseContainers().length > baselineCount) return true
              // Do not reveal draft text, URLs or identifiers in diagnostics.
              const editor = findComposerElement()
              receiptHint = !editor ? '编辑区暂不可见' : editor === composer && composerText(editor).trim()
                ? '编辑区仍有内容' : editor === composer ? '编辑区已清空' : '编辑区已切换'
              return false
            },
            sleep
          })

          checkUrlTransition()
          if (pageFailure) {
            return { requestId: req.requestId, ok: false, error: 'GEMINI_PAGE_ERROR',
              submitted: { baselineCount, geminiChatId: extractChatIdFromUrl(window.location.href),
                retrySuggested: isGeminiRetryMessage((pageFailure as HTMLElement).innerText) } }
          }
          if (req.watchIdleGoal && req.expectedTarget?.geminiChatId && req.expectedModel && !req.uploadedCount &&
              epoch === submissionEpoch && matchesComposerTarget(location.href, req.expectedTarget)) {
            const url = location.href
            const selected = selectionProof
            const observed = matchingPost(lastQuery, req.text)
            idleGoal = { token: req.turnToken, current: () => {
              if (epoch !== submissionEpoch || location.href !== url || !selected || selectionProof !== selected ||
                  detectCaptchaChallenge().detected || probeAuthenticationState().signedOut ||
                  Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some(isVisible)) return
              const editor = findComposerElement(true)
              if (!editor) return
              assertBlank(editor)
              const now = matchingPost(lastQuery, req.text)
              if (now && (!observed || observed === now)) return now
            } }
            // The no-output deadline is four minutes. Do not keep the last
            // request alive in a warm but idle slot indefinitely.
            idleExpiry = setTimeout(forgetIdleGoal, 6 * 60_000)
          }
          startDomFallbackObserver(baselineCount, req.turnToken)

          return {
            requestId: req.requestId,
            ok: true,
            submitted: {
              baselineCount,
              geminiChatId: extractChatIdFromUrl(window.location.href)
            }
          }
        }

        case 'stop_generation': {
          if (req.idleGoalToken !== undefined) {
            checkTarget()
            const confirmed = await stopIdleGoal(req.idleGoalToken)
            return { requestId: req.requestId, ok: confirmed, ...(confirmed ? { stoppedIdleGoal: req.idleGoalToken } : {}) }
          }
          forgetIdleGoal()
          submissionEpoch++
          activeFallbackAbort?.()
          activeFallbackAbort = null
          const stopBtn = findStopButton()
          if (stopBtn) {
            simulateHumanClick(stopBtn)
          }
          return { requestId: req.requestId, ok: true }
        }

        case 'harvest_images': {
          const images = await harvestNewGeneratedImages()
          return { requestId: req.requestId, ok: true, images }
        }
      }
    } catch (err) {
      return {
        requestId: req.requestId,
        ok: false,
        error: attempted
          ? `SUBMISSION_UNCERTAIN: 网页未确认发送。已停止，未重复点击，请先在 Live Web 核对。（${dispatchRoute}${receiptHint ? '；' + receiptHint : ''}）`
          : err instanceof Error ? err.message : String(err)
      }
    }
  })().then((res) => {
    ipcRenderer.send(WEB_TAP_IPC.COMMAND_RES, res)
  })
})
