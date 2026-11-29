import Database from 'better-sqlite3'
import { log } from './log.js'
import { skuKey } from './sheet/read.js'
import { norm } from './sheet/schema.js'

export type DB = Database.Database

const SCHEMA = `
CREATE TABLE IF NOT EXISTS shops (
  id INTEGER PRIMARY KEY,
  sheet_id TEXT NOT NULL UNIQUE,
  sheet_title TEXT NOT NULL DEFAULT '',
  settings TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  shop_id INTEGER REFERENCES shops(id),
  token_hash TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS pairings (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  device_id INTEGER NOT NULL REFERENCES devices(id),
  shop_id INTEGER REFERENCES shops(id),
  status TEXT NOT NULL DEFAULT 'waiting',
  token_sent INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  shop_id INTEGER NOT NULL REFERENCES shops(id),
  device_id INTEGER NOT NULL REFERENCES devices(id),
  phase TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  units INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS picks (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  item TEXT NOT NULL,
  shelf TEXT NOT NULL,
  known INTEGER NOT NULL,
  need INTEGER NOT NULL,
  found INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  sheet_on_hand INTEGER,
  reorder_at INTEGER,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  order_no TEXT NOT NULL,
  order_date TEXT NOT NULL DEFAULT '',
  day REAL,
  customer TEXT NOT NULL DEFAULT '',
  customer_first TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS lines (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  pick_id INTEGER REFERENCES picks(id) ON DELETE CASCADE,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  item TEXT NOT NULL,
  qty INTEGER NOT NULL,
  picked_before INTEGER NOT NULL,
  picked_now INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  message TEXT NOT NULL DEFAULT '',
  source TEXT,
  status TEXT NOT NULL DEFAULT 'drafting',
  gen INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY,
  shop_id INTEGER NOT NULL REFERENCES shops(id),
  session_id INTEGER,
  job TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting',
  tries INTEGER NOT NULL DEFAULT 0,
  next_try_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS actions (
  device_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  status INTEGER NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, key)
);
-- What each glasses action did, saved in the same transaction as the change it made, so a
-- repeated Idempotency-Key gets that action's answer even when the HTTP answer wasn't saved.
CREATE TABLE IF NOT EXISTS receipts (
  device_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  session_id INTEGER,
  result TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, key)
);
-- Items (SKU keys, normalised order numbers) a held job touched, for its session: a later
-- change to one waits for the seller to check the Log and start a new session. Saved in the
-- transaction that holds the job, so a restart can't lose them.
CREATE TABLE IF NOT EXISTS holds (
  shop_id INTEGER NOT NULL,
  session_id INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  job_id INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (shop_id, session_id, kind, value)
);
CREATE INDEX IF NOT EXISTS outbox_shop ON outbox(shop_id, status, id);
CREATE INDEX IF NOT EXISTS picks_session ON picks(session_id, position);
CREATE INDEX IF NOT EXISTS lines_session ON lines(session_id);
CREATE INDEX IF NOT EXISTS orders_session ON orders(session_id, position);
`

/** Adds a column to a table made by an earlier version, if it isn't there yet. */
function addColumn(db: DB, table: string, column: string, def: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.some(c => c.name === column)) return false
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`)
  return true
}

export function openDb(path: string): DB {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.exec(SCHEMA)
  addColumn(db, 'outbox', 'op', 'TEXT')
  addColumn(db, 'outbox', 'result', 'TEXT')
  addColumn(db, 'picks', 'last_op', 'TEXT')
  addColumn(db, 'notes', 'attempt', 'TEXT')
  addColumn(db, 'pairings', 'secret_hash', 'TEXT')
  addColumn(db, 'outbox', 'fence', 'INTEGER')
  addColumn(db, 'outbox', 'attempts', 'INTEGER NOT NULL DEFAULT 0')
  addColumn(db, 'outbox', 'plans', 'TEXT')
  addColumn(db, 'outbox', 'settled_at', 'INTEGER')
  if (addColumn(db, 'picks', 'confirmed', 'TEXT')) {
    // A pick's confirmed state is how the Sheet has it once its last landed job is counted.
    // Picks an earlier version changed: take their state as it is now.
    db.exec(`UPDATE picks SET confirmed = json_object('id', id, 'status', status, 'op', last_op, 'found', found,
      'lines', json((SELECT json_group_object(CAST(l.id AS TEXT), l.picked_now) FROM lines l WHERE l.pick_id = picks.id)))
      WHERE status != 'open'`)
  }
  db.exec(`CREATE INDEX IF NOT EXISTS outbox_op ON outbox(op)`)
  db.transaction(() => linkPendingPicks(db))()
  closeExtraSessions(db)
  // Only one picking or packing session per shop, enforced by SQLite itself.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS one_open_session ON sessions(shop_id) WHERE phase IN ('picking','packing')`)
  return db
}

