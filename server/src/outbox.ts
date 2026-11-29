import { randomBytes } from 'node:crypto'
import type { DB } from './db.js'
import { log } from './log.js'
import { SheetError, toSheetError, type Cell, type CellWrite, type Commit, type Grid, type SheetsApi } from './sheet/api.js'
import { HeaderError, isOpen, readOrders, readStock, skuKey, toNumber } from './sheet/read.js'
import { HEADERS, mapHeaders, norm, quoteTab, TABS } from './sheet/schema.js'

/**
 * A stock change. `delta` adds to the value read when the job runs; `set` replaces it;
 * `undoOf` reverses exactly what an earlier job's change on this SKU actually did.
 */
export interface StockOp { sku: string; delta?: number; set?: number; undoOf?: string }

/**
 * A change to an order's open rows for one SKU, found by Order and SKU when the job runs.
 * `add` adds units to Picked (spread over duplicate rows by their Qty); `undoOf` takes back
 * exactly what an earlier job added; `status` goes on every open row; `note` on the first.
 */
export interface OrderOp { orderNo: string; sku: string; add?: number; undoOf?: string; status?: string; note?: string }

export interface LogEntry {
  event: string
  sku: string
  order: string
  change: string
  detail: string
  /** Fill Before and After from this job's stock change on this SKU. */
  stockSku?: string
}

/** One unit of Sheet work, written in the same SQLite transaction as the state change it records. */
export interface Job {
  /** Random id. It goes in the Log row's Op column, in the same atomic write as the changes. */
  op: string
  sessionId: number | null
  kind: string
  time: string
  stock?: StockOp[]
  orders?: OrderOp[]
  /** At least one row: the first carries the receipt. */
  log: LogEntry[]
  /** Rows for Messages, keyed by its header names. */
  messages?: Record<string, Cell>[]
  /** SKUs to check against Reorder at when the job runs. */
  reorder?: { sku: string; item: string }[]
}

/** What a job actually did, kept so an undo can reverse it and Finish can report it. */
export interface JobResult {
  stock: Record<string, { before: number; after: number; held: boolean }>
  /** `${orderNo}|${skuKey}` to the units added to each matching open row, in row order. */
  picked: Record<string, number[]>
  reorder: { sku: string; item: string; onHand: number }[]
  /** True when a retry found the job's receipt instead of writing again. */
  fromReceipt?: boolean
}

/** Fails only this job: a key or column it needs isn't in the Sheet any more. */
export class KeyMissing extends Error {}

const DELAYS = [1, 2, 4, 8, 16, 32]

/** About 1, 2, 4, 8, 16 and 32 seconds, then every 60, with jitter. */
export function backoffMs(tries: number, rand = Math.random): number {
  const base = tries <= DELAYS.length ? DELAYS[Math.max(0, tries - 1)] : 60
  const jitter = 0.8 + rand() * 0.4
  return Math.round(base * 1000 * jitter)
}

