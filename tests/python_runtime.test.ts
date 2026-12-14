import { join, basename, dirname } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commandTools } from '@main/sandbox/runtimeTools'

// Build fixtures, never execute an interpreter from a mock directory.
describe.runIf(process.platform === 'win32')('Python staging for AppContainer', () => {
  const parent = realpathSync.native(tmpdir())
  let root: string, user: string, programs: string, cache: string
  function install(dir: string, tag: string) {
    for (const name of ['python.exe', 'python' + tag + '.dll', 'Lib/os.py', 'Lib/encodings/__init__.py',
      'Lib/unittest/__init__.py', 'Lib/site-packages/private.py', 'DLLs/sample.pyd', 'Scripts/tool.exe', '.env']) {
      const file = join(dir, name)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, 'fixture')
    }
    return dir
  }
  const tools = () => commandTools(join(root, 'state'), 'python -m unittest -v', async () => {})
  beforeEach(() => {
    root = mkdtempSync(join(parent, 'gda-python-'))
    user = join(root, 'local', 'Programs', 'Python')
    programs = join(root, 'Program Files')
    cache = join(root, 'hostedtoolcache', 'windows')
    vi.stubEnv('LOCALAPPDATA', join(root, 'local'))
    vi.stubEnv('ProgramFiles', programs)
    vi.stubEnv('RUNNER_TOOL_CACHE', cache)
    vi.stubEnv('GITHUB_ACTIONS', 'false')
    vi.stubEnv('RUNNER_OS', 'Windows')
    vi.stubEnv('RUNNER_ENVIRONMENT', 'github-hosted')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    if (dirname(root) === parent && realpathSync.native(root) === root && /^gda-python-[A-Za-z0-9]{6}$/.test(basename(root))) {
      rmSync(root, { recursive: true, maxRetries: 3 })
    }
  })
  it('keeps per-user Python first, sorted by numeric version', async () => {
    install(join(user, 'Python39'), '39')
    install(join(user, 'Python310'), '310')
    install(join(programs, 'Python313'), '313')
    const found = await tools()
    expect(found.pythonHome).toBeDefined()
    expect(existsSync(join(found.pythonHome!, 'python310.dll'))).toBe(true)
  })
  it.each(['Python312', 'Python 3.12'])('supports a standard system %s without extra packages', async name => {
    install(join(programs, name), '312')
    const found = await tools()
    expect(found.pythonHome).toBeDefined()
    for (const file of ['python.exe', 'python312.dll', 'DLLs/sample.pyd', 'Lib/unittest/__init__.py']) {
      expect(existsSync(join(found.pythonHome!, file))).toBe(true)
    }
    for (const file of ['.env', 'Scripts', 'Lib/site-packages']) expect(existsSync(join(found.pythonHome!, file))).toBe(false)
  })
  it('stages a stable hosted x64 interpreter only in the hosted Windows environment', async () => {
    install(join(cache, 'Python', '3.12.9', 'x64'), '312')
    install(join(cache, 'Python', '3.13.13', 'x64'), '313')
    install(join(cache, 'Python', '3.14.0-rc.1', 'x64'), '314')
    install(join(cache, 'Python', '3.15.1', 'x86'), '315')
    expect((await tools()).pythonHome).toBeUndefined()
    vi.stubEnv('GITHUB_ACTIONS', 'true')
    vi.stubEnv('RUNNER_ENVIRONMENT', 'self-hosted')
    expect((await tools()).pythonHome).toBeUndefined()
    vi.stubEnv('RUNNER_ENVIRONMENT', 'github-hosted')
    const found = await tools()
    expect(found.pythonHome).toBeDefined()
    expect(existsSync(join(found.pythonHome!, 'python313.dll'))).toBe(true)
    expect(found.path).not.toContain(cache)
  })
  it('does not trust PATH, redirected installations or a different DLL version', async () => {
    const other = install(join(root, 'other', 'Python314'), '314')
    vi.stubEnv('PATH', other)
    vi.stubEnv('PYTHONHOME', other)
    mkdirSync(programs, { recursive: true })
    symlinkSync(other, join(programs, 'Python314'), 'junction')
    install(join(programs, 'Python311'), '312')
    expect((await tools()).pythonHome).toBeUndefined()
  })
})
