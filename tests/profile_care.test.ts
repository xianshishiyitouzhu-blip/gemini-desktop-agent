import { randomUUID, createHash } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspectProfile, prepareProfile, profileCommand, restoreProfile, rollbackSwap, saveProfile } from '@main/db/profileCare'
import { SqliteStore } from '@main/db/sqliteStore'

const roots: string[] = []
const temp = resolve(tmpdir())
function setup() {
  const dir = mkdtempSync(join(temp, 'gda-recovery-'))
  roots.push(dir)
  const db = join(dir, 'gda_state.sqlite')
  const recovery = join(dir, 'recovery')
  const open = () => new SqliteStore(db)
  const seed = () => {
    const store = open()
    store.createConversation({ id: 'local', title: 'private-title', model: '4-neon@low', workspacePath: dir })
    const m = store.insertMessage({
      id: 'old', turnIndex: 1, role: 'assistant', conversationId: 'local', content: 'PRIVATE-MESSAGE',
      createdAt: new Date().toISOString(), agentName: 'primary'
    })
    store.trackLeadTurn(m)
    store.setGoalRestartTicket(m.id, 'must-never-replay')
    store.db.exec("INSERT INTO schedules(job_id,conversation_id,owner_agent,kind,prompt,created_at) VALUES('job','local','primary','timer','private-job','2026-01-01')")
    return store
  }
  return { dir, db, recovery, open, seed }
}

afterEach(() => {
  for (const path of roots.splice(0)) {
    if (dirname(resolve(path)) === temp && /^gda-recovery-[\w-]{6}$/.test(basename(path))) {
      rmSync(path, { recursive: true, force: true, maxRetries: 3 })
    }
  }
})

