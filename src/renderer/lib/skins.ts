/**
 * Appearance styles ("skins"). A skin belongs to one colour mode: 暖夜 and 极光 are dark,
 * 月白 and 宣纸 are light, and 经典 (the original look) exists in both. The user keeps one
 * skin per mode, so "follow the system" can switch between a chosen dark and a chosen light one.
 *
 * Everything here is pure (no DOM, no IPC) so it can be unit-tested; theme.ts applies the result.
 */

export type ResolvedTheme = 'light' | 'dark'
export type ThemePreference = 'system' | 'light' | 'dark'

export type SkinId = 'classic' | 'warm' | 'aurora' | 'moon' | 'paper'

export interface SkinPrefs {
  dark: SkinId
  light: SkinId
}

export const DEFAULT_SKIN_PREFS: SkinPrefs = { dark: 'classic', light: 'classic' }

export interface SkinMeta {
  id: SkinId
  mode: ResolvedTheme
  /** Short name shown on the card */
  name: string
  /** Name that also says the mode, for the command palette and toasts */
  fullName: string
  desc: string
  /** Window caption-button colours: the surface under them (main pane / right panel) and the glyphs */
  titleBar: { main: string; panel: string; symbol: string }
  /** Colours for the small preview drawing and the palette swatch */
  preview: {
    shell: string
    side: string
    main: string
    card: string
    line: string
    text: string
    accent: string
    /** Glass islands with gaps (极光) */
    islands?: boolean
  }
  /** Mermaid diagram colours (Mermaid does its own colour maths, so these are literal values) */
  mermaid: Record<string, string | boolean>
}

const CLASSIC_DARK: SkinMeta = {
  id: 'classic',
  mode: 'dark',
  name: '经典',
  fullName: '经典深色',
  desc: '原来的暖灰深色',
  titleBar: { main: '#262624', panel: '#262624', symbol: '#c2c0b6' },
  preview: {
    shell: '#1f1e1d',
    side: '#1f1e1d',
    main: '#262624',
    card: '#30302e',
    line: 'rgba(222,220,209,.16)',
    text: '#f5f4ef',
    accent: '#d97757'
  },
  mermaid: {
    darkMode: true,
    background: '#1b1b19',
    primaryColor: '#30302e',
    primaryTextColor: '#f5f4ef',
    primaryBorderColor: '#d97757',
    secondaryColor: '#2c2c2a',
    tertiaryColor: '#262624',
    lineColor: '#9c9a92',
    textColor: '#c2c0b6',
    mainBkg: '#30302e',
    nodeBorder: '#6f6d66',
    clusterBkg: '#1f1e1d',
    clusterBorder: '#4a4945',
    edgeLabelBackground: '#262624'
  }
}

const WARM: SkinMeta = {
  id: 'warm',
  mode: 'dark',
  name: '暖夜',
  fullName: '暖夜',
  desc: '更深的暖黑，橙色渐变点缀',
  titleBar: { main: '#1e1d1b', panel: '#1a1917', symbol: '#cfc8bb' },
  preview: {
    shell: '#181716',
    side: '#181716',
    main: '#1e1d1b',
    card: '#262522',
    line: 'rgba(255,236,214,.12)',
    text: '#f4f0e8',
    accent: 'linear-gradient(150deg,#f2a378,#d96a43)'
  },
  mermaid: {
    darkMode: true,
    background: '#161514',
    primaryColor: '#262522',
    primaryTextColor: '#f4f0e8',
    primaryBorderColor: '#e8845c',
    secondaryColor: '#2a2926',
    tertiaryColor: '#1e1d1b',
    lineColor: '#9c958a',
    textColor: '#cfc8bb',
    mainBkg: '#262522',
    nodeBorder: '#6c665d',
    clusterBkg: '#181716',
    clusterBorder: '#45413b',
    edgeLabelBackground: '#1e1d1b'
  }
}

