/** Shared by the isolated editor driver and the main process. Never put draft contents in IPC. */
export interface ComposerTarget {
  geminiChatId?: string
  gemId?: string
}

export interface ComposerGuard {
  expectedTarget?: ComposerTarget
  checkDraft?: boolean
  uploadedCount?: number
}

function geminiPath(href: string): string | undefined {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return undefined
  }
  if (url.origin !== 'https://gemini.google.com') return undefined
  return url.pathname.replace(/^\/u\/\d+\//, '/').replace(/\/$/, '')
}

export function extractChatIdFromUrl(href: string): string | undefined {
  const id = /^\/app\/([a-zA-Z0-9_-]{6,})$/.exec(geminiPath(href) ?? '')?.[1]?.replace(/^c_/, '')
  return id && !['download', 'settings', 'gems'].includes(id) ? id : undefined
}

export function matchesComposerTarget(href: string, target: ComposerTarget): boolean {
  const path = geminiPath(href)
  if (target.geminiChatId) return extractChatIdFromUrl(href) === target.geminiChatId.replace(/^c_/, '')
  if (target.gemId) return path === '/gems/view/' + target.gemId
  return path === '/app'
}

/** Quill/Lexical may represent a blank paragraph with a zero-width caret or a trailing newline. */
export function normalizeComposerText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').replace(/[\u200b\ufeff]/g, '').trim()
}

export function requireBlankDraft(text: string, containsChip: boolean, attachments = 0, uploaded = 0): void {
  const length = normalizeComposerText(text).length
  if (length || containsChip || attachments > uploaded) {
    const why = [length && `文字 ${length} 字符`, containsChip && '嵌入内容',
      attachments > uploaded && `额外附件 ${attachments - uploaded} 个`].filter(Boolean).join('、')
    throw new Error(`DRAFT_PRESENT: 网页输入框已有草稿（${why}），已保留。请在实况 Web 中选择对应槽位，处理草稿后再继续。`)
  }
}

export function chooseComposer<T>(candidates: T[], checkingDraft: boolean): T | null {
  if (checkingDraft && candidates.length > 1) {
    throw new Error('COMPOSER_CHANGED: 网页有多个编辑框，无法确认草稿归属，未操作。')
  }
  return candidates.length === 1 ? candidates[0]! : null
}

/** InnerText on paragraph blocks would otherwise turn a single empty line into several. */
export function joinComposerParagraphs(lines: string[]): string {
  return lines.map(line => line === '\n' ? '' : line).join('\n')
}

/** Build literal blocks, never HTML or Markdown. One Quill paragraph per source line. */
export function plainPromptBlocks(doc: Document, text: string): DocumentFragment {
  const fragment = doc.createDocumentFragment()
  for (const line of text.split(/\r\n?|\n/)) {
    const p = doc.createElement('p')
    if (line) p.textContent = line
    else p.append(doc.createElement('br'))
    fragment.append(p)
  }
  return fragment
}

export function requireIntactPrompt(current: string, intended: string): void {
  const expected = normalizeComposerText(intended)
  const actual = normalizeComposerText(current)
  if (!expected || actual !== expected) {
    // Keep draft contents out of diagnostics. Counts distinguish truncation from a DOM formatting change.
    let offset = 0
    while (offset < actual.length && actual[offset] === expected[offset]) offset++
    const kind = (s: string) => !s ? '末尾' : s === '\n' ? '换行' : /\s/.test(s) ? '空格' : '字符'
    const counts = (s: string) => s.length + '字符/' + s.split('\n').length + '行'
    const detail = '预期' + counts(expected) + '，读取' + counts(actual) +
      '，首处差异 ' + offset + '：' + kind(expected.charAt(offset)) + '→' + kind(actual.charAt(offset))
    throw new Error('COMPOSER_CHANGED: 网页输入内容已改变或不完整，已保留输入内容，未发送。' + detail)
  }
}

export function guardSubmissionFailure(message: string): { delivered: false | undefined; recoverable: boolean } {
  if (/^(?:SUBMISSION_UNCERTAIN|Timed out waiting for preload command|Transport disposed)/.test(message)) {
    return { delivered: undefined, recoverable: false }
  }
  return { delivered: false, recoverable: !/^(?:AUTH_REQUIRED|CAPTCHA_BLOCKED|MODEL_UNAVAILABLE|DRAFT_PRESENT|COMPOSER_CHANGED|CHAT_CHANGED|GENERATION_BUSY|ATTACHMENT_MISSING)/.test(message) }
}

