/**
 * Lessons that carry over between conversations: facts about a project (its package manager, test
 * command, conventions) and the user's preferences. The agent saves them with the `remember` tool,
 * the user adds and edits them in Settings, and every new chat starts with them in its prompt.
 */

/** workspace: only for one project folder; global: for every project */
export type MemoryScope = 'workspace' | 'global'

export interface MemoryEntry {
  id: string
  scope: MemoryScope
  /** The project folder, for workspace memories */
  workspacePath: string | null
  content: string
  /** Who wrote it */
  source: 'agent' | 'user'
  createdAt: string
  updatedAt: string
}

export interface MemorySettings {
  /** Put the remembered lessons into the agent's prompt */
  useInPrompt: boolean
  /** Let the agent save lessons by itself */
  agentCanRemember: boolean
}

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  useInPrompt: true,
  agentCanRemember: true
}

/** Longest single memory: one short lesson, not a document */
export const MAX_MEMORY_CHARS = 300
/** Most memories per project folder (and for all projects) */
export const MAX_MEMORIES_PER_SCOPE = 60

/** Text that looks like a credential must never be stored in memory. */
const SECRET_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abpr]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S{6,}/i

/** Why a memory cannot be saved, or null when it can (in English for the agent, Chinese for the user). */
export function checkMemoryContent(content: string, lang: 'en' | 'zh' = 'en'): string | null {
  const text = content.trim()
  const zh = lang === 'zh'
  if (!text) return zh ? '内容是空的。' : 'The memory is empty.'
  if (text.length > MAX_MEMORY_CHARS) {
    return zh
      ? `太长了（${text.length} 个字，最多 ${MAX_MEMORY_CHARS} 个）。一条只记一件事。`
      : `The memory is too long (${text.length} characters, at most ${MAX_MEMORY_CHARS}). Save one short lesson per memory.`
  }
  if (SECRET_RE.test(text)) {
    return zh
      ? '看起来像密码、密钥或令牌，不能存进记忆。'
      : 'The memory looks like it contains a password, key or token. Never store secrets in memory.'
  }
  return null
}

/** Same lesson, ignoring case, spacing and the final full stop. */
export function sameMemoryText(a: string, b: string): boolean {
  const norm = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .replace(/[.。!！]+$/, '')
  return norm(a) === norm(b)
}
