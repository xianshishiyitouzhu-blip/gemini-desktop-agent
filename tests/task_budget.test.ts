import { describe, expect, it } from 'vitest'
import { DEFAULT_AUTO_CHECK_SETTINGS } from '@shared/index'
import { budgetStop, newTaskBudget, reserveWebSend, validRestartBudget } from '@main/runtime/taskBudget'

describe('Per-task local budget', () => {
  const base = { ...DEFAULT_AUTO_CHECK_SETTINGS, maxWebSends: 10, maxTaskMinutes: 5 }

  it('accepts tighter caps only on the first user line and shares reservations', () => {
    const start = Date.now()
    const b = newTaskBudget(base, 'Budget: 2 sends, 10 minutes\nDo it', start)
    expect(b).toMatchObject({ maxWebSends: 2, maxMinutes: 5 })
    expect(newTaskBudget(base, 'Do it\n预算：1 次').maxWebSends).toBe(10)
    expect(newTaskBudget(base, '/goal 预算：99 次，1 分钟\n执行').maxWebSends).toBe(10)
    expect(reserveWebSend(b)).toBe(true)
    expect(validRestartBudget(b, base, Date.now())).toBe(true)
    expect(reserveWebSend(b)).toBe(true)
    expect(reserveWebSend(b)).toBe(false)
    expect(validRestartBudget(b, base, Date.now())).toBe(false)
    expect(b.webSends).toBe(2)
  })

  it('uses wall time through waits and declines expired or malformed checkpoints', () => {
    const b = newTaskBudget(base, '预算：8 次，1 分钟\n开始', 1000)
    expect(budgetStop(b, 999)).toBe('time')
    expect(reserveWebSend(b, 60999)).toBe(true)
    expect(reserveWebSend(b, 61000)).toBe(false)
    expect(budgetStop(b, 61000)).toBe('time')
    expect(validRestartBudget(b, base, 1020)).toBe(false)
    expect(validRestartBudget({ ...b, startedAtMs: Date.now(), webSends: -1 }, base, Date.now())).toBe(false)
  })
})
