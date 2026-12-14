import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type {
  AttachmentPayload,
  McpServerStatus,
  RegisteredTool,
  ToolResultPayload
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import type { CustomizationLoader, RawMcpServerConfig } from './customizationLoader'
import {
  NativeHttpMcpClient,
  NativeStdioMcpClient,
  type IMcpProtocolClient
} from './nativeMcpClient'

interface ConnectedMcpEntry {
  config: RawMcpServerConfig
  client: IMcpProtocolClient
  tools: Array<{
    name: string
    description: string
    inputSchema: Record<string, unknown>
  }>
}

function sanitizeToolIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_')
}

async function createResilientMcpClient(
  cfg: RawMcpServerConfig,
  callbacks: { onClose: () => void; onError: (err: Error) => void }
): Promise<IMcpProtocolClient> {
  const mergedEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') mergedEnv[k] = v
  }
  mergedEnv.PYTHONIOENCODING = 'utf-8'
  mergedEnv.PYTHONUTF8 = '1'
  if (cfg.env) {
    Object.assign(mergedEnv, cfg.env)
  }

  // Try official @modelcontextprotocol/sdk dynamically first; fall back cleanly to NativeMcpClient
  // if upstream zod@3.25.0 dist files are absent in node_modules.
  try {
    const [{ Client }, stdioMod, sseMod, httpMod] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/stdio.js'),
      import('@modelcontextprotocol/sdk/client/sse.js'),
      import('@modelcontextprotocol/sdk/client/streamableHttp.js')
    ])

    let transport:
      | InstanceType<typeof stdioMod.StdioClientTransport>
      | InstanceType<typeof sseMod.SSEClientTransport>
      | InstanceType<typeof httpMod.StreamableHTTPClientTransport>

    if (cfg.transport === 'stdio') {
      if (!cfg.command) throw new Error(`Stdio MCP server "${cfg.name}" is missing command.`)
      transport = new stdioMod.StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env: mergedEnv,
        cwd: cfg.cwd,
        stderr: 'pipe'
      })
    } else if (cfg.transport === 'sse') {
      if (!cfg.url) throw new Error(`SSE MCP server "${cfg.name}" is missing url.`)
      transport = new sseMod.SSEClientTransport(new URL(cfg.url), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined
      })
    } else {
      if (!cfg.url) throw new Error(`Streamable HTTP MCP server "${cfg.name}" is missing url.`)
      transport = new httpMod.StreamableHTTPClientTransport(new URL(cfg.url), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined
      })
    }

    transport.onclose = callbacks.onClose
    transport.onerror = callbacks.onError

    const sdkClient = new Client(
      { name: 'gemini-desktop-agent', version: '1.0.0' },
      { capabilities: {} }
    )

    return {
      connect: async () => {
        await sdkClient.connect(transport)
      },
      listTools: async () => {
        const r = await sdkClient.listTools()
        return {
          tools: (r.tools ?? []).map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema as Record<string, unknown> | undefined
          }))
        }
      },
      callTool: async (params) => {
        const r = await sdkClient.callTool(params)
        return {
          content: Array.isArray(r.content) ? r.content : [],
          isError: Boolean(r.isError)
        }
      },
      listResources: async () => sdkClient.listResources(),
      readResource: async (params) => sdkClient.readResource(params),
      close: async () => sdkClient.close()
    }
  } catch {
    // Seamless native MCP 2024-11-05 JSON-RPC 2.0 fallback
    if (cfg.transport === 'stdio') {
      if (!cfg.command) {
        throw new Error(`Stdio MCP server "${cfg.name}" is missing command.`)
      }
      const nativeStdio = new NativeStdioMcpClient({
        command: cfg.command,
        args: cfg.args ?? [],
        env: mergedEnv,
        cwd: cfg.cwd,
        onClose: callbacks.onClose,
        onError: callbacks.onError
      })
      return nativeStdio
    }

    if (!cfg.url) {
      throw new Error(`HTTP/SSE MCP server "${cfg.name}" is missing url.`)
    }
    return new NativeHttpMcpClient({
      url: cfg.url,
      headers: cfg.headers,
      onClose: callbacks.onClose
    })
  }
}

export class McpHostManager {
  private discoveredConfigs = new Map<string, RawMcpServerConfig>()
  private readonly connections = new Map<string, ConnectedMcpEntry>()
  private readonly connectingPromises = new Map<string, Promise<ConnectedMcpEntry>>()
  private readonly lastErrors = new Map<string, string>()
  private readonly tempMediaDir: string

