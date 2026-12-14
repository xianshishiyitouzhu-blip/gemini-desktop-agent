import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  applyPatch,
  createTwoFilesPatch,
  diffLines,
  parsePatch,
  reversePatch,
  structuredPatch,
  type StructuredPatch
} from 'diff'
import {
  SNAPSHOT_UNDO_PREFIX,
  hunkUndoToolCallId,
  undoneHunksOf,
  type FileSnapshotRecord,
  type SnapshotRollbackResult
} from '@shared/index'
import type { SqliteStore } from '../db/sqliteStore'
import { sharedFileMutex } from './asyncFileMutex'
import { decodeTextBuffer, encodeText, type TextFileEncoding } from './textEncoding'

export async function atomicWriteBuffer(targetPath: string, data: Buffer): Promise<void> {
  const absPath = resolve(targetPath)
  const dir = dirname(absPath)
  await mkdir(dir, { recursive: true })
  const tmpPath = join(dir, `.${basename(absPath)}.gda-${randomUUID().slice(0, 8)}.tmp`)
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(tmpPath, 'w')
    await fh.writeFile(data)
    await fh.sync()
    await fh.close()
    fh = null
    await rename(tmpPath, absPath)
  } catch (err) {
    if (fh) {
      try {
        await fh.close()
      } catch {
        // ignore
      }
    }
    try {
      await unlink(tmpPath)
    } catch {
      // ignore
    }
    throw err
  }
}

export class SnapshotManager {
  private readonly casDir: string

  constructor(
    private readonly store: SqliteStore,
    dataDir: string,
    private readonly onSnapshotCreated?: (snapshot: FileSnapshotRecord) => void
  ) {
    this.casDir = join(resolve(dataDir), 'cas')
  }

  private sha256Hex(buf: Buffer): string {
    return createHash('sha256').update(buf).digest('hex')
  }

  private getCasObjectPath(sha256: string): string {
    return join(this.casDir, sha256.slice(0, 2), sha256)
  }

  private async storeCasObject(buf: Buffer): Promise<string> {
    const hash = this.sha256Hex(buf)
    const objPath = this.getCasObjectPath(hash)
    if (!existsSync(objPath)) {
      await atomicWriteBuffer(objPath, buf)
    }
    return hash
  }

  private async readCasObject(sha256: string): Promise<Buffer> {
    const objPath = this.getCasObjectPath(sha256)
    return readFile(objPath)
  }

  /** Writes the file and records the change. The caller holds the file's sharedFileMutex lock (the file tools do). */
  public async recordAndWriteTextFile(opts: {
    conversationId: string
    turnIndex: number
    toolCallId: string
    filePath: string
    nextContent: string
    /** Encoding to write the text in (defaults to UTF-8); the file tools keep a file's own encoding. */
    encoding?: TextFileEncoding
  }): Promise<FileSnapshotRecord> {
    const absPath = resolve(opts.filePath)
    const existedBefore = existsSync(absPath)
    let beforeBuf: Buffer | null = null
    let beforeText = ''
    let beforeSha256: string | null = null

    if (existedBefore) {
      beforeBuf = await readFile(absPath)
      beforeSha256 = await this.storeCasObject(beforeBuf)
      beforeText = decodeTextBuffer(beforeBuf).text
    }

    const afterBuf = encodeText(opts.nextContent, opts.encoding ?? 'utf8')
    const afterSha256 = await this.storeCasObject(afterBuf)

    await atomicWriteBuffer(absPath, afterBuf)

    const unifiedDiff = createTwoFilesPatch(
      absPath,
      absPath,
      beforeText,
      opts.nextContent,
      existedBefore ? 'before' : '/dev/null',
      'after',
      { context: 3 }
    )

    const record: FileSnapshotRecord = {
      id: `snap_${randomUUID().slice(0, 12)}`,
      conversationId: opts.conversationId,
      turnIndex: opts.turnIndex,
      toolCallId: opts.toolCallId,
      filePath: absPath,
      existedBefore,
      beforeSha256,
      afterSha256,
      unifiedDiff,
      createdAt: new Date().toISOString()
    }

    this.store.insertSnapshot(record)
    this.onSnapshotCreated?.(record)
    return record
  }

