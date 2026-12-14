import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  Blocks,
  BookOpen,
  ChevronDown,
  ClipboardPaste,
  Compass,
  FileText,
  Globe,
  Loader2,
  Minimize2,
  Monitor,
  Network,
  Paperclip,
  PenLine,
  Plus,
  SquarePen,
  Target,
  UploadCloud,
  Users,
  X
} from 'lucide-react'
import type { AttachmentPayload, SlashCommandMode } from '@shared/index'
import {
  inferMimeTypeFromFileName,
  resolveAttachmentImageSrc,
  resolveDroppedFilePath
} from '@renderer/lib/ipcClient'
import { MODE_CYCLE, useAgentStore } from '@renderer/store/useAgentStore'
import { basename, cx } from '@renderer/lib/format'
import { ModelEffortSelector } from '@renderer/components/topbar/ModelEffortSelector'
import { BranchChip } from '@renderer/components/chat/BranchControls'
import { FolderChip } from '@renderer/components/chat/FolderControls'
import { useMentionMenu } from '@renderer/components/chat/MentionMenu'
import { MODE_META, webPendingLabel } from '@renderer/components/common/modes'
import {
  Kbd,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSurface,
  StatusDot,
  useDropdown,
  useOverlayGuard
} from '@renderer/components/common/ui'

type ImmediateAction = 'compact' | 'mcp' | 'skills' | 'new' | 'accounts' | 'live'

interface SlashCompletionItem {
  command: string
  insertText: string
  title: string
  description: string
  icon: React.ReactNode
  immediateAction?: ImmediateAction
}

const SLASH_COMMANDS: SlashCompletionItem[] = [
  {
    command: '/swarm',
    insertText: '/swarm ',
    title: '/swarm',
    description: '启动多账号并发 Swarm 协作集群（Coordinator + 并行 Workers）',
    icon: <Network className="w-4 h-4" />
  },
  {
    command: '/goal',
    insertText: '/goal ',
    title: '/goal',
    description: '长程自主闭环模式，持续推进直至目标达成',
    icon: <Target className="w-4 h-4" />
  },
  {
    command: '/plan',
    insertText: '/plan ',
    title: '/plan',
    description: '先输出结构化实施方案 Artifact，审批后执行',
    icon: <Compass className="w-4 h-4" />
  },
  {
    command: '/compact',
    insertText: '/compact',
    title: '/compact',
    description: '压缩当前会话上下文历史，释放窗口配额',
    icon: <Minimize2 className="w-4 h-4" />,
    immediateAction: 'compact'
  },
  {
    command: '/mcp',
    insertText: '/mcp',
    title: '/mcp',
    description: '管理 MCP Server（启停 windows-mcp 等桌面服务）',
    icon: <Blocks className="w-4 h-4" />,
    immediateAction: 'mcp'
  },
  {
    command: '/skills',
    insertText: '/skills',
    title: '/skills',
    description: '浏览并检索 ~/.gemini/config 继承的 Skills',
    icon: <BookOpen className="w-4 h-4" />,
    immediateAction: 'skills'
  },
  {
    command: '/new',
    insertText: '/new',
    title: '/new',
    description: '新建一个空白会话',
    icon: <SquarePen className="w-4 h-4" />,
    immediateAction: 'new'
  },
  {
    command: '/accounts',
    insertText: '/accounts',
    title: '/accounts',
    description: '打开 Google 账号池与防封策略设置',
    icon: <Users className="w-4 h-4" />,
    immediateAction: 'accounts'
  },
  {
    command: '/live',
    insertText: '/live',
    title: '/live',
    description: '打开实况 Gemini Web 视图（登录 / 人机验证）',
    icon: <Globe className="w-4 h-4" />,
    immediateAction: 'live'
  }
]

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
      } else {
        reject(new Error('无法读取剪贴板图片数据'))
      }
    }
    reader.onerror = () => reject(reader.error ?? new Error('读取文件数据失败'))
    reader.readAsDataURL(blob)
  })
}