  constructor(
    private readonly store: SqliteStore,
    private readonly loader: CustomizationLoader,
    dataDir: string,
    private readonly onServersUpdated?: (servers: McpServerStatus[]) => void
  ) {
    this.tempMediaDir = join(resolve(dataDir), 'mcp-media')
  }

  public async refreshConfigs(workspacePath?: string): Promise<McpServerStatus[]> {
    const rawList = await this.loader.loadMcpServerConfigs(workspacePath)
    const nextMap = new Map<string, RawMcpServerConfig>()
    for (const cfg of rawList) {
      nextMap.set(cfg.name, cfg)
    }
    this.discoveredConfigs = nextMap

    const statuses = this.getServerStatuses()
    for (const st of statuses) {
      if (st.enabled && st.pinnedActive && !st.connected) {
        void this.activateServer(st.name).catch(() => {
          // error recorded in lastErrors
        })
      }
    }

    const updated = this.getServerStatuses()
    this.onServersUpdated?.(updated)
    return updated
  }

  public getServerStatuses(): McpServerStatus[] {
    const prefs = this.store.getMcpPreferences()
    const statuses: McpServerStatus[] = []

    for (const cfg of this.discoveredConfigs.values()) {
      const pref = prefs.get(cfg.name)
      const enabled = pref ? pref.enabled : !cfg.disabled
      const pinnedActive = pref ? pref.pinnedActive : false
      const conn = this.connections.get(cfg.name)

      statuses.push({
        name: cfg.name,
        sourcePath: cfg.sourcePath,
        transport: cfg.transport,
        command: cfg.command,
        args: cfg.args,
        url: cfg.url,
        enabled,
        pinnedActive,
        connected: Boolean(conn),
        toolCount: conn ? conn.tools.length : 0,
        tools: conn
          ? conn.tools.map((t) => ({ name: t.name, description: t.description }))
          : [],
        lastError: this.lastErrors.get(cfg.name)
      })
    }

    return statuses.sort((a, b) => a.name.localeCompare(b.name))
  }

  public async toggleServer(
    name: string,
    enabled: boolean,
    pinnedActive?: boolean
  ): Promise<McpServerStatus[]> {
    const prefs = this.store.getMcpPreferences()
    const prev = prefs.get(name)
    const finalPinned = pinnedActive !== undefined ? pinnedActive : (prev?.pinnedActive ?? false)

    this.store.setMcpPreference(name, enabled, finalPinned)
    await this.loader.syncMcpEnabledToGlobalConfig(name, enabled)

    if (!enabled && this.connections.has(name)) {
      await this.disconnectServer(name)
    } else if (enabled && finalPinned && !this.connections.has(name)) {
      try {
        await this.activateServer(name)
      } catch {
        // error stored in lastErrors
      }
    }

    const list = this.getServerStatuses()
    this.onServersUpdated?.(list)
    return list
  }

  public async activateServer(name: string): Promise<McpServerStatus> {
    const cfg = this.discoveredConfigs.get(name)
    if (!cfg) {
      throw new Error(`MCP server "${name}" is not configured in mcp_config.json.`)
    }

    const existing = this.connections.get(name)
    if (existing) {
      return this.getServerStatuses().find((s) => s.name === name)!
    }

    const pending = this.connectingPromises.get(name)
    if (pending) {
      await pending
      return this.getServerStatuses().find((s) => s.name === name)!
    }

    const connectTask = (async (): Promise<ConnectedMcpEntry> => {
      const client = await createResilientMcpClient(cfg, {
        onClose: () => {
          this.connections.delete(name)
          this.onServersUpdated?.(this.getServerStatuses())
        },
        onError: (err) => {
          this.lastErrors.set(name, err.message)
        }
      })

      await client.connect()
      const listed = await client.listTools()
      const tools = (listed.tools ?? []).map((t) => ({
        name: t.name,
        description: t.description ?? `MCP tool ${t.name} from ${name}`,
        inputSchema: t.inputSchema ?? {
          type: 'object',
          properties: {}
        }
      }))

      const entry: ConnectedMcpEntry = {
        config: cfg,
        client,
        tools
      }

      this.connections.set(name, entry)
      this.lastErrors.delete(name)
      this.onServersUpdated?.(this.getServerStatuses())
      return entry
    })()

    this.connectingPromises.set(name, connectTask)
    try {
      await connectTask
      return this.getServerStatuses().find((s) => s.name === name)!
    } catch (err) {
      this.lastErrors.set(name, (err as Error).message)
      this.onServersUpdated?.(this.getServerStatuses())
      throw err
    } finally {
      this.connectingPromises.delete(name)
    }
  }