const AURORA: SkinMeta = {
  id: 'aurora',
  mode: 'dark',
  name: '极光',
  fullName: '极光',
  desc: '玻璃面板浮在流光背景上',
  titleBar: { main: '#05060b', panel: '#05060b', symbol: '#bdc4d6' },
  preview: {
    shell:
      'radial-gradient(70% 60% at 8% 30%,rgba(45,212,191,.45),transparent 70%),radial-gradient(70% 70% at 95% 30%,rgba(139,92,246,.55),transparent 70%),radial-gradient(60% 50% at 50% 110%,rgba(236,72,153,.35),transparent 70%),#05060b',
    side: 'rgba(18,20,32,.55)',
    main: 'rgba(13,15,25,.45)',
    card: 'rgba(255,255,255,.08)',
    line: 'rgba(255,255,255,.1)',
    text: '#eef1f9',
    accent: 'linear-gradient(135deg,#3cc7b9,#8b7cf6 55%,#c084fc)',
    islands: true
  },
  mermaid: {
    darkMode: true,
    background: '#0b0d16',
    primaryColor: '#171a29',
    primaryTextColor: '#eef1f9',
    primaryBorderColor: '#8f7ff7',
    secondaryColor: '#1c2033',
    tertiaryColor: '#10121d',
    lineColor: '#8a93aa',
    textColor: '#bdc4d6',
    mainBkg: '#171a29',
    nodeBorder: '#5d667d',
    clusterBkg: '#0d0f19',
    clusterBorder: '#2c3250',
    edgeLabelBackground: '#10121d'
  }
}

const CLASSIC_LIGHT: SkinMeta = {
  id: 'classic',
  mode: 'light',
  name: '经典',
  fullName: '经典浅色',
  desc: '原来的米白浅色',
  titleBar: { main: '#faf9f5', panel: '#faf9f5', symbol: '#3d3d3a' },
  preview: {
    shell: '#f3f1ea',
    side: '#f3f1ea',
    main: '#faf9f5',
    card: '#ffffff',
    line: 'rgba(31,30,29,.14)',
    text: '#141413',
    accent: '#c6613f'
  },
  mermaid: {
    darkMode: false,
    background: '#f0eee6',
    primaryColor: '#ffffff',
    primaryTextColor: '#141413',
    primaryBorderColor: '#c6613f',
    secondaryColor: '#f3f1ea',
    tertiaryColor: '#faf9f5',
    lineColor: '#6b6a64',
    textColor: '#3d3d3a',
    mainBkg: '#ffffff',
    nodeBorder: '#9c9a92',
    clusterBkg: '#f3f1ea',
    clusterBorder: '#d6d3c8',
    edgeLabelBackground: '#faf9f5'
  }
}

const MOON: SkinMeta = {
  id: 'moon',
  mode: 'light',
  name: '月白',
  fullName: '月白',
  desc: '清爽的冷白，蓝紫渐变',
  titleBar: { main: '#fbfbfd', panel: '#f6f8fa', symbol: '#3d4756' },
  preview: {
    shell: '#f2f4f7',
    side: '#f2f4f7',
    main: '#fbfbfd',
    card: '#ffffff',
    line: 'rgba(25,45,85,.13)',
    text: '#131821',
    accent: 'linear-gradient(135deg,#5868e6,#8b5cf6)'
  },
  mermaid: {
    darkMode: false,
    background: '#f3f5f8',
    primaryColor: '#ffffff',
    primaryTextColor: '#131821',
    primaryBorderColor: '#5161e0',
    secondaryColor: '#eef1f6',
    tertiaryColor: '#fbfbfd',
    lineColor: '#687384',
    textColor: '#3d4756',
    mainBkg: '#ffffff',
    nodeBorder: '#98a2b0',
    clusterBkg: '#f2f4f7',
    clusterBorder: '#d3dae4',
    edgeLabelBackground: '#fbfbfd'
  }
}

