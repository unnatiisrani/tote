import { randomBytes, randomInt } from 'node:crypto'
import type { DB } from './db.js'
import { log } from './log.js'
import { isFenceTaken, SheetError, toSheetError, type Cell, type CellWrite, type Commit, type Grid, type SheetsApi } from './sheet/api.js'
import { HeaderError, isOpen, readOrders, readStock, skuKey, toNumber, type OrderRow } from './sheet/read.js'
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
export interface OrderOp {
  orderNo: string; sku: string; add?: number; undoOf?: string; status?: string; note?: string
  /** Jobs from an older version only: the Picked value for the first open row (blank for none). */
  setPicked?: number | ''
}

export interface LogEntry {
  event: string
  sku: string
  order: string
  change: string
  detail: string
  /** Fill Before and After from this job's stock change on this SKU. */
  stockSku?: string
}

/** The payload version. Jobs saved without it (and without an op) came from an older Tote. */
export const JOB_VERSION = 2

/** One unit of Sheet work, written in the same SQLite transaction as the state change it records. */
export interface Job {
  v?: number
  /** Random id. It goes in the Log row's Op column, in the same atomic write as the changes. */
  op: string
  sessionId: number | null
  kind: string
  time: string
  stock?: StockOp[]
  orders?: OrderOp[]
  /** Log rows, each with the job's Op. Empty only for a job that carries rows an older version left. */
  log: LogEntry[]
  /** Rows for Messages, keyed by its header names. */
  messages?: Record<string, Cell>[]
  /** SKUs to check against Reorder at when the job runs. */
  reorder?: { sku: string; item: string }[]
  /** Rows carried over from a job an older version left half done, keyed by header names. */
  rows?: { tab: 'log' | 'messages' | 'reorder'; values: Record<string, Cell> }[]
  /** The pick this job changes, as it stands once the job lands. */
  pick?: PickTarget
  /** A check that replaced a job: the SKUs and orders it was about. */
  held?: { skus: string[]; orders: string[] }
}

/**
 * A pick as a job leaves it: its status, the op an undo would reverse, the shelf count of a
 * short, and each line's units (by line id). Saved as the pick's confirmed state when the job
 * lands, and put back when a later change to the pick is refused.
 */
export interface PickTarget { id: number; status: string; op: string | null; found: number | null; lines: Record<string, number> }

/** One order row a job changed: which row (by what it says, not where it is) and its Picked before and after. */
export interface RowChange { fp: string; before: number; after: number }

