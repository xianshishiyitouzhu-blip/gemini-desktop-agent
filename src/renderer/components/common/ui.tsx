import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Check, X } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { cx } from '@renderer/lib/format'

/* ------------------------------------------------------------------ */
/* Overlay guard: hides the native Live Web view while a popover shows */
/* ------------------------------------------------------------------ */

export function useOverlayGuard(active: boolean): void {
  const acquireOverlay = useAgentStore((s) => s.acquireOverlay)
  useEffect(() => {
    if (!active) return
    const release = acquireOverlay()
    return release
  }, [active, acquireOverlay])
}

/* ------------------------------------------------------------------ */
/* Dropdown                                                            */
/* ------------------------------------------------------------------ */

export function useDropdown<T extends HTMLElement = HTMLDivElement>(): {
  open: boolean
  setOpen: React.Dispatch<React.SetStateAction<boolean>>
  toggle: () => void
  close: () => void
  rootRef: React.RefObject<T | null>
} {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<T>(null)
  useOverlayGuard(open)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const toggle = useCallback(() => setOpen((v) => !v), [])
  const close = useCallback(() => setOpen(false), [])
  return { open, setOpen, toggle, close, rootRef }
}

export type MenuPlacement = 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end'

const PLACEMENT_CLASS: Record<MenuPlacement, string> = {
  'top-start': 'bottom-full left-0 mb-1.5',
  'top-end': 'bottom-full right-0 mb-1.5',
  'bottom-start': 'top-full left-0 mt-1.5',
  'bottom-end': 'top-full right-0 mt-1.5'
}

export const MenuSurface: React.FC<{
  placement?: MenuPlacement
  width?: number | string
  className?: string
  children: React.ReactNode
}> = ({ placement = 'bottom-start', width = 240, className, children }) => (
  <div
    role="menu"
    style={{ width }}
    className={cx(
      'absolute z-50 rounded-xl border border-line bg-pop gda-shadow p-1 gda-pop-in select-none',
      PLACEMENT_CLASS[placement],
      className
    )}
  >
    {children}
  </div>
)

export const MenuLabel: React.FC<{ children: React.ReactNode; right?: React.ReactNode }> = ({
  children,
  right
}) => (
  <div className="px-2.5 pt-1.5 pb-1 flex items-center justify-between gap-2 text-[11px] font-medium text-fg-3">
    <span>{children}</span>
    {right}
  </div>
)

export const MenuSeparator: React.FC = () => <div className="my-1 h-px bg-line" />

export const MenuItem: React.FC<{
  icon?: React.ReactNode
  label: React.ReactNode
  description?: React.ReactNode
  shortcut?: string
  selected?: boolean
  danger?: boolean
  disabled?: boolean
  active?: boolean
  onClick?: () => void
  onMouseEnter?: () => void
}> = ({
  icon,
  label,
  description,
  shortcut,
  selected,
  danger,
  disabled,
  active,
  onClick,
  onMouseEnter
}) => (
  <button
    type="button"
    role="menuitem"
    disabled={disabled}
    onClick={onClick}
    onMouseEnter={onMouseEnter}
    className={cx(
      'w-full flex items-start gap-2.5 px-2.5 py-1.5 rounded-lg text-left transition-colors disabled:opacity-40',
      active ? 'bg-fg/[0.07]' : 'hover:bg-fg/[0.06]',
      danger ? 'text-err' : 'text-fg'
    )}
  >
    {icon !== undefined && (
      <span className={cx('mt-[2px] shrink-0 w-4 flex justify-center', danger ? 'text-err' : 'text-fg-3')}>
        {icon}
      </span>
    )}
    <span className="min-w-0 flex-1">
      <span className="block text-[13px] leading-5 truncate">{label}</span>
      {description && (
        <span className="block text-[11.5px] leading-4 text-fg-3 mt-0.5">{description}</span>
      )}
    </span>
    {shortcut && <Kbd className="mt-0.5">{shortcut}</Kbd>}
    {selected && <Check className="w-4 h-4 mt-0.5 text-accent shrink-0" />}
  </button>
)

/* ------------------------------------------------------------------ */
/* Buttons & chips                                                     */
/* ------------------------------------------------------------------ */

export const IconButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & {
    active?: boolean
    size?: 'sm' | 'md'
    badge?: React.ReactNode
    dot?: 'accent' | 'warn' | 'err' | 'ok'
  }
