import { getAgentApi } from './ipcClient'
import {
  SKIN_STORAGE_KEYS,
  normalizeSkin,
  titleBarColorsFor,
  type ResolvedTheme,
  type SkinId,
  type SkinPrefs,
  type ThemePreference
} from './skins'

export type { ResolvedTheme, SkinId, SkinPrefs, ThemePreference } from './skins'

const THEME_STORAGE_KEY = 'gda.theme'

export function readThemePreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  } catch {
    // Storage unavailable (private mode / blocked) — fall back to default
  }
  return 'dark'
}

export function writeThemePreference(pref: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, pref)
  } catch {
    // Ignore — the preference simply won't persist
  }
}

/** The style chosen for each mode (经典 until the user picks one). */
export function readSkinPrefs(): SkinPrefs {
  const read = (mode: ResolvedTheme): SkinId => {
    try {
      return normalizeSkin(mode, localStorage.getItem(SKIN_STORAGE_KEYS[mode]))
    } catch {
      return 'classic'
    }
  }
  return { dark: read('dark'), light: read('light') }
}

export function writeSkinPrefs(prefs: SkinPrefs): void {
  try {
    localStorage.setItem(SKIN_STORAGE_KEYS.dark, prefs.dark)
    localStorage.setItem(SKIN_STORAGE_KEYS.light, prefs.light)
  } catch {
    // Ignore — the choice simply won't persist
  }
}

export function systemPrefersLight(): boolean {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches
  } catch {
    return false
  }
}

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === 'system') return systemPrefersLight() ? 'light' : 'dark'
  return pref
}

/** Switches the token set: `data-theme` picks light/dark, `data-skin` the style within it. */
export function applyAppearance(theme: ResolvedTheme, skin: SkinId): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.setAttribute('data-skin', skin)
}

let lastTitleBarKey = ''

/**
 * Native caption buttons (min/max/close) paint their own background: match it to the surface
 * under them — the right panel when it is open, else the main pane.
 */
export function syncTitleBarOverlay(theme: ResolvedTheme, skin: SkinId, inspectorOpen: boolean): void {
  const colors = titleBarColorsFor(theme, skin, inspectorOpen)
  const key = `${colors.color}|${colors.symbolColor}`
  if (key === lastTitleBarKey) return
  const api = getAgentApi()
  if (typeof api.setTitleBarOverlay !== 'function') return
  lastTitleBarKey = key
  void api.setTitleBarOverlay(colors).catch(() => {
    lastTitleBarKey = ''
  })
}

/** Small JSON-in-localStorage helper for per-viewer UI conveniences (pins, collapsed groups). */
export function readLocalJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function writeLocalJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore persistence failures
  }
}