/** What a job actually did, kept so an undo can reverse it and Finish can report it. */
export interface JobResult {
  stock: Record<string, { before: number; after: number; held: boolean }>
  /**
   * `${orderNo}|${skuKey}` to the rows whose Picked the job changed. Results saved by the
   * previous version hold the units added to each matching row, in row order, instead.
   */
  picked: Record<string, RowChange[] | number[]>
  reorder: { sku: string; item: string; onHand: number }[]
  /** True when the job's write had already landed on an earlier try and nothing was written again. */
  recovered?: boolean
  /** Rebuilt from a Log receipt alone (jobs tried by the previous version): stock only. */
  partial?: boolean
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

/** A random developer metadata id for a job's fence. */
export function newFence(): number {
  return randomInt(1, 2 ** 31 - 1)
}

export function enqueue(db: DB, shopId: number, job: Omit<Job, 'op'> & { op?: string }, now = Date.now()): { id: number; op: string } {
  const op = job.op ?? newOp()
  const full: Job = { ...job, v: JOB_VERSION, op }
  const res = db.prepare(
    `INSERT INTO outbox (shop_id, session_id, op, job, status, tries, next_try_at, created_at, fence) VALUES (?, ?, ?, ?, 'waiting', 0, ?, ?, ?)`,
  ).run(shopId, job.sessionId, op, JSON.stringify(full), now, now, newFence())
  return { id: Number(res.lastInsertRowid), op }
}

/** What identifies an order row apart from its place in the tab: every cell Tote doesn't write. */
export function rowPrint(r: OrderRow): string {
  return r.print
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

/**
 * Spreads units over rows: adding fills each row up to its Qty in row order, and never past
 * it (the caller checks that all of them fit); taking back empties from the last row.
 */
export function spread(rows: { qty: number; picked: number }[], amount: number): number[] {
  const incs = rows.map(() => 0)
  if (!rows.length || amount === 0) return incs
  let left = Math.abs(amount)
  if (amount > 0) {
    rows.forEach((r, i) => {
      const take = Math.min(left, Math.max(0, r.qty - r.picked))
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
      if (op.add !== undefined) {
        incs = spread(matches, op.add)
        // Picked never goes past Qty. If the units don't fit, the Sheet moved on (say, an undo
        // was refused and the rows still hold the pick): write nothing rather than over-pick.
        if (op.add > 0 && incs.reduce((a, b) => a + b, 0) < op.add) throw new KeyMissing(`Sheet changed: ${op.orderNo} already picked`)
      } else if (op.undoOf) {
        const r = ref(op.undoOf)
        const done = r?.result?.picked[pk]
        if (done && done.length && typeof done[0] === 'object') {
          // Find each row the pick changed by what the row says and the Picked the pick left
          // there, wherever a sort has moved it. Stop if it can't be found (the seller edited it),
          // and stop if it can't be told apart from another row: undo nothing rather than guess.
          incs = matches.map(() => 0)
          const groups = new Map<string, RowChange[]>()
          for (const d of done as RowChange[]) {
            const k = `${d.fp}\u0000${d.after}`
            groups.set(k, [...(groups.get(k) ?? []), d])
          }
          for (const group of groups.values()) {
            const { fp, after } = group[0]
            const rows = matches.flatMap((m, j) => (rowPrint(m) === fp && m.picked === after ? [j] : []))
            if (rows.length < group.length) throw new KeyMissing(`Sheet changed: ${op.orderNo} Picked edited`)
            // More rows fit than the pick changed, or they need different values back. Going by
            // row order is only safe when those rows match in every cell, Note and Status too:
            // then which one gets which can't matter.
            const same = new Set(rows.map(j => matches[j].full)).size === 1
            if (!same && (rows.length > group.length || new Set(group.map(d => d.before)).size > 1)) {
              throw new KeyMissing(`Sheet changed: ${op.orderNo} duplicate rows`)
            }
            group.forEach((d, i) => { incs![rows[i]] = d.before - d.after })
          }
        } else if (done && !done.length) {
          incs = matches.map(() => 0) // the pick changed no row here
        } else if (r && r.status !== 'failed' && (!done || done.length)) {
          // No row-by-row record (an older version, or a write recovered from its Log receipt):
          // that's only safe to undo when one row matches.
          if (matches.length > 1) throw new KeyMissing(`Sheet changed: ${op.orderNo} duplicate rows`)
          const added = done ? (done as number[])[0] ?? 0 : r.job.orders?.find(o => pickedKey(o.orderNo, o.sku) === pk)?.add ?? 0
          incs = [-Math.min(matches[0].picked, added)]
        } else incs = matches.map(() => 0)
      } else if (op.setPicked !== undefined) {
        const target = op.setPicked === '' ? 0 : Math.max(0, Math.round(Number(op.setPicked) || 0))
        incs = matches.map((m, i) => (i === 0 ? target - m.picked : 0))
      }
      if (incs) {
        if (cols.picked === undefined) throw new KeyMissing('Sheet changed: Picked missing')
        const changes: RowChange[] = []
        matches.forEach((m, i) => {
          if (!incs![i]) return
          const after = Math.max(0, m.picked + incs![i])
          changes.push({ fp: rowPrint(m), before: m.picked, after })
          cells.push({ tab: TABS.orders, row: m.row, col: cols.picked!, value: after > 0 ? after : '' })
        })
        result.picked[pk] = changes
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

  // The Log's Op column carries each job's receipt. If it's gone, put the header back in the same write.
  let logHeader = view.logHeader
  if (mapHeaders(logHeader, HEADERS.log)['Op'] === undefined) {
    if (!logHeader.some(c => String(c ?? '').trim())) {
      logHeader = [...HEADERS.log]
      logHeader.forEach((h, col) => cells.push({ tab: TABS.log, row: 1, col, value: h }))
    } else {
      cells.push({ tab: TABS.log, row: 1, col: logHeader.length, value: 'Op' })
      logHeader = [...logHeader, 'Op']
    }
  }
  const logRows: Grid = job.log.map(e => {
    const s = e.stockSku ? result.stock[skuKey(e.stockSku)] : undefined
    const detail = s?.held ? `${e.detail}${e.detail ? '; ' : ''}held at 0` : e.detail
    return rowFor(logHeader, HEADERS.log, {
      Time: job.time, Session: sessionLabel, Event: e.event, SKU: e.sku, Order: e.order, Change: e.change,
      Before: s ? s.before : '', After: s ? s.after : '', Detail: detail, Op: job.op,
    })
  })
  for (const r of job.rows ?? []) if (r.tab === 'log') logRows.push(rowFor(logHeader, HEADERS.log, { ...r.values, Op: job.op }))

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
  for (const r of job.rows ?? []) {
    if (r.tab === 'messages') messageRows.push(rowFor(view.messagesHeader, HEADERS.messages, r.values))
    if (r.tab === 'reorder') reorderRows.push(rowFor(view.reorderHeader, HEADERS.reorder, r.values))
  }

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
  const result: JobResult = { stock: {}, picked: {}, reorder: [], recovered: true, partial: true }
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
  /** Called with each job's result once it is done. */
  onDone: (job: Job, result: JobResult) => void = () => {}
  /** Called when a job fails for good, in the transaction that marks it failed. */
  onFailed: (shopId: number, jobId: number, job: Job) => void = () => {}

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
      `SELECT o.id, o.shop_id, o.job, o.tries, o.session_id, o.fence, o.attempts, o.plans, s.sheet_id FROM outbox o JOIN shops s ON s.id = o.shop_id
       WHERE o.shop_id = ? AND o.status = 'waiting' ORDER BY o.id LIMIT 1`,
    ).get(shopId) as QueueRow | undefined
    if (!row) return 'empty'
    const job = JSON.parse(row.job) as Job
    const started = this.now()
    const fields = { shop: shopId, session: row.session_id, job: row.id, op: job.op, kind: job.kind }
    try {
      const result = await this.execute(row, job)
      const settle = this.db.prepare(`UPDATE outbox SET status = 'done', result = ?, last_error = NULL, settled_at = ? WHERE id = ?`)
      try {
        // The job's result and what it changes in the session (Finish: the confirmed Reorder
        // list) are saved together, so a stop between them can't leave the two disagreeing.
        this.db.transaction(() => {
          settle.run(JSON.stringify(result), this.now(), row.id)
          this.onDone(job, result)
        })()
      } catch (err) {
        log.error('job.onDone', { ...fields, error: String(err) })
        settle.run(JSON.stringify(result), this.now(), row.id)
      }
      const n = this.notices.get(shopId)
      if (n && !n.text.startsWith('Sheet changed')) this.notices.delete(shopId)
      log.info('job.done', { ...fields, tries: row.tries + 1, recovered: !!result.recovered, ms: this.now() - started })
      this.onChange(shopId)
      return 'done'
    } catch (err) {
      const e = err instanceof KeyMissing ? err : toSheetError(err)
      if (e instanceof KeyMissing || (e instanceof SheetError && !e.retryable)) {
        const text = e instanceof KeyMissing ? e.message : 'Sheet changed: check the tabs'
        const fail = this.db.prepare(`UPDATE outbox SET status = 'failed', tries = tries + 1, last_error = ?, settled_at = ? WHERE id = ?`)
        try {
          // What the refusal changes in the session (the pick goes back to how the Sheet has
          // it, and queued changes that assumed otherwise are dropped) is saved with it.
          this.db.transaction(() => {
            fail.run(`${e.message}`.slice(0, 500), this.now(), row.id)
            this.onFailed(shopId, row.id, job)
          })()
        } catch (err2) {
          log.error('job.onFailed', { ...fields, error: String(err2) })
          fail.run(`${e.message}`.slice(0, 500), this.now(), row.id)
        }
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
   * One read and one atomic write. The write carries the job's fence, so it lands at most once:
   * if an earlier try already landed (its reply lost, or still on its way), Sheets refuses this
   * one whole, and the fence's value names the try whose planned changes the Sheet got.
   */
  private async execute(row: QueueRow, queued: Job): Promise<JobResult> {
    const api = this.sheets()
    let job = queued
    // A try before this one may have landed with its reply lost. Then its fence is in the Sheet
    // and its saved plan is the result. Look first: planning again against the Sheet it already
    // changed would fail on rows that moved on (say, an order it marked Packed).
    if (row.fence !== null && row.attempts > 0) {
      const landed = await this.landedPlan(api, row, job)
      if (landed) return landed
    }
    // Every job queued by this version has a fence. One without came from a previous version:
    // the first waiting job of its shop, whose write may have landed with the reply lost, so
    // look for its receipt in the Log first (adoptLegacyJobs gave the others fences).
    // A job never sent whose write depends on an item held for a check is held as well. This
    // also covers a queue an older version or a restart left with dependents not yet held.
    if (row.fence !== null && row.attempts === 0 && job.kind !== 'check' && job.kind !== 'carry' && dependsOn(this.held(row.shop_id, job.sessionId ?? row.session_id), job)) {
      const what = describeJob(job)
      job = this.db.transaction(() => this.holdForCheck(row, job, dependentText(what)))()
      row = { ...row, ...(this.db.prepare(`SELECT fence, attempts, plans FROM outbox WHERE id = ?`).get(row.id) as Pick<QueueRow, 'fence' | 'attempts' | 'plans'>) }
    }
    const triedUnfenced = row.fence === null
    const needStock = !!(job.stock?.length || job.reorder?.length)
    const needOrders = !!job.orders?.length
    const needMessages = !!(job.messages?.length || job.rows?.some(r => r.tab === 'messages'))
    const needReorder = !!(job.reorder?.length || job.rows?.some(r => r.tab === 'reorder'))
    const ranges = [`${quoteTab(TABS.log)}!${triedUnfenced ? 'A1:Z' : 'A1:Z1'}`]
    if (needMessages) ranges.push(`${quoteTab(TABS.messages)}!A1:Z1`)
    if (needReorder) ranges.push(`${quoteTab(TABS.reorder)}!A1:Z1`)
    // Stock and Orders whole, every column: a seller's column past Z can tell two rows apart.
    if (needStock) ranges.push(quoteTab(TABS.stock))
    if (needOrders) ranges.push(quoteTab(TABS.orders))
    const grids = await api.batchGet(row.sheet_id, ranges)
    const logGrid = grids.shift() ?? []
    if (triedUnfenced) {
      const receipt = findReceipt(job, logGrid)
      if (receipt) return receipt
      // No receipt proves nothing: the older build may have sent this write without a fence,
      // and it can still land (and with no Op column it would leave no receipt at all). Hold
      // it for the seller to check instead of risking it twice, and with it every queued
      // change that depends on how it turned out.
      // The job and everything that depends on it are held in one transaction: a restart
      // between the two would let a dependent run on a guess.
      job = this.db.transaction(() => {
        const check = this.holdForCheck(row, job)
        this.holdDependents(row.shop_id, row.id, JSON.parse(row.job) as Job)
        return check
      })()
      row = { ...row, ...(this.db.prepare(`SELECT fence, attempts, plans FROM outbox WHERE id = ?`).get(row.id) as Pick<QueueRow, 'fence' | 'attempts' | 'plans'>) }
    }
    const view: SheetView = {
      logHeader: logGrid[0] ?? [],
      messagesHeader: needMessages ? (grids.shift() ?? [])[0] ?? [] : [],
      reorderHeader: needReorder ? (grids.shift() ?? [])[0] ?? [] : [],
      stock: needStock ? grids.shift() ?? [] : null,
      orders: needOrders ? grids.shift() ?? [] : null,
    }
    let planned
    try {
      planned = planWrites(job, view, job.sessionId ? `S${job.sessionId}` : '', op => this.ref(op))
    } catch (err) {
      // A row check failed. If an earlier try landed meanwhile, that's why: take its plan.
      if (err instanceof KeyMissing && row.fence !== null && row.attempts > 0) {
        const landed = await this.landedPlan(api, row, job)
        if (landed) return landed
      }
      throw err
    }
    const { commit, result } = planned
    // Save this try's plan before sending it, so whichever try lands, its changes are known.
    const fence = row.fence ?? newFence()
    const attempt = row.attempts + 1
    const plans: Record<string, JobResult> = { ...(row.plans ? JSON.parse(row.plans) : {}), [attempt]: result }
    this.db.prepare(`UPDATE outbox SET fence = ?, attempts = ?, plans = ? WHERE id = ?`).run(fence, attempt, JSON.stringify(plans), row.id)
    try {
      await api.commit(row.sheet_id, { ...commit, fence: { id: fence, value: `${job.op}:${attempt}` } })
      return result
    } catch (err) {
      if (!isFenceTaken(err, fence)) throw err
      const landed = await this.landedPlan(api, { ...row, fence, plans: JSON.stringify(plans) }, job)
      if (landed) return landed
      // Another job's fence has this id (a random clash), or it went away: nothing of this
      // job was written. Take a new id and try again.
      this.db.prepare(`UPDATE outbox SET fence = ? WHERE id = ?`).run(newFence(), row.id)
      throw new SheetError(`fence ${fence} belongs to another write`, null, true)
    }
  }

  /** The saved plan of this job's try that landed, if its fence is in the Sheet. */
  private async landedPlan(api: SheetsApi, row: QueueRow, job: Job): Promise<JobResult | null> {
    if (row.fence === null) return null
    const value = await api.fenceValue(row.sheet_id, row.fence)
    if (value === null || !value.startsWith(`${job.op}:`)) return null
    const plans = row.plans ? JSON.parse(row.plans) as Record<string, JobResult> : {}
    log.info('job.landed_earlier', { job: row.id, op: job.op, fence: value })
    return { ...(plans[value.slice(job.op.length + 1)] ?? { stock: {}, picked: {}, reorder: [] }), recovered: true }
  }

  /** Saves what a held job touched as held for its session (see held()). */
  private addHolds(shopId: number, sessionId: number | null, t: Touches, jobId: number | null) {
    const ins = this.db.prepare(`INSERT OR IGNORE INTO holds (shop_id, session_id, kind, value, job_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    for (const k of t.skus) ins.run(shopId, sessionId ?? 0, 'sku', k, jobId, this.now())
    for (const o of t.orders) ins.run(shopId, sessionId ?? 0, 'order', o, jobId, this.now())
  }

  /**
   * The SKUs and orders held in a session: what jobs held for a check touched. They stay held
   * for the rest of that session; the seller checks the Log, and a new session reads the Sheet
   * as it is. A hold saved without a session covers the sessions started before it.
   */
  held(shopId: number, sessionId: number | null): Touches {
    const rows = this.db.prepare(
      `SELECT kind, value FROM holds WHERE shop_id = ? AND (session_id = ? OR (session_id = 0 AND created_at >= COALESCE((SELECT started_at FROM sessions WHERE id = ?), 0)))`,
    ).all(shopId, sessionId ?? 0, sessionId ?? 0) as { kind: string; value: string }[]
    const t: Touches = { skus: new Set(), orders: new Set() }
    for (const r of rows) (r.kind === 'sku' ? t.skus : t.orders).add(r.value)
    return t
  }

  /** Whether a change would depend on an item held in its session; such changes are refused. */
  blocked(shopId: number, job: Pick<Job, 'sessionId' | 'stock' | 'orders' | 'messages'>): boolean {
    return dependsOn(this.held(shopId, job.sessionId), job)
  }

  /**
   * Replaces a job whose outcome can't be known with a Log row asking the seller to check it,
   * and shows a notice. It keeps its place in the queue, and nothing of it is written again.
   */
  private holdForCheck(row: Pick<QueueRow, 'id' | 'shop_id'>, job: Job, detail?: string): Job {
    const what = describeJob(job)
    const t = touches(job)
    const check: Job = {
      v: JOB_VERSION, op: newOp(), sessionId: job.sessionId, kind: 'check', time: nowText(new Date(this.now())),
      log: [{ event: 'check', sku: '', order: '', change: '', detail: detail ?? `Not written: an older Tote may or may not have applied "${what}". Check it by hand.` }],
      held: { skus: [...t.skus], orders: [...t.orders] },
    }
    this.db.prepare(`UPDATE outbox SET op = ?, job = ?, fence = ?, attempts = 0, plans = NULL, last_error = ? WHERE id = ?`)
      .run(check.op, JSON.stringify(check), newFence(), `held: ${what}`.slice(0, 500), row.id)
    this.addHolds(row.shop_id, job.sessionId, t, row.id)
    this.setNotice(row.shop_id, 'Sheet changed: check the Log', 30 * 60000)
    log.warn('job.held', { job: row.id, shop: row.shop_id, what })
    return check
  }

  /**
   * Holds the shop's queued jobs after `afterId` whose outcome depends on a held one: those
   * that touch one of its SKUs or orders, or one of a job held this way. The rest run.
   */
  private holdDependents(shopId: number, afterId: number, first: Job) {
    const uncertain = touches(first)
    const later = this.db.prepare(`SELECT id, shop_id, job FROM outbox WHERE shop_id = ? AND status = 'waiting' AND id > ? ORDER BY id`)
      .all(shopId, afterId) as { id: number; shop_id: number; job: string }[]
    for (const r of later) {
      const job = JSON.parse(r.job) as Job
      const t = touches(job)
      if (!overlaps(uncertain, t)) continue
      addTouches(uncertain, t)
      this.holdForCheck(r, job, dependentText(describeJob(job)))
    }
  }

  /**
   * Removes the fences of jobs settled more than FENCE_KEEP_MS ago, when no late copy of
   * their write can still arrive. Best effort: a failure leaves them for the next run.
   */
  async clearOldFences(): Promise<number> {
    const rows = this.db.prepare(
      `SELECT o.id, o.fence, o.shop_id, s.sheet_id FROM outbox o JOIN shops s ON s.id = o.shop_id
       WHERE o.status IN ('done','failed') AND o.fence IS NOT NULL AND o.attempts > 0 AND o.settled_at < ? ORDER BY o.id LIMIT 200`,
    ).all(this.now() - FENCE_KEEP_MS) as { id: number; fence: number; shop_id: number; sheet_id: string }[]
    let cleared = 0
    const bySheet = new Map<string, typeof rows>()
    for (const r of rows) bySheet.set(r.sheet_id, [...(bySheet.get(r.sheet_id) ?? []), r])
    const forget = this.db.prepare(`UPDATE outbox SET fence = NULL WHERE id = ?`)
    for (const [sheetId, list] of bySheet) {
      try {
        await this.sheets().clearFences(sheetId, list.map(r => r.fence))
        this.db.transaction(() => { for (const r of list) forget.run(r.id) })()
        cleared += list.length
      } catch (err) {
        log.warn('fence.clear', { shop: list[0].shop_id, error: String(err) })
      }
    }
    return cleared
  }

  /**
   * Brings jobs queued by an older version into this one, in place, so each keeps its turn.
   * Older versions ran a shop's jobs one at a time, oldest first, and a job left the queue only
   * once done or failed. So of the jobs still waiting, only each shop's first can have been sent
   * (its reply lost, or the server stopped before it saved that it had). Every later one provably
   * wasn't, and runs as it was meant to. The first one never runs on a guess:
   * - from the version with receipts but no fences: it keeps no fence, and execute() looks for its
   *   receipt in the Log. Found, the job is done. Not found proves nothing, since the older build
   *   may have sent the write and it can still land: the job is held for a check;
   * - from the version before receipts: changes it saved as landed stay, and rows for the tabs
   *   after the one it was on go out. Anything it may or may not have written (its cell changes
   *   before that was saved, or the tab it was appending to) is held: a Log row names it for the
   *   seller to check by hand, and the lens shows a notice. A missing checkpoint proves nothing.
   * A held job's queued successors that touch the same SKUs or orders are held with it, since
   * what they'd write depends on how it turned out. Independent ones run.
   */
  adoptLegacyJobs(): number {
    // One transaction: a restart part way through must not find the first job held and the
    // ones depending on it not yet converted.
    return this.db.transaction(() => this.adoptLegacyJobsNow())()
  }

  private adoptLegacyJobsNow(): number {
    // Checks saved by the previous version name what they held only in the job: save those as
    // holds too, so a dependent left unconverted (or queued since) is still held.
    const checks = this.db.prepare(`SELECT id, shop_id, session_id, job FROM outbox WHERE json_extract(job, '$.held') IS NOT NULL`).all() as
      { id: number; shop_id: number; session_id: number | null; job: string }[]
    for (const c of checks) {
      const j = JSON.parse(c.job) as Job
      this.addHolds(c.shop_id, j.sessionId ?? c.session_id, { skus: new Set(j.held?.skus ?? []), orders: new Set(j.held?.orders ?? []) }, c.id)
    }
    const firsts = new Set((this.db.prepare(`SELECT MIN(id) id FROM outbox WHERE status = 'waiting' GROUP BY shop_id`).all() as { id: number }[]).map(r => r.id))
    const unfenced = this.db.prepare(`SELECT id FROM outbox WHERE status = 'waiting' AND op IS NOT NULL AND fence IS NULL ORDER BY id`).all() as { id: number }[]
    for (const r of unfenced) {
      if (!firsts.has(r.id)) this.db.prepare(`UPDATE outbox SET fence = ?, attempts = 0, plans = NULL WHERE id = ?`).run(newFence(), r.id)
    }
    const rows = this.db.prepare(`SELECT id, shop_id, session_id, tries, job FROM outbox WHERE status = 'waiting' AND op IS NULL ORDER BY id`).all() as
      { id: number; shop_id: number; session_id: number | null; tries: number; job: string }[]
    // Per shop, what the held jobs touch: a later job that touches it too depends on how the
    // held one turned out, so it is held as well. null: a held job was unreadable, so all are.
    const uncertain = new Map<number, Touches | null>()
    for (const r of rows) {
      if (!uncertain.has(r.shop_id)) {
        const h = this.held(r.shop_id, r.session_id)
        if (h.skus.size || h.orders.size) uncertain.set(r.shop_id, h)
      }
      let old: LegacyJob | null = null
      try { old = JSON.parse(r.job) as LegacyJob } catch { /* unreadable: checked by hand */ }
      const what = describeLegacy(old ?? {})
      const t = old ? legacyTouches(old) : null
      const u = uncertain.get(r.shop_id)
      const dependent = !firsts.has(r.id) && !!old && !old.progress?.updated && (u === null || (!!u && !!t && overlaps(u, t)))
      const how: LegacyPlan = !old ? 'check' : old.progress?.updated ? 'carry' : firsts.has(r.id) || dependent ? 'check' : 'run'
      if (how === 'check') {
        if (!t || u === null) uncertain.set(r.shop_id, null)
        else uncertain.set(r.shop_id, addTouches(u ?? { skus: new Set(), orders: new Set() }, t))
      }
      const op = newOp()
      const job: Job = { ...legacyJob(old, how, r.session_id, nowText(new Date(this.now())), what, dependent), v: JOB_VERSION, op }
      if (how === 'check' && t) {
        job.held = { skus: [...t.skus], orders: [...t.orders] }
        this.addHolds(r.shop_id, r.session_id, t, r.id)
      }
      const held = job.log.some(e => e.event === 'check')
      this.db.prepare(`UPDATE outbox SET op = ?, job = ?, fence = ?, attempts = 0, plans = NULL, tries = 0, next_try_at = ?, last_error = ? WHERE id = ?`)
        .run(op, JSON.stringify(job), newFence(), this.now(), `from an older version (${how}${held ? ', held' : ''}): ${what}`.slice(0, 500), r.id)
      if (held) this.setNotice(r.shop_id, 'Sheet changed: check the Log', 30 * 60000)
      log.warn('job.legacy', { job: r.id, shop: r.shop_id, what, how, held })
    }
    return rows.length + unfenced.length
  }
}

/** How long a settled job's fence stays, so a late copy of its write is still refused. */
export const FENCE_KEEP_MS = 15 * 60 * 1000

interface QueueRow { id: number; shop_id: number; job: string; tries: number; session_id: number | null; fence: number | null; attempts: number; plans: string | null; sheet_id: string }

/** A job as the version before receipts saved it. */
interface LegacyJob {
  kind?: string
  stock?: { sku: string; delta?: number; set?: number }[]
  orders?: { orderNo: string; sku: string; picked?: number | ''; status?: string; note?: string }[]
  log?: { time?: string; event?: string; sku?: string; order?: string; change?: string; detail?: string; stockSku?: string }[]
  messages?: Cell[][]
  reorder?: { sku: string; item: string }[]
  progress?: { updated?: boolean; logRows?: Cell[][]; reorderRows?: Cell[][]; appended?: string[] }
}

type LegacyPlan = 'run' | 'carry' | 'check'

const keyed = (canonical: string[], row: Cell[]) => Object.fromEntries(canonical.map((h, i) => [h, row[i] ?? '']))

/** The current-format job for an older one (see adoptLegacyJobs). */
function legacyJob(old: LegacyJob | null, how: LegacyPlan, sessionId: number | null, now: string, what: string, dependent = false): Omit<Job, 'op'> {
  if (old && how === 'run') {
    return {
      sessionId, kind: old.kind ?? 'legacy', time: old.log?.[0]?.time ?? now,
      ...(old.stock?.length ? { stock: old.stock.map(s => (s.set !== undefined ? { sku: s.sku, set: s.set } : { sku: s.sku, delta: s.delta ?? 0 })) } : {}),
      ...(old.orders?.length ? {
        orders: old.orders.map(o => ({
          orderNo: o.orderNo, sku: o.sku,
          ...(o.picked !== undefined ? { setPicked: o.picked } : {}),
          ...(o.status !== undefined ? { status: o.status } : {}),
          ...(o.note !== undefined ? { note: o.note } : {}),
        })),
      } : {}),
      ...(old.reorder?.length ? { reorder: old.reorder } : {}),
      log: (old.log ?? []).map(e => ({ event: e.event ?? '', sku: e.sku ?? '', order: e.order ?? '', change: e.change ?? '', detail: e.detail ?? '', stockSku: e.stockSku })),
      rows: (old.messages ?? []).map(row => ({ tab: 'messages' as const, values: keyed(HEADERS.messages, row) })),
    }
  }
  if (old && how === 'carry') {
    // Its cell changes landed. It then appended Log, Messages and Reorder rows one tab at a
    // time, saving after each. The first tab not saved as done may have landed anyway: hold it.
    // The ones after it were never sent.
    const p = old.progress ?? {}
    const done = new Set(p.appended ?? [])
    const tabs = [
      { name: TABS.log, tab: 'log' as const, canonical: HEADERS.log, rows: p.logRows ?? [] },
      { name: TABS.messages, tab: 'messages' as const, canonical: HEADERS.messages, rows: old.messages ?? [] },
      { name: TABS.reorder, tab: 'reorder' as const, canonical: HEADERS.reorder, rows: p.reorderRows ?? [] },
    ].filter(t => t.rows.length && !done.has(t.name))
    const [unsure, ...unsent] = tabs
    return {
      sessionId, kind: 'carry', time: old.log?.[0]?.time ?? now,
      rows: unsent.flatMap(t => t.rows.map(row => ({ tab: t.tab, values: keyed(t.canonical, row) }))),
      log: unsure ? [{ event: 'check', sku: '', order: '', change: '', detail: `Not written: an older Tote may or may not have added the ${unsure.name} rows for "${what}". Check it by hand.` }] : [],
    }
  }
  return {
    sessionId, kind: 'check', time: now,
    log: [{ event: 'check', sku: '', order: '', change: '', detail: dependent ? dependentText(what) : `Not written: an older Tote may or may not have applied "${what}". Check it by hand.` }],
  }
}

const dependentText = (what: string) =>
  `Not written: "${what}" came after a change that needs checking. Check the Sheet, then redo it by hand if it's still needed.`

/** The SKUs (by key) and orders (normalised) a job reads or writes. */
export interface Touches { skus: Set<string>; orders: Set<string> }

/**
 * Whether a change depends on how held jobs turned out: it changes a held SKU (its stock or
 * Picked cells), or it writes what follows from a held order's counts (its Status or Note, or
 * a message about it). A pick of another SKU in a held order doesn't.
 */
export function dependsOn(held: Touches, job: Pick<Job, 'stock' | 'orders' | 'messages'>): boolean {
  if (!held.skus.size && !held.orders.size) return false
  for (const s of job.stock ?? []) if (held.skus.has(skuKey(s.sku))) return true
  for (const o of job.orders ?? []) {
    if (held.skus.has(skuKey(o.sku))) return true
    if ((o.status !== undefined || o.note !== undefined || o.setPicked !== undefined) && held.orders.has(norm(o.orderNo))) return true
  }
  for (const m of job.messages ?? []) if (held.orders.has(norm(m.Order))) return true
  return false
}

function touches(job: Job): Touches {
  const t: Touches = { skus: new Set(), orders: new Set() }
  for (const s of job.stock ?? []) t.skus.add(skuKey(s.sku))
  for (const o of job.orders ?? []) { t.skus.add(skuKey(o.sku)); t.orders.add(norm(o.orderNo)) }
  for (const r of job.reorder ?? []) t.skus.add(skuKey(r.sku))
  for (const e of job.log) if (e.sku) t.skus.add(skuKey(e.sku))
  for (const k of job.held?.skus ?? []) t.skus.add(k)
  for (const o of job.held?.orders ?? []) t.orders.add(o)
  return t
}

function legacyTouches(old: LegacyJob): Touches {
  const t: Touches = { skus: new Set(), orders: new Set() }
  for (const s of old.stock ?? []) t.skus.add(skuKey(s.sku))
  for (const o of old.orders ?? []) { t.skus.add(skuKey(o.sku)); t.orders.add(norm(o.orderNo)) }
  for (const r of old.reorder ?? []) t.skus.add(skuKey(r.sku))
  for (const e of old.log ?? []) if (e.sku) t.skus.add(skuKey(e.sku))
  return t
}

const overlaps = (a: Touches, b: Touches) => [...b.skus].some(k => a.skus.has(k)) || [...b.orders].some(o => a.orders.has(o))

function addTouches(a: Touches, b: Touches): Touches {
  for (const k of b.skus) a.skus.add(k)
  for (const o of b.orders) a.orders.add(o)
  return a
}

function describeJob(job: Job): string {
  const e = job.log[0]
  if (e) return [e.event, e.sku, e.change, e.order].filter(Boolean).join(' ')
  const m = job.messages?.[0]
  if (m) return `${job.kind} ${m['Order'] ?? ''}`.trim()
  return job.kind || 'a change'
}

function describeLegacy(job: LegacyJob): string {
  const e = job.log?.[0]
  if (e) return [e.event, e.sku, e.change, e.order].filter(Boolean).join(' ')
  const m = job.messages?.[0]
  if (m) return `${job.kind ?? 'note'} ${m[1] ?? ''}`.trim()
  return job.kind ?? 'a change'
}
