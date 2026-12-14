/**
 * Comments the user leaves directly on the agent's work: on passages of a plan or report, and as
 * numbered marks on a screenshot. They go back to the agent as one message it can act on.
 */

/** A comment on an artifact (a plan or report): on a selected passage, or on the whole document. */
export interface ArtifactComment {
  /** The passage the comment is about, as the user selected it; absent for the whole document */
  quote?: string
  text: string
}

/**
 * - revise: the plan still waits for approval; the agent rewrites it and asks again
 * - act: the agent carries out the comments (on the document or the work it describes)
 */
export type ArtifactCommentIntent = 'revise' | 'act'

const MAX_QUOTE_CHARS = 400
const MAX_COMMENT_CHARS = 4_000

function flattenQuote(quote: string): string {
  const flat = quote.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_QUOTE_CHARS ? `${flat.slice(0, MAX_QUOTE_CHARS)}…` : flat
}

/** Comments with text, trimmed to a sane size. */
export function cleanArtifactComments(comments: unknown): ArtifactComment[] {
  if (!Array.isArray(comments)) return []
  const out: ArtifactComment[] = []
  for (const raw of comments) {
    if (!raw || typeof raw !== 'object') continue
    const { quote, text } = raw as { quote?: unknown; text?: unknown }
    if (typeof text !== 'string' || !text.trim()) continue
    const cleanQuote = typeof quote === 'string' && quote.trim() ? quote.trim().slice(0, 2_000) : undefined
    out.push({ text: text.trim().slice(0, MAX_COMMENT_CHARS), ...(cleanQuote ? { quote: cleanQuote } : {}) })
  }
  return out
}

/** The comments as a numbered list, each with the passage it is about. */
export function formatArtifactComments(comments: ArtifactComment[]): string {
  return cleanArtifactComments(comments)
    .map((c, i) => {
      const body = c.text.replace(/\r?\n/g, '\n   ')
      const target = c.quote ? `On "${flattenQuote(c.quote)}"` : 'On the whole document'
      return `${i + 1}. ${target}:\n   ${body}`
    })
    .join('\n')
}

/** The message that hands the comments to the agent. */
export function buildArtifactCommentMessage(
  artifact: { title: string; filePath: string },
  comments: ArtifactComment[],
  intent: ArtifactCommentIntent
): string {
  const head =
    intent === 'revise'
      ? `[Plan Comments] The user reviewed "${artifact.title}" (${artifact.filePath}) and left comments on it. Revise the plan to address every comment: update the same file, then ask for approval again (RequestFeedback=true). Do not start the implementation yet. Answer any questions in the comments in your reply.`
      : `[Comments] The user left comments on "${artifact.title}" (${artifact.filePath}). Act on each one: change what it asks for, in this document or in the work it describes, and answer any questions in your reply.`
  return `${head}\n\n${formatArtifactComments(comments)}`
}

/** A numbered mark on a screenshot: a point or a box the user drew. */
export interface ImageMark {
  number: number
  kind: 'pin' | 'box'
  /** Position on the image, 0..1 of its width and height (the box's top left corner for boxes) */
  x: number
  y: number
  /** Size of a box, 0..1 of the image */
  w?: number
  h?: number
  text: string
}

/** The user's message for an annotated screenshot (in the user's own words). */
export function formatImageMarks(marks: ImageMark[], overall: string): string {
  const lines = ['我在截图上做了标记，图上的编号对应下面的说明，请按这些意见修改：']
  for (const m of [...marks].sort((a, b) => a.number - b.number)) {
    const text = m.text.trim()
    lines.push(`${m.number}. ${text || '（看这里）'}`)
  }
  if (overall.trim()) lines.push(`整体：${overall.trim()}`)
  return lines.join('\n')
}
