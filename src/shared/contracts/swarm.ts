import type { GeminiModelTier } from './transport'

export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed'
export type WorkspaceIsolationMode = 'inherit' | 'share' | 'branch'

export interface SwarmMemberRecord {
  swarmId: string
  name: string
  role: 'coordinator' | 'worker'
  addedBy: string
  model: GeminiModelTier
  state: SwarmMemberState
  workspaceMode: WorkspaceIsolationMode
  effectiveWorkspacePath: string
  branchName?: string
  accountId?: string
  geminiChatId?: string
  lastReadSeq: number
  lastPostSeq?: number
  lastPostTime?: string
  parkedOptions?: { since: number; mentionsOnly: boolean }
  createdAt: string
}

export interface BoardMessageRecord {
  seq: number
  swarmId: string
  agent: string
  text: string
  mentions: string[]
  kind: 'brief' | 'post' | 'system'
  createdAt: string
}

export interface SwarmOverviewPlan {
  goal: {
    title: string
    line: string
  }
  tasks: Record<string, string>
  threads: Array<{
    id: string
    title: string
    goal: string
    tasks: string[]
  }>
}

export interface SwarmSessionState {
  swarmId: string
  conversationId: string
  title: string
  headSeq: number
  members: SwarmMemberRecord[]
  recentMessages: BoardMessageRecord[]
  overviewPlan?: SwarmOverviewPlan
}
