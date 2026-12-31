/** Per-home exclusion for Schedule operations, with a durable link to interrupted timed inbox writes. */
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ScheduleTask } from './storage.ts'
import type { ScheduleId } from './types.ts'

/** The connection owns the lock, including across commits to the attempt journal. Closing or process exit releases it. */
export class ScheduleCoordinator {
  private connection: DatabaseSync | undefined

  constructor(private readonly home: string) {}

  /**
   * Run one local FIFO slot under the same lock as other profile Hosts. Never block the Node thread on a peer.
   * @param work - Reload the domain, run the operation and await all task writes.
   * @param stopped - Whether the owner stopped accepting work while another Host held the lock.
   * @returns The result of the protected operation.
   */
  async run<T>(work: () => Promise<T>, stopped: () => boolean): Promise<T> {
    const db = new DatabaseSync(join(this.home, '.schedule.sqlite'))
    try {
      const deadline = performance.now() + 10_000
      for (;;) {
        if (stopped()) throw new Error('Schedule service is stopping')
        try {
          db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE')
          break
        } catch (error) {
          // SQLITE_BUSY. A later drive retries after the foreground wait budget expires.
          if (!(error instanceof Error && 'errcode' in error && error.errcode === 5) || performance.now() >= deadline) throw error
          await delay(50)
        }
      }
      db.exec(`CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, due TEXT NOT NULL, target TEXT NOT NULL, occurrence TEXT NOT NULL, message TEXT NOT NULL
      ) STRICT; COMMIT`)
      this.connection = db
      return await work()
    } finally {
      this.connection = undefined
      db.close()
    }
  }

  /** Record the proposed message before followup, without consuming the occurrence. */
  prepare(id: ScheduleId, due: string, target: SessionId, occurrence: string, message: MessageId): void {
    this.db.prepare('INSERT OR REPLACE INTO attempts VALUES (?, ?, ?, ?, ?)').run(id, due, target, occurrence, message)
  }

  /** Find an interrupted delivery only for the same unadvanced task and destination. */
  attempt(task: ScheduleTask, target: SessionId): { messageId: MessageId; occurrenceAt: string } | undefined {
    const row = this.db.prepare('SELECT occurrence, message FROM attempts WHERE id = ? AND due = ? AND target = ?')
      .get(task.record.id, task.record.scheduledAt, target)
    if (row === undefined) return
    if (typeof row.message !== 'string' || typeof row.occurrence !== 'string' || !Number.isFinite(Date.parse(row.occurrence))) {
      throw new Error(`schedule: invalid interrupted delivery for ${task.record.id}`)
    }
    return { messageId: MessageId(row.message), occurrenceAt: row.occurrence }
  }

  /** Retire the attempt after the task receipt or deletion has committed. */
  forget(id: ScheduleId): void {
    this.db.prepare('DELETE FROM attempts WHERE id = ?').run(id)
  }

  private get db(): DatabaseSync {
    if (this.connection === undefined) throw new Error('Schedule journal accessed outside its operation')
    return this.connection
  }
}
