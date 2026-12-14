import type { MemoryScope, RegisteredTool, ToolResultPayload } from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import type { MemoryManager } from '../runtime/memory'

/** The agent's tools for lessons that carry over to later conversations. */
export function createMemoryTools(deps: {
  store: SqliteStore
  memory: MemoryManager
  /** The agent changed the memories of a conversation's project itself (it already knows) */
  onAgentChanged?: (conversationId: string) => void
}): RegisteredTool[] {
  const rememberTool: RegisteredTool = {
    name: 'remember',
    source: 'builtin',
    tier: 'core',
    description:
      'Save a lasting lesson for later conversations: a fact about this project (package manager, test or build command, conventions, where things live, quirks of the environment) or a preference the user stated or corrected you on. One short sentence per memory. Not for details of the current task, guesses, or secrets. Saved lessons are shown at the start of every new conversation.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Content: {
          type: 'string',
          description: 'The lesson, one sentence, e.g. "Use pnpm, not npm; tests run with pnpm vitest run".'
        },
        Scope: {
          type: 'string',
          enum: ['workspace', 'global'],
          description: 'workspace (default): only for this project folder. global: for every project (user preferences).'
        },
        ReplacesId: {
          type: 'string',
          description: 'Id of a remembered note this one corrects or replaces (from the Remembered Lessons list).'
        }
      },
      required: ['Content']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      if (!deps.store.getMemorySettings().agentCanRemember) {
        return { ok: false, outputText: 'The user turned off saving memories. Mention the lesson in your reply instead.' }
      }
      const scope: MemoryScope = args.Scope === 'global' ? 'global' : 'workspace'
      const replacesId = typeof args.ReplacesId === 'string' && args.ReplacesId.trim() ? args.ReplacesId.trim() : undefined
      const outcome = deps.memory.remember({
        workspacePath: ctx.workspaceRoot,
        scope,
        content: String(args.Content ?? ''),
        source: 'agent',
        replacesId
      })
      if (outcome.status === 'rejected') return { ok: false, outputText: `Not saved: ${outcome.reason}` }
      if (outcome.status === 'exists') {
        return { ok: true, outputText: `Already remembered as [${outcome.entry.id}]: ${outcome.entry.content}` }
      }
      deps.onAgentChanged?.(ctx.conversationId)
      const where = outcome.entry.scope === 'global' ? 'for all projects' : 'for this project'
      return {
        ok: true,
        outputText: `${outcome.status === 'updated' ? 'Updated' : 'Remembered'} ${where} as [${outcome.entry.id}]: ${outcome.entry.content}`
      }
    }
  }

  const forgetTool: RegisteredTool = {
    name: 'forget_memory',
    source: 'builtin',
    tier: 'core',
    description: 'Remove a remembered note that turned out wrong or outdated, by its id from the Remembered Lessons list.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        Id: { type: 'string', description: 'Id of the note, e.g. mem_1a2b3c4d.' }
      },
      required: ['Id']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const id = String(args.Id ?? '').trim()
      if (!id) return { ok: false, outputText: 'Error: Id is required.' }
      const removed = deps.memory.forget(id)
      if (!removed) return { ok: false, outputText: `There is no memory with id "${id}".` }
      deps.onAgentChanged?.(ctx.conversationId)
      return { ok: true, outputText: `Forgot [${removed.id}]: ${removed.content}` }
    }
  }

  return [rememberTool, forgetTool]
}