  public async disconnectServer(name: string): Promise<void> {
    const conn = this.connections.get(name)
    if (!conn) return
    this.connections.delete(name)
    try {
      await conn.client.close()
    } catch {
      // ignore
    }
    this.onServersUpdated?.(this.getServerStatuses())
  }

  /** Stops running servers whose definition came from a file the predicate rejects (e.g. a workspace that lost trust). */
  public async disconnectServersFromSources(shouldStop: (sourcePath: string) => boolean): Promise<string[]> {
    const stopped: string[] = []
    for (const [name, conn] of [...this.connections.entries()]) {
      if (shouldStop(conn.config.sourcePath)) {
        await this.disconnectServer(name)
        stopped.push(name)
      }
    }
    return stopped
  }

  public async disconnectAll(): Promise<void> {
    const names = Array.from(this.connections.keys())
    await Promise.allSettled(names.map((n) => this.disconnectServer(n)))
  }

  public async invokeMcpTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ToolResultPayload> {
    if (!this.connections.has(serverName)) {
      await this.activateServer(serverName)
    }
    const conn = this.connections.get(serverName)
    if (!conn) {
      return {
        ok: false,
        outputText: `Error: Failed to connect to MCP server "${serverName}".`
      }
    }

    try {
      const response = await conn.client.callTool({
        name: toolName,
        arguments: args
      })

      const textChunks: string[] = []
      const attachments: AttachmentPayload[] = []

      const contentArr = Array.isArray(response.content) ? response.content : []
      for (const block of contentArr) {
        if (!block || typeof block !== 'object') continue
        const rec = block as Record<string, unknown>
        if (rec.type === 'text' && typeof rec.text === 'string') {
          textChunks.push(rec.text)
        } else if (
          rec.type === 'image' &&
          typeof rec.data === 'string' &&
          typeof rec.mimeType === 'string'
        ) {
          await mkdir(this.tempMediaDir, { recursive: true })
          const ext = rec.mimeType.includes('jpeg') ? 'jpg' : 'png'
          const filePath = join(
            this.tempMediaDir,
            `mcp_${sanitizeToolIdentifier(serverName)}_${randomUUID().slice(0, 8)}.${ext}`
          )
          await writeFile(filePath, Buffer.from(rec.data, 'base64'))
          attachments.push({
            filePath,
            mimeType: rec.mimeType,
            displayName: `${serverName}_${toolName}.${ext}`
          })
          textChunks.push(`[Attached image output from ${serverName}:${toolName} -> ${filePath}]`)
        } else {
          textChunks.push(JSON.stringify(rec))
        }
      }

      const isError = Boolean(response.isError)
      return {
        ok: !isError,
        outputText: textChunks.join('\n\n') || (isError ? 'MCP tool returned error.' : 'OK'),
        attachments: attachments.length > 0 ? attachments : undefined
      }
    } catch (err) {
      return {
        ok: false,
        outputText: `MCP error calling ${serverName}:${toolName}: ${(err as Error).message}`
      }
    }
  }

  public getConnectedMcpTools(): RegisteredTool[] {
    const out: RegisteredTool[] = []
    for (const [serverName, conn] of this.connections.entries()) {
      const safeServer = sanitizeToolIdentifier(serverName)
      for (const tool of conn.tools) {
        const fullToolName = `mcp__${safeServer}__${sanitizeToolIdentifier(tool.name)}`
        out.push({
          name: fullToolName,
          source: `mcp:${serverName}`,
          tier: 'core',
          description: `[MCP:${serverName}] ${tool.description}`,
          parametersJsonSchema: tool.inputSchema,
          execute: async (args) => this.invokeMcpTool(serverName, tool.name, args)
        })
      }
    }
    return out
  }

  public getDormantServersPromptSummary(): string {
    const dormant = this.getServerStatuses().filter((s) => s.enabled && !s.connected)
    if (dormant.length === 0) return ''
    const lines = dormant.map(
      (s) =>
        `- ${s.name} (${s.transport}${s.command ? `: ${s.command}` : ''}) — call activate_mcp_server({"serverNames": ["${s.name}"]}) to connect and inspect its tools, or call_mcp_tool directly.`
    )
    return `# Dormant Local MCP Servers (On-Demand Lazy Spawn)\n${lines.join('\n')}`
  }

