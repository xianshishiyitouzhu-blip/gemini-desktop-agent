import { describe, expect, it } from 'vitest'
import { MultiAccountPoolManager } from '@main/bridge/MultiAccountPoolManager'

const ONE_AT_A_TIME = {
  minInterTurnDelayMs: 1,
  maxInterTurnDelayMs: 2,
  maxConcurrentPerAccount: 1,
  autoPauseOnCaptcha: false,
  sanitizeUserAgent: true
}

/** Lets every promise callback that is due run */
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('Account pool: slots per account', () => {
  it('lets one waiting request in for each slot that frees up, never more than the limit', async () => {
    let busiest = 0
    const pool = new MultiAccountPoolManager(
      { loadPolicy: () => ONE_AT_A_TIME },
      {
        onAccountsChanged: (accounts) => {
          for (const account of accounts) busiest = Math.max(busiest, account.activeSlots)
        }
      }
    )
    try {
      const account = pool.listAccounts()[0]!
      pool.updateAccountAuth(account.id, true)
      const slots = (): number => pool.getAccount(account.id)!.activeSlots

      const first = await pool.acquireAccountLease({ conversationId: 'c1' })
      const admitted: string[] = []
      const waiting = new Map(
        ['c2', 'c3'].map((id) => [
          id,
          pool.acquireAccountLease({ conversationId: id }).then((lease) => {
            admitted.push(id)
            return lease
          })
        ])
      )
      await settle()
      expect(admitted).toEqual([])

      // One slot frees up: the first in line gets it, the other keeps waiting
      first.release()
      await settle()
      expect(admitted).toEqual(['c2'])
      expect(slots()).toBe(1)

      ;(await waiting.get('c2')!).release()
      await settle()
      expect(admitted).toEqual(['c2', 'c3'])
      expect(slots()).toBe(1)

      ;(await waiting.get('c3')!).release()
      expect(slots()).toBe(0)
      expect(busiest).toBe(1)
    } finally {
      pool.dispose()
    }
  })

  it('does not hand a slot to a request that stopped waiting', async () => {
    const pool = new MultiAccountPoolManager({ loadPolicy: () => ONE_AT_A_TIME })
    try {
      const account = pool.listAccounts()[0]!
      pool.updateAccountAuth(account.id, true)
      const first = await pool.acquireAccountLease({ conversationId: 'c1' })
      const stop = new AbortController()
      const gaveUp = pool.acquireAccountLease({ conversationId: 'c2', signal: stop.signal })
      const next = pool.acquireAccountLease({ conversationId: 'c3' })
      stop.abort()
      await expect(gaveUp).rejects.toThrow('Aborted')

      first.release()
      const lease = await next
      expect(pool.getAccount(account.id)!.activeSlots).toBe(1)
      lease.release()
      expect(pool.getAccount(account.id)!.activeSlots).toBe(0)
    } finally {
      pool.dispose()
    }
  })
})
