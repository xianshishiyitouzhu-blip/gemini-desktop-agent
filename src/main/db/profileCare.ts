import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, copyFileSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'

const DB = 'gda_state.sqlite'
const PARTS = [DB, DB + '-wal', DB + '-shm', DB + '-journal']
const POINT = /^(auto|manual)-\d{13}-[a-f0-9]{12}\.sqlite$/
const PENDING = 'restore-pending.json'
const DAY = 24 * 60 * 60_000
const LIMIT = 5
type Health = 'empty' | 'ok' | 'busy' | 'corrupt' | 'incompatible' | 'unreadable' | 'unsafe' | 'interrupted'
type Fingerprint = Partial<Record<string, string>>

export interface ProfileReport {
  status: Health
  readable: boolean
  writer: 'available' | 'busy' | 'not-tested'
  backups: number
}

export class ProfileError extends Error {
  constructor(readonly code: Health | 'backup' | 'no-backup' | 'restore' | 'verify') {
    super('PROFILE_' + code.toUpperCase())
  }
}

function classify(err: unknown): Health {
  if (err instanceof ProfileError && ['unsafe', 'incompatible', 'corrupt', 'interrupted', 'busy'].includes(err.code)) {
    return err.code as Health
  }
  const code = Number((err as { errcode?: number })?.errcode) & 255
  if (code === 5 || code === 6) return 'busy'
  if (code === 11 || code === 26) return 'corrupt'
  return 'unreadable'
}

function ordinary(file: string): boolean {
  const st = lstatSync(file, { throwIfNoEntry: false })
  if (!st) return false
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw new ProfileError('unsafe')
  return true
}

function directory(path: string, create = false): boolean {
  if (create && !existsSync(path)) mkdirSync(path, { recursive: true })
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (!st) return false
  if (!st.isDirectory() || st.isSymbolicLink()) throw new ProfileError('unsafe')
  return true
}

function sha(file: string): string {
  if (!ordinary(file)) throw new ProfileError('verify')
  const fd = openSync(file, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(128 * 1024)
    let count
    while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count))
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function readSmall(file: string): string {
  if (!ordinary(file) || lstatSync(file).size > 8192) throw new ProfileError('verify')
  return readFileSync(file, 'utf8')
}

function createJson(path: string, data: object): void {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
}

function checkDatabase(file: string, full: boolean): void {
  if (!ordinary(file) || lstatSync(file).size < 100) throw new ProfileError('corrupt')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=400;')
    const row = db.prepare(full ? 'PRAGMA integrity_check(1)' : 'PRAGMA quick_check(1)').get()
    if (!row || Object.values(row)[0] !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) throw new ProfileError('corrupt')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(t => t.name))
    if (!['messages', 'conversations', 'accounts', 'app_settings'].every(t => tables.has(t))) {
      throw new ProfileError('incompatible')
    }
    // Never accept an arbitrary SQLite database as an Agent recovery point.
    const cols = db.prepare('PRAGMA table_info(messages)').all().map(r => r.name)
    if (!['id', 'conversation_id', 'turn_index', 'content', 'role'].every(c => cols.includes(c))) {
      throw new ProfileError('incompatible')
    }
  } finally { db.close() }
}

/** A read-only connection cannot tell whether another writer holds the lock.
 * Probe separately, with no SQL changes and no attempt to break a lock. */
function probeWriter(file: string): void {
  if (!ordinary(file)) throw new ProfileError('unreadable')
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=350; BEGIN IMMEDIATE; ROLLBACK;')
  } finally { db.close() }
}

function listPoints(dir: string): string[] {
  if (!directory(dir)) return []
  return readdirSync(dir).filter(name => POINT.test(name) && existsSync(join(dir, name + '.json')))
    .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
}

export function inspectProfile(data: string, writer = false): ProfileReport {
  const result: ProfileReport = { status: 'empty', readable: false, writer: 'not-tested', backups: 0 }
  try {
    if (!directory(data)) return result
    const dir = join(data, 'recovery')
    result.backups = listPoints(dir).length
    if (ordinary(join(dir, PENDING))) throw new ProfileError('interrupted')
    const parts = PARTS.filter(part => ordinary(join(data, part)))
    if (!parts.length) return result
    const file = join(data, DB)
    checkDatabase(file, false)
    result.readable = true
    if (writer) {
      probeWriter(file)
      result.writer = 'available'
    }
    result.status = 'ok'
  } catch (err) {
    result.status = classify(err)
    if (result.status === 'busy') result.writer = 'busy'
  }
  return result
}

interface Seal {
  created: number
  appVersion: string
  sha256: string
  file: string
}

function verifiedPoint(dir: string, name: string): Seal {
  if (!POINT.test(name)) throw new ProfileError('verify')
  const file = join(dir, name)
  const seal: Seal = JSON.parse(readSmall(file + '.json'))
  if (seal.file !== name || seal.created !== Number(name.split('-')[1]) ||
      typeof seal.appVersion !== 'string' || !/^[a-f0-9]{64}$/.test(seal.sha256) ||
      PARTS.slice(1).some(p => existsSync(file + p.slice(DB.length))) || sha(file) !== seal.sha256) {
    throw new ProfileError('verify')
  }
  return seal
}