  /**
   * Lines added and removed between the file as it was before the first of these snapshots and as
   * the last one left it (all of one file, oldest first): the net change of several edits.
   */
  public async netLineChange(
    snapshots: FileSnapshotRecord[]
  ): Promise<{ added: number; removed: number; created: boolean; deleted: boolean }> {
    const first = snapshots[0]
    const last = snapshots[snapshots.length - 1]
    if (!first || !last) return { added: 0, removed: 0, created: false, deleted: false }
    const created = !first.existedBefore
    const deleted = last.afterSha256 === null
    try {
      const before =
        first.existedBefore && first.beforeSha256
          ? decodeTextBuffer(await this.readCasObject(first.beforeSha256)).text
          : ''
      const after = last.afterSha256 ? decodeTextBuffer(await this.readCasObject(last.afterSha256)).text : ''
      if (before.length + after.length <= 4_000_000) {
        let added = 0
        let removed = 0
        for (const part of diffLines(before, after)) {
          if (part.added) added += part.count ?? 0
          else if (part.removed) removed += part.count ?? 0
        }
        return { added, removed, created, deleted }
      }
    } catch {
      // A stored version is missing: count the recorded diffs instead
    }
    let added = 0
    let removed = 0
    for (const snap of snapshots) {
      for (const line of snap.unifiedDiff.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) added++
        else if (line.startsWith('-') && !line.startsWith('---')) removed++
      }
    }
    return { added, removed, created, deleted }
  }

  /**
   * Undoes one recorded change to one file without losing what happened to the file afterwards:
   * - the file is as the change left it: the pre-change version is restored exactly;
   * - it was edited since (by the user or a later agent edit): only this change's lines are taken
   *   out and the later edits stay, like `git revert`;
   * - that is not possible (overlapping edits, file deleted, not text): nothing is written and a
   *   conflict is returned; `force` then restores the pre-change version anyway.
   * Other files, and other changes to this file, are left alone. The undo is recorded as a snapshot
   * of its own, so it can be undone in turn (a forced undo included).
   */
  public async rollbackToSnapshot(
    snapshotId: string,
    opts: { force?: boolean } = {}
  ): Promise<SnapshotRollbackResult> {
    const snap = this.store.getSnapshot(snapshotId)
    if (!snap) {
      throw new Error(`Snapshot "${snapshotId}" not found.`)
    }
    // Read, decide and write in one go: edit_file / write_file and other undos of the file wait
    return sharedFileMutex.withLock(resolve(snap.filePath), () => this.rollbackLocked(snap, opts))
  }

  private async rollbackLocked(snap: FileSnapshotRecord, opts: { force?: boolean }): Promise<SnapshotRollbackResult> {
    const absPath = resolve(snap.filePath)
    const current = existsSync(absPath) ? await readFile(absPath) : null
    const currentSha = current ? this.sha256Hex(current) : null
    // null: the file did not exist before the change (or the change deleted it)
    const before = snap.beforeSha256 ? await this.readCasObject(snap.beforeSha256) : null
    const unchanged: SnapshotRollbackResult = { status: 'already-reverted', filePath: absPath, restoredFiles: [] }

    let target: Buffer | null
    let keptLaterEdits = false
    if (currentSha === snap.beforeSha256) {
      return unchanged
    } else if (currentSha === snap.afterSha256) {
      target = before
    } else {
      const after = snap.afterSha256 ? await this.readCasObject(snap.afterSha256) : null
      // Parts of the change the user already undid one by one stay as they are
      const undoneHunks = undoneHunksOf(snap.id, this.store.listSnapshots(snap.conversationId)).hunks
      const revert =
        current && before && after
          ? revertTextChange({ after, before, unifiedDiff: snap.unifiedDiff }, current, undoneHunks)
          : null
      if (revert?.kind === 'already-reverted') return unchanged
      if (revert?.kind === 'merged') {
        target = revert.content
        // Not when it only finished an undo begun part by part: then nothing else changed
        keptLaterEdits = !(before && target.equals(before))
      } else if (opts.force) {
        target = before
      } else {
        return {
          status: 'conflict',
          filePath: absPath,
          conflict: !current ? 'deleted' : revert?.kind === 'not-text' ? 'not-text' : 'modified',
          forceDeletesFile: before === null,
          restoredFiles: []
        }
      }
    }

    // Keep both versions in the store before touching the file, so the undo can always be undone
    const previousSha = current ? await this.storeCasObject(current) : null
    const targetSha = target ? await this.storeCasObject(target) : null
    if (target) {
      await atomicWriteBuffer(absPath, target)
    } else if (current) {
      await rm(absPath, { force: true })
    }

    const record: FileSnapshotRecord = {
      id: `snap_${randomUUID().slice(0, 12)}`,
      conversationId: snap.conversationId,
      turnIndex: snap.turnIndex,
      toolCallId: `${SNAPSHOT_UNDO_PREFIX}${snap.id}`,
      filePath: absPath,
      existedBefore: current !== null,
      beforeSha256: previousSha,
      afterSha256: targetSha,
      unifiedDiff: createTwoFilesPatch(
        absPath,
        absPath,
        current ? decodeTextBuffer(current).text : '',
        target ? decodeTextBuffer(target).text : '',
        current ? 'before' : '/dev/null',
        target ? 'after' : '/dev/null',
        { context: 3 }
      ),
      createdAt: new Date().toISOString()
    }
    this.store.insertSnapshot(record)
    this.onSnapshotCreated?.(record)

    return {
      status: 'reverted',
      filePath: absPath,
      keptLaterEdits,
      undoSnapshotId: record.id,
      restoredFiles: [absPath]
    }
  }

  /**
   * Takes one hunk of a recorded change out of the file (the `@@` blocks of its stored diff, counted
   * from 0) and leaves the rest of the change, and anything edited since, as it is. Recorded as a
   * snapshot of its own, so it can be undone in turn. A change that created or deleted the whole
   * file has no hunks to pick from: undo it as a whole.
   */
  public async revertHunk(snapshotId: string, hunkIndex: number): Promise<SnapshotRollbackResult> {
    const snap = this.store.getSnapshot(snapshotId)
    if (!snap) {
      throw new Error(`Snapshot "${snapshotId}" not found.`)
    }
    if (!snap.existedBefore || !snap.beforeSha256 || !snap.afterSha256) {
      throw new Error('这处修改新建或删除了整个文件，只能整个撤销。')
    }
    const parsed = parsePatch(snap.unifiedDiff)[0]
    const hunk = parsed?.hunks[hunkIndex]
    if (!parsed || !hunk) {
      throw new Error(`这处修改没有第 ${hunkIndex + 1} 块。`)
    }
    // Two hunks undone at once would both start from the same file and the second write would
    // bring back the first hunk: one at a time per file, in step with edit_file / write_file
    return sharedFileMutex.withLock(resolve(snap.filePath), () =>
      this.revertHunkLocked(snap, hunkIndex, { ...parsed, hunks: [hunk] })
    )
  }

  private async revertHunkLocked(
    snap: FileSnapshotRecord,
    hunkIndex: number,
    single: StructuredPatch
  ): Promise<SnapshotRollbackResult> {
    const absPath = resolve(snap.filePath)
    const conflict = (kind: NonNullable<SnapshotRollbackResult['conflict']>): SnapshotRollbackResult => ({
      status: 'conflict',
      filePath: absPath,
      conflict: kind,
      restoredFiles: []
    })
    if (!existsSync(absPath)) return conflict('deleted')
    const current = await readFile(absPath)
    const decoded = decodeTextBuffer(current)
    if (!decoded.encoding) return conflict('not-text')

    const reverted = applyPatch(decoded.text, reversePatch(single))
    if (reverted === false || reverted === decoded.text) {
      // The hunk's lines are already as they were before the change: undone earlier
      if (reverted !== false || applyPatch(decoded.text, single) !== false) {
        return { status: 'already-reverted', filePath: absPath, restoredFiles: [] }
      }
      // Edited since, right where this hunk is
      return conflict('modified')
    }

    const target = encodeText(reverted, decoded.encoding)
    const previousSha = await this.storeCasObject(current)
    const targetSha = await this.storeCasObject(target)
    await atomicWriteBuffer(absPath, target)

    const record: FileSnapshotRecord = {
      id: `snap_${randomUUID().slice(0, 12)}`,
      conversationId: snap.conversationId,
      turnIndex: snap.turnIndex,
      toolCallId: hunkUndoToolCallId(snap.id, hunkIndex),
      filePath: absPath,
      existedBefore: true,
      beforeSha256: previousSha,
      afterSha256: targetSha,
      unifiedDiff: createTwoFilesPatch(absPath, absPath, decoded.text, reverted, 'before', 'after', { context: 3 }),
      createdAt: new Date().toISOString()
    }
    this.store.insertSnapshot(record)
    this.onSnapshotCreated?.(record)
    return { status: 'reverted', filePath: absPath, undoSnapshotId: record.id, restoredFiles: [absPath] }
  }
}