interface PickTargetRow { id: number; status: string; op: string | null; found: number | null; lines: Record<string, number> }
interface QueuedPickJob {
  op: string; kind: string; pick?: PickTargetRow
  orders?: { orderNo: string; sku: string; add?: number }[]
  stock?: { sku: string }[]
  log?: { sku?: string; order?: string; change?: string }[]
}

/**
 * Jobs queued by the version before job targets (ef791d1) don't say which pick they change or
 * how they leave it, and the confirmed state of its picks was taken from what the lens showed,
 * changes not yet written included. So a refusal couldn't put the pick back. For each pick with
 * such a job still waiting: its confirmed state becomes what its last landed job left (open if
 * none did), and each waiting job gets the state it leaves the pick in. A pick whose jobs can't
 * be read that way is held for the seller to check (see Outbox.held). Jobs this version queues
 * always carry their target, so later runs find nothing to do.
 */
export function linkPendingPicks(db: DB, now = Date.now()): number {
  const waiting = db.prepare(
    `SELECT DISTINCT session_id FROM outbox WHERE status = 'waiting' AND session_id IS NOT NULL
     AND json_extract(job, '$.kind') IN ('pick','unpick','short') AND json_extract(job, '$.pick') IS NULL`,
  ).all() as { session_id: number }[]
  let linked = 0
  for (const { session_id: sessionId } of waiting) {
    const jobs = db.prepare(
      `SELECT id, shop_id, status, job FROM outbox WHERE session_id = ? AND status IN ('done','waiting') AND json_extract(job, '$.kind') IN ('pick','unpick','short') ORDER BY id`,
    ).all(sessionId) as { id: number; shop_id: number; status: string; job: string }[]
    const picks = db.prepare(`SELECT id, sku FROM picks WHERE session_id = ?`).all(sessionId) as { id: number; sku: string }[]
    const pickOf = new Map(picks.map(p => [skuKey(p.sku), p.id]))
    const bySku = new Map<string, typeof jobs>()
    for (const j of jobs) {
      const job = JSON.parse(j.job) as QueuedPickJob
      const sku = job.log?.[0]?.sku || job.orders?.[0]?.sku || job.stock?.[0]?.sku || ''
      const k = skuKey(sku)
      bySku.set(k, [...(bySku.get(k) ?? []), j])
    }
    for (const [k, list] of bySku) {
      if (!list.some(j => j.status === 'waiting' && !(JSON.parse(j.job) as QueuedPickJob).pick)) continue
      const pickId = pickOf.get(k)
      const shopId = list[0].shop_id
      const hold = (jobId: number) => db.prepare(`INSERT OR IGNORE INTO holds (shop_id, session_id, kind, value, job_id, created_at) VALUES (?, ?, 'sku', ?, ?, ?)`)
        .run(shopId, sessionId, k, jobId, now)
      if (pickId === undefined) { hold(list[0].id); continue }
      const lines = db.prepare(
        `SELECT l.id, o.order_no FROM lines l JOIN orders o ON o.id = l.order_id WHERE l.pick_id = ? ORDER BY o.position, l.position`,
      ).all(pickId) as { id: number; order_no: string }[]
      let confirmed: PickTargetRow | null = null
      let unsure = false
      for (const j of list) {
        const job = JSON.parse(j.job) as QueuedPickJob
        const target = job.pick ?? targetOf(job, pickId, lines)
        if (!target) { unsure = true; hold(j.id); break }
        if (j.status === 'done') { confirmed = target; continue }
        if (!job.pick) {
          db.prepare(`UPDATE outbox SET job = ? WHERE id = ?`).run(JSON.stringify({ ...job, pick: target }), j.id)
          linked++
        }
      }
      if (!unsure) db.prepare(`UPDATE picks SET confirmed = ? WHERE id = ?`).run(confirmed ? JSON.stringify(confirmed) : null, pickId)
      log.warn('picks.linked', { session: sessionId, pick: pickId, held: unsure, confirmed: confirmed?.status ?? 'open' })
    }
  }
  return linked
}

