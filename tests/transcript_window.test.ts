import { describe, expect, it } from 'vitest'
import { SqliteStore } from '@main/db/sqliteStore'
import { MESSAGE_PAGE_SIZE } from '@shared/index'

describe('Bounded transcript windows', () => {
  it('walks the full transcript in both directions including tied rows, and searches outside the live tail', () => {
    const db = new SqliteStore(':memory:')
    try {
      for (const id of ['a', 'b']) db.createConversation({ id, mode: 'goal', workspacePath: process.cwd(), title: id, model: '4-neon@low' })
      const page = db.messagePage('a')
      expect(page).toEqual({ messages: [], hasEarlier: false, hasLater: false })
      db.transaction(() => {
        for (let i = 0; i < 2000; i++) db.insertMessage({
          id: 'm' + i, conversationId: 'a', content: i === 201 ? 'search fixture' : 'body', role: i === 0 ? 'user' : 'assistant',
          agentName: 'primary', turnIndex: Math.floor(i / 3), createdAt: '2026-01-01T00:00:00Z'
        })
      })
      expect(db.countMessages('a')).toBe(2000)
      expect(db.lastUserMessage('a')?.id).toBe('m0')
      const target = db.searchMessages('search fixture', 1)[0].id
      expect(db.messagePage('a', { id: target, direction: 'around' }).messages[40].id).toBe('m201')
      expect(() => db.messagePage('b', { id: target, direction: 'around' })).toThrow()
      let p = db.messagePage('a')
      expect(p.messages.at(-1)?.id).toBe('m1999')
      for (const direction of ['older', 'newer'] as const) {
        const seen = new Set(p.messages.map(m => m.id))
        for (let n = 0; n < 40 && (direction === 'older' ? p.hasEarlier : p.hasLater); n++) {
          const anchor = direction === 'older' ? p.messages[0] : p.messages.at(-1)!
          p = db.messagePage('a', { id: anchor.id, direction })
          expect(p.messages.length).toBe(MESSAGE_PAGE_SIZE)
          expect(p.messages.some(m => m.id === anchor.id)).toBe(true)
          for (const m of p.messages) seen.add(m.id)
        }
        expect(seen.size).toBe(2000)
      }
    } finally {
      db.close()
    }
  })
})
