import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { AttachmentPayload, ChatMessageRecord, ToolCallViewRecord } from '@shared/index'
import { generateSessionNonce } from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'

export const AUTO_COMPACT_MAX_TURNS = 30
export const AUTO_COMPACT_MAX_CUMULATIVE_BYTES = 420_000

const DIGEST_MAX_ENTRIES = 14
const DIGEST_ARGS_CHARS = 160
const DIGEST_OUTPUT_CHARS = 320

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function describeToolCall(tc: ToolCallViewRecord, outputChars: number): string {
  const outcome = tc.status === 'error' ? 'FAILED' : tc.status === 'running' ? 'unfinished' : 'ok'
  const args = oneLine(tc.argsJson || '{}', DIGEST_ARGS_CHARS)
  const output = oneLine(tc.outputPreview || tc.summaryText || '', outputChars)
  return `- ${tc.name}(${args}) -> ${outcome}${output ? `: ${output}` : ''}`
}

/**
 * What the last tool calls did and returned, so a fresh chat does not redo (or contradict) work
 * whose results only lived in the old chat.
 */
export function buildToolResultsDigest(messages: ChatMessageRecord[], maxEntries = DIGEST_MAX_ENTRIES): string {
  const calls = messages.flatMap((m) => m.toolCalls ?? [])
  if (calls.length === 0) return ''
  const recent = calls.slice(-maxEntries)
  const skipped = calls.length - recent.length
  return [
    skipped > 0 ? `(${skipped} earlier tool calls omitted)` : '',
    ...recent.map((tc) => describeToolCall(tc, DIGEST_OUTPUT_CHARS))
  ]
    .filter(Boolean)
    .join('\n')
}

/** Files an actor changed, from its write/edit tool calls. */
function touchedFilesOf(messages: ChatMessageRecord[]): string[] {
  const files = new Set<string>()
  for (const tc of messages.flatMap((m) => m.toolCalls ?? [])) {
    if (tc.diffPatch?.filePath) {
      files.add(tc.diffPatch.filePath)
      continue
    }
    if ((tc.name === 'write_file' || tc.name === 'edit_file') && tc.status === 'done') {
      try {
        const args = JSON.parse(tc.argsJson || '{}') as { Path?: unknown }
        if (typeof args.Path === 'string' && args.Path.trim()) files.add(args.Path.trim())
      } catch {
        // unparsable args: skip
      }
    }
  }
  return [...files]
}

export class ContextCompactor {
  private readonly handoverDir: string

  constructor(
    private readonly store: SqliteStore,
    dataDir: string
  ) {
    this.handoverDir = join(resolve(dataDir), 'handovers')
  }

  public shouldAutoCompact(turnCount: number, cumulativeBytes: number): boolean {
    return (
      turnCount >= AUTO_COMPACT_MAX_TURNS ||
      cumulativeBytes >= AUTO_COMPACT_MAX_CUMULATIVE_BYTES
    )
  }

