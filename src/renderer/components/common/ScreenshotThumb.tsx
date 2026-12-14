import React from 'react'
import { ImageIcon, PenLine } from 'lucide-react'
import { resolveAttachmentImageSrc } from '@renderer/lib/ipcClient'
import { cx } from '@renderer/lib/format'
import { useAgentStore } from '@renderer/store/useAgentStore'

function fileNameOf(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/**
 * A screenshot taken by the agent or a page check: click opens it full size, the pen button
 * opens it for marking up and sending back to the agent.
 */
export const ScreenshotThumb: React.FC<{
  path: string
  className?: string
  /** Shown on hover */
  title?: string
}> = ({ path, className, title }) => {
  const openFileExternal = useAgentStore((s) => s.openFileExternal)
  const openImageAnnotator = useAgentStore((s) => s.openImageAnnotator)
  const attachmentPreviewByPath = useAgentStore((s) => s.attachmentPreviewByPath)
  const src = resolveAttachmentImageSrc(
    { filePath: path, mimeType: 'image/png', displayName: fileNameOf(path) },
    attachmentPreviewByPath
  )
  return (
    <div className={cx('group/thumb relative shrink-0', className ?? 'w-[148px] h-[92px]')}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          void openFileExternal(path)
        }}
        title={title ?? `打开截图：${path}`}
        className="block w-full h-full overflow-hidden rounded-lg border border-line bg-sunken hover:border-line-strong transition-colors"
      >
        {src ? (
          <img src={src} alt={fileNameOf(path)} className="w-full h-full object-cover object-top" />
        ) : (
          <span className="w-full h-full flex flex-col items-center justify-center gap-1 text-fg-4 text-[10.5px] px-1.5">
            <ImageIcon className="w-4 h-4" />
            <span className="truncate max-w-full">{fileNameOf(path)}</span>
          </span>
        )}
      </button>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          openImageAnnotator({ filePath: path })
        }}
        title="在图上标记要改的地方，发给 Agent"
        className="absolute top-1 right-1 inline-flex items-center gap-1 h-6 px-1.5 rounded-md bg-black/60 text-white text-[11px] opacity-0 group-hover/thumb:opacity-100 focus:opacity-100 transition-opacity"
      >
        <PenLine className="w-3 h-3" />
        标记
      </button>
    </div>
  )
}
