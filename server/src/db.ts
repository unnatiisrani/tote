import Database from 'better-sqlite3'
import { log } from './log.js'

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
  closeExtraSessions(db)
  // Only one picking or packing session per shop, enforced by SQLite itself.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS one_open_session ON sessions(shop_id) WHERE phase IN ('picking','packing')`)
  return db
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