  /**
   * Builds a structured state checkpoint from SQLite ledger, rotates the ATCP session nonce,
   * clears the remote `geminiChatId` so the next turn acquires a fresh fast Gemini Web chat,
   * and writes a full transcript `.md` re-hydration attachment when history is rich.
   */
  public async prepareConversationCompaction(conversationId: string): Promise<{
    newNonce: string
    checkpointSummary: string
    rehydrationAttachments: AttachmentPayload[]
  }> {
    const internal = this.store.getConversationInternal(conversationId)
    if (!internal) {
      throw new Error(`Conversation "${conversationId}" not found.`)
    }

    const messages = this.store.listMessages(conversationId)
    const artifacts = this.store.listArtifacts(conversationId)
    const snapshots = this.store.listSnapshots(conversationId)
    const swarm = internal.summary.swarmId
      ? this.store.getSwarmSessionState(internal.summary.swarmId)
      : null

    const firstUserMsg = messages.find((m) => m.role === 'user')
    const recentMsgs = messages.slice(-8)

    const touchedFiles = Array.from(new Set(snapshots.map((s) => s.filePath))).slice(0, 30)
    const stepsLines =
      internal.summary.steps.length > 0
        ? internal.summary.steps.map((s) => `  - [${s.status}] ${s.title}`).join('\n')
        : '  (none)'

    const artifactLines =
      artifacts.length > 0
        ? artifacts
            .map(
              (a) =>
                `  - ${a.title} (${a.filePath}) [approved=${a.approved ?? 'n/a'}]: ${a.summary.slice(0, 140)}`
            )
            .join('\n')
        : '  (none)'

    const recentDialogue = recentMsgs
      .map((m) => {
        const toolNames = (m.toolCalls ?? []).map((tc) => `${tc.name}(${tc.status})`).join(', ')
        const toolSuffix = toolNames ? ` [tools: ${toolNames}]` : ''
        return `[${m.role.toUpperCase()} / ${m.agentName}]${toolSuffix}: ${m.content.slice(0, 600)}`
      })
      .join('\n\n')

    const toolDigest = buildToolResultsDigest(messages.slice(-12))

    const swarmSection = swarm
      ? [
          `## Active Swarm State (swarmId=${swarm.swarmId}, head=#${swarm.headSeq})`,
          ...swarm.members.map(
            (m) => `- ${m.name} (${m.role}): state=${m.state}, workspace=${m.effectiveWorkspacePath}`
          )
        ].join('\n')
      : ''

    const checkpointSummary = [
      `# Compacted Session Handover Checkpoint`,
      `- Conversation Title: ${internal.summary.title}`,
      `- Active Mode: ${internal.summary.mode}`,
      `- Current Focus: ${internal.summary.focusText ?? 'N/A'}`,
      `- Original User Request:\n${firstUserMsg?.content.slice(0, 1500) ?? '(none)'}`,
      `## Checklist Steps\n${stepsLines}`,
      `## Artifacts\n${artifactLines}`,
      `## Modified Files (${touchedFiles.length})\n${touchedFiles.map((f) => `  - ${f}`).join('\n') || '  (none)'}`,
      swarmSection,
      toolDigest ? `## Recent Tool Results (latest last)\n${toolDigest}` : '',
      `## Recent Context Window\n${recentDialogue}`
    ]
      .filter(Boolean)
      .join('\n\n')

    const attachments: AttachmentPayload[] = []
    if (messages.length > 8) {
      await mkdir(this.handoverDir, { recursive: true })
      const archivePath = join(
        this.handoverDir,
        `transcript_${conversationId.slice(0, 8)}_${randomUUID().slice(0, 6)}.md`
      )
      const fullLog = messages
        .map((m) => {
          const calls = (m.toolCalls ?? []).map((tc) => describeToolCall(tc, 1_500)).join('\n')
          return `### Turn ${m.turnIndex} — ${m.role} (${m.agentName}) @ ${m.createdAt}\n\n${m.content}${
            calls ? `\n\nTool calls:\n${calls}` : ''
          }`
        })
        .join('\n\n---\n\n')
      await writeFile(archivePath, fullLog, 'utf8')
      attachments.push({
        filePath: archivePath,
        mimeType: 'text/markdown',
        displayName: 'prior_session_transcript.md'
      })
    }

    const newNonce = generateSessionNonce(6)
    this.store.updateConversation(conversationId, {
      geminiChatId: null,
      sessionNonce: newNonce,
      turnCount: 0,
      cumulativeBytes: 0
    })

    return {
      newNonce,
      checkpointSummary,
      rehydrationAttachments: attachments
    }
  }

  /**
   * Checkpoint for a swarm worker or subagent whose own Gemini chat is being replaced: its
   * assignment, what it already did (tool digest, files it changed, its last messages) and, for
   * swarm workers, the latest board traffic.
   */
  public buildActorCheckpoint(opts: {
    conversationId: string
    agentName: string
    roleLabel: string
    originalAssignment?: string
    latestInstruction?: string
    swarmId?: string
  }): string {
    const own = this.store.listMessages(opts.conversationId).filter((m) => m.agentName === opts.agentName)
    const touched = touchedFilesOf(own).slice(0, 30)
    const digest = buildToolResultsDigest(own.slice(-12))
    const lastWords = own
      .filter((m) => m.role === 'assistant' && m.content.trim())
      .slice(-4)
      .map((m) => `- ${oneLine(m.content, 700)}`)
      .join('\n')

    let boardSection = ''
    if (opts.swarmId) {
      const board = this.store.readBoardMessages({ swarmId: opts.swarmId, limit: 12 })
      if (board.length > 0) {
        boardSection = `## Recent Board Messages\n${board.map((b) => `- #${b.seq} ${b.agent}: ${oneLine(b.text, 400)}`).join('\n')}`
      }
    }

    const original = (opts.originalAssignment ?? '').trim()
    const latest =
      opts.latestInstruction && opts.latestInstruction.trim() !== original
        ? `## Latest Instruction\n${opts.latestInstruction.trim().slice(0, 4_000)}`
        : ''

    return [
      `# Compacted Session Handover Checkpoint (${opts.roleLabel})`,
      'Your previous chat grew too long and was replaced by this one. Continue your own assignment from where you left off; do not redo finished steps.',
      `## Your Assignment\n${original ? original.slice(0, 6_000) : '(not recorded)'}`,
      latest,
      `## Files You Changed (${touched.length})\n${touched.map((f) => `  - ${f}`).join('\n') || '  (none)'}`,
      digest ? `## Your Recent Tool Results (latest last)\n${digest}` : '',
      lastWords ? `## Your Last Messages\n${lastWords}` : '',
      boardSection
    ]
      .filter(Boolean)
      .join('\n\n')
  }
}