function hasFileTransfer(dt: DataTransfer | null): boolean {
  if (!dt) return false
  return Array.from(dt.types).includes('Files')
}

function fileExt(name: string): string {
  const idx = name.lastIndexOf('.')
  return idx >= 0 ? name.slice(idx + 1).toUpperCase() : 'FILE'
}

const ImageLightbox: React.FC<{ src: string; name: string; onClose: () => void }> = ({
  src,
  name,
  onClose
}) => {
  useOverlayGuard(true)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/80 backdrop-blur-sm flex items-center justify-center p-8 gda-fade-in"
      onClick={onClose}
    >
      <div className="relative max-w-5xl max-h-[88vh] flex flex-col items-center gap-3" onClick={(e) => e.stopPropagation()}>
        <img
          src={src}
          alt={name}
          className="max-w-full max-h-[80vh] object-contain rounded-xl border border-white/15 shadow-2xl"
        />
        <div className="flex items-center gap-3 px-3.5 h-8 rounded-full bg-black/60 border border-white/15 text-[12px] text-white/90">
          <span className="font-mono">{name}</span>
          <button type="button" onClick={onClose} className="text-white/60 hover:text-white">
            关闭 (Esc)
          </button>
        </div>
      </div>
    </div>
  )
}

const ModePicker: React.FC = () => {
  const currentMode = useAgentStore((s) => s.currentMode)
  const setMode = useAgentStore((s) => s.setMode)
  const hasConversation = useAgentStore((s) => Boolean(s.activeConversationId))
  const { open, toggle, close, rootRef } = useDropdown<HTMLDivElement>()
  const meta = MODE_META[currentMode]
  // One click flips between fast and plan; from swarm or goal it goes back to fast
  const flipTo: SlashCommandMode = currentMode === 'normal' ? 'plan' : 'normal'
  const highlighted = currentMode !== 'normal'

  return (
    <div ref={rootRef} className="relative">
      <div
        className={cx(
          'inline-flex items-center h-7 rounded-lg text-[12.5px] transition-colors',
          highlighted ? 'text-accent bg-accent/10' : open ? 'bg-fg/[0.08] text-fg' : 'text-fg-2'
        )}
      >
        <button
          type="button"
          data-mode-toggle={currentMode}
          onClick={() => setMode(flipTo)}
          title={`现在是「${meta.label}」：${meta.hint}。\n点一下切到「${MODE_META[flipTo].label}」${
            hasConversation ? '，当前对话立即生效' : ''
          }（Shift+Tab 依次切换全部模式）`}
          className={cx(
            'inline-flex items-center gap-1.5 h-7 pl-2 pr-1.5 rounded-l-lg transition-colors',
            highlighted ? 'hover:bg-accent/15' : 'hover:text-fg hover:bg-fg/[0.06]'
          )}
        >
          {meta.icon}
          <span>{meta.label}</span>
        </button>
        <button
          type="button"
          onClick={toggle}
          title="全部模式"
          aria-label="全部模式"
          className={cx(
            'inline-flex items-center h-7 pl-0.5 pr-1.5 rounded-r-lg transition-colors',
            highlighted ? 'hover:bg-accent/15' : 'hover:text-fg hover:bg-fg/[0.06]'
          )}
        >
          <ChevronDown className={cx('w-3 h-3 opacity-60 transition-transform', open && 'rotate-180')} />
        </button>
      </div>
      {open && (
        <MenuSurface placement="top-start" width={290}>
          <MenuLabel right={<Kbd>Shift Tab</Kbd>}>执行模式</MenuLabel>
          {MODE_CYCLE.map((mode) => (
            <MenuItem
              key={mode}
              icon={MODE_META[mode].icon}
              label={
                <span className="flex items-center gap-2">
                  {MODE_META[mode].label}
                  {mode !== 'normal' && (
                    <span className="font-mono text-[11px] text-fg-4">{MODE_META[mode].short}</span>
                  )}
                </span>
              }
              description={MODE_META[mode].hint}
              selected={currentMode === mode}
              onClick={() => {
                setMode(mode)
                close()
              }}
            />
          ))}
        </MenuSurface>
      )}
    </div>
  )
}

