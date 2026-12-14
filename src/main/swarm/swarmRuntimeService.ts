import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type {
  BoardMessageRecord,
  GeminiModelTier,
  RegisteredTool,
  SwarmMemberRecord,
  SwarmOverviewPlan,
  SwarmSessionState,
  ToolExecutionContext,
  ToolResultPayload,
  WorkspaceIsolationMode
} from '@shared/index'
import { generateSessionNonce } from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import type { GitWorktreeManager } from './worktreeManager'

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/

const SUGGESTED_SWARM_MODELS: Array<{ id: GeminiModelTier; displayName: string }> = [
  { id: '4-carbon@high', displayName: '4 Carbon · High (Code & complex work)' },
  { id: '4-carbon@medium', displayName: '4 Carbon · Medium' },
  { id: '4-neon@high', displayName: '4 Neon · High (Deeper analysis)' },
  { id: '4-neon@medium', displayName: '4 Neon · Medium' },
  { id: '4-hydrogen@medium', displayName: '4 Hydrogen · Medium (Everyday help)' },
  { id: '4-hydrogen@low', displayName: '4 Hydrogen · Low (Fast and efficient)' },
  { id: 'auto', displayName: 'Auto (Adapts to your needs)' }
]

export interface ISwarmWorkerRunnerDelegate {
  launchOrWakeSwarmMember(opts: {
    conversationId: string
    swarmId: string
    memberName: string
    wakeupPrompt: string
    forkFromMember?: string
  }): void

  releaseMemberResources(opts: {
    conversationId: string
    swarmId: string
    memberName: string
  }): Promise<void>

  hasActiveBackgroundTasks(conversationId: string): boolean
}

export function extractBoardMentions(text: string): string[] {
  const found = new Set<string>()
  const re = /(?:^|[^a-zA-Z0-9_.-])@([a-z0-9][a-z0-9_-]{0,23})/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    found.add(m[1].toLowerCase())
  }
  return Array.from(found)
}

function doesMessageAddressMember(
  msg: BoardMessageRecord,
  memberName: string,
  mentionsOnly: boolean
): boolean {
  if (msg.agent === memberName) return false
  if (!mentionsOnly) return true
  if (msg.mentions.includes('all') || msg.mentions.includes(memberName)) return true

  // Numbered group prefix support: e.g. @reviewer wakes reviewer-1, reviewer-2
  const groupMatch = /^([a-z0-9_-]+)-\d+$/.exec(memberName)
  if (groupMatch && msg.mentions.includes(groupMatch[1])) {
    return true
  }
  return false
}

export class SwarmRuntimeService {
  private readonly bus = new EventEmitter()
  private watchdogTimer?: NodeJS.Timeout
  private readonly idleParkSinceMs = new Map<string, number>()
  private runnerDelegate?: ISwarmWorkerRunnerDelegate

  constructor(
    private readonly store: SqliteStore,
    private readonly worktreeManager: GitWorktreeManager,
    private readonly callbacks?: {
      onSwarmUpdated?: (swarm: SwarmSessionState) => void
      onBoardMessage?: (message: BoardMessageRecord) => void
    }
  ) {
    this.bus.setMaxListeners(100)
    this.startDeadlockWatchdog()
  }

  public setRunnerDelegate(delegate: ISwarmWorkerRunnerDelegate): void {
    this.runnerDelegate = delegate
  }

