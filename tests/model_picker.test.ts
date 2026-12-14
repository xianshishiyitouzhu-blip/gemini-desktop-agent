import { describe, expect, it } from 'vitest'
import { parseModelSpec } from '@shared/contracts/transport'
import { confirmWebModel, isEffortSubmenu, readEffortChoice, readEffortLabel, readPickerModel, verifyPickerReading } from '@shared/modelPicker'

const neon = parseModelSpec('4-neon@high')
const actualLabel = '打开模式选择器，当前模式为“Gemini Neon”'

describe('Gemini Web model readback', () => {
  it('recognizes compact nested radio rows, not the parent containing all three titles', () => {
    expect(isEffortSubmenu('思考等级 已选中 低 快速、高效 中 深度适中 高 超级详尽')).toBe(true)
    expect(readEffortChoice('已选中 低 快速、高效')).toBe('low')
    expect(readEffortChoice('中 深度适中')).toBe('medium')
    expect(readEffortChoice('高 超级详尽')).toBe('high')
    expect(readEffortChoice('High Extra thorough')).toBe('high')
    expect(readEffortChoice('High accuracy')).toBeUndefined()
    expect(readEffortChoice('高', '低')).toBeUndefined()
    expect(readEffortChoice('思考等级 已选中 低 快速、高效 中 深度适中 高 超级详尽')).toBeUndefined()
    expect(readEffortChoice('更深入的分析 4 Neon')).toBeUndefined()
  })
  it('only permits a send on actual matching evidence from a label or submenu', () => {
    const modelOnly = readPickerModel(neon, actualLabel, 'Neon')
    expect(() => confirmWebModel(neon, modelOnly)).toThrow('思考等级')
    expect(() => confirmWebModel(neon, modelOnly, 'low')).toThrow('档位')
    expect(confirmWebModel(neon, modelOnly, 'high')).toEqual({ model: 'Gemini Neon', effortVerified: true, effort: 'high' })
    expect(confirmWebModel(neon, readPickerModel(neon, 'Neon 高')).effort).toBe('high')
    const auto = parseModelSpec('auto')
    expect(confirmWebModel(auto, readPickerModel(auto, '自动'))).toEqual({ model: '自动', effortVerified: true })
  })
  it('accepts the Chinese selector with no visible level, without pretending High was verified', () => {
    const reading = readPickerModel(neon, actualLabel, 'Neon')
    expect(verifyPickerReading(neon, reading)).toEqual({ model: 'Gemini Neon', effortVerified: false })
    expect(verifyPickerReading(neon, reading, 'high')).toEqual({ model: 'Gemini Neon', effortVerified: true })
    expect(() => verifyPickerReading(neon, reading, 'medium')).toThrow('MODEL_UNAVAILABLE')
  })

  it.each(['4-neon@high', 'gemini-4-neon', 'web:4 Neon@high', 'web:Gemini Neon@high'])(
    'accepts explicit model + level for %s from visible and accessible names', spec => {
      const parsed = parseModelSpec(spec)
      for (const text of ['Neon\nHigh', 'NeonHigh', '4 Neon 高', 'Gemini Neon高', '4 Neon (High)']) {
        const reading = readPickerModel(parsed, actualLabel, text)
        expect(verifyPickerReading(parsed, reading)).toEqual({ model: 'Gemini Neon', effortVerified: true })
      }
    }
  )

  it('rejects missing, conflicting, task-only and partial model labels', () => {
    for (const text of ['', '深入分析', 'Deeper analysis', 'High', 'Carbon High', 'Hydrogen',
      'Neon Plus', 'NeonX', 'Neon & Carbon', 'Auto', 'Upgrade to Neon']) {
      expect(() => verifyPickerReading(neon, readPickerModel(neon, text))).toThrow('MODEL_UNAVAILABLE')
    }
    expect(readPickerModel(neon, actualLabel, '4 Carbon')).toBeNull()
    expect(readPickerModel(neon, '打开模式选择器，当前模式为“Gemini Carbon”', 'Neon')).toBeNull()
    expect(readPickerModel(neon, 'Neon High', 'Neon Low')).toBeNull()
  })

  it('does not silently accept a visible wrong level or a stale model after clicking', () => {
    expect(() => verifyPickerReading(neon, readPickerModel(neon, 'Neon 中等'), 'high')).toThrow('MODEL_UNAVAILABLE')
    expect(() => verifyPickerReading(neon, { model: '4 Carbon', effort: 'high' })).toThrow('MODEL_UNAVAILABLE')
    expect(readPickerModel(neon, 'Deeper analysis', '4 Neon')?.model).toBe('4 Neon')
    expect(readEffortLabel('High accuracy')).toBeUndefined()
    expect(readEffortLabel('高')).toBe('high')
  })

  it('retains exact dynamic model support and handles Auto without a thinking control', () => {
    const dynamic = parseModelSpec('web:3.1 Pro@medium')
    expect(readPickerModel(dynamic, '3.1 Pro Medium')?.effort).toBe('medium')
    expect(readPickerModel(dynamic, '3.1 Pro Max')).toBeNull()
    const auto = parseModelSpec('auto')
    expect(verifyPickerReading(auto, readPickerModel(auto, '自动'))).toEqual({ model: '自动', effortVerified: true })
  })
})
