import type {
  GeminiModelTier,
  RegisteredTool,
  SubagentDefinitionRecord,
  SubagentInstanceRecord,
  ToolExecutionContext,
  ToolResultPayload
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'

export const BUILTIN_SUBAGENT_DEFINITIONS: SubagentDefinitionRecord[] = [
  {
    name: 'self',
    description:
      'General-purpose full-capability subagent with file read/write, terminal, and MCP tools for delegated implementation tasks.',
    systemPrompt:
      'You are a focused implementation subagent. Complete your delegated task thoroughly using local tools, verify your changes, and return a concise factual summary with file paths and line numbers.',
    enableWriteTools: true,
    enableMCPTools: true,
    enableSubagentTools: false,
    builtIn: true
  },
  {
    name: 'research',
    description:
      'Read-only codebase exploration, web documentation lookup, and architecture investigation specialist. Fast, safe, never modifies files.',
    systemPrompt:
      'You are a read-only research specialist. Use list_dir, read_file, grep_search, find_by_name, search_skills, search_web, and read_url_content to gather exact evidence-backed findings with file paths, line ranges, and URLs.',
    enableWriteTools: false,
    enableMCPTools: false,
    enableSubagentTools: false,
    builtIn: true
  },
  {
    name: 'browser',
    description:
      'Controlled web browser specialist using browser_navigate, browser_snapshot, browser_click, browser_fill, browser_scroll, and browser_screenshot.',
    systemPrompt:
      'You are a web automation specialist operating a controlled browser. Inspect interactive snapshots, perform the requested navigation/interactions, and NEVER attempt to solve or bypass any CAPTCHA.',
    enableWriteTools: false,
    enableMCPTools: true,
    enableSubagentTools: false,
    builtIn: true
  },
  {
    name: 'image-generator',
    description:
      'Visual asset generation specialist that leverages Gemini native image generation and saves generated images locally.',
    systemPrompt:
      'You are a visual generation specialist. Ask Gemini to generate the requested visual asset directly in this turn without emitting tool calls unless saving metadata is needed, then report the generated image path.',
    enableWriteTools: true,
    enableMCPTools: false,
    enableSubagentTools: false,
    builtIn: true
  }
]

export interface ISubagentExecutionDelegate {
  spawnAndRunSubagent(opts: {
    parentConversationId: string
    callerAgentName: string
    definition: SubagentDefinitionRecord
    taskPrompt: string
    role?: string
    model?: GeminiModelTier
    workspaceMode: 'inherit' | 'share' | 'branch'
    waitForCompletion: boolean
  }): Promise<{
    instance: SubagentInstanceRecord
    finalReply?: string
  }>

  sendFollowUpToSubagent(opts: {
    subagentId: string
    callerConversationId: string
    callerAgentName: string
    message: string
    waitForCompletion: boolean
  }): Promise<{
    instance: SubagentInstanceRecord
    finalReply?: string
  }>

  killSubagent(subagentId: string): Promise<SubagentInstanceRecord | null>
}

export function getEffectiveSubagentDefinitions(
  store: SqliteStore,
  conversationId: string
): Map<string, SubagentDefinitionRecord> {
  const map = new Map<string, SubagentDefinitionRecord>()
  for (const def of BUILTIN_SUBAGENT_DEFINITIONS) {
    map.set(def.name, def)
  }
  const custom = store.listSubagentDefinitions(conversationId)
  for (const def of custom) {
    map.set(def.name, def)
  }
  return map
}

export function createSubagentTools(deps: {
  store: SqliteStore
  delegate: ISubagentExecutionDelegate
}): RegisteredTool[] {
  const defineSubagentTool: RegisteredTool = {
    name: 'define_subagent',
    source: 'builtin',
    tier: 'core',
    description:
      'Define a reusable custom subagent type for this conversation with tailored system prompt and tool permissions.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Lowercase identifier for the subagent type.' },
        description: { type: 'string', description: 'Short summary of when to invoke this subagent.' },
        systemPrompt: { type: 'string', description: 'Dedicated system instructions for this subagent.' },
        enableWriteTools: { type: 'boolean', description: 'Allow write_file/edit_file/run_command (default true).' },
        enableMCPTools: { type: 'boolean', description: 'Allow MCP tools (default true).' },
        enableSubagentTools: { type: 'boolean', description: 'Allow nested subagent delegation (default false).' }
      },
      required: ['name', 'description', 'systemPrompt']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const name = String(args.name ?? '')
        .trim()
        .toLowerCase()
      if (!/^[a-z][a-z0-9_-]{1,31}$/.test(name)) {
        return {
          ok: false,
          outputText: 'Error: Subagent name must match /^[a-z][a-z0-9_-]{1,31}$/.'
        }
      }
      const def: SubagentDefinitionRecord = {
        name,
        description: String(args.description ?? ''),
        systemPrompt: String(args.systemPrompt ?? ''),
        enableWriteTools: args.enableWriteTools !== undefined ? Boolean(args.enableWriteTools) : true,
        enableMCPTools: args.enableMCPTools !== undefined ? Boolean(args.enableMCPTools) : true,
        enableSubagentTools: Boolean(args.enableSubagentTools),
        builtIn: false
      }
      deps.store.upsertSubagentDefinition(ctx.conversationId, def)
      return {
        ok: true,
        outputText: `Defined subagent type "${def.name}" (write=${def.enableWriteTools}, mcp=${def.enableMCPTools}). You can now invoke it via invoke_subagent.`
      }
    }
  }

  const invokeSubagentTool: RegisteredTool = {
    name: 'invoke_subagent',
    source: 'builtin',
    tier: 'core',
    description:
      "Launch a subagent ('self', 'research', 'browser', 'image-generator', or a custom type from define_subagent) in a separate Gemini Web session slot.",
    parametersJsonSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: "Subagent type name ('self', 'research', 'browser', 'image-generator', or custom)."
        },
        prompt: {
          type: 'string',
          description: 'Self-contained assignment instructions for the subagent.'
        },
        role: {
          type: 'string',
          description: 'Short human-readable label for UI display.'
        },
        workspaceMode: {
          type: 'string',
          enum: ['inherit', 'share', 'branch'],
          description: 'Workspace isolation mode (default "inherit"; use "share" for concurrent file writers).'
        },
        async: {
          type: 'boolean',
          description: 'If true, launches asynchronously and notifies you reactively when finished (default false = wait synchronously).'
        }
      },
      required: ['name', 'prompt']
    },
    execute: async (args, ctx: ToolExecutionContext): Promise<ToolResultPayload> => {
      const typeName = String(args.name ?? '').trim()
      const taskPrompt = String(args.prompt ?? '').trim()
      if (!typeName || !taskPrompt) {
        return { ok: false, outputText: 'Error: Both name and prompt are required.' }
      }

      const defs = getEffectiveSubagentDefinitions(deps.store, ctx.conversationId)
      const def = defs.get(typeName)
      if (!def) {
        return {
          ok: false,
          outputText: `Error: Unknown subagent type "${typeName}". Available types: ${Array.from(defs.keys()).join(', ')}`
        }
      }

      const wsMode =
        args.workspaceMode === 'share' || args.workspaceMode === 'branch'
          ? args.workspaceMode
          : 'inherit'
      const runAsync = Boolean(args.async)

      const { instance, finalReply } = await deps.delegate.spawnAndRunSubagent({
        parentConversationId: ctx.conversationId,
        callerAgentName: ctx.agentName,
        definition: def,
        taskPrompt,
        role: args.role ? String(args.role) : typeName,
        workspaceMode: wsMode,
        waitForCompletion: !runAsync
      })

      if (runAsync) {
        return {
          ok: true,
          outputText: `Launched subagent ${instance.subagentId} (type="${typeName}", workspace="${instance.effectiveWorkspacePath}") asynchronously. Do NOT poll — you will be automatically notified when it replies.`
        }
      }

      return {
        ok: instance.status !== 'failed',
        outputText: [
          `Subagent ${instance.subagentId} (${typeName}) completed [status=${instance.status}, workspace=${instance.effectiveWorkspacePath}]:`,
          finalReply ?? '(empty subagent response)'
        ].join('\n\n')
      }
    }
  }

  const sendMessageTool: RegisteredTool = {
    name: 'send_message',
    source: 'builtin',
    tier: 'core',
    description:
      'Send a follow-up instruction to an existing subagent by its subagentId (ONLY for communicating with subagents, never with the user).',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        subagentId: { type: 'string', description: 'Target subagentId returned by invoke_subagent.' },
        message: { type: 'string', description: 'Follow-up message for that subagent.' },
        async: { type: 'boolean', description: 'Return immediately and deliver reply reactively if true.' }
      },
      required: ['subagentId', 'message']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const subagentId = String(args.subagentId ?? '').trim()
      const message = String(args.message ?? '').trim()
      if (!subagentId || !message) {
        return { ok: false, outputText: 'Error: subagentId and message are required.' }
      }
      const runAsync = Boolean(args.async)
      try {
        const { instance, finalReply } = await deps.delegate.sendFollowUpToSubagent({
          subagentId,
          callerConversationId: ctx.conversationId,
          callerAgentName: ctx.agentName,
          message,
          waitForCompletion: !runAsync
        })

        if (runAsync) {
          return {
            ok: true,
            outputText: `Delivered message to ${instance.subagentId}; running asynchronously.`
          }
        }
        return {
          ok: instance.status !== 'failed',
          outputText: `Reply from ${instance.subagentId}:\n\n${finalReply ?? '(empty)'}`
        }
      } catch (err) {
        return {
          ok: false,
          outputText: `Error communicating with subagent ${subagentId}: ${(err as Error).message}`
        }
      }
    }
  }

  const manageSubagentsTool: RegisteredTool = {
    name: 'manage_subagents',
    source: 'builtin',
    tier: 'lazy',
    description: "Inspect ('list') or terminate ('kill') subagents spawned in this conversation.",
    parametersJsonSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'kill'] },
        subagentId: { type: 'string', description: 'Required when action="kill".' }
      },
      required: ['action']
    },
    execute: async (args, ctx): Promise<ToolResultPayload> => {
      const action = String(args.action ?? 'list')
      if (action === 'list') {
        const list = deps.store.listSubagents(ctx.conversationId)
        if (list.length === 0) {
          return { ok: true, outputText: 'No subagents have been spawned in this conversation.' }
        }
        const lines = list.map(
          (s) =>
            `- ${s.subagentId} (${s.typeName} / "${s.role}") status=${s.status} workspace=${s.effectiveWorkspacePath}`
        )
        return { ok: true, outputText: `Subagents (${list.length}):\n${lines.join('\n')}` }
      }

      if (action === 'kill') {
        const id = String(args.subagentId ?? '').trim()
        if (!id) return { ok: false, outputText: 'Error: subagentId is required for kill.' }
        const killed = await deps.delegate.killSubagent(id)
        if (!killed) return { ok: false, outputText: `Subagent "${id}" not found.` }
        return { ok: true, outputText: `Killed subagent ${killed.subagentId}.` }
      }

      return { ok: false, outputText: `Unsupported action "${action}".` }
    }
  }

  return [defineSubagentTool, invokeSubagentTool, sendMessageTool, manageSubagentsTool]
}
