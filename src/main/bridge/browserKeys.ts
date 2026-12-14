/**
 * Turns a key or key combination ("Enter", "Control+A", "Shift+Tab", "a") into the DevTools
 * protocol's Input.dispatchKeyEvent events: a key down (with its text for typing keys) and a key up.
 */

interface KeyDef {
  key: string
  code: string
  keyCode: number
  text?: string
}

const NAMED: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 }
}
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i }

const MODIFIERS: Record<string, number> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  win: 4,
  shift: 8
}

function charKey(ch: string, shift: boolean): KeyDef {
  const upper = ch.toUpperCase()
  if (/^[a-z]$/i.test(ch)) {
    const typed = shift ? upper : ch
    return { key: typed, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: typed }
  }
  if (/^[0-9]$/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch }
  return { key: ch, code: '', keyCode: 0, text: ch }
}

export type CdpKeyEvent = Record<string, unknown>

export function keyEventsFor(combo: string): CdpKeyEvent[] {
  const raw = combo.trim()
  if (!raw) throw new Error('key is required, e.g. "Enter", "Tab", "Control+A".')
  // "+" alone (or at the end, as in "Control++") is the plus key itself
  const parts = raw === '+' ? ['+'] : raw.endsWith('++') ? [...raw.slice(0, -2).split('+'), '+'] : raw.split('+')
  const keyName = parts.pop()!.trim()
  let modifiers = 0
  for (const part of parts) {
    const bit = MODIFIERS[part.trim().toLowerCase()]
    if (bit === undefined) throw new Error(`Unknown modifier "${part}" in "${combo}" (use Control, Shift, Alt or Meta).`)
    modifiers |= bit
  }
  const named = NAMED[keyName.toLowerCase()]
  if (!named && [...keyName].length !== 1) {
    throw new Error(`Unknown key "${keyName}". Use a single character or a name like Enter, Tab, Escape, Backspace, ArrowDown, PageDown, F5.`)
  }
  const def = named ?? charKey(keyName, (modifiers & 8) !== 0)
  // A combination with Control/Alt/Meta types nothing; a plain key (or Shift+key) does
  const types = def.text !== undefined && (modifiers & (1 | 2 | 4)) === 0
  const base = {
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers
  }
  return [
    { ...base, type: types ? 'keyDown' : 'rawKeyDown', ...(types ? { text: def.text, unmodifiedText: def.text } : {}) },
    { ...base, type: 'keyUp' }
  ]
}