>(({ active, size = 'md', badge, dot, className, children, ...rest }, ref) => (
  <button
    ref={ref}
    type="button"
    {...rest}
    className={cx(
      'relative inline-flex items-center justify-center rounded-lg transition-colors disabled:opacity-40 shrink-0',
      size === 'sm' ? 'h-7 min-w-7 px-1.5' : 'h-8 min-w-8 px-2',
      active ? 'bg-fg/[0.09] text-fg' : 'text-fg-3 hover:text-fg hover:bg-fg/[0.06]',
      className
    )}
  >
    {children}
    {badge !== undefined && badge !== null && badge !== 0 && badge !== '' && (
      <span className="ml-1 text-[11px] font-mono tabular-nums text-fg-3">{badge}</span>
    )}
    {dot && (
      <span
        className={cx(
          'absolute top-1 right-1 w-1.5 h-1.5 rounded-full',
          dot === 'accent' && 'bg-accent',
          dot === 'warn' && 'bg-warn',
          dot === 'err' && 'bg-err',
          dot === 'ok' && 'bg-ok'
        )}
      />
    )}
  </button>
))
IconButton.displayName = 'IconButton'

export const Button: React.FC<
  React.ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'inverse'
    size?: 'xs' | 'sm' | 'md'
    icon?: React.ReactNode
  }
> = ({ variant = 'secondary', size = 'sm', icon, className, children, ...rest }) => (
  <button
    type="button"
    {...rest}
    className={cx(
      'inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition-colors whitespace-nowrap disabled:opacity-45 shrink-0',
      size === 'xs' && 'h-6 px-2 text-[11.5px]',
      size === 'sm' && 'h-7 px-2.5 text-[12.5px]',
      size === 'md' && 'h-8 px-3.5 text-[13px]',
      variant === 'primary' && 'gda-btn-primary bg-accent text-on-accent hover:bg-accent-hover',
      variant === 'inverse' && 'bg-fg text-main hover:opacity-90',
      variant === 'secondary' &&
        'border border-line bg-raised text-fg hover:border-line-strong hover:bg-fg/[0.04]',
      variant === 'ghost' && 'text-fg-2 hover:text-fg hover:bg-fg/[0.06]',
      variant === 'danger' && 'border border-err/30 bg-err/10 text-err hover:bg-err/15',
      className
    )}
  >
    {icon}
    {children}
  </button>
)

export const Kbd: React.FC<{ children: React.ReactNode; className?: string }> = ({
  children,
  className
}) => (
  <kbd
    className={cx(
      'inline-flex items-center h-[18px] px-1.5 rounded-[5px] border border-line bg-fg/[0.04] font-sans text-[10.5px] text-fg-3 leading-none whitespace-nowrap',
      className
    )}
  >
    {children}
  </kbd>
)

export const Chip: React.FC<{
  tone?: 'neutral' | 'accent' | 'ok' | 'warn' | 'err' | 'info'
  mono?: boolean
  className?: string
  title?: string
  children: React.ReactNode
}> = ({ tone = 'neutral', mono, className, title, children }) => (
  <span
    title={title}
    className={cx(
      'inline-flex items-center gap-1 h-[20px] px-1.5 rounded-md text-[11px] leading-none whitespace-nowrap border',
      mono && 'font-mono',
      tone === 'neutral' && 'bg-fg/[0.05] border-line text-fg-2',
      tone === 'accent' && 'bg-accent/10 border-accent/25 text-accent',
      tone === 'ok' && 'bg-ok/10 border-ok/25 text-ok',
      tone === 'warn' && 'bg-warn/10 border-warn/25 text-warn',
      tone === 'err' && 'bg-err/10 border-err/25 text-err',
      tone === 'info' && 'bg-info/10 border-info/25 text-info',
      className
    )}
  >
    {children}
  </span>
)

export const StatusDot: React.FC<{
  tone: 'ok' | 'warn' | 'err' | 'idle' | 'accent' | 'info'
  pulse?: boolean
  className?: string
}> = ({ tone, pulse, className }) => (
  <span
    className={cx(
      'inline-block w-1.5 h-1.5 rounded-full shrink-0',
      tone === 'ok' && 'bg-ok',
      tone === 'warn' && 'bg-warn',
      tone === 'err' && 'bg-err',
      tone === 'idle' && 'bg-fg-4',
      tone === 'accent' && 'bg-accent',
      tone === 'info' && 'bg-info',
      pulse && 'animate-pulse',
      className
    )}
  />
)

/* ------------------------------------------------------------------ */
/* Claude-style glyph spinner (✻ cycling asterisk)                    */
/* ------------------------------------------------------------------ */

const SPINNER_FRAMES = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢']

