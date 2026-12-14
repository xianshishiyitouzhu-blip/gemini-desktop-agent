import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ALL_SKINS,
  DEFAULT_SKIN_PREFS,
  SKINS_BY_MODE,
  SKIN_STORAGE_KEYS,
  getSkinMeta,
  normalizeSkin,
  planSkinPick,
  titleBarColorsFor,
  type AppearanceState
} from '@renderer/lib/skins'

const base = (over: Partial<AppearanceState> = {}): AppearanceState => ({
  themePref: 'dark',
  resolvedTheme: 'dark',
  skinPrefs: { ...DEFAULT_SKIN_PREFS },
  ...over
})

describe('style list', () => {
  it('offers 经典 plus two styles for each mode, 经典 first', () => {
    expect(SKINS_BY_MODE.dark.map((s) => s.id)).toEqual(['classic', 'warm', 'aurora'])
    expect(SKINS_BY_MODE.light.map((s) => s.id)).toEqual(['classic', 'moon', 'paper'])
    for (const s of ALL_SKINS) expect(s.mode === 'dark' || s.mode === 'light').toBe(true)
  })

  it('keeps the classic window-button colours the app used before styles existed', () => {
    expect(titleBarColorsFor('dark', 'classic', false)).toEqual({ color: '#262624', symbolColor: '#c2c0b6' })
    expect(titleBarColorsFor('light', 'classic', true)).toEqual({ color: '#faf9f5', symbolColor: '#3d3d3a' })
  })

  it('paints the window buttons over the right panel colour when the panel is open', () => {
    expect(titleBarColorsFor('light', 'paper', false).color).toBe('#f1ece0')
    expect(titleBarColorsFor('light', 'paper', true).color).toBe('#ede6d8')
    // 极光: the buttons sit on the plain top band above the floating panes either way
    expect(titleBarColorsFor('dark', 'aurora', true).color).toBe('#05060b')
  })
})

describe('stored values', () => {
  it('falls back to 经典 for missing, unknown or other-mode values', () => {
    expect(normalizeSkin('dark', null)).toBe('classic')
    expect(normalizeSkin('dark', 'nope')).toBe('classic')
    expect(normalizeSkin('dark', 'paper')).toBe('classic') // a light style kept in the dark slot
    expect(normalizeSkin('light', 'aurora')).toBe('classic')
    expect(normalizeSkin('dark', 'warm')).toBe('warm')
    expect(normalizeSkin('light', 'moon')).toBe('moon')
  })

  it('getSkinMeta never throws for a mismatched pair', () => {
    expect(getSkinMeta('dark', 'moon').id).toBe('classic')
  })

  it('index.html applies the same keys and allowed lists before the app loads', () => {
    const html = readFileSync(resolve(__dirname, '../src/renderer/index.html'), 'utf8')
    expect(html).toContain("'gda.skin.' + resolved")
    expect(SKIN_STORAGE_KEYS).toEqual({ dark: 'gda.skin.dark', light: 'gda.skin.light' })
    const dark = SKINS_BY_MODE.dark.map((s) => `'${s.id}'`).join(', ')
    const light = SKINS_BY_MODE.light.map((s) => `'${s.id}'`).join(', ')
    expect(html).toContain(`[${dark}]`)
    expect(html).toContain(`[${light}]`)
  })
})

