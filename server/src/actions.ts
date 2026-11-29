import type { DB } from './db.js'

/** Saved answers to glasses actions, by device and Idempotency-Key. Kept for a day. */
export class ActionStore {
  constructor(private db: DB, private now = () => Date.now()) {}

  get(deviceId: number, key: string): { status: number; body: string } | null {
    const r = this.db.prepare(`SELECT status, body FROM actions WHERE device_id = ? AND key = ?`).get(deviceId, key) as { status: number; body: string } | undefined
    return r ?? null
  }

  save(deviceId: number, key: string, res: { status: number; body: string }) {
    this.db.prepare(`INSERT OR REPLACE INTO actions (device_id, key, status, body, created_at) VALUES (?, ?, ?, ?, ?)`).run(deviceId, key, res.status, res.body, this.now())
  }
}
