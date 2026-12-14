const CHECK_COMMANDS = [
  /^(?:npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:run\s+)?(?:test|lint|build|check|typecheck)(?::[\w:-]+)?(?:\s|$)/i,
  /^(?:(?:pnpm exec|npx|yarn|bunx)\s+)?(?:vitest|jest|tsc|eslint|vite build)(?:\s|$)/i,
  /^(?:(?:python -m )?pytest|(?:cargo|go|dotnet) (?:test|build|check))(?:\s|$)/i
]

// Do not infer what a pipeline, another shell statement, or a machine-readable reporter prints.
const UNSUITABLE = /[\r\n;&|<>`$()]|\b(?:json\w*|ndjson|junit|xml|csv|tsv|ya?ml|tap|sarif)\b/i
const DIAGNOSTIC = /error|warn|fail|fatal|panic|exception|assert|timeout|skipped|错误|警告|失败|异常|超时/i
const EDGE_LINES = 8

type Noise = 'repeated' | 'passing test' | 'progress'

function noiseKind(raw: string): Noise | undefined {
  // Strip colour only for classification. All surviving lines remain byte-for-byte intact.
  const line = raw.replace(/\x1b\[[0-9;]*m/g, '').trim()
  if (!line || DIAGNOSTIC.test(line)) return
  if (/^✓ [^()]+ \(\d+ tests?\) \d+(?:\.\d+)?\s*(?:ms|s)$/.test(line)) return 'passing test'
  if (/^PASS\s+\S+\.(?:spec|test)\.[cm]?[jt]sx?$/.test(line)) return 'passing test'
  if (/^Progress: resolved \d+, reused \d+, downloaded \d+, added \d+$/.test(line)) return 'progress'
  if (/^[\p{L}\d ._/#%*~-]+$/u.test(line)) return 'repeated'
}

/**
 * Only for the outgoing model copy, before its generic byte budget. Preserve the result header,
 * final summary, and a sample on each side of each omitted run (including around failures).
 */
export function compactCommandOutput(
  name: string,
  args: Record<string, unknown>,
  output: string
): string {
  if (name !== 'run_command' || output.length < 4096 || typeof args.CommandLine !== 'string') return output
  const command = args.CommandLine.trim()
  if (UNSUITABLE.test(command) || !CHECK_COMMANDS.some((pattern) => pattern.test(command))) return output
  if (/^[ \t]*(?:[\[{"<]|---$)/m.test(output)) return output

  const lines = output.split('\n')
  const end = lines.length - EDGE_LINES
  const result: string[] = []
  let copied = 0
  for (let i = EDGE_LINES; i < end; ) {
    const kind = noiseKind(lines[i])
    if (!kind) {
      i++
      continue
    }
    let j = i + 1
    while (j < end && (kind === 'repeated' ? lines[j] === lines[i] : noiseKind(lines[j]) === kind)) j++
    const omitted = j - i - 2
    if (omitted >= 6) {
      const notice = `... [omitted ${omitted} ${kind} lines] ...${lines[i].endsWith('\r') ? '\r' : ''}`
      if (lines.slice(i + 1, j - 1).join('\n').length > notice.length) {
        result.push(lines.slice(copied, i + 1).join('\n'), notice)
        copied = j - 1
      }
    }
    i = j
  }
  if (!copied) return output
  result.push(lines.slice(copied).join('\n'))
  return result.join('\n')
}
