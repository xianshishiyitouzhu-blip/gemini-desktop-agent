import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowDown,
  Blocks,
  Compass,
  FileText,
  Globe,
  Loader2,
  Monitor,
  Network,
  RotateCcw,
  ShieldAlert,
  X
} from 'lucide-react'
import { useTranscriptWindow } from './useTranscriptWindow'
import type { TaskBudget } from '@shared/index'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { parseModelSpec } from '@shared/index'
import { LOGIN_UNCONFIRMED } from '@shared/webAccount'
import { basename, cx, formatElapsedSeconds } from '@renderer/lib/format'
import { BrandMark, Button, IconButton, Kbd, SparkSpinner } from '@renderer/components/common/ui'
import { TopBar } from '@renderer/components/topbar/TopBar'
import { CaptchaAlertBanner } from '@renderer/components/topbar/CaptchaAlertBanner'
import { FocusStepsBar } from './FocusStepsBar'
import { ChatMessageItem } from './ChatMessageItem'
import { PendingApprovalCard } from './PendingApprovalCard'
import { PendingQuestionCard } from './PendingQuestionCard'
import { Composer } from './Composer'
import { WorkspaceTrustBanner } from './WorkspaceTrustBanner'
import { QuoteSelectionButton } from './QuoteSelection'

function isAuthRelatedErrorMessage(errText: string): boolean {
  return /auth|unauthenticated|login|sign[\s-]?in|cookie|session|未登录|认证|登录|账号|captcha|验证|人机|风控|无可用.*账号|no.*ready.*account/i.test(
    errText
  )
}

const TRANSCRIPT_WIDTH = 'max-w-[768px]'

/* ------------------------------------------------------------------ */
/* Running indicator: ✻ spinner + shimmer verb + elapsed + Esc hint    */
/* ------------------------------------------------------------------ */

