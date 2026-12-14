import type { ParsedModelSpec, ThinkingEffortLevel, WebModelCheck } from './contracts/transport'

export interface PickerReading {
  model: string
  effort?: ThinkingEffortLevel
}

const FAMILY = /^(?:gemini[\s-]*)?(?:4[\s-]*)?(neon|hydrogen|carbon|auto|自动|自動)$/i
const EFFORT = /^(low|medium|high|低|中等?|高)$/i

export function readEffortLabel(value: string): ThinkingEffortLevel | undefined {
  const match = EFFORT.exec(value.trim())?.[1]?.toLowerCase()
  if (!match) return undefined
  if (match === 'low' || match === '低') return 'low'
  if (match === 'high' || match === '高') return 'high'
  return 'medium'
}

function family(name: string): string {
  const clean = name.trim().replace(/\s+/g, ' ').toLowerCase()
  return (FAMILY.exec(clean)?.[1] ?? clean).replace(/^自[动動]$/, 'auto')
}

/** Match an option, not its parent submenu or arbitrary prose containing "high".
 * Accessible names may combine a selection marker, the title and its description. */
export function readEffortChoice(...labels: string[]): ThinkingEffortLevel | undefined {
  const levels = new Set<ThinkingEffortLevel>()
  for (const raw of labels) {
    const text = raw.replace(/\s+/g, ' ').trim()
      .replace(/^(?:(?:已选中|已選取|已選中|selected|check|✓)\s*[:：,，]?\s*)+/i, '')
      .replace(/\s*(?:已选中|已選取|已選中|selected|check|✓)$/i, '')
    const title = text.replace(/(?:\s*[·,，:-]?\s*)(?:快速[、且和，]?高效|深度适中|深度適中|超级详尽|超級詳盡|均衡深度|平衡深度|格外深入|更全面深入|fast and efficient|balanced depth|extra thorough)$/i, '').trim()
    const level = readEffortLabel(title)
    if (level) levels.add(level)
  }
  if (levels.size === 1) return Array.from(levels)[0]
  return undefined
}

export function isEffortSubmenu(label: string): boolean {
  return /^(?:thinking\s*level|思考等级|思考级别|思考程度|思考强度|思考等級|思考層級)(?:$|[\s:：·]|chevron_right|keyboard_arrow_right)/i.test(label.trim())
}

/** Read an actual model label, never a descriptive task ("Deeper analysis") or a matching substring. */
export function readPickerModel(parsed: ParsedModelSpec, ...labels: string[]): PickerReading | null {
  const expected = family(parsed.webExactTitle ?? parsed.baseModel)
  let model: string | undefined
  let effort: ThinkingEffortLevel | undefined
  for (const raw of labels) {
    const current = /(?:当前(?:模式|模型)为|目前(?:模式|模型)為|current (?:mode|model)(?: is)?|currently selected)\s*[:：]?\s*["“「']?([^"”」',，。]+)/i.exec(raw)
    const value = (current?.[1] ?? raw).replace(/\s+/g, ' ').trim()
      .replace(/\s*(?:expand_more|keyboard_arrow_down|arrow_drop_down|✓)$/i, '').trim()
    if (!value) continue
    const clean = value.replace(/(neon|carbon|hydrogen)(?=high|low|medium|[高中低])/i, '$1 ')
    const suffix = /(?:^|[\s·•/（(–-]+)(low|medium|high|低|中等?|高)[）)]?$/i.exec(clean)
    const name = suffix ? clean.slice(0, suffix.index).trim() : clean
    if (name && (FAMILY.test(name) || family(name) === expected)) {
      if (family(name) !== expected) return null
      model ??= name
    } else if (current || /(?:^|[^a-z])(neon|carbon|hydrogen)(?:$|[^a-z])/i.test(name)) {
      return null
    } else if (name) continue
    const level = readEffortLabel(suffix?.[1] ?? '')
    if (level && effort && effort !== level) return null
    if (level) effort = level
  }
  return model ? { model, effort } : null
}

export function verifyPickerReading(
  parsed: ParsedModelSpec, reading: PickerReading | null, menuEffort?: ThinkingEffortLevel
): { model: string; effortVerified: boolean } {
  if (!reading || family(reading.model) !== family(parsed.webExactTitle ?? parsed.baseModel)) {
    throw new Error('MODEL_UNAVAILABLE: 网页未确认选中 ' + parsed.displayName + '，未发送。')
  }
  if (parsed.supportsThinking && [reading.effort, menuEffort].some(level => level && level !== parsed.effort)) {
    throw new Error('MODEL_UNAVAILABLE: 网页已选中 ' + reading.model + '，但思考档位与请求不符，未发送。')
  }
  return {
    model: reading.model,
    effortVerified: !parsed.supportsThinking || Boolean(reading.effort || menuEffort)
  }
}

/** A model-only label is useful to navigate, but not sufficient authorization to submit. */
export function confirmWebModel(
  parsed: ParsedModelSpec, reading: PickerReading | null, menuEffort?: ThinkingEffortLevel
): WebModelCheck {
  const checked = verifyPickerReading(parsed, reading, menuEffort)
  if (!checked.effortVerified) {
    throw new Error('MODEL_UNAVAILABLE: ' + parsed.displayName + ' 已选中，但未能读回网页勾选的思考等级，未发送。')
  }
  return parsed.supportsThinking
    ? { ...checked, effort: reading?.effort ?? menuEffort }
    : checked
}
