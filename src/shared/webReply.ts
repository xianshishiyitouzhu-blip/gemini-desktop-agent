import type { RawStreamChunk } from './contracts/transport'

/** A specific first-turn capability mismatch, not a general refusal detector. A
 * statement about disabled native tools is never a request to execute a file action. */
export function reportsNoLocalTools(request: string, reply: string): boolean {
  const text = splitWebReply(reply).answer.trim()
  if (text.length > 420 || !text || /^>|\x60\x60\x60|<ag:|\n\s*>/i.test(text) || request.includes(text)) return false
  if (!/(?:\b(?:read_file|write_file|edit_file|list_dir)\b|读取|写入|新建文件|修改文件|列出文件)/i.test(request)) return false
  return /^(?:当前|本轮|本次|我|抱歉|很抱歉|由于|工具调用).{0,95}(?:工具调用(?:已|被|已被)?禁用|(?:无法调用|不能调用|无法使用).{0,75}(?:read_file|write_file|edit_file|本地文件工具))/isu.test(text) ||
    /^(?:(?:I |Sorry).{0,135})?(?:(?:tool|function) calling (?:is |has been )?disabled|cannot (?:call|use) (?:the )?.{0,45}(?:read_file|write_file|local file tools))/is.test(text)
}

/** The web UI sends cumulative snapshots. Transient text such as "正在分析" may be
 * replaced, not extended. Neither concatenation nor slicing by prior length is safe. */
export function diffWebReply(previous: string, next: string): RawStreamChunk | undefined {
  if (previous === next) return
  return next.startsWith(previous)
    ? { type: 'text_delta', delta: next.slice(previous.length) }
    : { type: 'text_replace', text: next }
}

/** Gemini sometimes appends a suggestion record after its answer. Never treat its query as input.
 * Keep the stored message intact, including code, examples and malformed records. */
export function splitWebReply(text: string): { answer: string; suggestions: string[] } {
  const original = { answer: text, suggestions: [] as string[] }
  if (!text.includes('<FollowUp ')) return original
  const lines = text.trimEnd().split('\n')
  const suggestions: string[] = []
  while (lines.length && suggestions.length < 6) {
    const item = /^<FollowUp label="([^"<>\r\n]{1,300})" query="[^"<>\r\n]{1,3000}"\s*\/>\r?$/.exec(lines.at(-1)!)
    if (!item) break
    suggestions.unshift(item[1]!)
    lines.pop()
    while (lines.length && !lines.at(-1)!.trim()) lines.pop()
  }
  if (!suggestions.length || !lines.length) return original
  const answer = lines.join('\n')
  if (!answer.trim() || /<FollowUp\b|^[ \t]*(?:~~~|\x60\x60\x60)/m.test(answer)) return original
  return { answer, suggestions }
}
