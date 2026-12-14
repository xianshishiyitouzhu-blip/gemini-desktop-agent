import { basename, normalizePath } from './format'

/** What an untrusted workspace brought of its own that was not given to the agent */
export interface UntrustedSummary {
  /** Rule file names, e.g. AGENTS.md */
  rules: string[]
  /** Skills folders (.agents/skills, .gemini/skills) */
  skillFolders: number
  hooks: number
  mcp: number
}

const MCP_FILES = new Set(['mcp.json', 'mcp_config.json', '.mcp.json'])

/** Only the files of this workspace (the list may still be the previous workspace's for a moment) */
export function untrustedFilesOf(files: string[], workspacePath: string | null | undefined): string[] {
  const ws = normalizePath(workspacePath).replace(/\/+$/, '').toLowerCase()
  if (!ws) return []
  return files.filter((f) => normalizePath(f).toLowerCase().startsWith(`${ws}/`))
}

export function summarizeUntrusted(files: string[]): UntrustedSummary {
  const summary: UntrustedSummary = { rules: [], skillFolders: 0, hooks: 0, mcp: 0 }
  for (const file of files) {
    const name = basename(file)
    const lower = name.toLowerCase()
    if (lower === 'hooks.json') summary.hooks++
    else if (MCP_FILES.has(lower)) summary.mcp++
    else if (lower.endsWith('.md')) summary.rules.push(name)
    else summary.skillFolders++
  }
  return summary
}

/** e.g. "规则文件（AGENTS.md、GEMINI.md）、技能和自动运行的 hooks" */
export function describeUntrusted(files: string[]): string {
  const s = summarizeUntrusted(files)
  const parts: string[] = []
  if (s.rules.length > 0) {
    const shown = s.rules.slice(0, 3).join('、')
    parts.push(`规则文件（${shown}${s.rules.length > 3 ? ` 等 ${s.rules.length} 个` : ''}）`)
  }
  if (s.skillFolders > 0) parts.push('技能')
  if (s.hooks > 0) parts.push('自动运行的 hooks')
  if (s.mcp > 0) parts.push('MCP 服务配置')
  if (parts.length <= 1) return parts.join('')
  const head = parts.slice(0, -1).join('、')
  const last = parts[parts.length - 1]!
  // A space between "和" and a Latin word next to it, as in "hooks 和 MCP"
  return `${head}${/[A-Za-z0-9]$/.test(head) ? ' ' : ''}和${/^[A-Za-z0-9]/.test(last) ? ' ' : ''}${last}`
}
