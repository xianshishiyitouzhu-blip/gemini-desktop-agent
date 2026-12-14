import { resolve } from 'node:path'

export class AsyncFileMutex {
  private readonly tails = new Map<string, Promise<void>>()

  private normalizeKey(filePath: string): string {
    const abs = resolve(filePath)
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }

  public async withLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const key = this.normalizeKey(filePath)
    const prev = this.tails.get(key) ?? Promise.resolve()

    let release!: () => void
    const gate = new Promise<void>((res) => {
      release = res
    })

    const nextTail = prev.then(() => gate, () => gate)
    this.tails.set(key, nextTail)

    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.tails.get(key) === nextTail) {
        this.tails.delete(key)
      }
    }
  }
}

export const sharedFileMutex = new AsyncFileMutex()