describe('picking a style', () => {
  it('shows a style of the mode on screen at once and remembers it', () => {
    const r = planSkinPick(base(), 'dark', 'warm', false)
    expect(r).toMatchObject({ themePref: 'dark', resolvedTheme: 'dark', resolvedSkin: 'warm' })
    expect(r.skinPrefs).toEqual({ dark: 'warm', light: 'classic' })
    expect(r.notice).toBeUndefined()
  })

  it('flips a fixed theme to the picked style’s mode', () => {
    const r = planSkinPick(base({ skinPrefs: { dark: 'aurora', light: 'classic' } }), 'light', 'paper', false)
    expect(r).toMatchObject({ themePref: 'light', resolvedTheme: 'light', resolvedSkin: 'paper' })
    // the dark choice is kept for later
    expect(r.skinPrefs).toEqual({ dark: 'aurora', light: 'paper' })
    expect(r.notice).toBeUndefined()
  })

  it('while following the system, keeps a pick for the other mode until Windows switches', () => {
    const r = planSkinPick(base({ themePref: 'system', resolvedTheme: 'dark', skinPrefs: { dark: 'warm', light: 'classic' } }), 'light', 'moon', false)
    expect(r).toMatchObject({ themePref: 'system', resolvedTheme: 'dark', resolvedSkin: 'warm', notice: 'deferred' })
    expect(r.skinPrefs).toEqual({ dark: 'warm', light: 'moon' })
  })

  it('from the command palette, shows the pick now and stops following the system', () => {
    const r = planSkinPick(base({ themePref: 'system', resolvedTheme: 'dark' }), 'light', 'moon', true)
    expect(r).toMatchObject({ themePref: 'light', resolvedTheme: 'light', resolvedSkin: 'moon', notice: 'unfollowed' })
  })

  it('following the system and picking for the mode showing changes nothing else', () => {
    const r = planSkinPick(base({ themePref: 'system', resolvedTheme: 'light' }), 'light', 'paper', true)
    expect(r).toMatchObject({ themePref: 'system', resolvedTheme: 'light', resolvedSkin: 'paper' })
    expect(r.notice).toBeUndefined()
  })

  it('ignores a style that does not belong to the mode', () => {
    const state = base({ skinPrefs: { dark: 'warm', light: 'classic' } })
    const r = planSkinPick(state, 'dark', 'paper', true)
    expect(r.skinPrefs).toEqual(state.skinPrefs)
    expect(r).toMatchObject({ themePref: 'dark', resolvedTheme: 'dark', resolvedSkin: 'warm' })
  })
})

describe('style sheet', () => {
  const css = readFileSync(resolve(__dirname, '../src/renderer/skins.css'), 'utf8')

  it('defines the tokens of every non-classic style', () => {
    for (const skin of ALL_SKINS.filter((s) => s.id !== 'classic')) {
      const block = css.match(new RegExp(`:root\\[data-skin="${skin.id}"\\] \\{([\\s\\S]*?)\\n\\}`))
      expect(block, skin.id).not.toBeNull()
      for (const token of ['--gda-app', '--gda-main', '--gda-raised', '--gda-fg', '--gda-accent', '--gda-line']) {
        expect(block![1], `${skin.id} ${token}`).toContain(`${token}:`)
      }
    }
  })

  it('matches the window-button colours to the pane colours of each style', () => {
    const channels = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
    for (const skin of ALL_SKINS.filter((s) => s.id !== 'classic' && s.id !== 'aurora')) {
      const block = css.match(new RegExp(`:root\\[data-skin="${skin.id}"\\] \\{([\\s\\S]*?)\\n\\}`))![1]!
      for (const [token, color] of [
        ['--gda-main', skin.titleBar.main],
        ['--gda-panel', skin.titleBar.panel]
      ] as const) {
        const value = block.match(new RegExp(`${token}: (#[0-9a-f]{6});`))?.[1]
        expect(value, `${skin.id} ${token}`).toBeDefined()
        if (skin.id === 'paper') {
          // 宣纸's paper grain darkens its panes a little: the buttons take the grained colour as
          // measured on screen, a few steps below the pane colour (re-measure if the pane colour moves)
          const darker = channels(value!).map((c, i) => c - channels(color)[i]!)
          expect(darker.every((d) => d >= 1 && d <= 10), `${skin.id} ${token}: ${value} vs ${color}`).toBe(true)
        } else {
          expect(color, `${skin.id} ${token}`).toBe(value)
        }
      }
    }
    // 极光's buttons sit on the plain top band of the background
    expect(css).toContain('linear-gradient(180deg, #05060b 0, #05060b 40px')
  })
})
