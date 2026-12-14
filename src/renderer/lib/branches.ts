import type { ConversationSummary } from '@shared/index'

/**
 * The project folder a conversation belongs to: for one working in a branch of its own, the folder
 * the branch was cut from (its own folder is a Git worktree or copy inside the app's data)
 */
export function projectFolderOf(
  conv: Pick<ConversationSummary, 'workspacePath' | 'isolation' | 'scratch'> | null | undefined
): string {
  if (!conv || conv.scratch) return ''
  return conv.isolation?.baseWorkspacePath || conv.workspacePath || ''
}

/** The folder the composer and top bar show for a conversation: none for one without a folder */
export function shownFolderOf(conv: ConversationSummary, previous: string): string {
  if (conv.scratch) return ''
  return projectFolderOf(conv) || previous
}

/** Short label of a conversation's branch: its Git branch name, or that it works on a copy */
export function branchLabelOf(conv: Pick<ConversationSummary, 'isolation'> | null | undefined): string {
  const iso = conv?.isolation
  if (!iso) return ''
  return iso.branchName ?? '副本'
}
