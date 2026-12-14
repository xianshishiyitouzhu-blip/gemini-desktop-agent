/// <reference types="vite/client" />
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ComputerWindow } from '@shared/index'
import source from './WindowDriver.cs?raw'

export interface WindowFrame {
  width: number
  height: number
  clientWidth: number
  clientHeight: number
  png: string
  controls: string[]
}

export type WindowAction =
  | { action: 'snapshot' }
  | { action: 'click' | 'double_click' | 'type' | 'key' | 'scroll' | 'drag'
      width: number; height: number; x: number; y: number
      text?: string; key?: string; ticks?: number; toX?: number; toY?: number }

export interface WindowDriver {
  list(): Promise<ComputerWindow[]>
  run(id: string, input: WindowAction, signal: AbortSignal): Promise<WindowFrame>
  dispose?(): Promise<void>
}

function invoke(program: string, args: string[], cwd: string, input: string, timeout: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(program, args, { cwd, windowsHide: true, signal, timeout })
    const output: Buffer[] = []
    let total = 0
    let errors = ''
    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > 24 * 1024 * 1024) child.kill()
      else output.push(chunk)
    })
    child.stderr.setEncoding('utf8').on('data', (s: string) => { errors = (errors + s).slice(-1200) })
    child.on('error', reject)
    child.stdin.on('error', () => {}) // process stopped while reading the request
    child.stdin.end(input, 'utf8')
    child.on('close', (code) => {
      const text = Buffer.concat(output).toString('utf8').replace(/^\uFEFF/, '')
      if (code === 0) resolve(text)
      else reject(new Error(errors.trim() || text.slice(-600) || '电脑操作超时或已停止，请确认窗口状态。'))
    })
  })
}

/** Compile the embedded source once per app process. No command strings or workspace binaries. */
export class WindowsDriver implements WindowDriver {
  private ready?: Promise<string>
  private readonly lifetime = new AbortController()

  private async compile(): Promise<string> {
    if (process.platform !== 'win32') throw new Error('电脑操作目前只支持 Windows。')
    const base = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET')
    const framework = ['Framework64', 'Framework'].map((name) => join(base, name, 'v4.0.30319'))
      .find((dir) => existsSync(join(dir, 'csc.exe')) && existsSync(join(dir, 'WPF', 'UIAutomationClient.dll')))
    if (!framework) throw new Error('电脑操作需要 Windows .NET Framework 4 和 UI Automation。')
    const dir = await mkdtemp(join(tmpdir(), 'gda-window-'))
    const exe = join(dir, 'WindowDriver.exe')
    try {
      const path = join(dir, 'WindowDriver.cs')
      await writeFile(path, source, 'utf8')
      await invoke(join(framework, 'csc.exe'), [
        '/nologo', '/optimize+', '/codepage:65001', '/out:' + exe,
        '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
        ...['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].map((name) => '/r:' + join(framework, 'WPF', name + '.dll')),
        path
      ], dir, '', 30000, this.lifetime.signal)
      return exe
    } catch (err) {
      await rm(dir, { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
      throw err
    }
  }

  private async request<T>(request: object, signal?: AbortSignal): Promise<T> {
    const live = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    live.throwIfAborted()
    this.ready ??= this.compile().catch((err) => { this.ready = undefined; throw err })
    const exe = await this.ready
    const data = await invoke(exe, [], dirname(exe), JSON.stringify({ ...request, excludePid: process.pid }), 12000, live)
    live.throwIfAborted()
    return JSON.parse(data) as T
  }

  list(): Promise<ComputerWindow[]> { return this.request({ action: 'list' }) }

  run(id: string, input: WindowAction, signal: AbortSignal): Promise<WindowFrame> {
    return this.request({ ...input, id }, signal)
  }

  async dispose(): Promise<void> {
    this.lifetime.abort()
    const exe = await this.ready?.catch(() => undefined)
    if (exe) await rm(dirname(exe), { recursive: true, force: true, maxRetries: 4 }).catch(() => {})
    this.ready = undefined
  }
}
