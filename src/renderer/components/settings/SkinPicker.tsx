import React from 'react'
import { Check } from 'lucide-react'
import { useAgentStore } from '@renderer/store/useAgentStore'
import { SKINS_BY_MODE, modeLabel, type ResolvedTheme, type SkinMeta } from '@renderer/lib/skins'
import { cx } from '@renderer/lib/format'

const bar = (width: string, color: string, opacity: number, extra?: React.CSSProperties): React.CSSProperties => ({
  display: 'block',
  width,
  height: 3,
  borderRadius: 2,
  background: color,
  opacity,
  ...extra
})

/** A tiny drawing of the window in a style's own colours, whatever style is showing now. */
export const SkinPreview: React.FC<{ skin: SkinMeta; className?: string }> = ({ skin, className }) => {
  const p = skin.preview
  const islands = Boolean(p.islands)
  const pane: React.CSSProperties = islands ? { borderRadius: 5, border: `1px solid ${p.line}` } : {}
  return (
    <div className={cx('relative overflow-hidden rounded-lg', className)} style={{ background: p.shell }}>
      <div
        className="absolute flex"
        style={islands ? { inset: '9px 5px 5px', gap: 4 } : { inset: 0 }}
      >
        <div
          className="flex flex-col gap-[5px] p-[7px]"
          style={{ width: '30%', background: p.side, borderRight: islands ? undefined : `1px solid ${p.line}`, ...pane }}
        >
          <span style={{ width: 9, height: 9, borderRadius: 3, background: p.accent, marginBottom: 2 }} />
          <span style={bar('82%', p.text, 0.24)} />
          <span style={bar('64%', p.text, 0.16)} />
          <span style={bar('72%', p.text, 0.16)} />
        </div>
        <div className="relative flex-1 p-[8px]" style={{ background: p.main, ...pane }}>
          <span
            style={{
              display: 'block',
              width: '46%',
              height: 10,
              marginLeft: 'auto',
              borderRadius: 5,
              background: p.card,
              border: `1px solid ${p.line}`
            }}
          />
          <span style={bar('80%', p.text, 0.3, { marginTop: 7 })} />
          <span style={bar('58%', p.text, 0.2, { marginTop: 4 })} />
          <span
            className="absolute flex items-center justify-end"
            style={{
              left: 8,
              right: 8,
              bottom: 7,
              height: 15,
              paddingRight: 2,
              borderRadius: 8,
              background: p.card,
              border: `1px solid ${p.line}`
            }}
          >
            <span style={{ width: 9, height: 9, borderRadius: '50%', background: p.accent }} />
          </span>
        </div>
      </div>
    </div>
  )
}

const SkinCard: React.FC<{ skin: SkinMeta; selected: boolean; onPick: () => void }> = ({
  skin,
  selected,
  onPick
}) => (
  <button
    type="button"
    onClick={onPick}
    aria-pressed={selected}
    title={`${skin.fullName}：${skin.desc}`}
    className={cx(
      'text-left rounded-xl border p-1.5 transition-colors',
      selected ? 'border-accent ring-2 ring-accent/20' : 'border-line hover:border-line-strong hover:bg-fg/[0.03]'
    )}
  >
    <SkinPreview skin={skin} className="h-[76px]" />
    <div className="flex items-center gap-1.5 px-1 pt-2">
      <span className="text-[12.5px] font-medium text-fg">{skin.name}</span>
      {selected && <Check className="w-3.5 h-3.5 text-accent" strokeWidth={2.4} />}
    </div>
    <div className="px-1 pb-0.5 text-[11.5px] text-fg-3 truncate">{skin.desc}</div>
  </button>
)

/**
 * Style cards, one row per mode. A click shows the style at once (a fixed theme flips to the
 * card's mode); while following the system, a card of the other mode is kept for when Windows
 * switches over.
 */
export const SkinPicker: React.FC = () => {
  const themePref = useAgentStore((s) => s.themePref)
  const resolvedTheme = useAgentStore((s) => s.resolvedTheme)
  const skinPrefs = useAgentStore((s) => s.skinPrefs)
  const pickSkin = useAgentStore((s) => s.pickSkin)

  const rowNote = (mode: ResolvedTheme): string => {
    if (mode === resolvedTheme) return '正在使用'
    if (themePref === 'system') return `Windows 切到${modeLabel(mode)}时使用`
    return `点一下切换到${modeLabel(mode)}`
  }

  return (
    <div className="space-y-3.5">
      {(['dark', 'light'] as const).map((mode) => (
        <div key={mode}>
          <div className="flex items-center gap-2 mb-1.5">
            <span className="text-[12px] font-medium text-fg-2">{modeLabel(mode)}</span>
            <span className={cx('text-[11.5px]', mode === resolvedTheme ? 'text-accent' : 'text-fg-4')}>
              {rowNote(mode)}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2.5">
            {SKINS_BY_MODE[mode].map((skin) => (
              <SkinCard
                key={skin.id}
                skin={skin}
                selected={skinPrefs[mode] === skin.id}
                onPick={() => pickSkin(mode, skin.id)}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