/** A snapshot contains the local SQLite state, not browser cookies, workspaces
 * or file snapshot blobs. SQLite's backup API includes committed WAL frames. */
export async function saveProfile(data: string, appVersion: string, auto = false): Promise<string> {
  const report = inspectProfile(data)
  if (report.status !== 'ok') throw new ProfileError(report.status)
  const dir = join(data, 'recovery')
  directory(dir, true)
  const now = Date.now()
  const name = (auto ? 'auto-' : 'manual-') + now + '-' + randomUUID().replace(/-/g, '').slice(0, 12) + '.sqlite'
  const target = join(dir, name)
  const tmp = target + '.part'
  writeFileSync(tmp, '', { flag: 'wx', mode: 0o600 })
  const source = new DatabaseSync(join(data, DB), { readOnly: true })
  try {
    await backup(source, tmp, { rate: 256 })
  } finally { source.close() }
  const snapshot = new DatabaseSync(tmp)
  try { snapshot.exec('PRAGMA journal_mode=DELETE') } finally { snapshot.close() }
  checkDatabase(tmp, true)
  const seal: Seal = { created: now, appVersion, file: name, sha256: sha(tmp) }
  renameSync(tmp, target)
  createJson(target + '.json', seal)
  verifiedPoint(dir, name)
  if (auto) {
    for (const old of listPoints(dir).filter(n => n.startsWith('auto-') && n !== name).slice(LIMIT - 1)) {
      try {
        verifiedPoint(dir, old)
        unlinkSync(join(dir, old))
        unlinkSync(join(dir, old + '.json'))
      } catch { /* Keep unrecognised, modified or busy files. */ }
    }
  }
  return name
}

/** Runs before opening/migrating the store, never after a failed migration. */
export async function prepareProfile(data: string, version: string): Promise<void> {
  let state = inspectProfile(data, true).status
  for (let retry = 0; state === 'busy' && retry < 2; retry++) {
    await new Promise(resolve => setTimeout(resolve, 300 * (retry + 1)))
    state = inspectProfile(data, true).status
  }
  if (state === 'empty') return
  if (state !== 'ok') throw new ProfileError(state)
  const dir = join(data, 'recovery')
  const newest = listPoints(dir).find(n => n.startsWith('auto-'))
  if (newest) {
    try {
      const point = verifiedPoint(dir, newest)
      const age = Date.now() - point.created
      if (point.appVersion === version && age >= 0 && age < DAY) return
    } catch { /* Rebuild a fresh point from the checked live source. */ }
  }
  try { await saveProfile(data, version, true) } catch { throw new ProfileError('backup') }
}

interface Swap {
  archive: string
  before: Fingerprint
  next: string
}

function fingerprint(dir: string): Fingerprint {
  const items: Fingerprint = {}
  for (const part of PARTS) if (ordinary(join(dir, part))) items[part] = sha(join(dir, part))
  return items
}

/** Roll back only an unfinished swap. Each original part is verified in its
 * old or new location before touching anything, including after a power loss. */
export function rollbackSwap(data: string): void {
  const dir = join(data, 'recovery')
  if (!directory(data) || !directory(dir)) throw new ProfileError('restore')
  const marker = join(dir, PENDING)
  const move: Swap = JSON.parse(readSmall(marker))
  if (!/^before-[a-f0-9-]{36}$/.test(move.archive) || !/^[a-f0-9]{64}$/.test(move.next)) throw new ProfileError('unsafe')
  const saved = join(dir, move.archive)
  if (!directory(saved)) throw new ProfileError('restore')
  const archived = fingerprint(saved)
  const live = fingerprint(data)
  for (const part of PARTS) {
    const from = move.before[part]
    const installed = part === DB && live[part] === move.next
    if (from !== undefined && !/^[a-f0-9]{64}$/.test(from)) throw new ProfileError('unsafe')
    if (archived[part] ? archived[part] !== from || (live[part] && !installed)
      : live[part] !== from && !(installed && !from)) throw new ProfileError('restore')
  }
  if (live[DB] === move.next && (archived[DB] || !move.before[DB])) {
    renameSync(join(data, DB), join(saved, 'unused-' + randomUUID() + '.sqlite'))
  }
  for (const part of PARTS) if (archived[part]) renameSync(join(saved, part), join(data, part))
  const restored = fingerprint(data)
  if (PARTS.some(k => restored[k] !== move.before[k])) throw new ProfileError('restore')
  unlinkSync(marker)
}

/** Called only from an explicit confirmed maintenance session under the app
 * singleton. Never open a new empty database to replace a damaged one. */
