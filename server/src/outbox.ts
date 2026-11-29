import type { DB } from './db.js'
import { log } from './log.js'
import { SheetError, toSheetError, type Cell, type Grid, type SheetsApi } from './sheet/api.js'
import { readOrders, readStock, skuKey } from './sheet/read.js'
import { cellRange, norm, quoteTab, TABS } from './sheet/schema.js'

export interface StockOp { sku: string; delta?: number; set?: number }
export interface OrderOp { orderNo: string; sku: string; picked?: number | ''; status?: string; note?: string }
export interface LogEntry {
  time: string
  event: string
  sku: string
  order: string
  change: string
  detail: string
  /** Fill Before and After from this job's stock change on this SKU. */
  stockSku?: string
}

/** One unit of Sheet work. Written in the same transaction as the state change it records. */
export interface Job {
  sessionId: number | null
  kind: string
  stock?: StockOp[]
  orders?: OrderOp[]
  log?: LogEntry[]
  messages?: Grid
  /** SKUs to check against Reorder at when the job runs. */
  reorder?: { sku: string; item: string }[]
  /** Progress, so a retry never applies a stock change twice. */
  progress?: { updated?: boolean; logRows?: Grid; reorderRows?: Grid; appended?: string[] }
}

/** Fails only this job: a key the job needs isn't in the Sheet anymore. */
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

export function enqueue(db: DB, shopId: number, job: Job, now = Date.now()): number {
  const res = db.prepare(
    `INSERT INTO outbox (shop_id, session_id, job, status, tries, next_try_at, created_at) VALUES (?, ?, ?, 'waiting', 0, ?, ?)`,
  ).run(shopId, job.sessionId, JSON.stringify(job), now, now)
  return Number(res.lastInsertRowid)
}

/**
 * Computes every cell write for a job against the values read in the same job.
 * Rows are found by key at write time, never by remembered row numbers.
 */
