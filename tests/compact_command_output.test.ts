import { describe, expect, it } from 'vitest'
import { compactCommandOutput } from '../src/main/tools/compactCommandOutput'

const header = 'Command exited with code 1.\n\nCommand output:\n'
const noise = 'Preparing build step...\r\n'.repeat(260)
const compact = (text: string, command = 'pnpm run test:unit') =>
  compactCommandOutput('run_command', { CommandLine: command }, text)

describe('outbound command output compaction', () => {
  it('preserves the header, both sides of a failure and the exact final summary', () => {
    const failure = 'src/app.ts(42,5): error TS2322: 类型错误\r\n    at app.ts:42:5\r\n'
    const summary = '1 failed, 200 passed.\r\n'
    const original = header + noise + failure + noise + summary
    const result = compact(original)
    expect(result.startsWith(original.slice(0, 145))).toBe(true)
    expect(result.endsWith(original.slice(-145))).toBe(true)
    expect(result).toContain('Preparing build step...\r\n' + failure + 'Preparing build step...\r\n')
    expect(result.match(/omitted \d+ repeated lines/g)).toHaveLength(2)
    expect(result.length).toBeLessThan(original.length)
  })

  it('only folds clean passing suites, keeping ANSI, adjacent details and warnings', () => {
    const suite = (i: number) => ` \x1b[32m✓\x1b[39m tests/suite${i}.test.ts (12 tests) 5ms`
    const lines = Array.from({ length: 200 }, (_, i) => suite(i))
    lines[100] = 'warning: missing source map'
    const result = compact(lines.join('\n'), 'npx vitest run')
    expect(result).toContain([lines[99], lines[100], lines[101]].join('\n'))
    expect(result).toContain('omitted 90 passing test lines')
    expect(result).toContain('omitted 89 passing test lines')
    expect(result.startsWith(lines.slice(0, 8).join('\n'))).toBe(true)
    expect(result.endsWith(lines.slice(-8).join('\n'))).toBe(true)
  })

  it('summarizes progress updates without swallowing final state changes', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `Progress: resolved ${i}, reused 8, downloaded 1, added 0`)
    lines[64] += ', done'
    const result = compact(lines.join('\n'), 'npm run build')
    expect(result).toContain('omitted 54 progress lines')
    expect(result).toContain(lines.slice(63, 66).join('\n'))
  })

  it('retains repeated diagnostics, distinct lines, short output and unprofitable runs', () => {
    const distinct = Array.from({ length: 500 }, (_, i) => `Building module ${i}`).join('\n')
    for (const text of [
      'WARNING retry failed\n'.repeat(300),
      '短日志\n'.repeat(20),
      distinct,
      distinct + '\nx'.repeat(16)
    ]) {
      expect(compact(text)).toBe(text)
    }
  })

  it('leaves files, compound commands, unknown tools and machine-readable reports alone', () => {
    for (const command of [
      'Get-Content build.log',
      'npm test | Out-String',
      'npm test; cat data',
      'vitest --reporter=json'
    ]) {
      expect(compact(noise, command)).toBe(noise)
    }
    expect(compactCommandOutput('read_file', { CommandLine: 'npm test' }, noise)).toBe(noise)
    for (const block of ['{"count": 1}', '[1, 2]', '<report>', '---\nfoo: true']) {
      const mixed = header + noise + block + '\n' + noise
      expect(compact(mixed)).toBe(mixed)
    }
  })
})
