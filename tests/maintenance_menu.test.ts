import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, it, expect } from 'vitest'

describe.runIf(process.platform === 'win32')('offline maintenance console', () => {
  it('previews recovery, requires Y to change data and never guesses on cancel', () => {
    const parent = realpathSync.native(tmpdir())
    const root = mkdtempSync(join(parent, 'gda-menu-'))
    try {
      mkdirSync(join(root, 'app', 'runtime'), { recursive: true })
      writeFileSync(join(root, 'app', 'runtime', 'electron.exe'), 'fixture-not-run')
      mkdirSync(join(root, 'app', 'scripts'))
      for (const f of ['maintenance.txt', 'recovery.txt']) {
        copyFileSync(join(process.cwd(), 'scripts', f), join(root, 'app', 'scripts', f))
      }
      copyFileSync(join(process.cwd(), 'scripts', 'Maintenance.cmd'), join(root, 'Maintenance.cmd'))
      writeFileSync(join(root, 'Start.cmd'), '@echo off\r\necho STUB %*\r\nexit /b 0\r\n')
      const menu = (input: string) => {
        const exec = spawnSync(join(process.env.SystemRoot!, 'System32', 'cmd.exe'), ['/d', '/c', 'Maintenance.cmd'], {
          cwd: root, windowsHide: true, timeout: 14000, encoding: 'utf8', input
        })
        expect(exec.error).toBeUndefined()
        expect(exec.status, exec.stdout.slice(-650) + ' ERR: ' + exec.stderr.slice(-950)).toBe(0)
        return exec.stdout.split(/\r?\n/).filter(line => line.startsWith('STUB ')).map(line => line.slice(5).trim())
      }
      expect(menu('R1NQ')).toEqual(['--list-backups'])
      expect(menu('R2YQ')).toEqual(['--list-backups', '--restore-previous --confirm'])
      expect(menu('R3NQ')).toEqual([])
      expect(menu('12345CDQ')).toEqual(['--self-test', '--read-only', '--backup', '--export-diagnostics',
        '--list-backups', '--check-update', '--download-update'])
    } finally {
      if (dirname(root) === parent && realpathSync.native(root) === root &&
          /^gda-menu-[a-zA-Z0-9]{6}$/.test(basename(root))) rmSync(root, { recursive: true, maxRetries: 3 })
    }
  }, 70000)
})
