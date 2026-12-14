import { spawn, type ChildProcess } from 'node:child_process'
import { killProcessTree } from '../tools/terminalTaskEngine'

export interface McpToolSchemaItem {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface IMcpProtocolClient {
  connect(): Promise<void>
  listTools(): Promise<{ tools: McpToolSchemaItem[] }>
  callTool(params: {
    name: string
    arguments?: Record<string, unknown>
  }): Promise<{ content?: unknown[]; isError?: boolean }>
  listResources(): Promise<{ resources?: unknown[] }>
  readResource(params: { uri: string }): Promise<{ contents?: unknown[] }>
  close(): Promise<void>
}

interface JsonRpcPending {
  resolve: (result: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * Spec-compliant MCP 2024-11-05 / 2025-03-26 JSON-RPC 2.0 client over stdio (NDJSON).
 * Zero external runtime schema dependencies; immune to upstream bundling issues.
 */
export class NativeStdioMcpClient implements IMcpProtocolClient {
  private child: ChildProcess | null = null
  private nextId = 1
  private readonly pending = new Map<number, JsonRpcPending>()
  private stdoutBuf = ''
  private stderrTail = ''

  constructor(
    private readonly opts: {
      command: string
      args: string[]
      env: Record<string, string>
      cwd?: string
      onClose?: () => void
      onError?: (err: Error) => void
    }
  ) {}

  public async connect(): Promise<void> {
    const child = spawn(this.opts.command, this.opts.args, {
      cwd: this.opts.cwd,
      env: this.opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.child = child

    child.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutBuf += chunk.toString('utf8')
      let nlIdx: number
      while ((nlIdx = this.stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.stdoutBuf.slice(0, nlIdx).trim()
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1)
        if (!line || !line.startsWith('{')) continue
        try {
          const msg = JSON.parse(line) as {
            id?: number
            result?: unknown
            error?: { code?: number; message?: string }
          }
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id)!
            this.pending.delete(msg.id)
            clearTimeout(p.timer)
            if (msg.error) {
              p.reject(new Error(msg.error.message ?? `MCP JSON-RPC error ${msg.error.code ?? ''}`))
            } else {
              p.resolve(msg.result)
            }
          }
        } catch {
          // ignore non-JSON diagnostic lines on stdout
        }
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-4000)
    })

    child.on('error', (err) => {
      this.opts.onError?.(err)
      this.rejectAllPending(err)
    })

    child.on('close', (code) => {
      const err = new Error(
        `MCP stdio process exited (code=${code ?? 'null'}). Stderr: ${this.stderrTail.trim()}`
      )
      this.rejectAllPending(err)
      this.opts.onClose?.()
    })

    await this.sendRequest(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: {
          name: 'gemini-desktop-agent',
          version: '1.0.0'
        }
      },
      25_000
    )

    this.sendNotification('notifications/initialized', {})
  }