export function nowText(d = new Date()): string {
  // Local time, readable in a Sheet cell: 2026-11-29 21:04:05
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function newOp(): string {
  return randomBytes(6).toString('hex')
}

export function enqueue(db: DB, shopId: number, job: Omit<Job, 'op'> & { op?: string }, now = Date.now()): { id: number; op: string } {
  const op = job.op ?? newOp()
  const full: Job = { ...job, op }
  const res = db.prepare(
    `INSERT INTO outbox (shop_id, session_id, op, job, status, tries, next_try_at, created_at) VALUES (?, ?, ?, ?, 'waiting', 0, ?, ?)`,
  ).run(shopId, job.sessionId, op, JSON.stringify(full), now, now)
  return { id: Number(res.lastInsertRowid), op }
}

const pickedKey = (orderNo: string, sku: string) => `${norm(orderNo)}|${skuKey(sku)}`

/** The earlier job an undo refers to: what it asked for, and what it did. */
export interface JobRef { job: Job; result: JobResult | null; status: string }

export interface SheetView {
  stock: Grid | null
  orders: Grid | null
  logHeader: Cell[]
  messagesHeader: Cell[]
  reorderHeader: Cell[]
}

/** Builds a row for an append tab from values keyed by its canonical header names, using the tab's current header order. */
export function rowFor(header: Cell[], canonical: string[], values: Record<string, Cell>): Cell[] {
  const cols = header.length ? mapHeaders(header, canonical) : Object.fromEntries(canonical.map((h, i) => [h, i]))
  const width = Math.max(header.length, ...Object.values(cols).map(i => i + 1), 0)
  const row: Cell[] = Array(width).fill('')
  for (const [name, v] of Object.entries(values)) {
    const i = cols[name]
    if (i !== undefined) row[i] = v
  }
  return row
}

/** Spreads units over rows: adding fills each row up to its Qty in row order; taking back empties from the last row. */
export function spread(rows: { qty: number; picked: number }[], amount: number): number[] {
  const incs = rows.map(() => 0)
  if (!rows.length || amount === 0) return incs
  let left = Math.abs(amount)
  if (amount > 0) {
    rows.forEach((r, i) => {
      const take = i === rows.length - 1 ? left : Math.min(left, Math.max(0, r.qty - r.picked))
      incs[i] = take
      left -= take
    })
  } else {
    for (let i = rows.length - 1; i >= 0 && left > 0; i--) {
      const take = Math.min(left, rows[i].picked)
      incs[i] = -take
      left -= take
    }
  }
  return incs
}

/**
 * Computes every cell write and appended row for a job against the values read in the
 * same run. Rows are found by key when the job runs, never by remembered row numbers.
 */
export function planWrites(job: Job, view: SheetView, sessionLabel: string, ref: (op: string) => JobRef | null): { commit: Commit; result: JobResult } {
  const cells: CellWrite[] = []
  const result: JobResult = { stock: {}, picked: {}, reorder: [] }

  let stockRows: ReturnType<typeof readStock> | null = null
  try {
    if (view.stock) stockRows = readStock(view.stock)
  } catch (err) {
    if (err instanceof HeaderError) throw new KeyMissing(`Sheet changed: ${err.message.replace(/^Stock has no (.+) column$/, '$1 missing')}`)
    throw err
  }

  if (job.stock?.length) {
    if (!stockRows) throw new Error('stock not read')
    const current = new Map<number, number>()
    for (const op of job.stock) {
      const key = skuKey(op.sku)
      const row = stockRows.rows.find(r => r.key === key)
      if (!row) throw new KeyMissing(`Sheet changed: ${op.sku} not found`)
      const before = current.get(row.row) ?? row.onHand
      let after: number
      if (op.set !== undefined) after = op.set
      else if (op.undoOf) {
        const r = ref(op.undoOf)
        const applied = r?.result?.stock[key]
        const reverse = applied ? applied.before - applied.after
          : !r || r.status === 'failed' ? 0
          : -(r.job.stock?.find(s => skuKey(s.sku) === key)?.delta ?? 0)
        after = before + reverse
      } else after = before + (op.delta ?? 0)
      const held = after < 0
      if (held) after = 0
      current.set(row.row, after)
      const prev = result.stock[key]
      result.stock[key] = { before: prev?.before ?? before, after, held: held || !!prev?.held }
      cells.push({ tab: TABS.stock, row: row.row, col: stockRows.cols.onHand, value: after })
    }
  }

  if (job.orders?.length) {
    if (!view.orders) throw new Error('orders not read')
    let parsed
    try {
      parsed = readOrders(view.orders)
    } catch (err) {
      if (err instanceof HeaderError) throw new KeyMissing(`Sheet changed: ${err.message.replace(/^Orders has no (.+) column$/, '$1 missing')}`)
      throw err
    }
    const { cols, rows } = parsed
    for (const op of job.orders) {
      // Only open rows: a closed row that shares the Order and SKU is the seller's, not this session's.
      const matches = rows.filter(r => isOpen(r) && norm(r.orderNo) === norm(op.orderNo) && r.key === skuKey(op.sku)).sort((a, b) => a.row - b.row)
      if (!matches.length) throw new KeyMissing(`Sheet changed: ${op.orderNo} not found`)
      const pk = pickedKey(op.orderNo, op.sku)
      let incs: number[] | null = null
      if (op.add !== undefined) incs = spread(matches, op.add)
      else if (op.undoOf) {
        const r = ref(op.undoOf)
        const done = r?.result?.picked[pk]
        if (done) {
          incs = matches.map((m, i) => -Math.min(m.picked, done[i] ?? 0))
        } else if (r && r.status !== 'failed') {
          const added = r.job.orders?.find(o => pickedKey(o.orderNo, o.sku) === pk)?.add ?? 0
          incs = spread(matches, -added)
        } else incs = matches.map(() => 0)
      }
      if (incs) {
        if (cols.picked === undefined) throw new KeyMissing('Sheet changed: Picked missing')
        result.picked[pk] = incs
        matches.forEach((m, i) => {
          if (!incs![i]) return
          const after = Math.max(0, m.picked + incs![i])
          cells.push({ tab: TABS.orders, row: m.row, col: cols.picked!, value: after > 0 ? after : '' })
        })
      }
      if (op.status !== undefined) {
        if (cols.status === undefined) throw new KeyMissing('Sheet changed: Status missing')
        for (const m of matches) cells.push({ tab: TABS.orders, row: m.row, col: cols.status, value: op.status })
      }
      if (op.note !== undefined) {
        if (cols.note === undefined) throw new KeyMissing('Sheet changed: Note missing')
        cells.push({ tab: TABS.orders, row: matches[0].row, col: cols.note, value: op.note })
      }
    }
  }

  const logRows: Grid = job.log.map(e => {
    const s = e.stockSku ? result.stock[skuKey(e.stockSku)] : undefined
    const detail = s?.held ? `${e.detail}${e.detail ? '; ' : ''}held at 0` : e.detail
    return rowFor(view.logHeader, HEADERS.log, {
      Time: job.time, Session: sessionLabel, Event: e.event, SKU: e.sku, Order: e.order, Change: e.change,
      Before: s ? s.before : '', After: s ? s.after : '', Detail: detail, Op: job.op,
    })
  })

  const reorderRows: Grid = []
  if (job.reorder?.length && stockRows) {
    for (const r of job.reorder) {
      const row = stockRows.rows.find(x => x.key === skuKey(r.sku))
      if (!row || row.reorderAt === null) continue
      const onHand = result.stock[row.key]?.after ?? row.onHand
      if (onHand <= row.reorderAt) {
        result.reorder.push({ sku: row.sku, item: row.item, onHand })
        reorderRows.push(rowFor(view.reorderHeader, HEADERS.reorder, { Time: job.time, SKU: row.sku, Item: row.item, 'On hand': onHand, 'Reorder at': row.reorderAt }))
      }
    }
  }
  const messageRows: Grid = (job.messages ?? []).map(m => rowFor(view.messagesHeader, HEADERS.messages, m))

  return {
    commit: {
      cells,
      appends: [
        { tab: TABS.log, rows: logRows },
        { tab: TABS.messages, rows: messageRows },
        { tab: TABS.reorder, rows: reorderRows },
      ].filter(a => a.rows.length),
    },
    result,
  }
}

/** Looks for the job's receipt (its Op in the Log tab), and rebuilds what it did from that Log row. */
export function findReceipt(job: Job, logGrid: Grid): JobResult | null {
  const header = logGrid[0] ?? []
  const cols = mapHeaders(header, HEADERS.log)
  if (cols['Op'] === undefined) return null
  const rows = logGrid.slice(1).filter(r => String(r?.[cols['Op']] ?? '') === job.op)
  if (!rows.length) return null
  const result: JobResult = { stock: {}, picked: {}, reorder: [], fromReceipt: true }
  for (const r of rows) {
    const sku = String(r[cols['SKU']] ?? '')
    const before = toNumber(r[cols['Before']])
    const after = toNumber(r[cols['After']])
    if (sku && before !== null && after !== null) result.stock[skuKey(sku)] = { before, after, held: false }
  }
  return result
}

export interface Notice { text: string; until: number }

/** Runs each shop's jobs in order, one at a time, and never drops one that can be retried. */
export class Outbox {
  private running = new Set<number>()
  private again = new Set<number>()
  private timers = new Map<number, NodeJS.Timeout>()
  readonly notices = new Map<number, Notice>()
  /** Called after any job finishes or fails, so sessions can bump their version. */
  onChange: (shopId: number) => void = () => {}

  constructor(private db: DB, private sheets: () => SheetsApi, private now = () => Date.now()) {}

  /** Starts a worker for every shop with waiting jobs, e.g. after a restart. */
  resumeAll() {
    const shops = this.db.prepare(`SELECT DISTINCT shop_id FROM outbox WHERE status = 'waiting'`).all() as { shop_id: number }[]
    for (const s of shops) this.wake(s.shop_id)
  }

  wake(shopId: number) {
    if (this.running.has(shopId)) { this.again.add(shopId); return }
    const t = this.timers.get(shopId)
    if (t) { clearTimeout(t); this.timers.delete(shopId) }
    void this.loop(shopId)
  }

  stop() {
    for (const t of this.timers.values()) clearTimeout(t)
    this.timers.clear()
  }

  unsaved(shopId: number): { waiting: number; oldestAgeSec: number } {
    const r = this.db.prepare(`SELECT COUNT(*) n, MIN(created_at) oldest FROM outbox WHERE shop_id = ? AND status = 'waiting'`).get(shopId) as { n: number; oldest: number | null }
    return { waiting: r.n, oldestAgeSec: r.oldest ? Math.max(0, Math.floor((this.now() - r.oldest) / 1000)) : 0 }
  }

  notice(shopId: number): string | null {
    const n = this.notices.get(shopId)
    if (!n) return null
    if (n.until < this.now()) { this.notices.delete(shopId); return null }
    return n.text
  }

  /** The job's status and result once it has run. */
  jobState(id: number): { status: string; result: JobResult | null } | null {
    const r = this.db.prepare(`SELECT status, result FROM outbox WHERE id = ?`).get(id) as { status: string; result: string | null } | undefined
    return r ? { status: r.status, result: r.result ? JSON.parse(r.result) : null } : null
  }

  /** Waits until the job has run (done or failed), up to `ms`. */
  async waitFor(id: number, ms: number): Promise<{ status: string; result: JobResult | null } | null> {
    const until = this.now() + ms
    for (;;) {
      const s = this.jobState(id)
      if (!s || s.status !== 'waiting' || this.now() >= until) return s
      await new Promise(r => setTimeout(r, 150))
    }
  }

  private ref(op: string): JobRef | null {
    const r = this.db.prepare(`SELECT job, result, status FROM outbox WHERE op = ?`).get(op) as { job: string; result: string | null; status: string } | undefined
    return r ? { job: JSON.parse(r.job), result: r.result ? JSON.parse(r.result) : null, status: r.status } : null
  }

  private setNotice(shopId: number, text: string, ms: number) {
    this.notices.set(shopId, { text, until: this.now() + ms })
  }

  private async loop(shopId: number) {
    this.running.add(shopId)
    try {
      for (;;) {
        this.again.delete(shopId)
        const head = this.db.prepare(
          `SELECT id, next_try_at FROM outbox WHERE shop_id = ? AND status = 'waiting' ORDER BY id LIMIT 1`,
        ).get(shopId) as { id: number; next_try_at: number } | undefined
        if (!head) {
          if (this.again.has(shopId)) continue
          break
        }
        const wait = head.next_try_at - this.now()
        if (wait > 0) {
          this.timers.set(shopId, setTimeout(() => { this.timers.delete(shopId); this.wake(shopId) }, wait))
          break
        }
        await this.runOnce(shopId)
      }
    } finally {
      this.running.delete(shopId)
    }
  }

  /** Runs the shop's oldest waiting job once. Exposed for tests. */
  async runOnce(shopId: number): Promise<'done' | 'failed' | 'retry' | 'empty'> {
    const row = this.db.prepare(
      `SELECT o.id, o.job, o.tries, o.session_id, s.sheet_id FROM outbox o JOIN shops s ON s.id = o.shop_id
       WHERE o.shop_id = ? AND o.status = 'waiting' ORDER BY o.id LIMIT 1`,
    ).get(shopId) as { id: number; job: string; tries: number; session_id: number | null; sheet_id: string } | undefined
    if (!row) return 'empty'
    const job = JSON.parse(row.job) as Job
    const started = this.now()
    const fields = { shop: shopId, session: row.session_id, job: row.id, op: job.op, kind: job.kind }
    try {
      const result = await this.execute(row.sheet_id, job)
      this.db.prepare(`UPDATE outbox SET status = 'done', result = ?, last_error = NULL WHERE id = ?`).run(JSON.stringify(result), row.id)
      const n = this.notices.get(shopId)
      if (n && !n.text.startsWith('Sheet changed')) this.notices.delete(shopId)
      log.info('job.done', { ...fields, tries: row.tries + 1, receipt: !!result.fromReceipt, ms: this.now() - started })
      this.onChange(shopId)
      return 'done'
    } catch (err) {
      const e = err instanceof KeyMissing ? err : toSheetError(err)
      if (e instanceof KeyMissing || (e instanceof SheetError && !e.retryable)) {
        const text = e instanceof KeyMissing ? e.message : 'Sheet changed: check the tabs'
        this.db.prepare(`UPDATE outbox SET status = 'failed', tries = tries + 1, last_error = ? WHERE id = ?`).run(`${e.message}`.slice(0, 500), row.id)
        this.setNotice(shopId, text, 30000)
        log.warn('job.failed', { ...fields, error: e.message, ms: this.now() - started })
        this.onChange(shopId)
        return 'failed'
      }
      const tries = row.tries + 1
      const next = this.now() + backoffMs(tries)
      this.db.prepare(`UPDATE outbox SET tries = ?, next_try_at = ?, last_error = ? WHERE id = ?`).run(tries, next, `${e.status ?? 'network'}: ${e.message}`.slice(0, 500), row.id)
      this.setNotice(shopId, e.status === 403 ? 'Share the Sheet with Tote again' : 'Sheet not reachable. Retrying', 120000)
      log.warn('job.retry', { ...fields, tries, status: e.status, error: e.message, ms: this.now() - started })
      this.onChange(shopId)
      return 'retry'
    }
  }

  /**
   * One read and one atomic write. If the job's receipt is already in the Log (an earlier
   * try landed but its reply was lost), the job is done and nothing is written again.
   */
  private async execute(sheetId: string, job: Job): Promise<JobResult> {
    const api = this.sheets()
    const needStock = !!(job.stock?.length || job.reorder?.length)
    const needOrders = !!job.orders?.length
    const ranges = [`${quoteTab(TABS.log)}!A1:Z`]
    if (job.messages?.length) ranges.push(`${quoteTab(TABS.messages)}!A1:Z1`)
    if (job.reorder?.length) ranges.push(`${quoteTab(TABS.reorder)}!A1:Z1`)
    if (needStock) ranges.push(`${quoteTab(TABS.stock)}!A1:Z`)
    if (needOrders) ranges.push(`${quoteTab(TABS.orders)}!A1:Z`)
    const grids = await api.batchGet(sheetId, ranges)
    const logGrid = grids.shift() ?? []
    const receipt = findReceipt(job, logGrid)
    if (receipt) return receipt
    const view: SheetView = {
      logHeader: logGrid[0] ?? [],
      messagesHeader: job.messages?.length ? (grids.shift() ?? [])[0] ?? [] : [],
      reorderHeader: job.reorder?.length ? (grids.shift() ?? [])[0] ?? [] : [],
      stock: needStock ? grids.shift() ?? [] : null,
      orders: needOrders ? grids.shift() ?? [] : null,
    }
    const { commit, result } = planWrites(job, view, job.sessionId ? `S${job.sessionId}` : '', op => this.ref(op))
    await api.commit(sheetId, commit)
    return result
  }
}
