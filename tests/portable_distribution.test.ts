import { createRequire } from 'node:module'
import { join, resolve, basename, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'

const { portableDigest, verify } = createRequire(import.meta.url)('../scripts/portable-integrity.cjs')
describe('Windows ZIP integrity', () => {
  const parent = realpathSync.native(resolve(tmpdir()))
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(parent, 'gda-portable-'))
    for (const dir of ['scripts', 'out', 'resources', 'node_modules', 'runtime']) {
      mkdirSync(join(root, dir))
      writeFileSync(join(root, dir, 'part'), dir)
    }
    writeFileSync(join(root, 'package.json'), '{}')
    writeFileSync(join(root, 'runtime.sha256'), portableDigest(root) + '\n')
  })
  afterEach(() => {
    if (dirname(root) === parent && realpathSync.native(root) === root &&
        /^gda-portable-[a-zA-Z0-9]{6}$/.test(basename(root))) rmSync(root, { recursive: true })
  })

  it('accepts the original files and rejects a same-length edit', () => {
    expect(() => verify(root)).not.toThrow()
    writeFileSync(join(root, 'out', 'part'), 'abc')
    expect(() => verify(root)).toThrow()
  })
  it('refuses missing dependencies and a malformed manifest', () => {
    unlinkSync(join(root, 'node_modules', 'part'))
    expect(() => verify(root)).toThrow()
    writeFileSync(join(root, 'runtime.sha256'), 'damaged')
    expect(() => verify(root)).toThrow()
  })
  it('requires the declared archives to be complete and uniquely framed', () => {
    const old = readFileSync(join(root, 'runtime.sha256'), 'utf8').trim()
    writeFileSync(join(root, 'runtime', 'more'), 'x')
    expect(portableDigest(root)).not.toBe(old)
    expect(() => verify(root)).toThrow()
  })
})