export interface ComposerProps {
  variant?: 'dock' | 'hero'
}

export const Composer: React.FC<ComposerProps> = ({ variant = 'dock' }) => {
  const chat = useAgentStore((s) => s.currentMode === 'chat')
  const loading = useAgentStore((s) => s.loadingDetail)
  const preparingBranch = useAgentStore(s => !!s.activeConversationId && s.preparingBranchIds.includes(s.activeConversationId))
  const checkingModel = useAgentStore(s => !!s.activeConversationId && s.checkingModelIds.includes(s.activeConversationId))
  const waitingForWeb = useAgentStore(s => Boolean(s.activeConversationId && s.preflightByConv[s.activeConversationId]))
  const preparing = preparingBranch || checkingModel
  const computer = useAgentStore((s) => s.computer)
  const setInspectorTab = useAgentStore((s) => s.setInspectorTab)
  const composerDraft = useAgentStore((s) => s.composerDraft)
  const pendingAttachments = useAgentStore((s) => s.pendingAttachments)
  const attachmentPreviewByPath = useAgentStore((s) => s.attachmentPreviewByPath)
  const activeConversationId = useAgentStore((s) => s.activeConversationId)
  const runningByConv = useAgentStore((s) => s.runningByConv)
  const messages = useAgentStore((s) => s.messages)
  const previousUserMessage = useAgentStore((s) => s.previousUserMessage)
  const accounts = useAgentStore((s) => s.accounts)
  const checkingLoginIds = useAgentStore(s => s.checkingLoginIds)
  const checkingLogin = checkingLoginIds.length > 0
  const pendingWeb = webPendingLabel(accounts)
  const captchaAlerts = useAgentStore((s) => s.captchaAlerts)

  const setComposerDraft = useAgentStore((s) => s.setComposerDraft)
  const pickAttachments = useAgentStore((s) => s.pickAttachments)
  const addAttachments = useAgentStore((s) => s.addAttachments)
  const pasteClipboardImages = useAgentStore((s) => s.pasteClipboardImages)
  const removeAttachment = useAgentStore((s) => s.removeAttachment)
  const openImageAnnotator = useAgentStore((s) => s.openImageAnnotator)
  const sendMessage = useAgentStore((s) => s.sendMessage)
  const abortCurrentConversation = useAgentStore((s) => s.abortCurrentConversation)
  const compactCurrentConversation = useAgentStore((s) => s.compactCurrentConversation)
  const openEcosystemModal = useAgentStore((s) => s.openEcosystemModal)
  const openSettings = useAgentStore((s) => s.openSettings)
  const openLiveViewForTarget = useAgentStore((s) => s.openLiveViewForTarget)
  const createNewConversation = useAgentStore((s) => s.createNewConversation)
  const setMode = useAgentStore((s) => s.setMode)
  const cycleMode = useAgentStore((s) => s.cycleMode)
  const pushToast = useAgentStore((s) => s.pushToast)

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const dragDepthRef = useRef(0)
  const composerFocusTick = useAgentStore((s) => s.composerFocusTick)
  const mention = useMentionMenu({ textareaRef, draft: chat ? '' : composerDraft, setDraft: setComposerDraft })
  const plusMenu = useDropdown<HTMLDivElement>()

  const [selectedSlashIdx, setSelectedSlashIdx] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [isDraggingOver, setIsDraggingOver] = useState(false)
  const [ingestingMedia, setIngestingMedia] = useState(false)
  const [lightboxPreview, setLightboxPreview] = useState<{ src: string; name: string } | null>(null)

  const isRunning = Boolean(activeConversationId && runningByConv[activeConversationId])
  const isHero = variant === 'hero'
  const readyCount = accounts.filter((a) => a.status === 'ready' && !checkingLoginIds.includes(a.id)).length
  const hasCaptcha = captchaAlerts.length > 0 || accounts.some((a) => a.status === 'captcha_required')

  // Auto-grow the textarea with its content
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const minH = isHero ? 72 : 44
    const nextHeight = Math.max(minH, Math.min(isHero ? 260 : 220, el.scrollHeight))
    el.style.height = `${nextHeight}px`
  }, [composerDraft, isHero])

  // Focus the composer on conversation switch
  useEffect(() => {
    requestAnimationFrame(() => textareaRef.current?.focus())
  }, [activeConversationId])

  // Something was added to the draft from elsewhere (a quote): focus, caret at the end
  useEffect(() => {
    if (!composerFocusTick) return
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
      el.scrollTop = el.scrollHeight
    })
  }, [composerFocusTick])

  const matchingSlashItems = useMemo(() => {
    if (chat || slashDismissed) return []
    const match = /^\/([a-zA-Z-]*)$/.exec(composerDraft)
    if (!match) return []
    const prefix = `/${match[1]!.toLowerCase()}`
    return SLASH_COMMANDS.filter((item) => item.command.startsWith(prefix))
  }, [composerDraft, slashDismissed, chat])

  const showSlashPopup = matchingSlashItems.length > 0
  useOverlayGuard(showSlashPopup)

  const focusTextarea = () => requestAnimationFrame(() => textareaRef.current?.focus())

  const applySlashItem = (item: SlashCompletionItem) => {
    switch (item.immediateAction) {
      case 'compact':
        setComposerDraft('')
        void compactCurrentConversation()
        return
      case 'mcp':
        setComposerDraft('')
        openEcosystemModal('mcp')
        return
      case 'skills':
        setComposerDraft('')
        openEcosystemModal('skills')
        return
      case 'new':
        setComposerDraft('')
        void createNewConversation()
        return
      case 'accounts':
        setComposerDraft('')
        openSettings('accounts')
        return
      case 'live':
        setComposerDraft('')
        openLiveViewForTarget()
        return
      default:
        break
    }
    if (item.command === '/swarm') setMode('swarm')
    if (item.command === '/goal') setMode('goal')
    if (item.command === '/plan') setMode('plan')

    setComposerDraft(item.insertText)
    setSlashDismissed(false)
    focusTextarea()
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    if (!chat && mention.onKeyDown(e)) return

    if (showSlashPopup) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSelectedSlashIdx((i) => (i + 1) % matchingSlashItems.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSelectedSlashIdx((i) => (i - 1 + matchingSlashItems.length) % matchingSlashItems.length)
        return
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault()
        const picked = matchingSlashItems[Math.min(selectedSlashIdx, matchingSlashItems.length - 1)]
        if (picked) applySlashItem(picked)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setSlashDismissed(true)
        return
      }
    }

    if (!chat && e.key === 'Tab' && e.shiftKey) {
      e.preventDefault()
      cycleMode()
      return
    }

    if (e.key === 'Escape' && isRunning) {
      e.preventDefault()
      void abortCurrentConversation()
      return
    }

    // Recall the last prompt when the composer is empty (shell-style history)
    if (e.key === 'ArrowUp' && !composerDraft && pendingAttachments.length === 0) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user' && m.content.trim()) ?? previousUserMessage
      if (lastUser) {
        e.preventDefault()
        setComposerDraft(lastUser.content)
      }
      return
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!e.repeat && !isRunning && !ingestingMedia && !loading && !preparing) {
        void sendMessage()
      }
    }
  }

  const ingestClipboardImageBlobs = async (blobs: Blob[], names: string[] = []) => {
    setIngestingMedia(true)
    try {
      const payloads: Array<{ dataUrl: string; suggestedName?: string }> = []
      const nowTag = new Date()
        .toISOString()
        .replace(/[-:T.Z]/g, '')
        .slice(0, 14)

      for (let i = 0; i < blobs.length; i++) {
        const blob = blobs[i]!
        const dataUrl = await readBlobAsDataUrl(blob)
        const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
        const given = names[i]
        const rawName =
          given && given !== 'image.png'
            ? given
            : `screenshot_${nowTag}${blobs.length > 1 ? `_${i + 1}` : ''}.${ext}`
        payloads.push({ dataUrl, suggestedName: rawName })
      }

      if (useAgentStore.getState().activeConversationId === activeConversationId) await pasteClipboardImages(payloads)
    } catch (err) {
      pushToast('error', `粘贴截图解析失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setIngestingMedia(false)
    }
  }

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? [])
    const imageItems = items.filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    if (imageItems.length === 0) return

    const blobs: File[] = []
    for (const item of imageItems) {
      const f = item.getAsFile()
      if (f) blobs.push(f)
    }
    if (blobs.length === 0) return

    e.preventDefault()

    const accompanyingText = e.clipboardData.getData('text/plain')
    if (accompanyingText && accompanyingText.trim().length > 0) {
      const el = textareaRef.current
      if (el) {
        const start = el.selectionStart ?? composerDraft.length
        const end = el.selectionEnd ?? composerDraft.length
        setComposerDraft(composerDraft.slice(0, start) + accompanyingText + composerDraft.slice(end))
      } else {
        setComposerDraft(composerDraft ? `${composerDraft}\n${accompanyingText}` : accompanyingText)
      }
    }

    await ingestClipboardImageBlobs(
      blobs,
      blobs.map((b) => b.name)
    )
  }

  const pasteFromSystemClipboard = async () => {
    plusMenu.close()
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
        throw new Error('unsupported')
      }
      const clipItems = await navigator.clipboard.read()
      const blobs: Blob[] = []
      for (const item of clipItems) {
        const imgType = item.types.find((t) => t.startsWith('image/'))
        if (imgType) blobs.push(await item.getType(imgType))
      }
      if (blobs.length === 0) {
        pushToast('info', '剪贴板中没有图片，可直接在输入框中按 Ctrl+V 粘贴截图')
        return
      }
      await ingestClipboardImageBlobs(blobs)
    } catch {
      pushToast('info', '无法直接读取剪贴板，请在输入框中按 Ctrl+V 粘贴截图')
    } finally {
      focusTextarea()
    }
  }

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    dragDepthRef.current += 1
    setIsDraggingOver(true)
  }

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    e.dataTransfer.dropEffect = 'copy'
    if (!isDraggingOver) setIsDraggingOver(true)
  }

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDraggingOver(false)
  }

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFileTransfer(e.dataTransfer)) return
    e.preventDefault()
    e.stopPropagation()
    dragDepthRef.current = 0
    setIsDraggingOver(false)

    const droppedFiles = Array.from(e.dataTransfer.files ?? [])
    if (droppedFiles.length === 0) return

    setIngestingMedia(true)
    try {
      const localItems: AttachmentPayload[] = []
      const fallbackImages: Array<{ dataUrl: string; suggestedName?: string }> = []

      for (const file of droppedFiles) {
        const diskPath = resolveDroppedFilePath(file)
        if (diskPath) {
          localItems.push({
            filePath: diskPath,
            mimeType: inferMimeTypeFromFileName(file.name || diskPath, file.type),
            displayName: file.name || basename(diskPath)
          })
        } else if (file.type.startsWith('image/')) {
          const dataUrl = await readBlobAsDataUrl(file)
          fallbackImages.push({ dataUrl, suggestedName: file.name || `dropped_${Date.now()}.png` })
        }
      }

      if (useAgentStore.getState().activeConversationId !== activeConversationId) return
      if (localItems.length > 0) addAttachments(localItems)
      if (fallbackImages.length > 0) await pasteClipboardImages(fallbackImages)

      if (localItems.length === 0 && fallbackImages.length === 0) {
        pushToast('warning', '未能获取拖入文件的本地路径，请点击「+」选择文件')
      }
    } catch (err) {
      pushToast('error', `拖拽添加附件失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setIngestingMedia(false)
      focusTextarea()
    }
  }

  const canSend = !loading && !preparing && !ingestingMedia && (composerDraft.trim().length > 0 || pendingAttachments.length > 0)

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={(e) => void handleDrop(e)}
      className="relative"
    >
      {lightboxPreview && (
        <ImageLightbox
          src={lightboxPreview.src}
          name={lightboxPreview.name}
          onClose={() => setLightboxPreview(null)}
        />
      )}

      {!chat && mention.popup}

      {/* Slash command autocomplete */}
      {showSlashPopup && (
        <div className="absolute left-0 right-0 bottom-full mb-2 rounded-xl border border-line bg-pop gda-shadow overflow-hidden z-40 gda-pop-in">
          <div className="px-3 h-8 flex items-center justify-between text-[11.5px] text-fg-3 border-b border-line">
            <span className="font-medium">命令</span>
            <span className="flex items-center gap-1.5">
              <Kbd>↑↓</Kbd> 选择 <Kbd>Enter</Kbd> 应用 <Kbd>Esc</Kbd> 关闭
            </span>
          </div>
          <div className="p-1 max-h-[320px] overflow-y-auto">
            {matchingSlashItems.map((item, idx) => {
              const active = idx === Math.min(selectedSlashIdx, matchingSlashItems.length - 1)
              return (
                <button
                  key={item.command}
                  type="button"
                  onMouseEnter={() => setSelectedSlashIdx(idx)}
                  onClick={() => applySlashItem(item)}
                  className={cx(
                    'w-full flex items-center gap-3 px-2.5 py-2 rounded-lg text-left transition-colors',
                    active ? 'bg-fg/[0.07]' : ''
                  )}
                >
                  <span className={cx('shrink-0', active ? 'text-accent' : 'text-fg-3')}>{item.icon}</span>
                  <span className="font-mono text-[12.5px] text-fg w-[88px] shrink-0">{item.title}</span>
                  <span className="text-[12px] text-fg-3 truncate">{item.description}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      <div
        data-dragging={isDraggingOver ? '' : undefined}
        className={cx(
          'gda-composer relative rounded-[18px] border bg-raised transition-[border-color,box-shadow]',
          isDraggingOver
            ? 'border-accent ring-4 ring-accent/15'
            : 'border-line-strong focus-within:border-fg-4 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_6px_24px_rgb(0_0_0/0.08)]'
        )}
      >
        {isDraggingOver && (
          <div className="absolute inset-0 z-20 rounded-[inherit] bg-raised/95 border-2 border-dashed border-accent/60 flex flex-col items-center justify-center gap-1.5 pointer-events-none">
            <UploadCloud className="w-6 h-6 text-accent" />
            <span className="text-[12.5px] font-medium text-fg">松开即可添加截图、图片、PDF 或源码文件</span>
          </div>
        )}

        {/* Attachments */}
        {(pendingAttachments.length > 0 || ingestingMedia) && (
          <div className="px-3 pt-3 flex flex-wrap items-end gap-2">
            {pendingAttachments.map((att) => {
              const isImg = att.mimeType.startsWith('image/')
              const thumbSrc = isImg ? resolveAttachmentImageSrc(att, attachmentPreviewByPath) : null

              if (isImg && thumbSrc) {
                return (
                  <div key={att.filePath} className="group relative" title={att.displayName}>
                    <button
                      type="button"
                      onClick={() => setLightboxPreview({ src: thumbSrc, name: att.displayName })}
                      className="block w-[60px] h-[60px] rounded-xl overflow-hidden border border-line bg-sunken"
                    >
                      <img src={thumbSrc} alt={att.displayName} className="w-full h-full object-cover" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeAttachment(att.filePath)}
                      className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-fg text-main flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shadow"
                      title="移除"
                    >
                      <X className="w-3 h-3" strokeWidth={2.6} />
                    </button>
                    <button
                      type="button"
                      onClick={() => openImageAnnotator({ filePath: att.filePath, replacesAttachment: true })}
                      className="absolute bottom-1 left-1/2 -translate-x-1/2 inline-flex items-center gap-0.5 h-5 px-1.5 rounded-md bg-black/60 text-white text-[10.5px] opacity-0 group-hover:opacity-100 transition-opacity"
                      title="在图上标记要改的地方"
                    >
                      <PenLine className="w-3 h-3" />
                      标记
                    </button>
                  </div>
                )
              }

              return (
                <div
                  key={att.filePath}
                  className="group relative flex items-center gap-2 h-[60px] pl-2 pr-3 rounded-xl border border-line bg-sunken max-w-[220px]"
                  title={att.filePath}
                >
                  <span className="w-9 h-10 rounded-md bg-fg/[0.06] border border-line flex flex-col items-center justify-center shrink-0">
                    <FileText className="w-4 h-4 text-fg-3" />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[12px] text-fg truncate">{att.displayName}</span>
                    <span className="block text-[10.5px] text-fg-4 font-mono">{fileExt(att.displayName)}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => removeAttachment(att.filePath)}
                    className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-fg text-main flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shadow"
                    title="移除"
                  >
                    <X className="w-3 h-3" strokeWidth={2.6} />
                  </button>
                </div>
              )
            })}

            {ingestingMedia && (
              <div className="flex items-center gap-1.5 h-[60px] px-3 rounded-xl border border-dashed border-line text-[12px] text-fg-3">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>导入中…</span>
              </div>
            )}
          </div>
        )}

        {/* Textarea */}
        <div className="px-4 pt-3">
          <textarea
            ref={textareaRef}
            rows={isHero ? 3 : 1}
            value={composerDraft}
            onChange={(e) => {
              setSlashDismissed(false)
              setSelectedSlashIdx(0)
              setComposerDraft(e.target.value)
              if (!chat) mention.syncCaret(e.target)
            }}
            onSelect={(e) => { if (!chat) mention.syncCaret(e.currentTarget) }}
            onKeyDown={handleKeyDown}
            onPaste={(e) => void handlePaste(e)}
            placeholder={
              isRunning
                ? '可以继续输入，回复结束后按 Enter 发送…'
                : chat ? '问问 Gemini…'
                : isHero
                  ? '描述你要完成的任务，粘贴截图，输入 / 调用命令，@ 提到文件或对话…'
                  : '回复 Agent，输入 / 调用命令，@ 提到文件或对话…'
            }
            className="w-full bg-transparent text-[14.5px] leading-[1.6] text-fg placeholder:text-fg-4 outline-none resize-none overflow-y-auto"
          />
        </div>

        {/* Toolbar */}
        <div className="flex items-center justify-between gap-2 px-2 pb-2 pt-1">
          <div className="flex items-center gap-0.5 min-w-0">
            <div ref={plusMenu.rootRef} className="relative">
              <button
                type="button"
                onClick={plusMenu.toggle}
                className={cx(
                  'w-8 h-8 rounded-lg inline-flex items-center justify-center transition-colors',
                  plusMenu.open ? 'bg-fg/[0.08] text-fg' : 'text-fg-3 hover:text-fg hover:bg-fg/[0.06]'
                )}
                title="添加附件与上下文"
              >
                <Plus className="w-[18px] h-[18px]" />
              </button>
              {plusMenu.open && (
                <MenuSurface placement="top-start" width={260}>
                  <MenuItem
                    icon={<Paperclip className="w-4 h-4" />}
                    label="上传文件或图片"
                    description="图片、截图、PDF、源码与文本"
                    onClick={() => {
                      plusMenu.close()
                      void pickAttachments()
                    }}
                  />
                  <MenuItem
                    icon={<ClipboardPaste className="w-4 h-4" />}
                    label="粘贴剪贴板截图"
                    shortcut="Ctrl V"
                    onClick={() => void pasteFromSystemClipboard()}
                  />
                  {!chat && <>
                  <MenuSeparator />
                  <MenuItem
                    icon={<BookOpen className="w-4 h-4" />}
                    label="引用技能…"
                    onClick={() => {
                      plusMenu.close()
                      openEcosystemModal('skills')
                    }}
                  />
                  <MenuItem
                    icon={<Blocks className="w-4 h-4" />}
                    label="MCP 服务…"
                    onClick={() => {
                      plusMenu.close()
                      openEcosystemModal('mcp')
                    }}
                  />
                  </>}
                </MenuSurface>
              )}
            </div>

            {chat ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-accent" title={MODE_META.chat.hint}>
                {MODE_META.chat.icon}普通聊天
              </span>
            ) : <>
            <ModePicker />
            <button
              type="button"
              aria-label="电脑操作"
              title={computer ? '电脑操作 · ' + computer.target.title + ' · 点此管理或停止' : '电脑操作 · 选择一个 Windows 窗口'}
              className={cx(
                'inline-flex items-center gap-1 px-2 h-7 rounded-lg text-xs whitespace-nowrap hover:bg-fg/[0.06]',
                computer ? (computer.paused ? 'text-warn bg-warn/10' : 'text-accent bg-accent/10') : 'text-fg-3'
              )}
              onClick={() => setInspectorTab('computer')}
            >
              <Monitor className="w-4 h-4" />
              <span>{computer ? (computer.paused ? '已暂停' : '已授权') : '电脑'}</span>
            </button>
            </>}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <ModelEffortSelector placement="up" align="end" />

            {isRunning ? (
              <button
                type="button"
                onClick={() => void abortCurrentConversation()}
                className="w-8 h-8 rounded-full bg-fg text-main inline-flex items-center justify-center hover:opacity-85 transition-opacity"
                title={chat ? '停止生成 (Esc)' : '停止生成与工具执行 (Esc)'}
              >
                <span className="w-[11px] h-[11px] rounded-[2px] bg-current" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!canSend}
                onClick={() => void sendMessage()}
                className={cx(
                  'gda-send w-8 h-8 rounded-full inline-flex items-center justify-center transition-colors',
                  canSend ? 'bg-accent text-on-accent hover:bg-accent-hover' : 'bg-fg/10 text-fg-4'
                )}
                title={preparingBranch ? '正在准备独立分支…' : checkingModel ? '正在核对网页模型…' : '发送 (Enter)'}
              >
                {preparing ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-[18px] h-[18px]" strokeWidth={2.4} />}
              </button>
            )}
          </div>
        </div>
      </div>

      {waitingForWeb && (checkingModel || isRunning) && (
        <div role="status" className="mt-2 flex items-center gap-2 px-2 text-[12px] leading-5 text-fg-3">
          <Loader2 aria-hidden="true" className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span>正在核对网页账号和模型，长会话可能需要两分钟以上。{checkingModel ? '核对不会发送消息。' : '本轮尚未发送，无需重复提交。'}</span>
        </div>
      )}

      {/* Footer: workspace + account health + key hints */}
      <div className="mt-2 flex items-center justify-between gap-3 px-1 text-[11.5px] text-fg-4">
        <div className="flex items-center gap-1 min-w-0">
          {!chat && <><FolderChip /><BranchChip /></>}
          <button
            type="button"
            onClick={() => {
              if (accounts.length === 1 && (accounts[0]?.status === 'unauthenticated' || hasCaptcha)) {
                openLiveViewForTarget({ accountId: accounts[0]?.id })
              } else openSettings('accounts')
            }}
            className={cx(
              'inline-flex items-center gap-1.5 h-6 px-1.5 rounded-md hover:bg-fg/[0.06] transition-colors',
              hasCaptcha ? 'text-err' : 'text-fg-3 hover:text-fg'
            )}
            title="Google 账号池"
          >
            <StatusDot tone={hasCaptcha ? 'err' : readyCount > 0 ? 'ok' : 'warn'} pulse={hasCaptcha} />
            <span>
              {hasCaptcha ? '需人工验证' : readyCount > 0 ? `${readyCount} 个账号就绪` : checkingLogin ? '正在核对登录…'
                : pendingWeb ?? '账号未登录'}
            </span>
          </button>
        </div>
        <div className="hidden sm:flex items-center gap-2 shrink-0">
          {!chat && <span>
            <Kbd>Shift Tab</Kbd> 模式
          </span>}
          <span>
            <Kbd>Enter</Kbd> 发送
          </span>
          <span>
            <Kbd>Shift Enter</Kbd> 换行
          </span>
        </div>
      </div>
    </div>
  )
}