const PAPER: SkinMeta = {
  id: 'paper',
  mode: 'light',
  name: '宣纸',
  fullName: '宣纸',
  desc: '纸、墨、朱砂，宋体阅读',
  // The panes' paper grain darkens --gda-main / --gda-panel a little: these are the grained surfaces
  // as measured on screen, so the buttons don't show as a lighter block
  titleBar: { main: '#f1ece0', panel: '#ede6d8', symbol: '#4b4136' },
  preview: {
    shell: '#ede5d5',
    side: '#ede5d5',
    main: '#f6f1e6',
    card: '#fbf8f1',
    line: 'rgba(70,48,24,.18)',
    text: '#231d16',
    accent: '#b5382a'
  },
  mermaid: {
    darkMode: false,
    background: '#f0e9db',
    primaryColor: '#fbf8f1',
    primaryTextColor: '#231d16',
    primaryBorderColor: '#b5382a',
    secondaryColor: '#efe7d8',
    tertiaryColor: '#f6f1e6',
    lineColor: '#7c7062',
    textColor: '#4b4136',
    mainBkg: '#fbf8f1',
    nodeBorder: '#a6998a',
    clusterBkg: '#ede5d5',
    clusterBorder: '#d3c6b0',
    edgeLabelBackground: '#f6f1e6'
  }
}

/** The styles offered for each mode, in display order (经典 first). */
export const SKINS_BY_MODE: Record<ResolvedTheme, readonly SkinMeta[]> = {
  dark: [CLASSIC_DARK, WARM, AURORA],
  light: [CLASSIC_LIGHT, MOON, PAPER]
}

export const ALL_SKINS: readonly SkinMeta[] = [...SKINS_BY_MODE.dark, ...SKINS_BY_MODE.light]

export const SKIN_STORAGE_KEYS: Record<ResolvedTheme, string> = {
  dark: 'gda.skin.dark',
  light: 'gda.skin.light'
}

export function isSkinAllowed(mode: ResolvedTheme, skin: unknown): skin is SkinId {
  return SKINS_BY_MODE[mode].some((s) => s.id === skin)
}

/** A stored value that is missing, stale or meant for the other mode falls back to 经典. */
export function normalizeSkin(mode: ResolvedTheme, raw: unknown): SkinId {
  return isSkinAllowed(mode, raw) ? raw : 'classic'
}

export function getSkinMeta(mode: ResolvedTheme, skin: SkinId): SkinMeta {
  return SKINS_BY_MODE[mode].find((s) => s.id === skin) ?? SKINS_BY_MODE[mode][0]!
}

export function titleBarColorsFor(
  mode: ResolvedTheme,
  skin: SkinId,
  inspectorOpen: boolean
): { color: string; symbolColor: string } {
  const meta = getSkinMeta(mode, skin)
  return { color: inspectorOpen ? meta.titleBar.panel : meta.titleBar.main, symbolColor: meta.titleBar.symbol }
}

export interface AppearanceState {
  themePref: ThemePreference
  resolvedTheme: ResolvedTheme
  skinPrefs: SkinPrefs
}

export interface SkinPickResult extends AppearanceState {
  resolvedSkin: SkinId
  /**
   * 'deferred': following the system, and the pick is for the mode not showing now — it takes
   * effect when Windows switches. 'unfollowed': the pick had to fix the theme to show at once.
   */
  notice?: 'deferred' | 'unfollowed'
}

/**
 * What picking a style does. The pick is remembered for its mode. It shows at once when its
 * mode is the one showing; otherwise a fixed theme flips to that mode, while "follow the system"
 * keeps following (the pick waits for Windows to switch) unless `applyNow` asks to show it now.
 */
export function planSkinPick(
  state: AppearanceState,
  mode: ResolvedTheme,
  skin: SkinId,
  applyNow: boolean
): SkinPickResult {
  if (!isSkinAllowed(mode, skin)) {
    return { ...state, resolvedSkin: state.skinPrefs[state.resolvedTheme] }
  }
  const skinPrefs: SkinPrefs = { ...state.skinPrefs, [mode]: skin }
  if (state.resolvedTheme === mode) {
    return { themePref: state.themePref, resolvedTheme: mode, skinPrefs, resolvedSkin: skin }
  }
  if (state.themePref === 'system' && !applyNow) {
    return {
      themePref: 'system',
      resolvedTheme: state.resolvedTheme,
      skinPrefs,
      resolvedSkin: skinPrefs[state.resolvedTheme],
      notice: 'deferred'
    }
  }
  return {
    themePref: mode,
    resolvedTheme: mode,
    skinPrefs,
    resolvedSkin: skin,
    notice: state.themePref === 'system' ? 'unfollowed' : undefined
  }
}

export function modeLabel(mode: ResolvedTheme): string {
  return mode === 'light' ? '浅色' : '深色'
}