  private sendNotification(method: string, params?: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.killed) return
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params ? { params } : {})
    })
    this.child.stdin.write(`${payload}\n`, 'utf8')
  }

  private sendRequest<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 60_000
  ): Promise<T> {
    return new Promise<T>((resolveReq, rejectReq) => {
      if (!this.child?.stdin || this.child.killed) {
        rejectReq(new Error(`MCP stdio process is not running. ${this.stderrTail}`))
        return
      }
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectReq(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`))
      }, timeoutMs)

      this.pending.set(id, {
        resolve: (val) => resolveReq(val as T),
        reject: rejectReq,
        timer
      })

      const frame = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params
      })
      this.child.stdin.write(`${frame}\n`, 'utf8')
    })
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending.entries()) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  public async listTools(): Promise<{ tools: McpToolSchemaItem[] }> {
    const allTools: McpToolSchemaItem[] = []
    let cursor: string | undefined
    for (let page = 0; page < 10; page++) {
      const res = await this.sendRequest<{
        tools?: McpToolSchemaItem[]
        nextCursor?: string
      }>('tools/list', cursor ? { cursor } : {})
      if (Array.isArray(res?.tools)) {
        allTools.push(...res.tools)
      }
      if (!res?.nextCursor) break
      cursor = res.nextCursor
    }
    return { tools: allTools }
  }

  public async callTool(params: {
    name: string
    arguments?: Record<string, unknown>
  }): Promise<{ content?: unknown[]; isError?: boolean }> {
    return this.sendRequest(
      'tools/call',
      {
        name: params.name,
        arguments: params.arguments ?? {}
      },
      120_000
    )
  }

  public async listResources(): Promise<{ resources?: unknown[] }> {
    return this.sendRequest('resources/list', {})
  }

  public async readResource(params: { uri: string }): Promise<{ contents?: unknown[] }> {
    return this.sendRequest('resources/read', { uri: params.uri })
  }

  public async close(): Promise<void> {
    this.rejectAllPending(new Error('MCP client closed.'))
    const pid = this.child?.pid
    if (this.child) {
      this.child.stdin?.end()
      this.child = null
    }
    await killProcessTree(pid)
  }
}

/**
 * Spec-compliant MCP Streamable HTTP / JSON-RPC over HTTP client (supports JSON & SSE responses).
 */
export class NativeHttpMcpClient implements IMcpProtocolClient {
  private nextId = 1
  private mcpSessionId?: string

  constructor(
    private readonly opts: {
      url: string
      headers?: Record<string, string>
      onClose?: () => void
    }
  ) {}

  public async connect(): Promise<void> {
    await this.sendHttpRpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: {
        name: 'gemini-desktop-agent',
        version: '1.0.0'
      }
    })
    await this.sendHttpNotification('notifications/initialized')
  }

  private buildHeaders(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.opts.headers ?? {})
    }
    if (this.mcpSessionId) {
      h['Mcp-Session-Id'] = this.mcpSessionId
    }
    return h
  }

  private async sendHttpNotification(method: string): Promise<void> {
    try {
      await fetch(this.opts.url, {
        method: 'POST',
        headers: this.buildHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', method })
      })
    } catch {
      // ignore notification failure
    }
  }

  private async sendHttpRpc<T = unknown>(
    method: string,
    params: Record<string, unknown>
  ): Promise<T> {
    const id = this.nextId++
    const resp = await fetch(this.opts.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params
      })
    })

    const sid = resp.headers.get('mcp-session-id')
    if (sid) this.mcpSessionId = sid

    if (!resp.ok) {
      throw new Error(`MCP HTTP ${resp.status}: ${await resp.text()}`)
    }

    const contentType = resp.headers.get('content-type') ?? ''
    const rawBody = await resp.text()

    if (contentType.includes('text/event-stream')) {
      const dataLines = rawBody
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
      for (const dl of dataLines) {
        if (!dl) continue
        const parsed = JSON.parse(dl) as {
          id?: number
          result?: T
          error?: { message?: string }
        }
        if (parsed.id === id) {
          if (parsed.error) throw new Error(parsed.error.message ?? 'MCP SSE error')
          return parsed.result as T
        }
      }
      throw new Error(`No matching JSON-RPC id=${id} found in MCP SSE stream.`)
    }

    const json = JSON.parse(rawBody) as {
      result?: T
      error?: { message?: string }
    }
    if (json.error) {
      throw new Error(json.error.message ?? 'MCP HTTP JSON-RPC error')
    }
    return json.result as T
  }

  public async listTools(): Promise<{ tools: McpToolSchemaItem[] }> {
    const res = await this.sendHttpRpc<{ tools?: McpToolSchemaItem[] }>('tools/list', {})
    return { tools: res?.tools ?? [] }
  }

  public async callTool(params: {
    name: string
    arguments?: Record<string, unknown>
  }): Promise<{ content?: unknown[]; isError?: boolean }> {
    return this.sendHttpRpc('tools/call', {
      name: params.name,
      arguments: params.arguments ?? {}
    })
  }

  public async listResources(): Promise<{ resources?: unknown[] }> {
    return this.sendHttpRpc('resources/list', {})
  }

  public async readResource(params: { uri: string }): Promise<{ contents?: unknown[] }> {
    return this.sendHttpRpc('resources/read', { uri: params.uri })
  }

  public async close(): Promise<void> {
    this.opts.onClose?.()
  }
}