export function planWrites(job: Job, stockGrid: Grid | null, ordersGrid: Grid | null, sessionLabel: string) {
  const data: { range: string; values: Grid }[] = []
  const stockResult = new Map<string, { before: number; after: number; held: boolean }>()

  if (job.stock?.length) {
    if (!stockGrid) throw new Error('stock not read')
    const { cols, rows } = readStock(stockGrid)
    const current = new Map<number, number>()
    for (const op of job.stock) {
      const row = rows.find(r => r.key === skuKey(op.sku))
      if (!row) throw new KeyMissing(`Sheet changed: ${op.sku} not found`)
      const before = current.get(row.row) ?? row.onHand
      let after = op.set !== undefined ? op.set : before + (op.delta ?? 0)
      const held = after < 0
      if (held) after = 0
      current.set(row.row, after)
      const prev = stockResult.get(skuKey(op.sku))
      stockResult.set(skuKey(op.sku), { before: prev?.before ?? before, after, held: held || !!prev?.held })
      data.push({ range: cellRange(TABS.stock, cols.onHand, row.row), values: [[after]] })
    }
  }

  if (job.orders?.length) {
    if (!ordersGrid) throw new Error('orders not read')
    const { cols, rows } = readOrders(ordersGrid)
    for (const op of job.orders) {
      const matches = rows.filter(r => norm(r.orderNo) === norm(op.orderNo) && r.key === skuKey(op.sku)).sort((a, b) => a.row - b.row)
      if (!matches.length) throw new KeyMissing(`Sheet changed: ${op.orderNo} not found`)
      const first = matches[0]
      if (op.picked !== undefined) {
        if (cols.picked === undefined) throw new KeyMissing('Sheet changed: no Picked column')
        data.push({ range: cellRange(TABS.orders, cols.picked, first.row), values: [[op.picked]] })
      }
      if (op.status !== undefined) {
        if (cols.status === undefined) throw new KeyMissing('Sheet changed: no Status column')
        for (const m of matches) data.push({ range: cellRange(TABS.orders, cols.status, m.row), values: [[op.status]] })
      }
      if (op.note !== undefined) {
        if (cols.note === undefined) throw new KeyMissing('Sheet changed: no Note column')
        data.push({ range: cellRange(TABS.orders, cols.note, first.row), values: [[op.note]] })
      }
    }
  }

  const logRows: Grid = (job.log ?? []).map(e => {
    const s = e.stockSku ? stockResult.get(skuKey(e.stockSku)) : undefined
    const detail = s?.held ? `${e.detail}${e.detail ? '; ' : ''}held at 0` : e.detail
    return [e.time, sessionLabel, e.event, e.sku, e.order, e.change, s ? s.before : '', s ? s.after : '', detail] as Cell[]
  })

  const reorderRows: Grid = []
  if (job.reorder?.length && stockGrid) {
    const { rows } = readStock(stockGrid)
    for (const r of job.reorder) {
      const row = rows.find(x => x.key === skuKey(r.sku))
      if (!row || row.reorderAt === null) continue
      const onHand = stockResult.get(row.key)?.after ?? row.onHand
      if (onHand <= row.reorderAt) reorderRows.push([nowText(), row.sku, row.item, onHand, row.reorderAt])
    }
  }
  return { data, logRows, reorderRows }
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

  /** Starts a worker for every shop with waiting jobs. */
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
    const fields = { shop: shopId, session: row.session_id, job: row.id, kind: job.kind }
    try {
      await this.execute(row.id, row.sheet_id, job)
      this.db.prepare(`UPDATE outbox SET status = 'done', last_error = NULL WHERE id = ?`).run(row.id)
      const n = this.notices.get(shopId)
      if (n && !n.text.startsWith('Sheet changed')) this.notices.delete(shopId)
      log.info('job.done', { ...fields, tries: row.tries + 1, ms: this.now() - started })
      this.onChange(shopId)
      return 'done'
    } catch (err) {
      if (err instanceof KeyMissing) {
        this.db.prepare(`UPDATE outbox SET status = 'failed', tries = tries + 1, last_error = ? WHERE id = ?`).run(err.message, row.id)
        this.setNotice(shopId, err.message, 30000)
        log.warn('job.failed', { ...fields, error: err.message, ms: this.now() - started })
        this.onChange(shopId)
        return 'failed'
      }
      const e = err instanceof SheetError ? err : toSheetError(err)
      const tries = row.tries + 1
      const next = this.now() + backoffMs(tries)
      this.db.prepare(`UPDATE outbox SET tries = ?, next_try_at = ?, last_error = ? WHERE id = ?`).run(tries, next, `${e.status ?? 'network'}: ${e.message}`.slice(0, 500), row.id)
      const text = e.status === 403 ? 'Share the Sheet with Tote again' : 'Sheet not reachable. Retrying'
      this.setNotice(shopId, text, 120000)
      log.warn('job.retry', { ...fields, tries, status: e.status, error: e.message, ms: this.now() - started })
      this.onChange(shopId)
      return 'retry'
    }
  }

  private saveProgress(id: number, job: Job) {
    this.db.prepare(`UPDATE outbox SET job = ? WHERE id = ?`).run(JSON.stringify(job), id)
  }

  private async execute(id: number, sheetId: string, job: Job) {
    const api = this.sheets()
    job.progress ??= {}
    const p = job.progress
    if (!p.updated) {
      const needStock = !!(job.stock?.length || job.reorder?.length)
      const needOrders = !!job.orders?.length
      const ranges: string[] = []
      if (needStock) ranges.push(`${quoteTab(TABS.stock)}!A1:Z`)
      if (needOrders) ranges.push(`${quoteTab(TABS.orders)}!A1:Z`)
      let stockGrid: Grid | null = null
      let ordersGrid: Grid | null = null
      if (ranges.length) {
        const grids = await api.batchGet(sheetId, ranges)
        if (needStock) stockGrid = grids.shift() ?? []
        if (needOrders) ordersGrid = grids.shift() ?? []
      }
      const sessionLabel = job.sessionId ? `S${job.sessionId}` : ''
      const { data, logRows, reorderRows } = planWrites(job, stockGrid, ordersGrid, sessionLabel)
      await api.batchUpdate(sheetId, data)
      p.updated = true
      p.logRows = logRows
      p.reorderRows = reorderRows
      p.appended = []
      this.saveProgress(id, job)
    }
    const appends: [string, Grid][] = [
      [TABS.log, p.logRows ?? []],
      [TABS.messages, job.messages ?? []],
      [TABS.reorder, p.reorderRows ?? []],
    ]
    for (const [tab, rows] of appends) {
      if (!rows.length || p.appended?.includes(tab)) continue
      await api.append(sheetId, tab, rows)
      p.appended = [...(p.appended ?? []), tab]
      this.saveProgress(id, job)
    }
  }
}