describe('Local profile care', () => {
  it('previews the actual recovery slots and flags corruption without restoring or exposing metadata', async () => {
    const { dir, recovery, seed, db } = setup()
    seed().close()
    const first = await saveProfile(dir, 'secret-version', true)
    const last = await saveProfile(dir, 'secret-version')
    const before = readFileSync(db)
    writeFileSync(join(recovery, last), 'damaged')
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await profileCommand(dir, 'list-backups', 'test')).toBe(0)
      expect(log.mock.calls).toHaveLength(2)
      expect(log.mock.calls[0]?.[0]).toBe('PROFILE_POINT latest INVALID')
      expect(log.mock.calls[1]?.[0]).toMatch(/^PROFILE_POINT previous auto local=.* SHA256_OK$/)
      expect(JSON.stringify(log.mock.calls)).not.toContain('secret-version')
      expect(JSON.stringify(log.mock.calls)).not.toContain(first)
      expect(() => restoreProfile(dir)).toThrow()
      expect(readFileSync(db)).toEqual(before)
    } finally { log.mockRestore() }
  })

  it('separates a first run, a locked writer, a readable database and a corrupt one without erasing it', async () => {
    const { dir, db, seed } = setup()
    expect(inspectProfile(dir).status).toBe('empty')
    expect(existsSync(db)).toBe(false)
    const store = seed()
    try {
      store.db.exec('BEGIN IMMEDIATE')
      expect(inspectProfile(dir)).toMatchObject({ status: 'ok', writer: 'not-tested' })
      expect(inspectProfile(dir, true)).toMatchObject({ status: 'busy', readable: true })
      expect(() => restoreProfile(dir)).toThrow('PROFILE_BUSY')
      store.db.exec('ROLLBACK')
    } finally { store.close() }
    expect(inspectProfile(dir, true)).toMatchObject({ status: 'ok', writer: 'available' })
    writeFileSync(db, 'definitely invalid'.repeat(100))
    expect(inspectProfile(dir).status).toBe('corrupt')
    await expect(prepareProfile(dir, 'v2')).rejects.toThrow('PROFILE_CORRUPT')
    expect(() => restoreProfile(dir)).toThrow('PROFILE_NO-BACKUP')
    expect(readFileSync(db, 'utf8')).toBe('definitely invalid'.repeat(100))
  })

  it('saves committed WAL data, quarantines damage, disarms old checkpoints and cancels old jobs', async () => {
    const { dir, db, recovery, seed, open } = setup()
    const store = seed()
    try {
      expect(existsSync(db + '-wal')).toBe(true)
      await saveProfile(dir, 'v1')
    } finally { store.close() }
    writeFileSync(db, 'bad data')
    const name = restoreProfile(dir)
    expect(name.startsWith('manual-')).toBe(true)
    const archive = readdirSync(recovery).find(f => f.startsWith('before-'))!
    expect(readFileSync(join(recovery, archive, 'gda_state.sqlite'), 'utf8')).toBe('bad data')
    const restored = open()
    try {
      expect(restored.getMessage('old')?.content).toBe('PRIVATE-MESSAGE')
      expect(restored.db.prepare('SELECT owner_pid,goal_resume FROM lead_checkpoints').get()).toMatchObject({ owner_pid: 0, goal_resume: null })
      expect(restored.db.prepare('SELECT status FROM schedules').get()?.status).toBe('cancelled')
    } finally { restored.close() }
  })

  it('backs up before old-schema migration, limits daily points and never prunes manual points', async () => {
    const { dir, db, recovery, seed, open } = setup()
    const store = seed()
    store.db.exec('ALTER TABLE lead_checkpoints DROP COLUMN goal_resume; ALTER TABLE conversations DROP COLUMN extras_json')
    store.close()
    await prepareProfile(dir, 'v2')
    await prepareProfile(dir, 'v2')
    expect(inspectProfile(dir).backups).toBe(1)
    const name = readdirSync(recovery).find(n => n.endsWith('.sqlite'))!
    const original = new DatabaseSync(join(recovery, name), { readOnly: true })
    try {
      expect(original.prepare('PRAGMA table_info(conversations)').all().map(r => r.name)).not.toContain('extras_json')
    } finally { original.close() }
    const migrated = open()
    expect(migrated.db.prepare('PRAGMA table_info(conversations)').all().map(r => r.name)).toContain('extras_json')
    expect(migrated.getMessage('old')?.content).toBe('PRIVATE-MESSAGE')
    migrated.close()
    const manual = await saveProfile(dir, 'manual')
    for (let n = 3; n < 10; n++) await prepareProfile(dir, 'v' + n)
    expect(inspectProfile(dir).backups).toBe(6)
    expect(existsSync(join(recovery, manual))).toBe(true)
    expect(existsSync(db)).toBe(true)
  })

  it('refuses a damaged snapshot, a foreign database and linked profiles', async () => {
    const { dir, db, recovery, seed } = setup()
    seed().close()
    const file = await saveProfile(dir, 'v1')
    writeFileSync(join(recovery, file), 'invalid backup')
    expect(() => restoreProfile(dir)).toThrow('PROFILE_VERIFY')
    expect(inspectProfile(dir).status).toBe('ok')
    linkSync(db, join(dir, 'link.sqlite'))
    expect(inspectProfile(dir).status).toBe('unsafe')
    const other = setup()
    const foreign = new DatabaseSync(other.db)
    foreign.exec('CREATE TABLE other(id INTEGER)')
    foreign.close()
    expect(inspectProfile(other.dir).status).toBe('incompatible')
  })

  it('rolls back an interrupted file swap and refuses boot while it is ambiguous', async () => {
    const { dir, db, recovery, seed } = setup()
    seed().close()
    const archive = 'before-' + randomUUID()
    const folder = join(recovery, archive)
    mkdirSync(folder, { recursive: true })
    const before = createHash('sha256').update(readFileSync(db)).digest('hex')
    renameSync(db, join(folder, 'gda_state.sqlite'))
    writeFileSync(db, 'staged')
    const next = createHash('sha256').update('staged').digest('hex')
    writeFileSync(join(recovery, 'restore-pending.json'), JSON.stringify({ archive, before: { 'gda_state.sqlite': before }, next }))
    await expect(prepareProfile(dir, 'v2')).rejects.toThrow('PROFILE_INTERRUPTED')
    rollbackSwap(dir)
    expect(createHash('sha256').update(readFileSync(db)).digest('hex')).toBe(before)
    expect(inspectProfile(dir).status).toBe('ok')
  })

  it('exports only a small local allow-list, with no raw messages, paths or logs', async () => {
    const { dir, seed } = setup()
    seed().close()
    expect(await profileCommand(dir, 'export-diagnostics', 'v2')).toBe(0)
    const folder = join(dir, 'diagnostics')
    const raw = readFileSync(join(folder, readdirSync(folder)[0]), 'utf8')
    expect(raw).not.toMatch(/PRIVATE|private|replay|gda-recovery|sqlite|local|job|[A-Za-z]:\\/i)
    expect(JSON.parse(raw).profile).toMatchObject({ status: 'ok', writer: 'not-tested', backups: 0 })
  })
})