/**
 * The state a job of the version before job targets leaves its pick in, from what it says:
 * a pick gives each line what it adds, an undo leaves it open, and a short gives each line what
 * its Log row says it got. Null when the job doesn't match the pick's lines.
 */
function targetOf(job: QueuedPickJob, pickId: number, lines: { id: number; order_no: string }[]): PickTargetRow | null {
  const zero = Object.fromEntries(lines.map(l => [String(l.id), 0]))
  if (job.kind === 'unpick') return { id: pickId, status: 'open', op: null, found: null, lines: zero }
  let got: { orderNo: string; n: number }[]
  if (job.kind === 'pick') {
    got = (job.orders ?? []).map(o => ({ orderNo: o.orderNo, n: Number(o.add) }))
  } else {
    // "#1041 1/1, #1043 1/2": each line's units, in the pick's line order.
    got = String(job.log?.[0]?.order ?? '').split(', ').filter(Boolean).map(part => {
      const m = /^(.*) (\d+)\/\d+$/.exec(part)
      return m ? { orderNo: m[1], n: Number(m[2]) } : { orderNo: '', n: NaN }
    })
  }
  if (got.length !== lines.length) return null
  const out: Record<string, number> = {}
  for (let i = 0; i < lines.length; i++) {
    if (norm(got[i].orderNo) !== norm(lines[i].order_no) || !Number.isInteger(got[i].n) || got[i].n < 0) return null
    out[String(lines[i].id)] = got[i].n
  }
  if (job.kind === 'pick') return { id: pickId, status: 'picked', op: job.op, found: null, lines: out }
  const found = /^found (\d+) of/.exec(String(job.log?.[0]?.change ?? ''))
  if (!found) return null
  return { id: pickId, status: 'short', op: null, found: Number(found[1]), lines: out }
}

/**
 * The version before the unique index let a shop have two open sessions. Before the index is
 * made, the newest stays open and the others close. Their queued Sheet writes stay in the
 * outbox and still run: the queue belongs to the shop, not the session.
 */
export function closeExtraSessions(db: DB, now = Date.now()): number {
  const extra = db.prepare(
    `SELECT shop_id, MAX(id) AS keep FROM sessions WHERE phase IN ('picking','packing') GROUP BY shop_id HAVING COUNT(*) > 1`,
  ).all() as { shop_id: number; keep: number }[]
  let closed = 0
  for (const e of extra) {
    closed += db.prepare(`UPDATE sessions SET phase = 'done', finished_at = ? WHERE shop_id = ? AND phase IN ('picking','packing') AND id != ?`)
      .run(now, e.shop_id, e.keep).changes
  }
  if (closed) log.warn('sessions.closed_extra', { closed })
  return closed
}

const RETENTION_MS = 7 * 24 * 3600 * 1000

/** Deletes session data, including customer names and contacts, after 7 days. The Sheet stays the record. */
export function purgeOld(db: DB, now = Date.now()): number {
  const cutoff = now - RETENTION_MS
  const res = db.prepare(
    `DELETE FROM sessions WHERE COALESCE(finished_at, started_at) < ? AND id NOT IN (SELECT session_id FROM outbox WHERE status = 'waiting' AND session_id IS NOT NULL)`,
  ).run(cutoff)
  db.prepare(`DELETE FROM outbox WHERE status != 'waiting' AND created_at < ?`).run(cutoff)
  db.prepare(`DELETE FROM pairings WHERE expires_at < ?`).run(cutoff)
  db.prepare(`DELETE FROM actions WHERE created_at < ?`).run(now - 24 * 3600 * 1000)
  db.prepare(`DELETE FROM receipts WHERE created_at < ?`).run(now - 24 * 3600 * 1000)
  return res.changes
}