  public dispose(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = undefined
    }
    this.bus.removeAllListeners()
  }

  public ensureSwarmForConversation(opts: {
    conversationId: string
    title?: string
    workspacePath: string
    coordinatorModel: GeminiModelTier
  }): SwarmSessionState {
    const conv = this.store.getConversationInternal(opts.conversationId)
    if (conv?.summary.swarmId) {
      const existing = this.store.getSwarmSessionState(conv.summary.swarmId)
      if (existing) return existing
    }

    const swarmId = `swarm_${randomUUID().slice(0, 10)}`
    const title = opts.title || conv?.summary.title || 'Swarm Session'

    this.store.createSwarmSession({
      swarmId,
      conversationId: opts.conversationId,
      title
    })

    this.store.upsertSwarmMember({
      swarmId,
      name: 'coordinator',
      role: 'coordinator',
      addedBy: 'system',
      model: opts.coordinatorModel,
      state: 'working',
      workspaceMode: 'inherit',
      effectiveWorkspacePath: resolve(opts.workspacePath),
      sessionNonce: conv?.sessionNonce ?? generateSessionNonce(6),
      lastReadSeq: 0,
      createdAt: new Date().toISOString()
    })

    this.store.updateConversation(opts.conversationId, {
      swarmId,
      mode: 'swarm'
    })

    const state = this.store.getSwarmSessionState(swarmId)!
    this.callbacks?.onSwarmUpdated?.(state)
    return state
  }

  public async refreshOverviewPlanFromDisk(
    swarmId: string,
    workspaceRoot: string
  ): Promise<SwarmOverviewPlan | undefined> {
    const planFile = join(resolve(workspaceRoot), '.system_generated', 'swarm', 'plan.json')
    if (!existsSync(planFile)) return undefined
    try {
      const raw = await readFile(planFile, 'utf8')
      const parsed = JSON.parse(raw) as SwarmOverviewPlan
      if (parsed && typeof parsed === 'object' && parsed.goal && parsed.tasks && Array.isArray(parsed.threads)) {
        this.store.updateSwarmOverviewPlan(swarmId, parsed)
        const nextState = this.store.getSwarmSessionState(swarmId)
        if (nextState) this.callbacks?.onSwarmUpdated?.(nextState)
        return parsed
      }
    } catch {
      // ignore invalid plan.json
    }
    return undefined
  }

  public setMemberWorkingState(
    swarmId: string,
    memberName: string,
    state: SwarmMemberRecord['state'],
    extra?: Partial<Pick<SwarmMemberRecord, 'accountId' | 'geminiChatId' | 'parkedOptions'>>
  ): void {
    const current = this.store.getSwarmMember(swarmId, memberName)
    if (!current || current.state === 'killed') return

    this.store.upsertSwarmMember({
      ...current,
      state,
      accountId: extra?.accountId !== undefined ? extra.accountId : current.accountId,
      geminiChatId: extra?.geminiChatId !== undefined ? extra.geminiChatId : current.geminiChatId,
      parkedOptions: state === 'waiting' ? extra?.parkedOptions ?? current.parkedOptions : undefined
    })

    const full = this.store.getSwarmSessionState(swarmId)
    if (full) this.callbacks?.onSwarmUpdated?.(full)
  }

  /**
   * Detaches a member from its Gemini chat (context compaction): its next turn bootstraps a fresh
   * chat under `sessionNonce`. Members keep their own chat id and nonce, so resetting only the
   * conversation record would leave them on the old chat.
   */
  public resetMemberChatSession(swarmId: string, memberName: string, sessionNonce: string): void {
    const current = this.store.getSwarmMember(swarmId, memberName)
    if (!current || current.state === 'killed') return

    this.store.upsertSwarmMember({
      ...current,
      geminiChatId: undefined,
      sessionNonce
    })

    const full = this.store.getSwarmSessionState(swarmId)
    if (full) this.callbacks?.onSwarmUpdated?.(full)
  }

  /** Moves a member onto another model; it applies from the member's next session acquire. */
  public setMemberModel(swarmId: string, memberName: string, model: GeminiModelTier): void {
    const current = this.store.getSwarmMember(swarmId, memberName)
    if (!current || current.state === 'killed' || current.model === model) return

    this.store.upsertSwarmMember({ ...current, model })

    const full = this.store.getSwarmSessionState(swarmId)
    if (full) this.callbacks?.onSwarmUpdated?.(full)
  }

  public postToBoard(opts: {
    swarmId: string
    conversationId: string
    senderAgent: string
    text: string
    kind: 'brief' | 'post' | 'system'
    workspaceRoot: string
  }): BoardMessageRecord {
    const mentions = extractBoardMentions(opts.text)
    const msg = this.store.appendBoardMessage({
      swarmId: opts.swarmId,
      agent: opts.senderAgent,
      text: opts.text,
      mentions,
      kind: opts.kind
    })

    // Reset deadlock idle timer on new board activity
    this.idleParkSinceMs.delete(opts.swarmId)

    void this.refreshOverviewPlanFromDisk(opts.swarmId, opts.workspaceRoot)

    this.callbacks?.onBoardMessage?.(msg)
    const fullState = this.store.getSwarmSessionState(opts.swarmId)
    if (fullState) this.callbacks?.onSwarmUpdated?.(fullState)

    // Wake any parked members whose wait criteria match this post
    const members = this.store.listSwarmMembers(opts.swarmId)
    for (const member of members) {
      if (member.state !== 'waiting' && member.state !== 'stopped') continue
      const parked = member.parkedOptions ?? { since: member.lastReadSeq, mentionsOnly: true }
      if (msg.seq <= parked.since) continue
      if (doesMessageAddressMember(msg, member.name, parked.mentionsOnly)) {
        this.wakeParkedMember(opts.conversationId, opts.swarmId, member.name, parked.since)
      }
    }

    return msg
  }

  private wakeParkedMember(
    conversationId: string,
    swarmId: string,
    memberName: string,
    sinceSeq: number
  ): void {
    const member = this.store.getSwarmMember(swarmId, memberName)
    if (!member || member.state === 'killed' || member.state === 'working') return

    const missedMessages = this.store.readBoardMessages({
      swarmId,
      since: sinceSeq,
      limit: 100
    })
    const headSeq = this.store.getSwarmHeadSeq(swarmId)

    this.store.upsertSwarmMember({
      ...member,
      state: 'working',
      lastReadSeq: Math.max(member.lastReadSeq, headSeq),
      parkedOptions: undefined
    })

    const fullState = this.store.getSwarmSessionState(swarmId)
    if (fullState) this.callbacks?.onSwarmUpdated?.(fullState)

    const formattedBoard = missedMessages
      .map((m) => `[#${m.seq}] ${m.agent} (${m.createdAt}):\n${m.text}`)
      .join('\n\n')

    const wakeupPrompt = [
      `[Swarm Board Wakeup for @${memberName} — new messages since #${sinceSeq}, board head is #${headSeq}]`,
      formattedBoard
    ].join('\n\n')

    this.runnerDelegate?.launchOrWakeSwarmMember({
      conversationId,
      swarmId,
      memberName,
      wakeupPrompt
    })
  }

  private startDeadlockWatchdog(): void {
    this.watchdogTimer = setInterval(() => {
      const conversations = this.store.listConversations()
      for (const conv of conversations) {
        if (!conv.swarmId) continue
        const swarm = this.store.getSwarmSessionState(conv.swarmId)
        if (!swarm) continue

        const alive = swarm.members.filter((m) => m.state !== 'killed')
        if (alive.length <= 1) continue

        // Only trigger watchdog when workers still exist and EVERY alive member is waiting
        const hasActiveWorkers = alive.some((m) => m.role === 'worker')
        const allWaiting = alive.every((m) => m.state === 'waiting')
        const hasBgTasks = this.runnerDelegate?.hasActiveBackgroundTasks(conv.id) ?? false

        if (hasActiveWorkers && allWaiting && !hasBgTasks) {
          const firstSeen = this.idleParkSinceMs.get(swarm.swarmId)
          if (!firstSeen) {
            this.idleParkSinceMs.set(swarm.swarmId, Date.now())
          } else if (Date.now() - firstSeen >= 15_000) {
            this.idleParkSinceMs.delete(swarm.swarmId)
            this.postToBoard({
              swarmId: swarm.swarmId,
              conversationId: conv.id,
              senderAgent: 'watchdog',
              text: `@coordinator [Swarm Watchdog] All ${alive.length} active swarm members have been parked in waiting state for >15s with no running background tasks (board head #${swarm.headSeq}). Inspect roster status or unblock waiting workers.`,
              kind: 'system',
              workspaceRoot: conv.workspacePath
            })
          }
        } else {
          this.idleParkSinceMs.delete(swarm.swarmId)
        }
      }
    }, 5_000)
  }

  public createSwarmTools(): RegisteredTool[] {
    const swarmTool: RegisteredTool = {
      name: 'swarm',
      source: 'builtin',
      tier: 'core',
      description:
        "Manage the multi-agent swarm on the shared board: 'status', 'models', 'add' worker(s), 'model' switch, 'merge' isolated share/branch worktree changes back to main workspace (set dryRun=true to preview diff), 'kill' finished worker, or 'title'.",
      parametersJsonSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['status', 'models', 'add', 'model', 'merge', 'kill', 'title']
          },
          name: {
            type: 'string',
            description: 'Roster name of worker (lowercase a-z, 0-9, -, _ up to 24 chars).'
          },
          brief: {
            type: 'string',
            description: 'Public assignment brief for action="add".'
          },
          workspace: {
            type: 'string',
            enum: ['inherit', 'share', 'branch'],
            description: 'Workspace isolation mode for action="add" (default "inherit").'
          },
          model: {
            type: 'string',
            description: 'Optional GeminiModelTier override.'
          },
          n: {
            type: 'integer',
            description: 'Optional number of homogeneous copies (<name>-1 .. <name>-n).'
          },
          tasks: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional sharded slice targets (<name>-1 .. <name>-k).'
          },
          fork: {
            type: 'string',
            description: 'Optional member name whose conversation summary to fork from.'
          },
          dryRun: {
            type: 'boolean',
            description:
              'For action="merge": if true, preview changed files and diff stats without modifying the target workspace (default false).'
          },
          title: {
            type: 'string',
            description: 'Swarm title when action="title" (coordinator only).'
          }
        },
        required: ['action']
      },
      execute: async (args, ctx: ToolExecutionContext): Promise<ToolResultPayload> => {
        const conv = this.store.getConversationInternal(ctx.conversationId)
        if (!conv) {
          return { ok: false, outputText: 'Error: Conversation not found.' }
        }

        const swarmState = this.ensureSwarmForConversation({
          conversationId: ctx.conversationId,
          workspacePath: conv.summary.workspacePath,
          coordinatorModel: conv.summary.model
        })
        const swarmId = swarmState.swarmId
        const action = String(args.action ?? '')

        if (action === 'models') {
          return {
            ok: true,
            outputText: JSON.stringify({ models: SUGGESTED_SWARM_MODELS }, null, 2)
          }
        }

        if (action === 'status') {
          await this.refreshOverviewPlanFromDisk(swarmId, conv.summary.workspacePath)
          const latest = this.store.getSwarmSessionState(swarmId)!
          return {
            ok: true,
            outputText: JSON.stringify(
              {
                title: latest.title,
                swarmId: latest.swarmId,
                head: latest.headSeq,
                members: latest.members
              },
              null,
              2
            )
          }
        }

        if (action === 'title') {
          if (ctx.agentName !== 'coordinator' && ctx.agentName !== 'primary') {
            return {
              ok: false,
              outputText: 'Error: Only coordinator can change the swarm title.'
            }
          }
          const newTitle = String(args.title ?? '').trim()
          if (!newTitle) return { ok: false, outputText: 'Error: title cannot be empty.' }
          this.store.updateSwarmTitle(swarmId, newTitle)
          const updated = this.store.getSwarmSessionState(swarmId)!
          this.callbacks?.onSwarmUpdated?.(updated)
          return { ok: true, outputText: `Updated swarm title to "${newTitle}".` }
        }

        if (action === 'add') {
          const baseName = String(args.name ?? '')
            .trim()
            .toLowerCase()
          const brief = String(args.brief ?? '').trim()
          if (!baseName || !brief) {
            return { ok: false, outputText: 'Error: name and brief are required for action="add".' }
          }
          if (
            !WORKER_NAME_RE.test(baseName) ||
            baseName === 'all' ||
            baseName === 'coordinator' ||
            baseName.startsWith('coordinator-')
          ) {
            return {
              ok: false,
              outputText: `Error: Invalid worker name "${baseName}". Must match /^[a-z0-9][a-z0-9_-]{0,23}$/ and not be "all" or "coordinator".`
            }
          }

          const wsMode: WorkspaceIsolationMode =
            args.workspace === 'share' || args.workspace === 'branch'
              ? args.workspace
              : 'inherit'
          const chosenModel: GeminiModelTier =
            typeof args.model === 'string' && args.model.trim().length > 0
              ? args.model.trim()
              : conv.summary.model

          const tasksList = Array.isArray(args.tasks)
            ? args.tasks.map((t) => String(t))
            : undefined
          const count =
            tasksList && tasksList.length > 0
              ? tasksList.length
              : typeof args.n === 'number' && args.n > 1
                ? Math.min(8, Math.floor(args.n))
                : 1

          const targets: Array<{ workerName: string; fullBrief: string }> = []
          if (count === 1 && (!tasksList || tasksList.length === 0)) {
            targets.push({ workerName: baseName, fullBrief: brief })
          } else {
            for (let i = 0; i < count; i++) {
              const wName = `${baseName}-${i + 1}`
              const sliceNote = tasksList?.[i] ? `\n\nYour dedicated shard target: ${tasksList[i]}` : ''
              targets.push({ workerName: wName, fullBrief: `${brief}${sliceNote}` })
            }
          }

          const spawnedNames: string[] = []
          for (const item of targets) {
            const existingMember = this.store.getSwarmMember(swarmId, item.workerName)
            if (existingMember && existingMember.state !== 'killed') {
              return {
                ok: false,
                outputText: `Error: Active member "${item.workerName}" already exists on the roster.`
              }
            }

            const allocated = await this.worktreeManager.allocateWorkspace({
              baseWorkspacePath: conv.summary.workspacePath,
              scopeId: swarmId,
              agentName: item.workerName,
              mode: wsMode
            })

            const headBefore = this.store.getSwarmHeadSeq(swarmId)
            const callerName = ctx.agentName === 'primary' ? 'coordinator' : ctx.agentName

            this.store.upsertSwarmMember({
              swarmId,
              name: item.workerName,
              role: 'worker',
              addedBy: callerName,
              model: chosenModel,
              state: 'working',
              workspaceMode: wsMode,
              effectiveWorkspacePath: allocated.effectiveWorkspacePath,
              branchName: allocated.branchName,
              sessionNonce: generateSessionNonce(6),
              lastReadSeq: headBefore,
              createdAt: new Date().toISOString()
            })

            const briefPost = this.postToBoard({
              swarmId,
              conversationId: ctx.conversationId,
              senderAgent: callerName,
              text: `@${item.workerName} ${item.fullBrief}`,
              kind: 'brief',
              workspaceRoot: conv.summary.workspacePath
            })

            this.store.upsertSwarmMember({
              ...this.store.getSwarmMember(swarmId, item.workerName)!,
              lastReadSeq: briefPost.seq
            })

            this.runnerDelegate?.launchOrWakeSwarmMember({
              conversationId: ctx.conversationId,
              swarmId,
              memberName: item.workerName,
              wakeupPrompt: `Your initial swarm assignment (board #${briefPost.seq} from @${callerName}):\n\n${item.fullBrief}`,
              forkFromMember: args.fork ? String(args.fork) : undefined
            })

            spawnedNames.push(item.workerName)
          }

          const latestState = this.store.getSwarmSessionState(swarmId)!
          this.callbacks?.onSwarmUpdated?.(latestState)

          return {
            ok: true,
            outputText: `Spawned worker(s): ${spawnedNames.join(', ')} (workspace=${wsMode}, model=${chosenModel}).`
          }
        }

        if (action === 'model') {
          const callerName = ctx.agentName === 'primary' ? 'coordinator' : ctx.agentName
          const targetName = args.name ? String(args.name).trim() : callerName
          const target = this.store.getSwarmMember(swarmId, targetName)
          if (!target) {
            return { ok: false, outputText: `Error: Member "${targetName}" not found.` }
          }
          if (callerName !== 'coordinator' && target.name !== callerName && target.addedBy !== callerName) {
            return {
              ok: false,
              outputText: `Error: "${callerName}" can only switch model of itself or workers it added.`
            }
          }
          const nextModel: GeminiModelTier =
            typeof args.model === 'string' && args.model.trim().length > 0
              ? args.model.trim()
              : conv.summary.model

          this.store.upsertSwarmMember({
            ...target,
            model: nextModel
          })
          const updated = this.store.getSwarmSessionState(swarmId)!
          this.callbacks?.onSwarmUpdated?.(updated)
          return {
            ok: true,
            outputText: `Switched member "${targetName}" to model "${nextModel}".`
          }
        }

        if (action === 'merge') {
          const callerName = ctx.agentName === 'primary' ? 'coordinator' : ctx.agentName
          const targetName = String(args.name ?? '').trim()
          if (!targetName || targetName === 'coordinator') {
            return {
              ok: false,
              outputText: 'Error: Specify a valid worker name for action="merge".'
            }
          }
          const target = this.store.getSwarmMember(swarmId, targetName)
          if (!target) {
            return { ok: false, outputText: `Error: Member "${targetName}" not found.` }
          }
          if (callerName !== 'coordinator' && target.addedBy !== callerName) {
            return {
              ok: false,
              outputText: `Error: "${callerName}" may only merge workers it added (or as coordinator).`
            }
          }

          // Determine target destination workspace (parent worker's workspace if helper, else main workspace)
          let destinationWorkspace = conv.summary.workspacePath
          if (callerName !== 'coordinator') {
            const callerMember = this.store.getSwarmMember(swarmId, callerName)
            if (callerMember) {
              destinationWorkspace = callerMember.effectiveWorkspacePath
            }
          }

          const dryRun = Boolean(args.dryRun)
          const mergeRes = await this.worktreeManager.mergeWorkspaceToBase({
            baseWorkspacePath: destinationWorkspace,
            effectiveWorkspacePath: target.effectiveWorkspacePath,
            branchName: target.branchName,
            workerName: targetName,
            dryRun
          })

          const fileLines =
            mergeRes.changedFiles.length > 0
              ? mergeRes.changedFiles
                  .map((f) => `  - [${f.status.toUpperCase()}] ${f.relativePath}`)
                  .join('\n')
              : '  (none)'
          const conflictBlock =
            mergeRes.conflicts.length > 0
              ? `\nConflicts (${mergeRes.conflicts.length}):\n${mergeRes.conflicts.map((c) => `  - ${c}`).join('\n')}`
              : ''
          const statBlock = mergeRes.diffSummary ? `\nDiff Summary:\n${mergeRes.diffSummary}` : ''

          return {
            ok: mergeRes.ok,
            outputText: `${mergeRes.message}\nStrategy: ${mergeRes.strategy} (dryRun=${mergeRes.dryRun})\nChanged Files (${mergeRes.changedFiles.length}):\n${fileLines}${conflictBlock}${statBlock}`
          }
        }

        if (action === 'kill') {
          const callerName = ctx.agentName === 'primary' ? 'coordinator' : ctx.agentName
          const targetName = String(args.name ?? '').trim()
          if (!targetName || targetName === 'coordinator') {
            return { ok: false, outputText: 'Error: Specify a valid worker name to kill.' }
          }
          const target = this.store.getSwarmMember(swarmId, targetName)
          if (!target) {
            return { ok: false, outputText: `Error: Member "${targetName}" not found.` }
          }
          if (callerName !== 'coordinator' && target.addedBy !== callerName) {
            return {
              ok: false,
              outputText: `Error: "${callerName}" may only kill workers it added itself.`
            }
          }

          this.store.upsertSwarmMember({
            ...target,
            state: 'killed',
            parkedOptions: undefined
          })

          await this.runnerDelegate?.releaseMemberResources({
            conversationId: ctx.conversationId,
            swarmId,
            memberName: targetName
          })

          await this.worktreeManager.cleanupWorkspace({
            baseWorkspacePath: conv.summary.workspacePath,
            effectiveWorkspacePath: target.effectiveWorkspacePath,
            mode: target.workspaceMode
          })

          const updated = this.store.getSwarmSessionState(swarmId)!
          this.callbacks?.onSwarmUpdated?.(updated)

          return {
            ok: true,
            outputText: `Permanently killed worker "${targetName}" and cleaned up its isolated resources.`
          }
        }

        return { ok: false, outputText: `Error: Unknown swarm action "${action}".` }
      }
    }

    const postMessageTool: RegisteredTool = {
      name: 'post_message',
      source: 'builtin',
      tier: 'core',
      description: 'Post a message to the shared swarm message board (use @name or @all to wake peers).',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Message content to post on the board.' }
        },
        required: ['text']
      },
      execute: async (args, ctx): Promise<ToolResultPayload> => {
        const text = String(args.text ?? '').trim()
        if (!text) return { ok: false, outputText: 'Error: text cannot be empty.' }
        const conv = this.store.getConversationInternal(ctx.conversationId)
        if (!conv) return { ok: false, outputText: 'Error: Conversation not found.' }

        const swarm = this.ensureSwarmForConversation({
          conversationId: ctx.conversationId,
          workspacePath: conv.summary.workspacePath,
          coordinatorModel: conv.summary.model
        })
        const sender = ctx.agentName === 'primary' ? 'coordinator' : ctx.agentName

        const posted = this.postToBoard({
          swarmId: swarm.swarmId,
          conversationId: ctx.conversationId,
          senderAgent: sender,
          text,
          kind: 'post',
          workspaceRoot: conv.summary.workspacePath
        })

        return {
          ok: true,
          outputText: JSON.stringify({ status: 'posted', seq: posted.seq })
        }
      }
    }

    const readBoardTool: RegisteredTool = {
      name: 'read_board',
      source: 'builtin',
      tier: 'core',
      description:
        'Read messages from the shared swarm message board, oldest first. Pass since=<lastSeenSeq> to read incremental updates.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          since: { type: 'integer', description: 'Return oldest messages strictly after this seq.' },
          limit: { type: 'integer', description: 'Max messages to return (default 20).' },
          seqs: {
            type: 'array',
            items: { type: 'integer' },
            description: 'Fetch exact message sequence numbers.'
          },
          status: { type: 'boolean', description: 'Return roster status instead of messages.' }
        }
      },
      execute: async (args, ctx): Promise<ToolResultPayload> => {
        const conv = this.store.getConversationInternal(ctx.conversationId)
        if (!conv || !conv.summary.swarmId) {
          return { ok: true, outputText: JSON.stringify({ messages: [], head: 0 }) }
        }
        const swarmId = conv.summary.swarmId
        await this.refreshOverviewPlanFromDisk(swarmId, conv.summary.workspacePath)

        if (args.status) {
          const st = this.store.getSwarmSessionState(swarmId)
          return {
            ok: true,
            outputText: JSON.stringify(
              { head: st?.headSeq ?? 0, members: st?.members ?? [] },
              null,
              2
            )
          }
        }

        const seqs = Array.isArray(args.seqs)
          ? args.seqs.map((n) => Math.floor(Number(n))).filter((n) => n > 0)
          : undefined
        const since = typeof args.since === 'number' ? Math.floor(args.since) : undefined
        const limit = typeof args.limit === 'number' ? Math.floor(args.limit) : 20

        const messages = this.store.readBoardMessages({
          swarmId,
          since,
          limit,
          seqs
        })
        const head = this.store.getSwarmHeadSeq(swarmId)

        const callerName = ctx.agentName === 'primary' ? 'coordinator' : ctx.agentName
        const member = this.store.getSwarmMember(swarmId, callerName)
        if (member && messages.length > 0) {
          const maxRead = Math.max(member.lastReadSeq, ...messages.map((m) => m.seq))
          this.store.upsertSwarmMember({
            ...member,
            lastReadSeq: maxRead
          })
        }

        return {
          ok: true,
          outputText: JSON.stringify({ messages, head }, null, 2)
        }
      }
    }

    const swarmWaitTool: RegisteredTool = {
      name: 'swarm_wait',
      source: 'builtin',
      tier: 'core',
      description:
        'Zero-cost sleep until another swarm member posts a message after `since` that mentions you (or @all). Immediately ends your current turn unless matching unread messages already arrived.',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          since: {
            type: 'integer',
            description: 'Highest board sequence number you have actually read.'
          },
          mentions_only: {
            type: 'boolean',
            description: 'Wake only when @mentioned or @all (default true).'
          }
        },
        required: ['since']
      },
      execute: async (args, ctx): Promise<ToolResultPayload> => {
        const conv = this.store.getConversationInternal(ctx.conversationId)
        if (!conv || !conv.summary.swarmId) {
          return { ok: false, outputText: 'Error: No active swarm in this conversation.' }
        }
        const swarmId = conv.summary.swarmId
        const since = typeof args.since === 'number' ? Math.max(0, Math.floor(args.since)) : 0
        const mentionsOnly = args.mentions_only !== undefined ? Boolean(args.mentions_only) : true
        const callerName = ctx.agentName === 'primary' ? 'coordinator' : ctx.agentName

        // Race-free check: did matching messages arrive after `since` while we were working?
        const newerMessages = this.store.readBoardMessages({
          swarmId,
          since,
          limit: 100
        })
        const matchingUnread = newerMessages.filter((m) =>
          doesMessageAddressMember(m, callerName, mentionsOnly)
        )

        if (matchingUnread.length > 0) {
          const head = this.store.getSwarmHeadSeq(swarmId)
          const member = this.store.getSwarmMember(swarmId, callerName)
          if (member) {
            this.store.upsertSwarmMember({
              ...member,
              lastReadSeq: Math.max(member.lastReadSeq, head),
              state: 'working',
              parkedOptions: undefined
            })
          }
          return {
            ok: true,
            outputText: [
              `New board messages arrived after #${since} before entering sleep — waking immediately (head=#${head}):`,
              JSON.stringify(newerMessages, null, 2)
            ].join('\n')
          }
        }

        // Safe to park in zero-token waiting state
        this.setMemberWorkingState(swarmId, callerName, 'waiting', {
          parkedOptions: { since, mentionsOnly }
        })

        return {
          ok: true,
          outputText: `Parked in zero-cost waiting state for messages after #${since} (mentions_only=${mentionsOnly}).`,
          uiMeta: {
            suspendAgentLoop: true
          }
        }
      }
    }

    return [swarmTool, postMessageTool, readBoardTool, swarmWaitTool]
  }
}