type TextRevert =
  | { kind: 'merged'; content: Buffer }
  | { kind: 'already-reverted' }
  | { kind: 'overlap' }
  | { kind: 'not-text' }

/**
 * Takes a before→after change out of `current`, a later version of the file with other edits on
 * top of `after`: the change's own lines are reverted, everything else in `current` stays. Hunks in
 * `skipHunks` (numbered as in the change's recorded diff) were already undone on their own and are
 * left as they are. The result keeps `current`'s encoding. Fails ('overlap') when later edits
 * touched the lines still to revert.
 */
function revertTextChange(
  change: { after: Buffer; before: Buffer; unifiedDiff: string },
  current: Buffer,
  skipHunks: ReadonlySet<number>
): TextRevert {
  const a = decodeTextBuffer(change.after)
  const b = decodeTextBuffer(change.before)
  const c = decodeTextBuffer(current)
  if (!a.encoding || !b.encoding || !c.encoding) return { kind: 'not-text' }
  if (c.text === b.text) return { kind: 'already-reverted' }
  const forward = changeHunks(change.unifiedDiff, b.text, a.text)
  const remaining = forward.hunks.filter((_, i) => !skipHunks.has(i))
  if (remaining.length === 0) return { kind: 'already-reverted' }
  const merged = applyPatch(c.text, reversePatch({ ...forward, hunks: remaining }))
  if (merged === false) return { kind: 'overlap' }
  if (merged === c.text) return { kind: 'already-reverted' }
  return { kind: 'merged', content: encodeText(merged, c.encoding) }
}

/** A change's hunks, as the user saw them in its recorded diff */
function changeHunks(unifiedDiff: string, beforeText: string, afterText: string): StructuredPatch {
  try {
    const parsed = parsePatch(unifiedDiff)[0]
    if (parsed && parsed.hunks.length > 0) return parsed
  } catch {
    // Not readable: work it out again from the two versions
  }
  return structuredPatch('file', 'file', beforeText, afterText, '', '', { context: 3 })
}
