import type { RegisteredTool } from '@shared/index'

const WRITE_OR_EXEC_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'run_workflow'
])

const SUBAGENT_DELEGATION_TOOL_NAMES = new Set([
  'define_subagent',
  'invoke_subagent',
  'send_message',
  'manage_subagents'
])

const SWARM_TOOL_NAMES = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait'])

export interface ToolFilterOptions {
  enableComputerTools?: boolean
  enableWriteTools?: boolean
  enableMCPTools?: boolean
  enableSubagentTools?: boolean
  enableSwarmTools?: boolean
  enableBrowserTools?: boolean
  includeLazyBuiltins?: boolean
}

export class ToolRegistry {
  private readonly builtinTools = new Map<string, RegisteredTool>()
  private dynamicMcpToolsProvider: () => RegisteredTool[] = () => []

  public registerBuiltin(tool: RegisteredTool): void {
    this.builtinTools.set(tool.name, tool)
  }

  public registerBuiltins(tools: RegisteredTool[]): void {
    for (const t of tools) {
      this.registerBuiltin(t)
    }
  }

  public setDynamicMcpToolsProvider(provider: () => RegisteredTool[]): void {
    this.dynamicMcpToolsProvider = provider
  }

  public resolveTool(name: string): RegisteredTool | undefined {
    const builtin = this.builtinTools.get(name)
    if (builtin) return builtin
    const mcpList = this.dynamicMcpToolsProvider()
    const exact = mcpList.find((t) => t.name === name)
    if (exact) return exact
    // Tolerant fallback when model passes raw unsanitized punctuation in mcp__<server>__<tool>
    const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '_')
    return mcpList.find((t) => t.name === sanitized)
  }

  /**
   * Whether an actor with this filter may run the tool. Same capability groups as the prompt tool
   * list, enforced at execution time (the prompt alone does not stop a model from calling a tool it
   * was never shown).
   */
  public isToolPermitted(name: string, opts: ToolFilterOptions = {}): boolean {
    const allowWrite = opts.enableWriteTools ?? true
    const allowMcp = opts.enableMCPTools ?? true
    const allowSubagent = opts.enableSubagentTools ?? true
    const allowSwarm = opts.enableSwarmTools ?? false
    const allowBrowser = opts.enableBrowserTools ?? false
    if (name === 'computer_use' && (!opts.enableComputerTools || !allowWrite)) return false
    if (!allowWrite && WRITE_OR_EXEC_TOOL_NAMES.has(name)) return false
    if (!allowSubagent && SUBAGENT_DELEGATION_TOOL_NAMES.has(name)) return false
    if (!allowSwarm && SWARM_TOOL_NAMES.has(name)) return false
    if (!allowBrowser && name.startsWith('browser_')) return false
    if (
      !allowMcp &&
      (name.startsWith('mcp__') ||
        name === 'activate_mcp_server' ||
        name === 'call_mcp_tool' ||
        name === 'list_resources' ||
        name === 'read_resource')
    ) {
      return false
    }
    return true
  }

  public getPromptTools(opts: ToolFilterOptions = {}): RegisteredTool[] {
    const allowWrite = opts.enableWriteTools ?? true
    const allowMcp = opts.enableMCPTools ?? true
    const allowSubagent = opts.enableSubagentTools ?? true
    const allowSwarm = opts.enableSwarmTools ?? false
    const allowBrowser = opts.enableBrowserTools ?? false
    const includeLazy = opts.includeLazyBuiltins ?? false

    const connectedMcpTools = allowMcp ? this.dynamicMcpToolsProvider() : []
    const result: RegisteredTool[] = []

    for (const tool of this.builtinTools.values()) {
      if (tool.name === 'computer_use' && (!opts.enableComputerTools || !allowWrite)) continue
      if (!allowWrite && WRITE_OR_EXEC_TOOL_NAMES.has(tool.name)) continue
      if (!allowSubagent && SUBAGENT_DELEGATION_TOOL_NAMES.has(tool.name)) continue
      if (!allowSwarm && SWARM_TOOL_NAMES.has(tool.name)) continue
      if (tool.name.startsWith('browser_') && !allowBrowser) continue
      if (
        !allowMcp &&
        (tool.name === 'activate_mcp_server' ||
          tool.name === 'call_mcp_tool' ||
          tool.name === 'list_resources' ||
          tool.name === 'read_resource')
      ) {
        continue
      }
      if (tool.tier === 'lazy' && !includeLazy) {
        // Expose browser_* when browser enabled, subagent/workflow tools when their capability group is active,
        // and MCP resource tools once at least one MCP server is connected.
        const allowContextualLazy =
          (tool.name.startsWith('browser_') && allowBrowser) ||
          (tool.name === 'manage_subagents' && allowSubagent) ||
          (tool.name === 'run_workflow' && allowWrite) ||
          ((tool.name === 'list_resources' || tool.name === 'read_resource') &&
            connectedMcpTools.length > 0)
        if (!allowContextualLazy) continue
      }
      result.push(tool)
    }

    if (connectedMcpTools.length > 0) {
      result.push(...connectedMcpTools)
    }

    return result
  }
}
