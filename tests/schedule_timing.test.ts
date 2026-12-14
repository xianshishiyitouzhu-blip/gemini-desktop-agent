import { afterEach, describe, expect, it, vi } from 'vitest'
import { computeNextCronDate, setLongTimeout } from '@main/tools/scheduleAndWorkflowTools'

const DAY_MS = 24 * 60 * 60 * 1000

afterEach(() => {
  vi.useRealTimers()
})

describe('cron parsing', () => {
  // Wednesday 2026-01-07 10:00 local time
  const base = new Date(2026, 0, 7, 10, 0, 0)

  it('accepts 7 as Sunday, including inside ranges', () => {
    const everyDay = computeNextCronDate('0 9 * * 1-7', base)
    expect(everyDay).not.toBeNull()
    expect(everyDay!.getDate()).toBe(8) // tomorrow 09:00

    const weekend = computeNextCronDate('0 9 * * 5-7', base)
    expect(weekend!.getDay()).toBe(5) // Friday the 9th
    expect(weekend!.getDate()).toBe(9)

    const sunday = computeNextCronDate('30 8 * * 7', base)
    expect(sunday!.getDay()).toBe(0)
    expect(sunday!.getHours()).toBe(8)
    expect(sunday!.getMinutes()).toBe(30)
  })

  it('accepts day and month names', () => {
    const weekday = computeNextCronDate('0 18 * * MON-FRI', base)
    expect(weekday!.getDate()).toBe(7) // today 18:00 (a Wednesday)
    const march = computeNextCronDate('0 0 1 MAR *', base)
    expect(march!.getMonth()).toBe(2)
    expect(march!.getDate()).toBe(1)
  })

  it('treats a restricted day-of-month and day-of-week as either/or, like standard cron', () => {
    // "the 20th, or any Monday": the next Monday (12th) comes first
    const next = computeNextCronDate('0 9 20 * 1', base)
    expect(next!.getDate()).toBe(12)
    expect(next!.getDay()).toBe(1)
    // With a wildcard day-of-week only the day of month counts
    expect(computeNextCronDate('0 9 20 * *', base)!.getDate()).toBe(20)
  })

  it('rejects malformed expressions', () => {
    expect(computeNextCronDate('0 9 * *', base)).toBeNull()
    expect(computeNextCronDate('0 25 * * *', base)).toBeNull()
    expect(computeNextCronDate('0 9 * * 8', base)).toBeNull()
    expect(computeNextCronDate('0 9 * * FOO', base)).toBeNull()
  })
})

describe('long timers', () => {
  it('waits for delays beyond the ~24.8 day setTimeout limit instead of firing at once', () => {
    vi.useFakeTimers()
    const fired = vi.fn()
    setLongTimeout(fired, 40 * DAY_MS)

    vi.advanceTimersByTime(1)
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(30 * DAY_MS)
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10 * DAY_MS)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('can be cancelled in either phase', () => {
    vi.useFakeTimers()
    const early = vi.fn()
    const late = vi.fn()
    const a = setLongTimeout(early, 5_000)
    const b = setLongTimeout(late, 30 * DAY_MS)
    a.cancel()
    vi.advanceTimersByTime(26 * DAY_MS) // past the first chunk of b
    b.cancel()
    vi.advanceTimersByTime(10 * DAY_MS)
    expect(early).not.toHaveBeenCalled()
    expect(late).not.toHaveBeenCalled()
  })
})
