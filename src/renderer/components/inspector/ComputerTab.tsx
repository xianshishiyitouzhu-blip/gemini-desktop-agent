import React, { useEffect, useState } from 'react'
import { Check, Monitor, Pause, Play, RefreshCw, Square } from 'lucide-react'
import { COMPUTER_MAX_STEPS, COMPUTER_PAUSE_KEY, COMPUTER_SESSION_MINUTES, type ComputerWindow } from '@shared/index'
import { getAgentApi } from '@renderer/lib/ipcClient'
import { cx } from '@renderer/lib/format'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { Button, Kbd } from '@renderer/components/common/ui'

const time = (stamp: number) => new Date(stamp).toLocaleTimeString('zh-CN', { hour12: false })
const message = (err: unknown) => err instanceof Error ? err.message : String(err)

const WindowPicker: React.FC = () => {
  const activeId = useAgentStore((s) => s.activeConversationId)
  const running = useAgentStore((s) => !!activeId && !!s.runningByConv[activeId])
  const create = useAgentStore((s) => s.createNewConversation)
  const [windows, setWindows] = useState<ComputerWindow[]>([])
  const [selected, select] = useState('')
  const [loading, setLoading] = useState(true)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [version, refresh] = useState(0)

  useEffect(() => {
    let current = true
    setLoading(true)
    select('')
    setError('')
    void getAgentApi().computer({ action: 'list' })
      .then((items) => { if (current) setWindows(items) })
      .catch((err) => { if (current) setError(message(err)) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [version])

  const start = async () => {
    if (starting || !selected) return
    setStarting(true)
    try {
      const id = activeId ?? (await create()).id
      if (id !== useAgentStore.getState().activeConversationId) return
      await getAgentApi().computer({ action: 'start', conversationId: id, windowId: selected })
    } catch (err) {
      useAgentStore.getState().pushToast('error', message(err))
    } finally { setStarting(false) }
  }

  return (
    <div className="h-full flex flex-col gap-3 p-4 text-[13px]">
      <div className="flex items-center justify-between">
        <h2 className="font-medium text-fg">选择一个窗口</h2>
        <Button variant="ghost" size="xs" icon={<RefreshCw className="w-3.5 h-3.5" />}
          disabled={loading || starting} onClick={() => refresh((v) => v + 1)}>刷新列表</Button>
      </div>
      <div className="flex-1 min-h-0 overflow-auto space-y-1">
        {loading ? <p className="text-fg-3">正在读取本机窗口…</p>
          : error ? <p role="alert" className="text-err break-words">{error}</p>
          : !windows.length ? <p className="text-fg-3">请打开或还原一个应用窗口，然后刷新。</p>
          : windows.map((w) => (
            <button key={w.id} type="button" aria-pressed={selected === w.id} title={w.title}
              disabled={starting} onClick={() => select(w.id)}
              className={cx('w-full flex items-center text-left gap-3 p-2.5 rounded-xl border',
                selected === w.id ? 'border-accent/50 bg-accent/10' : 'border-transparent hover:bg-fg/[0.05]')}>
              <Monitor className="w-4 h-4 shrink-0 text-fg-3" />
              <span className="flex-1 min-w-0">
                <span className="block truncate text-fg">{w.title}</span>
                <span className="block truncate text-xs text-fg-3">{w.app}</span>
              </span>
              {selected === w.id && <Check className="w-4 h-4 text-accent shrink-0" />}
            </button>
          ))}
      </div>
      <div className="text-xs leading-5 text-fg-3 space-y-1 border-t border-line pt-3">
        <p>仅限当前对话，最多 {COMPUTER_SESSION_MINUTES} 分钟、{COMPUTER_MAX_STEPS} 步。每次查看或操作窗口都需你单独批准。</p>
        <p className="text-fg-2">本地预览不会上传。批准后，Agent 会把该窗口的截图和控件文字发送给 Gemini。请避开敏感内容。</p>
      </div>
      <Button variant="primary" size="md" disabled={!selected || running || starting || loading} onClick={() => void start()}>
        {running ? '等待当前任务结束' : starting ? '正在连接…' : '授权此窗口'}
      </Button>
    </div>
  )
}

export const ComputerTab: React.FC = () => {
  const session = useAgentStore((s) => s.computer)
  const mode = useAgentStore((s) => s.currentMode)
  const activeId = useAgentStore((s) => s.activeConversationId)
  const pushToast = useAgentStore((s) => s.pushToast)
  if (mode !== 'normal') return <p className="p-4 text-sm text-fg-3">请先把输入框旁的模式切换到「快速」，再选择窗口。</p>
  if (!session) return <WindowPicker key={activeId} />

  const { target, preview, paused, busy, steps, expiresAt, shortcut, activity, conversationId } = session
  const control = (action: 'pause' | 'resume' | 'stop' | 'refresh') => {
    void getAgentApi().computer({ action, conversationId }).catch((err) => pushToast('error', message(err)))
  }
  const exhausted = steps >= COMPUTER_MAX_STEPS
  return (
    <div className="h-full flex flex-col gap-3 p-4 text-[13px]">
      <div>
        <div className="flex items-center gap-2 font-medium">
          <span className={cx('w-2 h-2 rounded-full', paused ? 'bg-warn' : 'bg-accent')} />
          <span className="truncate">{target.app} · {paused ? '已暂停' : busy ? '操作中' : '已授权'}</span>
        </div>
        <p className="truncate text-xs text-fg-3 mt-1" title={target.title}>{target.title}</p>
      </div>
      <div className="flex items-center gap-2">
        <Button className="flex-1" variant="primary" disabled={paused && (busy || exhausted)}
          icon={paused ? <Play size={14} /> : <Pause size={14} />} onClick={() => control(paused ? 'resume' : 'pause')}>
          {paused ? '恢复授权' : '暂停并接管'}
        </Button>
        <Button variant="danger" icon={<Square size={13} />} onClick={() => control('stop')}>停止</Button>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto space-y-3">
        <p className="text-xs leading-5 text-fg-3">
          {exhausted ? '已达步数上限，请停止后重新授权。' : paused ? '现在由你操作。恢复授权后，发送消息让 Agent 继续。'
            : <>在聊天框发送任务。{shortcut && <>按 <Kbd>{COMPUTER_PAUSE_KEY}</Kbd> 可随时接管。</>}</>}
        </p>
        <div className="rounded-xl border border-line bg-raised overflow-hidden">
          {preview ? <img className="block w-full max-h-[40vh] object-contain" src={preview.dataUrl} alt="所选窗口最近一次截图" />
            : <p className="p-4 text-fg-3">正在获取本地预览…</p>}
          <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-fg-3">
            <span>最近截图 {preview && time(preview.time)}</span>
            <Button size="xs" variant="ghost" disabled={busy || paused} onClick={() => control('refresh')}>刷新预览</Button>
          </div>
        </div>
        <div className="flex justify-between text-xs text-fg-3">
          <span>操作记录 · {steps}/{COMPUTER_MAX_STEPS}</span>
          <span>{time(expiresAt)} 到期</span>
        </div>
        <ol aria-live="polite" className="space-y-2">
          {activity.map((item, i) => (
            <li key={i} className="flex gap-2 text-xs text-fg-2">
              <span className="tabular-nums text-fg-4">{time(item.time)}</span>
              <span className="break-words min-w-0">{item.label}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  )
}