/** The accessibility label and the tooltip may repeat, differ in language, or update in different frames. */
export function composerButtonIntent(...values: (string | null)[]): 'stop' | 'send' | undefined {
  const labels = values.map((v) => v?.trim() ?? '')
  if (labels.some((label) => /^(?:stop\b|停止|中断|中斷|暫停|暂停)/i.test(label))) return 'stop'
  if (labels.some((label) =>
    /^(?:send(?:\s+(?:message|prompt))?|submit(?:\s+prompt)?|发送(?:消息|提示词?)?|提交(?:提示词?)?|傳送(?:訊息)?)(?:\s*[(（].*[)）])?$/i.test(label)
  )) return 'send'
  return undefined
}

export const GEMINI_PAGE_ERROR = 'GEMINI_PAGE_ERROR: 网页已收到请求，但 Gemini 返回生成错误。本轮没有执行工具，未自动重发。'

/** A submitted turn can end in an error card before Gemini mounts a reply. Never treat
 * the user's prompt, quoted errors or unrelated occurrences of "try again" as a receipt. */
const RETRY_MESSAGE = 'i encountered an error doing what you asked. could you try again?'
export function isGeminiRetryMessage(value: string): boolean {
  return value.replace(/\s+/g, ' ').trim().toLowerCase() === RETRY_MESSAGE
}

export function quotesGeminiRetryMessage(text: string): boolean {
  return text.replace(/\s+/g, ' ').toLowerCase().includes(RETRY_MESSAGE)
}

export function isGeminiFailureMessage(value: string): boolean {
  return isGeminiRetryMessage(value) ||
    value.replace(/\s+/g, ' ').trim().toLowerCase() === 'i seem to be encountering an error. can i try something else for you?'
}

// These are complete replies, not delivery failures or quota warnings. Only consider
// an exact, stand-alone reply after the turn has finished; never use it as a receipt.
const GENERIC_NON_ANSWERS = new Set([
  '我只是一个语言模型，无法提供这方面的帮助。',
  "i'm having a hard time fulfilling your request. can i help you with something else instead?",
  '我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。',
  '我是一个文本ai，这超出了我的能力范围。',
  '由于程序代码的局限，我没法办到。',
  '我只会生成文本，你提出的问题超出了我的程序逻辑范畴。',
  '请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。'
])

export function isGeminiNonAnswer(value: string): boolean {
  const clean = value.trim().replace(/\s+/g, ' ').replace(/’/g, "'").toLowerCase()
  return GENERIC_NON_ANSWERS.has(clean.replace(/文本 ai/i, '文本ai'))
}

export function matchesPostedPrompt(posted: string, intended: string): boolean {
  const normalize = (s: string) => normalizeComposerText(s).replace(/\s+/g, ' ')
  const text = normalize(posted)
  return !!text && text === normalize(intended)
}

// Allow for cold starts and long initial reasoning. Keep the main-process IPC
// deadline beyond the receipt budget plus editor and button readiness checks.
export const RECEIPT_WAIT_MS = 90_000
export const SUBMIT_IPC_TIMEOUT_MS = RECEIPT_WAIT_MS + 40_000

/** A slow UI must never trigger a second click or an Enter after the first click. */
export async function submitOnce(options: {
  verify: () => void
  dispatch: () => void
  acknowledged: () => boolean
  onSlowReceipt?: () => void
  sleep: (ms: number) => Promise<void>
}): Promise<void> {
  options.verify()
  try {
    options.dispatch()
    // Slow web replies may mount a response well after the click. Wait, never re-click.
    const until = Date.now() + RECEIPT_WAIT_MS
    for (let elapsed = 0; elapsed < RECEIPT_WAIT_MS && Date.now() < until;) {
      if (options.acknowledged()) return
      if (elapsed === 4_000) options.onSlowReceipt?.()
      // Back off the DOM observations on slow pages. Never dispatch again.
      const step = elapsed < 5_000 ? 100 : elapsed < 20_000 ? 250 : 500
      await options.sleep(step)
      elapsed += step
    }
    if (options.acknowledged()) return
  } catch {
    // A dispatched event can take effect even when its handler or the following read fails.
  }
  throw new Error('SUBMISSION_UNCERTAIN: 网页未确认发送。已停止，未重复点击，请先在 Live Web 核对。')
}