const RunningIndicator: React.FC<{ startedAt?: number; phase: string; budget?: TaskBudget }> = ({ startedAt, phase, budget }) => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const left = budget ? Math.max(0, Math.ceil((budget.startedAtMs + budget.maxMinutes * 60_000 - now) / 60_000)) : 0
  const elapsedSec = startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0

  return (
    <div className="flex items-center gap-2 h-7 text-[13px] gda-fade-in">
      <SparkSpinner size={15} />
      <span className="gda-shimmer-text font-medium">{phase}</span>
      <span className="text-fg-4 text-[12px] tabular-nums">
        {startedAt ? `${formatElapsedSeconds(elapsedSec)} · ` : ''}
        {budget && (
          <span title="本次任务的网页发送预算，包含自动续做；不是 Google 剩余额度。"
            className={budget.webSends >= budget.maxWebSends * 0.8 || left <= 2 ? 'text-amber-500' : ''}>
            网页 {budget.webSends}/{budget.maxWebSends} 次 · 剩 {left} 分钟 ·{' '}
          </span>
        )}
        <Kbd className="mx-0.5">Esc</Kbd> 中断
      </span>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Empty-session hero                                                  */
/* ------------------------------------------------------------------ */

const SuggestionChip: React.FC<{ icon: React.ReactNode; label: string; onClick: () => void }> = ({
  icon,
  label,
  onClick
}) => (
  <button
    type="button"
    onClick={onClick}
    className="gda-suggest flex items-center gap-2.5 h-10 px-3 rounded-xl border border-line bg-main hover:bg-raised hover:border-line-strong text-left text-[13px] text-fg-2 hover:text-fg transition-colors min-w-0"
  >
    <span className="text-fg-3 shrink-0">{icon}</span>
    <span className="truncate">{label}</span>
  </button>
)

const HeroEmptyState: React.FC = () => {
  const chat = useAgentStore((s) => s.currentMode === 'chat')
  const accounts = useAgentStore((s) => s.accounts)
  const mcpServers = useAgentStore((s) => s.mcpServers)
  const skills = useAgentStore((s) => s.skills)
  const workspacePath = useAgentStore((s) => s.workspacePath)
  const setComposerDraft = useAgentStore((s) => s.setComposerDraft)
  const setMode = useAgentStore((s) => s.setMode)
  const openSettings = useAgentStore((s) => s.openSettings)
  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)

  const checkingLoginIds = useAgentStore((s) => s.checkingLoginIds)
  const readyAccount = accounts.find((a) => a.status === 'ready' && !checkingLoginIds.includes(a.id))
  const checkingMessage = checkingLoginIds.length > 0 ? '正在核对网页登录状态。'
    : accounts.some(a => a.webPending === 'controls') ? '已识别 Google 账号，正在等待网页模型菜单。'
    : accounts.some(a => a.webPending === 'login') ? '正在等待网页确认登录状态。' : undefined
  const hour = new Date().getHours()
  const greeting = hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好'

  return (
    <div className="gda-hero-wrap flex-1 min-h-0 overflow-y-auto">
      <div className="min-h-full flex flex-col items-center justify-center px-6 py-10">
        <div className="w-full max-w-[720px] flex flex-col gap-6">
          <div className="flex flex-col items-center gap-3 text-center">
            <span className="gda-hero-mark">
              <BrandMark size={34} />
            </span>
            <h1 className="gda-greet font-serif text-[30px] leading-tight tracking-[-0.01em] text-fg">
              {chat ? '和 Gemini 聊聊' : greeting + '，准备开始什么任务？'}
            </h1>
            {chat && <p className="text-[13px] text-fg-3">只发送你的消息和附件，不读取工作区，不调用本地工具。</p>}
          </div>

          <div className="flex flex-col gap-2">
            {!chat && <WorkspaceTrustBanner />}
            <Composer variant="hero" />
          </div>

          {!chat && <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <SuggestionChip
              icon={<Compass className="w-4 h-4" />}
              label="审查当前工作区架构并生成重构计划"
              onClick={() => {
                setMode('plan')
                setComposerDraft('/plan 审查当前工作区架构并生成重构实施方案：')
              }}
            />
            <SuggestionChip
              icon={<Network className="w-4 h-4" />}
              label="/swarm 启动多代理并行协作"
              onClick={() => {
                setMode('swarm')
                setComposerDraft('/swarm 启动多代理并行排查并修复当前项目中的问题：')
              }}
            />
            <SuggestionChip
              icon={<Monitor className="w-4 h-4" />}
              label="调用 windows-mcp 检查当前桌面窗口"
              onClick={() => setComposerDraft('调用 windows-mcp 检查当前桌面窗口状态')}
            />
            <SuggestionChip
              icon={<Blocks className="w-4 h-4" />}
              label="管理本机 MCP 与 Skills"
              onClick={() => openSettings('mcp')}
            />
          </div>}

          <div className="text-center text-[12.5px] text-fg-3 leading-relaxed">
            {readyAccount ? (
              <>
                已连接 Gemini 网页端
                {!chat && workspacePath && (
                  <>
                    {' '}
                    · 工作区 <span className="text-fg-2">{basename(workspacePath)}</span>
                  </>
                )}{' '}
                {!chat && <>· <span className="text-fg-2">{mcpServers.length}</span> 个 MCP 服务 ·{' '}
                <span className="text-fg-2">{skills.length}</span> 项技能</>}
              </>
            ) : checkingMessage ? (
              <span className="inline-flex flex-wrap items-center justify-center gap-1.5" role="status">
                <span>{checkingMessage}</span>
                <button type="button" className="text-accent hover:underline underline-offset-2"
                  onClick={() => openLiveViewForTarget()}>
                  查看实况 Web
                </button>
              </span>
            ) : (
              <span className="inline-flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1">
                <span>尚未连接 Google 账号。</span>
                <button
                  type="button"
                  onClick={() => openSettings('accounts')}
                  className="text-accent hover:underline underline-offset-2"
                >
                  打开账号池
                </button>
                <span>或</span>
                <button
                  type="button"
                  onClick={() => openLiveViewForTarget()}
                  className="text-accent hover:underline underline-offset-2"
                >
                  实况 Web
                </button>
                {!chat && <span>
                  登录后，即可使用本地文件编辑、PowerShell、MCP 桌面控制与{' '}
                  <code className="font-mono text-fg-2">/swarm</code> 多代理协作。
                </span>}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Main pane                                                           */
/* ------------------------------------------------------------------ */

export const ChatStreamPane: React.FC = () => {
  const activeConversationId = useAgentStore((s) => s.activeConversationId)
  const messages = useAgentStore((s) => s.messages)
  const pendingQuestion = useAgentStore((s) => s.pendingQuestion)
  const pendingApprovals = useAgentStore((s) =>
    s.activeConversationId ? s.pendingApprovalsByConv[s.activeConversationId] : undefined
  )
  const firstApproval = pendingApprovals?.[0]
  const unreadArtifactNotice = useAgentStore((s) => s.unreadArtifactNotice)
  const loadingDetail = useAgentStore((s) => s.loadingDetail)
  const runningByConv = useAgentStore((s) => s.runningByConv)
  const runErrorByConv = useAgentStore((s) => s.runErrorByConv)
  const budget = useAgentStore((s) => activeConversationId ? s.budgetByConv?.[activeConversationId] : undefined)
  const runStartedAtByConv = useAgentStore((s) => s.runStartedAtByConv)
  const createNewConversation = useAgentStore((s) => s.createNewConversation)
  const pushToast = useAgentStore((s) => s.pushToast)

  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)
  const openSettings = useAgentStore((s) => s.openSettings)
  const retryLastMessage = useAgentStore((s) => s.retryLastMessage)
  const currentModel = useAgentStore((s) => s.currentModel)
  const chat = useAgentStore((s) => s.currentMode === 'chat')
  const setModel = useAgentStore((s) => s.setModel)
  const clearRunError = useAgentStore((s) => s.clearRunError)
  const openArtifactInInspector = useAgentStore((s) => s.openArtifactInInspector)
  const dismissArtifactNotice = useAgentStore((s) => s.dismissArtifactNotice)

  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)
  const programmaticScrollGuardUntilRef = useRef<number>(0)
  const prevConvIdRef = useRef<string | null>(null)
  const prevUserIdRef = useRef<string | undefined>(undefined)

  const [stickToBottom, setStickToBottom] = useState(true)
  const previousUserMessage = useAgentStore(s => s.previousUserMessage)
  const latestUserId = useMemo(() => messages.findLast(m => m.role === 'user')?.id ?? previousUserMessage?.id,
    [messages, previousUserMessage])
  const history = useTranscriptWindow(scrollContainerRef, activeConversationId, messages, loadingDetail, latestUserId, setStickToBottom)
  const browsing = history.archived
  const isRunning = Boolean(activeConversationId && runningByConv[activeConversationId])
  const runError = activeConversationId ? runErrorByConv[activeConversationId] : undefined
  const unconfirmed = runError?.startsWith('[DELIVERY_UNCONFIRMED]') ?? false
  const pageError = runError?.startsWith('GEMINI_PAGE_ERROR:') ?? false
  const noAnswer = runError?.startsWith('GEMINI_NO_ANSWER:') ?? false
  const noToolRequest = runError?.startsWith('GEMINI_NO_TOOLS:') ?? false
  const webReason = runError?.replace(/^\[(?:DOM_CHANGED|AUTH_REQUIRED|CAPTCHA_BLOCKED|NETWORK_ERROR)\]\s*/, '') ?? ''
  const pendingLogin = webReason === LOGIN_UNCONFIRMED
  const wrongModel = webReason.startsWith('MODEL_UNAVAILABLE:')
  const wrongChat = !unconfirmed && webReason.startsWith('CHAT_CHANGED:')
  const draftProblem = !unconfirmed && /^(?:DRAFT_PRESENT|COMPOSER_CHANGED|GENERATION_BUSY):/.test(webReason)
  const modelProblem = noAnswer || noToolRequest || pageError || wrongModel
  const selectedModel = parseModelSpec(currentModel)
  const runStartedAt = activeConversationId ? runStartedAtByConv[activeConversationId] : undefined

  const isAuthError = Boolean(runError) && !unconfirmed && !modelProblem && !wrongChat && !draftProblem &&
    isAuthRelatedErrorMessage(runError ?? '')

  const hasRetryableUserMessage = !!latestUserId

  const lastAssistantId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]!.role === 'assistant') return messages[i]!.id
    }
    return null
  }, [messages])

  const lastMessageId = messages.length > 0 ? messages[messages.length - 1]!.id : null

  /** Human-readable phase for the running indicator */
  const runPhase = useMemo(() => {
    const last = messages[messages.length - 1]
    if (!last || last.role !== 'assistant') return '正在连接 Gemini…'
    const runningTool = (last.toolCalls ?? []).find((tc) => tc.status === 'running')
    if (runningTool) return `正在执行 ${runningTool.name}…`
    if ((last.thinkingText ?? '').trim() && !last.content.trim()) return '正在思考…'
    if (last.content.trim()) return '正在生成…'
    return '正在推理…'
  }, [messages])

  const streamSignature = useMemo(() => {
    if (messages.length === 0) {
      return `empty:${Boolean(runError)}:${Boolean(pendingQuestion)}`
    }
    const tailSlice = messages.slice(-2)
    const tailSig = tailSlice
      .map((m) => {
        const tcSig = (m.toolCalls ?? [])
          .map((tc) => `${tc.callId}:${tc.status}:${(tc.outputPreview ?? '').length}`)
          .join(',')
        return `${m.id}:${(m.thinkingText ?? '').length}:${m.content.length}:[${tcSig}]`
      })
      .join('|')
    return `${messages.length}:${tailSig}:${isRunning}:${Boolean(runError)}:${Boolean(pendingQuestion)}`
  }, [messages, isRunning, runError, pendingQuestion])

  const performAutoScroll = useCallback((smooth: boolean) => {
    const el = scrollContainerRef.current
    // A queued frame or ResizeObserver from the old live page may still
    // fire after the history page has mounted (especially in the background).
    if (!el || el.dataset.transcript === 'history') return
    programmaticScrollGuardUntilRef.current = Date.now() + (smooth ? 260 : 120)
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
    }
  }, [])

  useEffect(() => {
    const convChanged = prevConvIdRef.current !== activeConversationId
    const newUserTurnSent = !convChanged && !!latestUserId && latestUserId !== prevUserIdRef.current

    prevConvIdRef.current = activeConversationId
    prevUserIdRef.current = latestUserId

    if (convChanged || newUserTurnSent) {
      setStickToBottom(true)
      const raf = requestAnimationFrame(() => {
        if (!useAgentStore.getState().jumpToMessageId) performAutoScroll(newUserTurnSent)
      })
      return () => cancelAnimationFrame(raf)
    }
  }, [activeConversationId, latestUserId, performAutoScroll])

  useEffect(() => {
    if (!stickToBottom || browsing) return
    const raf = requestAnimationFrame(() => {
      performAutoScroll(false)
    })
    return () => cancelAnimationFrame(raf)
  }, [streamSignature, stickToBottom, browsing, performAutoScroll])

  // Switching pages is synchronous: a hidden/minimized Electron window can
  // defer animation frames indefinitely. Never leave a historical offset at the live tail.
  useLayoutEffect(() => {
    if (!browsing && stickToBottom && !loadingDetail) performAutoScroll(false)
  }, [browsing, activeConversationId, loadingDetail, stickToBottom, performAutoScroll])

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < -4) setStickToBottom(false)
  }

  const handleScroll = () => {
    if (browsing) return
    const el = scrollContainerRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (Date.now() < programmaticScrollGuardUntilRef.current) {
      if (distanceFromBottom <= 72 && !stickToBottom) setStickToBottom(true)
      return
    }
    if (distanceFromBottom <= 68) {
      setStickToBottom(true)
    } else if (distanceFromBottom > 110) {
      setStickToBottom(false)
    }
  }

  const scrollToBottomNow = () => {
    history.reset()
    setStickToBottom(true)
    if (!browsing) performAutoScroll(true)
  }

  const showHero = !loadingDetail && messages.length === 0 && !runError && !pendingQuestion && !firstApproval

  // The transcript also grows after the last store update (Markdown rendered at a throttled rate,
  // Mermaid diagrams, images loading): a view pinned to the bottom stays there.
  useEffect(() => {
    const el = transcriptRef.current
    if (!el || browsing || !stickToBottom || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => performAutoScroll(false))
    observer.observe(el)
    return () => observer.disconnect()
  }, [stickToBottom, browsing, showHero, loadingDetail, performAutoScroll])

  return (
    <main className="gda-pane gda-pane-main flex-1 min-w-0 h-full flex flex-col bg-main relative overflow-hidden">
      <TopBar />
      <CaptchaAlertBanner />

      {showHero ? (
        <HeroEmptyState />
      ) : (
        <>
          <div className="flex-1 min-h-0 relative flex flex-col overflow-hidden">
            <div
              ref={scrollContainerRef}
              onWheel={handleWheel}
              onScroll={handleScroll}
              data-transcript={browsing ? 'history' : 'live'}
              style={{ overflowAnchor: 'none' }}
              className="flex-1 overflow-y-auto"
            >
              <QuoteSelectionButton containerRef={scrollContainerRef} />
              <div ref={transcriptRef} className={cx(TRANSCRIPT_WIDTH, 'mx-auto px-6 pt-8 pb-8')}>
                {loadingDetail ? (
                  <div className="h-[50vh] flex items-center justify-center text-fg-3 text-[13px] gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>正在加载会话记录…</span>
                  </div>
                ) : (
                  <div className="flex flex-col gap-7">
                    {history.hasEarlier && (
                      <button type="button" data-page="older" disabled={history.busy} onClick={() => history.browse('older')}
                        className="self-center rounded-full border border-line px-4 py-1.5 text-xs text-fg-3 hover:text-fg">
                        {history.busy ? '正在加载…' : '查看更早的消息 ↑'}
                      </button>
                    )}
                    {history.shown.map((msg) => (
                      <div key={msg.id} data-message-id={msg.id}>
                        <ChatMessageItem
                          message={msg}
                          isLastAssistant={msg.id === lastAssistantId && !isRunning && !runError}
                          streaming={!browsing && isRunning && msg.id === lastMessageId}
                        />
                      </div>
                    ))}

                    {history.hasLater && (
                      <button type="button" data-page="newer" disabled={history.busy} onClick={() => history.browse('newer')}
                        className="self-center rounded-full border border-line px-4 py-1.5 text-xs text-fg-3 hover:text-fg">
                        {history.busy ? '正在加载…' : '查看后续消息 ↓'}
                      </button>
                    )}
                    {!browsing && isRunning && <RunningIndicator startedAt={runStartedAt} phase={runPhase} budget={chat ? undefined : budget} />}
                  </div>
                )}

                {/* Diagnostic error card */}
                {runError && (
                  <div className="mt-6 rounded-2xl border border-err/30 bg-err/[0.06] p-4 gda-fade-in">
                    <div className="flex items-start gap-3">
                      <span className="mt-0.5 w-7 h-7 rounded-lg bg-err/15 text-err flex items-center justify-center shrink-0">
                        {isAuthError ? <ShieldAlert className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="text-[13.5px] font-medium text-fg">
                          {noToolRequest ? '文件操作未执行' : noAnswer ? '模型未回答本轮问题' : pageError ? 'Gemini 网页生成失败' : wrongModel ? '网页未确认所选模型' :
                            wrongChat ? '原网页对话不可用' : draftProblem ? '请先核对网页输入框' :
                            unconfirmed ? '发送状态待核对' : pendingLogin ? '网页账号状态待确认' : isAuthError ? 'Google 账号尚未登录或需完成验证' : '执行中断 · 运行异常'}
                        </div>
                        {modelProblem ? (
                          <p className="text-[12.5px] text-fg-2 leading-relaxed">
                            {noToolRequest ? '网页没有发出本地工具请求。可新建 Agent 任务，指定目标文件后再试。' :
                              noAnswer ? 'Gemini 网页返回了通用答复，原文已保留。' :
                              pageError ? runError.slice('GEMINI_PAGE_ERROR:'.length).trim() :
                                webReason.slice('MODEL_UNAVAILABLE:'.length).trim()}
                            {' '}
                            当前选择：{selectedModel.pillLabel}。切换模型不会自动重发。
                          </p>
                        ) : unconfirmed ? (
                          <p className="text-[12.5px] text-fg-2 leading-relaxed">
                            Gemini 可能已经收到上一条消息。为避免重复执行，已停止自动重试。请先查看网页记录，确认没有收到再重新发送。
                          </p>
                        ) : wrongChat || draftProblem || isAuthError ? (
                          <p className="text-[12.5px] text-fg-2 leading-relaxed">
                            {wrongChat
                              ? '已停止，未将这条消息发往其他聊天。请在实况 Web 核对原对话；如需另开对话，请手动补充背景。'
                              : webReason.replace(/^(?:AUTH_REQUIRED|DRAFT_PRESENT|COMPOSER_CHANGED|GENERATION_BUSY):\s*/, '')}
                          </p>
                        ) : (
                          <div className="font-mono text-[12px] text-err/90 break-all leading-relaxed">{runError}</div>
                        )}
                        {isAuthError && !webReason.includes('「检测」') && (
                          <p className="text-[12px] text-fg-3 leading-relaxed pt-0.5">
                            在右侧「实况 Web」中完成登录或验证，点击「检测」。确认账号就绪后再点「重试」，不会自动重发。
                          </p>
                        )}
                        <div className="flex flex-wrap items-center gap-2 pt-2">
                          {modelProblem && selectedModel.baseModel !== '4-hydrogen' && (
                            <Button disabled={isRunning} onClick={() => setModel('4-hydrogen@low')}
                              title="只更改当前模型，不发送消息或附件">
                              切到 Hydrogen Low
                            </Button>
                          )}
                          {(unconfirmed || modelProblem || wrongChat || draftProblem) && (
                            <Button variant="primary" icon={<Globe className="w-3.5 h-3.5" />}
                              onClick={() => openLiveViewForTarget()}>
                              打开实况 Web 核对
                            </Button>
                          )}
                          {wrongChat && chat && (
                            <Button disabled={isRunning || loadingDetail}
                              title="不转发原对话、附件或草稿"
                              onClick={() => void createNewConversation({ mode: 'chat' })
                                .catch(() => pushToast('error', '新建聊天失败，已保留原对话。'))}>
                              新建空白聊天
                            </Button>
                          )}
                          {isAuthError && (
                            <>
                              <Button
                                variant="primary"
                                icon={<Globe className="w-3.5 h-3.5" />}
                                onClick={() => openLiveViewForTarget()}
                              >
                                打开实况 Web 登录
                              </Button>
                              <Button onClick={() => openSettings('accounts')}>账号池配置</Button>
                            </>
                          )}
                          {!unconfirmed && hasRetryableUserMessage && (
                            <Button
                              disabled={isRunning}
                              icon={<RotateCcw className="w-3.5 h-3.5" />}
                              onClick={() => void retryLastMessage()}
                              title="重新发送最后一条消息"
                            >
                              {modelProblem ? '用 ' + selectedModel.pillLabel + ' 重试' : '重试'}
                            </Button>
                          )}
                        </div>
                      </div>
                      <IconButton size="sm" onClick={() => clearRunError()} title="关闭提示">
                        <X className="w-4 h-4" />
                      </IconButton>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Floating stack: artifact notice + jump to bottom */}
            <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex flex-col items-center gap-2 px-6">
              {unreadArtifactNotice && (
                <div className="pointer-events-auto flex items-center gap-2 pl-3 pr-1.5 h-9 rounded-full bg-pop border border-line-strong gda-shadow text-[12.5px] text-fg gda-pop-in">
                  <FileText className="w-3.5 h-3.5 text-accent shrink-0" />
                  <span className="max-w-[280px] truncate">
                    <span className="text-fg-3">{unreadArtifactNotice.requestFeedback ? '新计划待审阅 · ' : '新工件 · '}</span>
                    <span className="font-medium">{unreadArtifactNotice.title}</span>
                  </span>
                  <Button size="xs" variant="primary" onClick={() => openArtifactInInspector(unreadArtifactNotice.id)}>
                    查看
                  </Button>
                  <button
                    type="button"
                    onClick={dismissArtifactNotice}
                    className="w-6 h-6 rounded-full inline-flex items-center justify-center text-fg-4 hover:text-fg hover:bg-fg/[0.07]"
                    title="忽略提示"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {!stickToBottom && messages.length > 0 && (
                <button
                  type="button"
                  data-page="latest"
                  onClick={scrollToBottomNow}
                  className="pointer-events-auto inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-pop border border-line-strong gda-shadow text-[12px] text-fg-2 hover:text-fg transition-colors gda-pop-in"
                >
                  {isRunning && <SparkSpinner size={12} />}
                  <span>{isRunning ? '正在输出 · 回到底部' : '回到底部'}</span>
                  <ArrowDown className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Bottom dock: question card, steps tray, composer */}
          <div className="shrink-0 px-6 pb-3 pt-1">
            <div className={cx(TRANSCRIPT_WIDTH, 'mx-auto flex flex-col gap-2')}>
              {firstApproval && (
                <PendingApprovalCard
                  request={firstApproval}
                  queuedCount={(pendingApprovals?.length ?? 1) - 1}
                />
              )}
              {pendingQuestion && <PendingQuestionCard request={pendingQuestion} />}
              <FocusStepsBar />
              {!chat && <WorkspaceTrustBanner />}
              <Composer variant="dock" />
            </div>
          </div>
        </>
      )}
    </main>
  )
}