export function restoreProfile(data: string, previous = false): string {
  const status = inspectProfile(data, true).status
  if (!['ok', 'empty', 'corrupt'].includes(status)) throw new ProfileError(status)
  const dir = join(data, 'recovery')
  const name = listPoints(dir)[previous ? 1 : 0]
  if (!name) throw new ProfileError('no-backup')
  const point = verifiedPoint(dir, name)
  const archive = 'before-' + randomUUID()
  const saved = join(dir, archive)
  mkdirSync(saved)
  const staging = join(saved, 'next.sqlite')
  copyFileSync(join(dir, name), staging, constants.COPYFILE_EXCL)
  if (sha(staging) !== point.sha256) throw new ProfileError('verify')
  checkDatabase(staging, true)
  const db = new DatabaseSync(staging)
  try {
    // A backup is historical data, not consent to re-run scheduled work.
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE;')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(t => t.name))
    if (tables.has('lead_checkpoints')) {
      const hasTicket = db.prepare('PRAGMA table_info(lead_checkpoints)').all().some(r => r.name === 'goal_resume')
      db.exec('UPDATE lead_checkpoints SET owner_pid=0, announced=0' + (hasTicket ? ', goal_resume=NULL' : ''))
    }
    if (tables.has('schedules')) db.exec("UPDATE schedules SET status='cancelled' WHERE status='active'")
    db.exec('COMMIT')
  } finally { db.close() }
  checkDatabase(staging, true)
  const move: Swap = { archive, before: fingerprint(data), next: sha(staging) }
  const marker = join(dir, PENDING)
  createJson(join(saved, 'before.json'), move)
  createJson(marker, move)
  try {
    for (const part of PARTS) {
      if (move.before[part]) {
        const file = join(data, part)
        if (sha(file) !== move.before[part]) throw new ProfileError('busy')
        renameSync(file, join(saved, part))
      }
    }
    if (PARTS.some(p => existsSync(join(data, p)))) throw new ProfileError('busy')
    renameSync(staging, join(data, DB))
    if (sha(join(data, DB)) !== move.next) throw new ProfileError('verify')
    checkDatabase(join(data, DB), true)
    unlinkSync(marker)
  } catch (err) {
    rollbackSwap(data)
    throw err
  }
  return name
}

export const CARE_ACTIONS = ['diagnose', 'read-only', 'list-backups', 'backup', 'restore-latest', 'restore-previous', 'rollback-interrupted', 'export-diagnostics'] as const
export type CareAction = (typeof CARE_ACTIONS)[number]

export async function profileCommand(dataDir: string, action: CareAction, version: string): Promise<number> {
  const data = resolve(dataDir)
  try {
    if (action === 'list-backups') {
      if (!directory(data)) throw new ProfileError('no-backup')
      const dir = join(data, 'recovery')
      const entries = listPoints(dir).slice(0, 2)
      if (!entries.length) throw new ProfileError('no-backup')
      // Describe exactly the slots restoreProfile would use. Never skip an
      // invalid point silently or echo untrusted metadata into the terminal.
      for (const [index, name] of entries.entries()) {
        const label = index === 0 ? 'latest' : 'previous'
        try {
          const point = verifiedPoint(dir, name)
          const local = new Date(point.created).toLocaleString('sv-SE', { hour12: false })
          console.log('PROFILE_POINT ' + label + ' ' + name.split('-')[0] + ' local=' + local + ' SHA256_OK')
        } catch {
          console.log('PROFILE_POINT ' + label + ' INVALID')
        }
      }
    } else if (action === 'backup') {
      const file = await saveProfile(data, version)
      console.log('PROFILE_BACKUP_VERIFIED ' + basename(file))
    } else if (action === 'restore-latest' || action === 'restore-previous') {
      console.log('PROFILE_RESTORED ' + restoreProfile(data, action === 'restore-previous') + '; old files retained, schedules disabled')
    } else if (action === 'rollback-interrupted') {
      rollbackSwap(data)
      console.log('PROFILE_ROLLBACK_VERIFIED')
    } else {
      const report = inspectProfile(data, action === 'diagnose')
      if (action === 'export-diagnostics') {
        if (report.status === 'unsafe') throw new ProfileError('unsafe')
        directory(data, true)
        const dir = join(data, 'diagnostics')
        directory(dir, true)
        const file = 'health-' + randomUUID() + '.json'
        // Explicit allow-list. Do not include logs, account data, paths, prompts,
        // file names, environment variables, URLs, commands or exception messages.
        createJson(join(dir, file), {
          format: 1, version, platform: process.platform, arch: process.arch,
          electron: process.versions.electron, node: process.versions.node, profile: report
        })
        console.log('PROFILE_DIAGNOSTICS ' + file)
      } else {
        console.log('PROFILE_' + report.status.toUpperCase() + ' readable=' + report.readable +
          ' writer=' + report.writer + ' backups=' + report.backups)
        if (report.status !== 'ok' && report.status !== 'empty') return 2
      }
    }
    return 0
  } catch (err) {
    console.error('PROFILE_' + (err instanceof ProfileError ? err.code : classify(err)).toUpperCase())
    return 2
  }
}