export const SparkSpinner: React.FC<{ className?: string; size?: number }> = ({
  className,
  size = 14
}) => {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setFrame((f) => (f + 1) % SPINNER_FRAMES.length), 110)
    return () => clearInterval(t)
  }, [])
  return (
    <span
      aria-hidden
      style={{
        fontSize: size,
        width: size,
        height: size,
        lineHeight: `${size}px`,
        fontFamily: '"Segoe UI Symbol", "Segoe UI", sans-serif'
      }}
      className={cx('inline-flex items-center justify-center text-accent shrink-0', className)}
    >
      {SPINNER_FRAMES[frame]}
    </span>
  )
}

/** Brand mark: a four-point spark in the accent colour. */
export const BrandMark: React.FC<{ size?: number; className?: string }> = ({
  size = 18,
  className
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    className={cx('text-accent shrink-0', className)}
    aria-hidden
  >
    <path
      fill="currentColor"
      d="M12 1.5c.5 4.9 1.9 7.6 3.6 8.9 1.7 1.3 3.9 1.6 6.9 1.6-3 0-5.2.3-6.9 1.6-1.7 1.3-3.1 4-3.6 8.9-.5-4.9-1.9-7.6-3.6-8.9C6.7 12.3 4.5 12 1.5 12c3 0 5.2-.3 6.9-1.6C10.1 9.1 11.5 6.4 12 1.5Z"
    />
  </svg>
)

/* ------------------------------------------------------------------ */
/* Switch & segmented control                                          */
/* ------------------------------------------------------------------ */

export const Switch: React.FC<{
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
  title?: string
}> = ({ checked, onChange, disabled, title }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    title={title}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={cx(
      'relative inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full transition-colors disabled:opacity-40',
      checked ? 'bg-accent' : 'bg-fg/20'
    )}
  >
    <span
      className={cx(
        'inline-block h-[14px] w-[14px] rounded-full bg-white shadow transition-transform',
        checked ? 'translate-x-[16px]' : 'translate-x-[2px]'
      )}
    />
  </button>
)

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  size = 'sm'
}: {
  value: T
  options: Array<{ value: T; label: React.ReactNode; title?: string }>
  onChange: (v: T) => void
  size?: 'sm' | 'md'
}): React.ReactElement {
  return (
    <div className="inline-flex items-center p-0.5 rounded-lg bg-fg/[0.05] border border-line">
      {options.map((opt) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={cx(
              'inline-flex items-center gap-1.5 rounded-md transition-colors',
              size === 'sm' ? 'h-6 px-2 text-[12px]' : 'h-7 px-3 text-[12.5px]',
              active ? 'bg-raised text-fg shadow-sm' : 'text-fg-3 hover:text-fg'
            )}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Dialog shell                                                        */
/* ------------------------------------------------------------------ */

export const DialogShell: React.FC<{
  open: boolean
  onClose: () => void
  className?: string
  align?: 'center' | 'top'
  children: React.ReactNode
}> = ({ open, onClose, className, align = 'center', children }) => {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  return (
    <div
      className={cx(
        'fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex justify-center p-6 gda-fade-in',
        align === 'center' ? 'items-center' : 'items-start pt-[12vh]'
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className={cx(
          'rounded-2xl border border-line bg-main gda-shadow overflow-hidden gda-pop-in',
          className
        )}
      >
        {children}
      </div>
    </div>
  )
}

export const CloseButton: React.FC<{ onClick: () => void; title?: string }> = ({
  onClick,
  title = '关闭'
}) => (
  <IconButton size="sm" onClick={onClick} title={title}>
    <X className="w-4 h-4" />
  </IconButton>
)

/* ------------------------------------------------------------------ */
/* Empty state                                                         */
/* ------------------------------------------------------------------ */

export const EmptyState: React.FC<{
  icon: React.ReactNode
  title: string
  children?: React.ReactNode
  action?: React.ReactNode
}> = ({ icon, title, children, action }) => (
  <div className="h-full min-h-[220px] flex flex-col items-center justify-center px-8 py-10 text-center">
    <div className="w-10 h-10 rounded-xl bg-fg/[0.05] border border-line flex items-center justify-center text-fg-3 mb-3">
      {icon}
    </div>
    <p className="text-[13.5px] font-medium text-fg">{title}</p>
    {children && (
      <div className="mt-1.5 text-[12.5px] text-fg-3 leading-relaxed max-w-[300px]">{children}</div>
    )}
    {action && <div className="mt-4">{action}</div>}
  </div>
)

export const SectionLabel: React.FC<{
  children: React.ReactNode
  right?: React.ReactNode
  className?: string
}> = ({ children, right, className }) => (
  <div className={cx('flex items-center justify-between gap-2 text-[11.5px] font-medium text-fg-3', className)}>
    <span className="flex items-center gap-1.5">{children}</span>
    {right}
  </div>
)