  public createMcpBridgeBuiltinTools(): RegisteredTool[] {
    const activateTool: RegisteredTool = {
      name: 'activate_mcp_server',
      source: 'builtin',
      tier: 'core',
      description:
        'Lazily spawn and connect one or more configured MCP servers (e.g. "windows-mcp", "solidworks", "photoshop", "jianying-automation") and return their available tool schemas.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          serverNames: {
            type: 'array',
            items: { type: 'string' },
            description: 'Names of MCP servers to connect and activate.'
          }
        },
        required: ['serverNames']
      },
      execute: async (args): Promise<ToolResultPayload> => {
        const names = Array.isArray(args.serverNames)
          ? args.serverNames.map((n) => String(n).trim()).filter(Boolean)
          : []
        if (names.length === 0) {
          return { ok: false, outputText: 'Error: serverNames array cannot be empty.' }
        }

        const reports: string[] = []
        let allOk = true

        for (const name of names) {
          try {
            const st = await this.activateServer(name)
            const conn = this.connections.get(name)
            const safeServer = sanitizeToolIdentifier(st.name)
            const toolList = (conn?.tools ?? [])
              .map(
                (t) =>
                  `  - ${t.name} (direct alias: mcp__${safeServer}__${sanitizeToolIdentifier(t.name)}): ${t.description}\n    schema: ${JSON.stringify(t.inputSchema)}`
              )
              .join('\n')
            reports.push(
              `Connected MCP server "${st.name}" (${st.toolCount} tools). Invoke via call_mcp_tool({"serverName": "${st.name}", "toolName": "<name>", "arguments": {...}}) or direct alias:\n${toolList}`
            )
          } catch (err) {
            allOk = false
            reports.push(`Failed to activate "${name}": ${(err as Error).message}`)
          }
        }

        return {
          ok: allOk,
          outputText: reports.join('\n\n')
        }
      }
    }

    const callMcpTool: RegisteredTool = {
      name: 'call_mcp_tool',
      source: 'builtin',
      tier: 'core',
      description:
        'Invoke any tool on any configured MCP server (automatically lazy-connects the server if not yet connected).',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          serverName: { type: 'string', description: 'Configured MCP server name, e.g. "windows-mcp".' },
          toolName: { type: 'string', description: 'Tool name exposed by that MCP server.' },
          arguments: { type: 'object', description: 'JSON arguments object for the MCP tool.' }
        },
        required: ['serverName', 'toolName']
      },
      execute: async (args): Promise<ToolResultPayload> => {
        const serverName = String(args.serverName ?? '').trim()
        const toolName = String(args.toolName ?? '').trim()
        if (!serverName || !toolName) {
          return { ok: false, outputText: 'Error: serverName and toolName are required.' }
        }
        const toolArgs =
          args.arguments && typeof args.arguments === 'object'
            ? (args.arguments as Record<string, unknown>)
            : {}
        return this.invokeMcpTool(serverName, toolName, toolArgs)
      }
    }

    const listResourcesTool: RegisteredTool = {
      name: 'list_resources',
      source: 'builtin',
      tier: 'lazy',
      description: 'List available resources from an MCP server.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          ServerName: { type: 'string', description: 'MCP server name.' }
        },
        required: ['ServerName']
      },
      execute: async (args): Promise<ToolResultPayload> => {
        const serverName = String(args.ServerName ?? '').trim()
        if (!serverName) return { ok: false, outputText: 'Error: ServerName is required.' }
        try {
          if (!this.connections.has(serverName)) {
            await this.activateServer(serverName)
          }
          const conn = this.connections.get(serverName)!
          const res = await conn.client.listResources()
          return {
            ok: true,
            outputText: JSON.stringify(res.resources ?? [], null, 2)
          }
        } catch (err) {
          return {
            ok: false,
            outputText: `Failed to list resources from "${serverName}": ${(err as Error).message}`
          }
        }
      }
    }

    const readResourceTool: RegisteredTool = {
      name: 'read_resource',
      source: 'builtin',
      tier: 'lazy',
      description: 'Read the contents of a specific resource URI from an MCP server.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          ServerName: { type: 'string', description: 'MCP server name.' },
          Uri: { type: 'string', description: 'Resource URI to read.' }
        },
        required: ['ServerName', 'Uri']
      },
      execute: async (args): Promise<ToolResultPayload> => {
        const serverName = String(args.ServerName ?? '').trim()
        const uri = String(args.Uri ?? '').trim()
        if (!serverName || !uri) {
          return { ok: false, outputText: 'Error: ServerName and Uri are required.' }
        }
        try {
          if (!this.connections.has(serverName)) {
            await this.activateServer(serverName)
          }
          const conn = this.connections.get(serverName)!
          const res = await conn.client.readResource({ uri })
          return {
            ok: true,
            outputText: JSON.stringify(res.contents ?? [], null, 2)
          }
        } catch (err) {
          return {
            ok: false,
            outputText: `Failed to read resource "${uri}" from "${serverName}": ${(err as Error).message}`
          }
        }
      }
    }

    return [activateTool, callMcpTool, listResourcesTool, readResourceTool]
  }
}
