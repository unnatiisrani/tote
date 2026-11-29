import type { Ai } from './ai.js'
import type { NoteView, OrderView, PickView, ReadyPreview, ShortResult, StateResponse, Summary } from './api-types.js'
import type { DB } from './db.js'
import { allocate, buildPlan, smartDefault } from './domain/plan.js'
import { fillCustomer, firstName, sendLink, type NoteInput } from './domain/text.js'
import { log } from './log.js'
import { enqueue, newOp, nowText, type Job, type JobResult, type LogEntry, type OrderOp, type Outbox, type PickTarget } from './outbox.js'
import { randomUUID } from 'node:crypto'
import { toSheetError, type SheetsApi } from './sheet/api.js'
import { HeaderError, readOrders, readSettings, readStock, skuKey, type Settings } from './sheet/read.js'
import { norm, quoteTab, TABS } from './sheet/schema.js'
import { prepareSheet } from './sheet/setup.js'

export class ToteError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 502 | 503, readonly code: string, readonly lens?: string) {
    super(lens ?? code)
  }
}

export interface Device { id: number; shopId: number }

interface ShopRow { id: number; sheet_id: string; sheet_title: string; settings: string }
interface SessionRow { id: number; shop_id: number; device_id: number; phase: 'picking' | 'packing' | 'done'; version: number; units: number; summary: string | null; started_at: number; finished_at: number | null }
interface PickRow { id: number; session_id: number; sku: string; item: string; shelf: string; known: number; need: number; found: number | null; status: 'open' | 'picked' | 'short'; sheet_on_hand: number | null; reorder_at: number | null; position: number; last_op: string | null }
interface OrderRowDb { id: number; session_id: number; order_no: string; order_date: string; day: number | null; customer: string; customer_first: string; contact: string; status: 'open' | 'packed' | 'short'; position: number }
interface LineRow { id: number; session_id: number; pick_id: number | null; order_id: number; sku: string; item: string; qty: number; picked_before: number; picked_now: number; position: number }
interface NoteRow { id: number; order_id: number; message: string; source: 'claude' | 'fallback' | null; status: 'drafting' | 'ready' | 'approved' | 'skipped'; gen: number; attempt: string | null }

/** A device that hasn't been seen for this long no longer holds the Sheet's session. */
const STALE_DEVICE_MS = 10 * 60 * 1000
/** How long after Finish the lens can refresh that session's summary (lastSummary). */
const FINISHED_KEEP_MS = 10 * 60 * 1000
/** Finish waits this long, at most, for queued pick changes to land before it refuses. */
const SETTLE_WAIT_MS = 3000
/** On the lens when packing, a note or Finish has to wait for a pick change to land. */
const PICKS_PENDING = 'Saving picks. Tap again in a moment'
/** On the lens for an item an upgrade held for a check: it waits for the next session. */
const HELD = 'Held: check the Log first'

/** The Reorder list for the lens, from what the Finish write found: lowest On hand first. */
function reorderNames(result: JobResult): string[] {
  return [...result.reorder].sort((a, b) => a.onHand - b.onHand).map(r => r.item)
}

export function dayLabel(day: number | null, dateText: string, now = new Date()): string {
  if (day === null || !Number.isFinite(day)) return dateText
  const today = Math.floor((now.getTime() - now.getTimezoneOffset() * 60000) / 86400000) + 25569
  const diff = today - day
  if (diff === 0) return 'today'
  if (diff === 1) return 'yesterday'
  if (diff > 1 && diff < 7) return `${diff} days ago`
  return dateText
}

export class Tote {
  /** Background note drafts, so tests can wait for them. */
  readonly drafts = new Set<Promise<void>>()
  private previewCache = new Map<number, { at: number; preview: ReadyPreview }>()

  /** Demo mode: every shop holds sample data that its paired glasses can put back. */
  demo = false

  constructor(
    private db: DB,
    private sheets: () => SheetsApi,
    private outbox: Outbox,
    private ai: Ai,
    private now = () => Date.now(),
    /** How long Finish waits for its Sheet write, so the lens shows what Reorder got. */
    private finishWaitMs = 8000,
  ) {
    outbox.onDone = (job, result) => this.jobDone(job, result)
    outbox.onFailed = (shopId, jobId, job) => this.jobFailed(shopId, jobId, job)
  }

  /**
   * When the Finish write lands, even after Finish answered, the summary takes the Reorder list
   * it found. The outbox calls this in the transaction that marks the job done.
   */
  private jobDone(job: Job, result: JobResult) {
    // The Sheet now has the pick as this job left it: that's what a refused later change goes back to.
    if (job.pick) this.db.prepare(`UPDATE picks SET confirmed = ? WHERE id = ?`).run(JSON.stringify(job.pick), job.pick.id)
    if (job.kind !== 'finish' || !job.sessionId || result.partial) return
    const row = this.db.prepare(`SELECT summary FROM sessions WHERE id = ?`).get(job.sessionId) as { summary: string | null } | undefined
    if (!row?.summary) return
    const summary = JSON.parse(row.summary) as Summary
    summary.reorder = reorderNames(result)
    this.db.prepare(`UPDATE sessions SET summary = ?, version = version + 1 WHERE id = ?`).run(JSON.stringify(summary), job.sessionId)
  }

  /**
   * The Sheet refused a change to a pick (say, an undo that couldn't tell duplicate rows
   * apart). The pick goes back to how the Sheet has it, its last landed state, so the lens
   * shows that and a tap acts on it. Queued changes to the same pick assumed the refused one
   * landed, so they're dropped. The outbox calls this in the transaction that marks the job failed.
   */
  private jobFailed(shopId: number, jobId: number, job: Job) {
    const target = job.pick
    if (!target) return
    const later = this.db.prepare(`SELECT id, job FROM outbox WHERE shop_id = ? AND status = 'waiting' AND id > ?`).all(shopId, jobId) as { id: number; job: string }[]
    const drop = this.db.prepare(`UPDATE outbox SET status = 'failed', last_error = ?, settled_at = ? WHERE id = ?`)
    for (const r of later) {
      if ((JSON.parse(r.job) as Job).pick?.id === target.id) drop.run(`dropped: it came after job ${jobId}, which the Sheet refused`, this.now(), r.id)
    }
    const row = this.db.prepare(`SELECT session_id, confirmed FROM picks WHERE id = ?`).get(target.id) as { session_id: number; confirmed: string | null } | undefined
    if (!row) return
    const c: PickTarget = row.confirmed ? JSON.parse(row.confirmed) : { id: target.id, status: 'open', op: null, found: null, lines: {} }
    this.db.prepare(`UPDATE picks SET status = ?, last_op = ?, found = ? WHERE id = ?`).run(c.status, c.op, c.found, target.id)
    const lines = this.db.prepare(`SELECT id, order_id FROM lines WHERE pick_id = ?`).all(target.id) as { id: number; order_id: number }[]
    const setLine = this.db.prepare(`UPDATE lines SET picked_now = ? WHERE id = ?`)
    for (const l of lines) setLine.run(c.lines[String(l.id)] ?? 0, l.id)
    // The orders' notes follow the restored counts, as after a recount: a draft written for the
    // refused change is drafted again, or dropped when its order is no longer short.
    const drafts: { orderId: number; attempt: string }[] = []
    for (const orderId of new Set(lines.map(l => l.order_id))) {
      if (this.orderIsShort(orderId)) {
        const attempt = this.markDrafting(orderId)
        if (attempt) drafts.push({ orderId, attempt })
      } else {
        this.db.prepare(`DELETE FROM notes WHERE order_id = ? AND status IN ('drafting','ready')`).run(orderId)
      }
    }
    // A pick that is open again must be picked before packing, so the session goes back to picking.
    if (c.status === 'open') this.db.prepare(`UPDATE sessions SET phase = 'picking' WHERE id = ? AND phase = 'packing'`).run(row.session_id)
    this.bump(row.session_id)
    // Drafting starts once this transaction has committed; a draft for an attempt that never
    // committed is discarded, since only the note's current attempt may fill it.
    queueMicrotask(() => { for (const d of drafts) this.dispatchDraft(row.session_id, d.orderId, d.attempt) })
    log.warn('pick.restored', { shop: shopId, pick: target.id, job: jobId, status: c.status, redrafted: drafts.length })
  }

  /**
   * Queues a Sheet write. One that depends on an item held for a check (see Outbox.held) is
   * refused, and the transaction it's in rolls back: the seller checks the Log, and the item
   * waits for the next session, which reads the Sheet as it is.
   */
  private queue(shopId: number, job: Omit<Job, 'op'> & { op?: string }) {
    if (this.outbox.blocked(shopId, job)) throw new ToteError(409, 'held', HELD)
    return enqueue(this.db, shopId, job, this.now())
  }

  /**
   * The newest queued change to one of the session's picks that touches these orders (any
   * order when none are given), or null. Packing an order, deciding its note and Finish wait
   * until these have landed: if the Sheet refuses one, its pick, the orders' counts and their
   * notes go back to what the Sheet has, so nothing may be built on it before then.
   */
  private pendingPickJob(shopId: number, sessionId: number, orderNos?: string[]): number | null {
    const want = orderNos ? new Set(orderNos) : null
    const rows = this.db.prepare(`SELECT id, job FROM outbox WHERE shop_id = ? AND session_id = ? AND status = 'waiting' ORDER BY id DESC`)
      .all(shopId, sessionId) as { id: number; job: string }[]
    for (const r of rows) {
      const touched = this.pickJobOrders(JSON.parse(r.job) as Job)
      if (touched && (!want || touched.some(o => want.has(o)))) return r.id
    }
    return null
  }

  /** The orders a queued pick, undo, short or check touches; null for any other job. */
  private pickJobOrders(job: Job): string[] | null {
    if (job.pick) {
      return (this.db.prepare(`SELECT DISTINCT o.order_no FROM lines l JOIN orders o ON o.id = l.order_id WHERE l.pick_id = ?`).all(job.pick.id) as { order_no: string }[])
        .map(r => r.order_no)
    }
    if (job.kind === 'pick' || job.kind === 'unpick' || job.kind === 'short' || job.kind === 'check') {
      return [...(job.orders ?? []).map(o => o.orderNo), ...(job.held?.orders ?? [])]
    }
    return null
  }

  /**
   * Before packing an order or deciding its note: waits a moment for queued pick changes to
   * that order to land, so a tap right after the last pick isn't refused while the Sheet is
   * merely slow. The action itself still refuses if one is waiting after this.
   */
  async settleOrder(device: Device, by: { orderId: number } | { noteId: number }): Promise<void> {
    const ms = Math.min(SETTLE_WAIT_MS, this.finishWaitMs)
    if (ms <= 0) return
    const row = ('orderId' in by
      ? this.db.prepare(`SELECT o.order_no, o.session_id FROM orders o JOIN sessions s ON s.id = o.session_id WHERE o.id = ? AND s.shop_id = ?`).get(by.orderId, device.shopId)
      : this.db.prepare(`SELECT o.order_no, o.session_id FROM notes n JOIN orders o ON o.id = n.order_id JOIN sessions s ON s.id = o.session_id WHERE n.id = ? AND s.shop_id = ?`).get(by.noteId, device.shopId)) as
      { order_no: string; session_id: number } | undefined
    if (row) await this.picksSettled(device.shopId, row.session_id, [row.order_no], ms)
  }

  /** Waits up to `ms` for the session's queued pick changes to these orders to land; true when none is left. */
  private async picksSettled(shopId: number, sessionId: number, orderNos: string[] | undefined, ms: number): Promise<boolean> {
    const until = this.now() + ms
    for (;;) {
      const id = this.pendingPickJob(shopId, sessionId, orderNos)
      if (id === null) return true
      if (this.now() >= until) return false
      await this.outbox.waitFor(id, until - this.now())
    }
  }

  // ---------- shops ----------

  /** Opens the Sheet, creates missing tabs (and sample data if asked), and records the shop. */
  async connectSheet(sheetId: string, sample: boolean): Promise<{ shopId: number; title: string; seeded: boolean }> {
    const prepared = await prepareSheet(this.sheets(), sheetId, { sample })
    const existing = this.db.prepare(`SELECT id FROM shops WHERE sheet_id = ?`).get(sheetId) as { id: number } | undefined
    let shopId: number
    if (existing) {
      this.db.prepare(`UPDATE shops SET sheet_title = ?, settings = ? WHERE id = ?`).run(prepared.title, JSON.stringify(prepared.settings), existing.id)
      shopId = existing.id
    } else {
      shopId = Number(this.db.prepare(`INSERT INTO shops (sheet_id, sheet_title, settings, created_at) VALUES (?, ?, ?, ?)`)
        .run(sheetId, prepared.title, JSON.stringify(prepared.settings), this.now()).lastInsertRowid)
    }
    log.info('shop.connected', { shop: shopId, created: prepared.createdTabs, seeded: prepared.seeded })
    return { shopId, title: prepared.title, seeded: prepared.seeded }
  }

  private shop(shopId: number): ShopRow & { s: Settings } {
    const row = this.db.prepare(`SELECT * FROM shops WHERE id = ?`).get(shopId) as ShopRow | undefined
    if (!row) throw new ToteError(401, 'no_shop')
    return { ...row, s: JSON.parse(row.settings) as Settings }
  }

  /** Reads Stock, Orders and Setup whole in one batchGet. */
  private async readSheet(shopId: number) {
    const shop = this.shop(shopId)
    let grids
    try {
      grids = await this.sheets().batchGet(shop.sheet_id, [
        quoteTab(TABS.stock), quoteTab(TABS.orders), `${quoteTab(TABS.setup)}!A1:B`,
      ])
    } catch (err) {
      const e = toSheetError(err)
      if (e.status === 403) throw new ToteError(403, 'sheet_forbidden', 'Share the Sheet with Tote again')
      throw new ToteError(502, 'sheet_unreachable', 'Sheet not reachable. Retrying')
    }
    try {
      const stock = readStock(grids[0] ?? [])
      const orders = readOrders(grids[1] ?? [])
      const settings = readSettings(grids[2] ?? [])
      this.db.prepare(`UPDATE shops SET settings = ? WHERE id = ?`).run(JSON.stringify(settings), shopId)
      return { stock: stock.rows, orders: orders.rows, settings }
    } catch (err) {
      if (err instanceof HeaderError) throw new ToteError(409, 'sheet_headers', `Sheet changed: ${err.message.replace(/^(\w+) has no (.+) column$/, '$2 missing')}`)
      throw err
    }
  }

  // ---------- sessions ----------

  private openSessionForShop(shopId: number): SessionRow | undefined {
    return this.db.prepare(`SELECT * FROM sessions WHERE shop_id = ? AND phase IN ('picking','packing') ORDER BY id DESC LIMIT 1`).get(shopId) as SessionRow | undefined
  }

  private sessionFor(device: Device): SessionRow | undefined {
    const s = this.openSessionForShop(device.shopId)
    return s && s.device_id === device.id ? s : undefined
  }

  private requireSession(device: Device): SessionRow {
    const s = this.sessionFor(device)
    if (!s) throw new ToteError(409, 'no_session', 'No session open. Tap to start')
    return s
  }

  /**
   * One of this device's sessions, by id, in any phase. Start packing and Finish name the
   * session they were meant for, so a repeat that arrives after it ended can't act on a later one.
   */
  private ownSession(device: Device, sessionId: number): SessionRow {
    const s = this.db.prepare(`SELECT * FROM sessions WHERE id = ? AND shop_id = ? AND device_id = ?`).get(sessionId, device.shopId, device.id) as SessionRow | undefined
    if (!s) throw new ToteError(409, 'no_session', 'No session open. Tap to start')
    return s
  }

  /**
   * The receipt of an action this device already made with this Idempotency-Key. Each action
   * saves one in the same transaction as its change, so a repeat (say, after the server stopped
   * before its answer was saved) gets that action's answer, and a new key always acts.
   */
  private receipt(device: Device, key: string | undefined): { sessionId: number | null; result: unknown } | null {
    if (!key) return null
    const r = this.db.prepare(`SELECT session_id, result FROM receipts WHERE device_id = ? AND key = ?`).get(device.id, key) as { session_id: number | null; result: string | null } | undefined
    return r ? { sessionId: r.session_id, result: r.result === null ? null : JSON.parse(r.result) } : null
  }

  /** Call inside the transaction that makes the change. */
  private saveReceipt(device: Device, key: string | undefined, sessionId: number | null, result?: unknown) {
    if (!key) return
    this.db.prepare(`INSERT INTO receipts (device_id, key, session_id, result, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(device.id, key, sessionId, result === undefined ? null : JSON.stringify(result), this.now())
  }

  private bump(sessionId: number) {
    this.db.prepare(`UPDATE sessions SET version = version + 1 WHERE id = ?`).run(sessionId)
  }

  async preview(shopId: number): Promise<ReadyPreview> {
    const cached = this.previewCache.get(shopId)
    if (cached && this.now() - cached.at < 3000) return cached.preview
    const { stock, orders } = await this.readSheet(shopId)
    const plan = buildPlan(stock, orders)
    const oldest = plan.orders[0]
    const preview: ReadyPreview = {
      orders: plan.orders.length,
      units: plan.units,
      picks: plan.picks.length,
      oldest: oldest ? { orderNo: oldest.orderNo, label: dayLabel(Number.isFinite(oldest.day) ? oldest.day : null, oldest.dateText, new Date(this.now())) } : null,
    }
    this.previewCache.set(shopId, { at: this.now(), preview })
    return preview
  }

  /** Reads the Sheet and builds the session, or resumes this device's open session. */
  async startSession(device: Device, key?: string): Promise<StateResponse> {
    // Every answer that says "you have a session" or "nothing to pick" saves a receipt first, so
    // a repeat of this tap answers the same and never starts a session the seller didn't ask for.
    if (this.receipt(device, key)) return this.state(device)
    const open = this.openSessionForShop(device.shopId)
    if (open) {
      if (open.device_id === device.id) {
        this.saveReceipt(device, key, open.id)
        return this.state(device)
      }
      const other = this.db.prepare(`SELECT last_seen_at FROM devices WHERE id = ?`).get(open.device_id) as { last_seen_at: number | null } | undefined
      if (other?.last_seen_at && this.now() - other.last_seen_at < STALE_DEVICE_MS) {
        throw new ToteError(409, 'busy', 'Someone else is picking from this Sheet')
      }
      // The other device went quiet: this one takes the session over.
      this.db.transaction(() => {
        this.db.prepare(`UPDATE sessions SET device_id = ?, version = version + 1 WHERE id = ?`).run(device.id, open.id)
        this.saveReceipt(device, key, open.id)
      })()
      log.info('session.takeover', { shop: device.shopId, session: open.id, device: device.id })
      return this.state(device)
    }
    // A new session reads the Sheet, so the last session's writes must land first,
    // or orders packed a moment ago would come back as open.
    const pending = this.outbox.unsaved(device.shopId).waiting
    if (pending > 0) {
      throw new ToteError(409, 'writes_pending', `Sheet: ${pending} change${pending === 1 ? '' : 's'} waiting`)
    }
    const { stock, orders } = await this.readSheet(device.shopId)
    const plan = buildPlan(stock, orders)
    this.previewCache.delete(device.shopId)
    if (!plan.orders.length) {
      // Nothing to pick: the ready screen says so and offers to check again.
      this.previewCache.set(device.shopId, { at: this.now(), preview: { orders: 0, units: 0, picks: 0, oldest: null } })
      this.saveReceipt(device, key, null)
      return this.state(device)
    }

    let sessionId: number
    try {
      sessionId = this.createSession(device, plan, stock, key)
    } catch (err) {
      // Another start won the race while this one read the Sheet. SQLite's unique index
      // allows one open session per shop, so look again: resume it or refuse.
      if (String((err as { code?: string })?.code ?? '').startsWith('SQLITE_CONSTRAINT')) return this.startSession(device, key)
      throw err
    }
    log.info('session.start', { shop: device.shopId, session: sessionId, orders: plan.orders.length, picks: plan.picks.length, units: plan.units })
    return this.state(device)
  }

  private createSession(device: Device, plan: ReturnType<typeof buildPlan>, stock: { key: string; item: string }[], key?: string): number {
    return this.db.transaction(() => {
      if (this.openSessionForShop(device.shopId)) {
        const e = new Error('open session exists') as Error & { code: string }
        e.code = 'SQLITE_CONSTRAINT_UNIQUE'
        throw e
      }
      const sid = Number(this.db.prepare(`INSERT INTO sessions (shop_id, device_id, phase, version, units, started_at) VALUES (?, ?, 'picking', 1, ?, ?)`)
        .run(device.shopId, device.id, plan.units, this.now()).lastInsertRowid)
      const insPick = this.db.prepare(`INSERT INTO picks (session_id, sku, item, shelf, known, need, status, sheet_on_hand, reorder_at, position) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`)
      const insOrder = this.db.prepare(`INSERT INTO orders (session_id, order_no, order_date, day, customer, customer_first, contact, status, position) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`)
      const insLine = this.db.prepare(`INSERT INTO lines (session_id, pick_id, order_id, sku, item, qty, picked_before, picked_now, position) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`)
      const pickIds = new Map<string, number>()
      const itemByKey = new Map<string, string>()
      plan.picks.forEach((p, i) => {
        pickIds.set(p.key, Number(insPick.run(sid, p.sku, p.item, p.shelf, p.known ? 1 : 0, p.need, p.sheetOnHand, p.reorderAt, i).lastInsertRowid))
      })
      for (const s of stock) if (!itemByKey.has(s.key)) itemByKey.set(s.key, s.item)
      let linePos = 0
      plan.orders.forEach((o, i) => {
        const oid = Number(insOrder.run(sid, o.orderNo, o.dateText, Number.isFinite(o.day) ? o.day : null, o.customer, firstName(o.customer), o.contact, i).lastInsertRowid)
        for (const l of o.lines) {
          insLine.run(sid, l.need > 0 ? pickIds.get(l.key) ?? null : null, oid, l.sku, itemByKey.get(l.key) ?? l.sku, l.qty, l.pickedBefore, linePos++)
        }
      })
      this.saveReceipt(device, key, sid)
      return sid
    })()
  }

  private picks(sessionId: number): PickRow[] {
    return this.db.prepare(`SELECT * FROM picks WHERE session_id = ? ORDER BY position`).all(sessionId) as PickRow[]
  }
  private orders(sessionId: number): OrderRowDb[] {
    return this.db.prepare(`SELECT * FROM orders WHERE session_id = ? ORDER BY position`).all(sessionId) as OrderRowDb[]
  }
  private lines(sessionId: number): LineRow[] {
    return this.db.prepare(`SELECT * FROM lines WHERE session_id = ? ORDER BY position`).all(sessionId) as LineRow[]
  }
  private notes(sessionId: number): NoteRow[] {
    return this.db.prepare(`SELECT n.* FROM notes n JOIN orders o ON o.id = n.order_id WHERE o.session_id = ? ORDER BY o.position`).all(sessionId) as NoteRow[]
  }

  private pickOf(device: Device, pickId: number): { session: SessionRow; pick: PickRow } {
    const session = this.requireSession(device)
    const pick = this.db.prepare(`SELECT * FROM picks WHERE id = ? AND session_id = ?`).get(pickId, session.id) as PickRow | undefined
    if (!pick) throw new ToteError(404, 'no_pick')
    return { session, pick }
  }

  /** Lines of a pick, oldest order first, with their order. */
  private pickLines(pickId: number) {
    return this.db.prepare(
      `SELECT l.*, o.order_no, o.position AS order_pos FROM lines l JOIN orders o ON o.id = l.order_id WHERE l.pick_id = ? ORDER BY o.position, l.position`,
    ).all(pickId) as (LineRow & { order_no: string; order_pos: number })[]
  }

  /** Tap on a pick: marks it picked, or undoes it. `to` makes retries safe. */
  togglePick(device: Device, pickId: number, to?: 'picked' | 'open', key?: string): StateResponse {
    if (this.receipt(device, key)) return this.state(device)
    const { session, pick } = this.pickOf(device, pickId)
    if (session.phase !== 'picking') throw new ToteError(409, 'not_picking')
    if (pick.status === 'short') throw new ToteError(409, 'short', 'Hold to change the count')
    const target = to ?? (pick.status === 'picked' ? 'open' : 'picked')
    if (target === pick.status) {
      // Already so: nothing to change, but a repeat of this tap must not act after a later one.
      this.saveReceipt(device, key, session.id)
      return this.state(device)
    }

    const lines = this.pickLines(pick.id)
    const orderList = lines.map(l => `${l.order_no} x${l.qty - l.picked_before}`).join(', ')
    const picking = target === 'picked'
    // An undo reverses exactly what the pick it undoes did in the Sheet, not what it asked for.
    const undoOf = picking ? undefined : pick.last_op ?? undefined
    this.db.transaction(() => {
      const op = newOp()
      const setLine = this.db.prepare(`UPDATE lines SET picked_now = ? WHERE id = ?`)
      const orders: OrderOp[] = []
      let units = 0
      for (const l of lines) {
        const need = l.qty - l.picked_before
        units += picking ? need : l.picked_now
        setLine.run(picking ? need : 0, l.id)
        orders.push(picking ? { orderNo: l.order_no, sku: l.sku, add: need } : { orderNo: l.order_no, sku: l.sku, undoOf, add: undoOf ? undefined : -l.picked_now })
      }
      const entry: LogEntry = {
        event: picking ? 'pick' : 'unpick', sku: pick.sku, order: orderList,
        change: pick.known ? `${picking ? '-' : '+'}${units}` : '0',
        detail: pick.known ? pick.item : `${pick.item}: SKU not in Stock`,
        stockSku: pick.known ? pick.sku : undefined,
      }
      const job: Job = {
        op, sessionId: session.id, kind: entry.event, time: nowText(new Date(this.now())), orders, log: [entry],
        ...(pick.known ? { stock: [picking ? { sku: pick.sku, delta: -units } : undoOf ? { sku: pick.sku, undoOf } : { sku: pick.sku, delta: units }] } : {}),
        pick: { id: pick.id, status: target, op: picking ? op : null, found: null, lines: Object.fromEntries(lines.map(l => [String(l.id), picking ? l.qty - l.picked_before : 0])) },
      }
      this.db.prepare(`UPDATE picks SET status = ?, last_op = ? WHERE id = ?`).run(target, picking ? op : null, pick.id)
      this.bump(session.id)
      this.queue(device.shopId, job)
      this.saveReceipt(device, key, session.id)
    })()
    this.outbox.wake(device.shopId)
    log.info('pick.toggle', { shop: device.shopId, session: session.id, pick: pick.id, to: target })
    return this.state(device)
  }

  /**
   * Short shelf: gives the found units to the oldest orders first and sets On hand to 0. Every
   * confirmation counts, even of the same number: it puts the shelf count in the Sheet again
   * and redrafts unapproved notes. A repeated key gets the first answer and changes nothing.
   */
  shortPick(device: Device, pickId: number, found: number, key?: string): StateResponse & { result: ShortResult } {
    const prior = this.receipt(device, key)
    if (prior) return { ...this.state(device), result: prior.result as ShortResult }
    const { session, pick } = this.pickOf(device, pickId)
    if (session.phase !== 'picking') throw new ToteError(409, 'not_picking')
    const n = Math.round(Number(found))
    if (!Number.isFinite(n) || n < 0 || n > pick.need - 1) throw new ToteError(400, 'bad_count')

    const lines = this.pickLines(pick.id)
    const alloc = allocate(lines.map(l => ({ id: l.id, need: l.qty - l.picked_before })), n)
    const touchedOrders = [...new Set(lines.map(l => l.order_id))]
    const drafts: { orderId: number; attempt: string }[] = []
    const result = this.db.transaction((): ShortResult => {
      const setLine = this.db.prepare(`UPDATE lines SET picked_now = ? WHERE id = ?`)
      const job: Job = { op: newOp(), sessionId: session.id, kind: 'short', time: nowText(new Date(this.now())), orders: [], log: [] }
      for (const l of lines) {
        const got = alloc.get(l.id) ?? 0
        setLine.run(got, l.id)
        // Picked moves by the difference from what this session already gave the line.
        if (got !== l.picked_now) job.orders!.push({ orderNo: l.order_no, sku: l.sku, add: got - l.picked_now })
      }
      if (pick.known) job.stock = [{ sku: pick.sku, set: 0 }]
      job.pick = { id: pick.id, status: 'short', op: null, found: n, lines: Object.fromEntries(lines.map(l => [String(l.id), alloc.get(l.id) ?? 0])) }
      job.log.push({
        event: 'short', sku: pick.sku,
        order: lines.map(l => `${l.order_no} ${alloc.get(l.id) ?? 0}/${l.qty - l.picked_before}`).join(', '),
        change: `found ${n} of ${pick.need}`,
        detail: pick.known ? `${pick.item}: shelf had ${n}, Sheet said ${pick.sheet_on_hand ?? '?'}` : `${pick.item}: SKU not in Stock`,
        stockSku: pick.known ? pick.sku : undefined,
      })
      this.db.prepare(`UPDATE picks SET status = 'short', found = ?, last_op = NULL WHERE id = ?`).run(n, pick.id)
      // Notes change with the allocation, in this same transaction: a note drafted for the old
      // count can't outlive it, even if the server stops right after.
      for (const orderId of touchedOrders) {
        if (this.orderIsShort(orderId)) {
          const attempt = this.markDrafting(orderId)
          if (attempt) drafts.push({ orderId, attempt })
        } else {
          this.db.prepare(`DELETE FROM notes WHERE order_id = ? AND status IN ('drafting','ready')`).run(orderId)
        }
      }
      this.bump(session.id)
      this.queue(device.shopId, job)
      const drafting = touchedOrders.filter(id => this.orderIsShort(id))
        .map(id => (this.db.prepare(`SELECT order_no FROM orders WHERE id = ?`).get(id) as { order_no: string }).order_no)
      const out: ShortResult = {
        item: pick.item, found: n, need: pick.need,
        orders: lines.map(l => ({ orderNo: l.order_no, got: alloc.get(l.id) ?? 0, qty: l.qty - l.picked_before })),
        drafting: drafting.filter(o => {
          const note = this.db.prepare(`SELECT n.status FROM notes n JOIN orders o ON o.id = n.order_id WHERE o.session_id = ? AND o.order_no = ?`).get(session.id, o) as { status: string } | undefined
          return note?.status !== 'approved'
        }),
      }
      this.saveReceipt(device, key, session.id, out)
      return out
    })()
    this.outbox.wake(device.shopId)
    for (const d of drafts) this.dispatchDraft(session.id, d.orderId, d.attempt)
    log.info('pick.short', { shop: device.shopId, session: session.id, pick: pick.id, found: n, need: pick.need })
    return { ...this.state(device), result }
  }

  /** An order is short when any of its lines got less than it needs on a short pick. */
  private orderIsShort(orderId: number): boolean {
    const r = this.db.prepare(
      `SELECT COUNT(*) n FROM lines l JOIN picks p ON p.id = l.pick_id WHERE l.order_id = ? AND p.status = 'short' AND l.picked_now < l.qty - l.picked_before`,
    ).get(orderId) as { n: number }
    return r.n > 0
  }

  private noteInput(orderId: number): NoteInput {
    const order = this.db.prepare(`SELECT o.*, s.shop_id FROM orders o JOIN sessions s ON s.id = o.session_id WHERE o.id = ?`).get(orderId) as OrderRowDb & { shop_id: number }
    const shop = this.shop(order.shop_id)
    const lines = this.db.prepare(
      `SELECT l.*, p.status AS pick_status FROM lines l LEFT JOIN picks p ON p.id = l.pick_id WHERE l.order_id = ? ORDER BY l.position`,
    ).all(orderId) as (LineRow & { pick_status: string | null })[]
    const missing: NoteInput['missing'] = []
    const shipping: string[] = []
    for (const l of lines) {
      // A pick still open is expected to ship in full; only a short pick leaves units missing.
      const got = l.pick_status === 'short' ? l.picked_before + l.picked_now : l.qty
      if (got < l.qty) missing.push({ item: l.item, missing: l.qty - got, ordered: l.qty })
      if (got > 0) shipping.push(`${l.item} x${got}`)
    }
    // Only items, quantities, the order number, the shop and the restock promise. No customer data.
    return { shop: shop.s.shopName, order: order.order_no, missing, shipping_now: shipping, restock_promise: shop.s.restockPromise }
  }

  /**
   * Sets the order's note to a new draft attempt (or creates it), dropping any text drafted
   * before. Runs inside the transaction that changes what the note is about. Returns the
   * attempt id to draft with, or null when the note was already approved.
   */
  private markDrafting(orderId: number): string | null {
    const existing = this.db.prepare(`SELECT * FROM notes WHERE order_id = ?`).get(orderId) as NoteRow | undefined
    if (existing?.status === 'approved') return null
    // Each draft attempt gets its own id; only the latest attempt may fill the note.
    const attempt = randomUUID()
    if (existing) {
      this.db.prepare(`UPDATE notes SET status = 'drafting', message = '', source = NULL, gen = gen + 1, attempt = ? WHERE id = ?`).run(attempt, existing.id)
    } else {
      this.db.prepare(`INSERT INTO notes (order_id, status, gen, attempt) VALUES (?, 'drafting', 1, ?)`).run(orderId, attempt)
    }
    return attempt
  }

  private startDraft(sessionId: number, orderId: number) {
    const attempt = this.markDrafting(orderId)
    if (attempt) this.dispatchDraft(sessionId, orderId, attempt)
  }

  /** Asks Claude for the note after the attempt is saved. A server restart picks it up again in resumeDrafts. */
  private dispatchDraft(sessionId: number, orderId: number, attempt: string) {
    const input = this.noteInput(orderId)
    const p = this.ai.draftNote(input).then(res => {
      const note = this.db.prepare(`SELECT * FROM notes WHERE order_id = ?`).get(orderId) as NoteRow | undefined
      // A newer attempt, a dropped note or a decision supersedes this one.
      if (!note || note.attempt !== attempt || note.status !== 'drafting') return
      this.db.prepare(`UPDATE notes SET message = ?, source = ?, status = 'ready' WHERE id = ?`).run(res.message, res.source, note.id)
      this.bump(sessionId)
      log.info('note.ready', { session: sessionId, order: orderId, source: res.source })
    }).catch(err => log.error('note.draft', { session: sessionId, order: orderId, error: String(err) }))
      .finally(() => this.drafts.delete(p))
    this.drafts.add(p)
  }

  /** After a restart, drafts that were in flight are started again with the current allocation. */
  resumeDrafts(): number {
    const stuck = this.db.prepare(
      `SELECT n.order_id, o.session_id FROM notes n JOIN orders o ON o.id = n.order_id JOIN sessions s ON s.id = o.session_id
       WHERE n.status = 'drafting' AND s.phase IN ('picking','packing')`,
    ).all() as { order_id: number; session_id: number }[]
    for (const r of stuck) this.startDraft(r.session_id, r.order_id)
    return stuck.length
  }

  /** "Start packing". Refuses while a pick is open. */
  startPacking(device: Device, sessionId: number, key?: string): StateResponse {
    if (this.receipt(device, key)) return this.state(device)
    const session = this.ownSession(device, sessionId)
    // Already packing, or finished since: a repeat, so it changes nothing.
    if (session.phase !== 'picking') return this.state(device)
    // A pick held for a check waits for the next session, so it doesn't count as open.
    const held = this.outbox.held(device.shopId, session.id)
    const open = (this.db.prepare(`SELECT sku FROM picks WHERE session_id = ? AND status = 'open'`).all(session.id) as { sku: string }[])
      .filter(p => !held.skus.has(skuKey(p.sku))).length
    if (open > 0) throw new ToteError(409, 'open_picks', `Start packing · ${open} open`)
    this.db.transaction(() => {
      this.db.prepare(`UPDATE sessions SET phase = 'packing', version = version + 1 WHERE id = ?`).run(session.id)
      this.saveReceipt(device, key, session.id)
    })()
    log.info('session.pack', { shop: device.shopId, session: session.id })
    return this.state(device)
  }

  orderPacked(device: Device, orderId: number, key?: string): StateResponse {
    if (this.receipt(device, key)) return this.state(device)
    const session = this.requireSession(device)
    if (session.phase !== 'packing') throw new ToteError(409, 'not_packing')
    const order = this.db.prepare(`SELECT * FROM orders WHERE id = ? AND session_id = ?`).get(orderId, session.id) as OrderRowDb | undefined
    if (!order) throw new ToteError(404, 'no_order')
    if (order.status !== 'open') return this.state(device)
    // Packed and Short are written from what was picked: a pick change still on its way, which
    // the Sheet may refuse, would leave the order marked from counts the Sheet never got.
    if (this.pendingPickJob(device.shopId, session.id, [order.order_no]) !== null) throw new ToteError(409, 'picks_pending', PICKS_PENDING)
    const lines = this.db.prepare(`SELECT * FROM lines WHERE order_id = ? ORDER BY position`).all(orderId) as LineRow[]
    const shortLines = lines.filter(l => l.picked_before + l.picked_now < l.qty)
    const status = shortLines.length ? 'short' : 'packed'
    const sheetStatus = status === 'short' ? 'Short' : 'Packed'
    const detail = shortLines.length ? `Short: ${shortLines.map(l => `${l.qty - l.picked_before - l.picked_now} ${l.item}`).join(', ')}` : 'Packed'
    let draft: string | null = null
    this.db.transaction(() => {
      const job: Job = {
        op: newOp(),
        sessionId: session.id,
        kind: 'packed',
        time: nowText(new Date(this.now())),
        orders: lines.map(l => {
          const short = l.qty - l.picked_before - l.picked_now
          return { orderNo: order.order_no, sku: l.sku, status: sheetStatus, ...(short > 0 ? { note: `Short ${short} ${l.item}. Note in Messages` } : {}) }
        }),
        log: [{ event: 'packed', sku: '', order: order.order_no, change: '', detail }],
      }
      this.db.prepare(`UPDATE orders SET status = ? WHERE id = ?`).run(status, orderId)
      // An order left with nothing picked still gets a note, if it doesn't have one.
      if (status === 'short' && !this.db.prepare(`SELECT 1 FROM notes WHERE order_id = ?`).get(orderId)) draft = this.markDrafting(orderId)
      this.bump(session.id)
      this.queue(device.shopId, job)
      this.saveReceipt(device, key, session.id)
    })()
    this.outbox.wake(device.shopId)
    if (draft) this.dispatchDraft(session.id, orderId, draft)
    log.info('order.packed', { shop: device.shopId, session: session.id, order: order.order_no, status })
    return this.state(device)
  }

  decideNote(device: Device, noteId: number, decision: 'approved' | 'skipped', key?: string): StateResponse {
    if (this.receipt(device, key)) return this.state(device)
    const session = this.requireSession(device)
    const note = this.db.prepare(
      `SELECT n.*, o.order_no, o.customer, o.customer_first, o.contact FROM notes n JOIN orders o ON o.id = n.order_id WHERE n.id = ? AND o.session_id = ?`,
    ).get(noteId, session.id) as (NoteRow & { order_no: string; customer: string; customer_first: string; contact: string }) | undefined
    if (!note) throw new ToteError(404, 'no_note')
    if (note.status === 'approved' || note.status === 'skipped') return this.state(device)
    if (note.status === 'drafting') throw new ToteError(409, 'drafting', 'Drafting the note...')
    // The note is about the order's counts: if a pick change on its way is refused, the note is
    // drafted again from the counts the Sheet has, so it can't be decided before then.
    if (this.pendingPickJob(device.shopId, session.id, [note.order_no]) !== null) throw new ToteError(409, 'picks_pending', PICKS_PENDING)
    const shop = this.shop(device.shopId)
    const text = fillCustomer(note.message, note.customer_first)
    const full = shop.s.signOff ? `${text}\n${shop.s.signOff}` : text
    const link = sendLink(note.contact, full, { shopName: shop.s.shopName, orderNo: note.order_no, countryCode: shop.s.countryCode })
    this.db.transaction(() => {
      this.db.prepare(`UPDATE notes SET status = ? WHERE id = ?`).run(decision, noteId)
      this.bump(session.id)
      const time = nowText(new Date(this.now()))
      const label = decision === 'approved' ? 'Approved' : 'Skipped'
      this.queue(device.shopId, {
        sessionId: session.id,
        kind: decision === 'approved' ? 'note.approve' : 'note.skip',
        time,
        messages: [{ Time: time, Order: note.order_no, Customer: note.customer, Contact: note.contact, Message: full, 'Send link': link, Status: label }],
        log: [{ event: `note ${label.toLowerCase()}`, sku: '', order: note.order_no, change: '', detail: 'Messages row added' }],
      })
      this.saveReceipt(device, key, session.id)
    })()
    this.outbox.wake(device.shopId)
    log.info('note.decided', { shop: device.shopId, session: session.id, note: noteId, decision })
    return this.state(device)
  }

  private summary(sessionId: number): Summary {
    const orders = this.orders(sessionId)
    const picks = this.picks(sessionId)
    const lines = this.lines(sessionId)
    const session = this.db.prepare(`SELECT units, shop_id FROM sessions WHERE id = ?`).get(sessionId) as { units: number; shop_id: number }
    // A pick held for a check may or may not be in the Sheet: it isn't counted.
    const held = this.outbox.held(session.shop_id, sessionId)
    const isHeld = (sku: string) => held.skus.has(skuKey(sku))
    const reorder = picks
      .filter(p => p.known && p.status !== 'open' && p.reorder_at !== null && !isHeld(p.sku))
      .map(p => ({ item: p.item, left: p.status === 'short' ? 0 : Math.max(0, (p.sheet_on_hand ?? 0) - p.need), at: p.reorder_at as number }))
      .filter(p => p.left <= p.at)
      .sort((a, b) => a.left - b.left)
      .map(p => p.item)
    return {
      packed: orders.filter(o => o.status === 'packed').length,
      short: orders.filter(o => o.status === 'short').length,
      unitsPicked: lines.reduce((n, l) => n + (isHeld(l.sku) ? 0 : l.picked_now), 0),
      unitsNeeded: session.units,
      notesReady: (this.db.prepare(`SELECT COUNT(*) n FROM notes n JOIN orders o ON o.id = n.order_id WHERE o.session_id = ? AND n.status = 'approved'`).get(sessionId) as { n: number }).n,
      reorder,
    }
  }

  /**
   * Finish: closes the session, queues the summary and the Reorder check, and waits briefly
   * for that write, so the Reorder list on the lens comes from the same On hand values the
   * Reorder tab got. If the Sheet is slow, the lens shows the session's own estimate.
   */
  async finish(device: Device, sessionId: number, key?: string): Promise<{ summary: Summary; state: StateResponse }> {
    const t0 = this.now()
    // The summary counts what was picked: wait for queued pick changes to land first, since a
    // refused one changes the counts (and sends the session back to picking if a pick reopens).
    const first = this.ownSession(device, this.receipt(device, key)?.sessionId ?? sessionId)
    if (first.phase === 'packing' && !(await this.picksSettled(device.shopId, first.id, undefined, Math.min(SETTLE_WAIT_MS, this.finishWaitMs)))) {
      throw new ToteError(409, 'picks_pending', PICKS_PENDING)
    }
    // From here on nothing waits until the session is closed, so the checks below still hold then.
    const prior = this.receipt(device, key)
    const session = this.ownSession(device, prior?.sessionId ?? sessionId)
    if (session.phase === 'done') {
      // A repeat of a Finish that went through (say, its answer was lost and the server
      // restarted): the same summary, and no change to any later session.
      const summary = this.savedSummary(session.id)
      return { summary, state: { ...this.state(device), summary } }
    }
    if (session.phase !== 'packing') throw new ToteError(409, 'not_packing')
    if (this.pendingPickJob(device.shopId, session.id) !== null) throw new ToteError(409, 'picks_pending', PICKS_PENDING)
    const summary = this.summary(session.id)
    const picks = this.picks(session.id)
    const queued = this.db.transaction(() => {
      this.db.prepare(`UPDATE sessions SET phase = 'done', summary = ?, finished_at = ?, version = version + 1 WHERE id = ?`).run(JSON.stringify(summary), this.now(), session.id)
      const job = enqueue(this.db, device.shopId, {
        sessionId: session.id,
        kind: 'finish',
        time: nowText(new Date(this.now())),
        reorder: picks.filter(p => p.known && p.status !== 'open').map(p => ({ sku: p.sku, item: p.item })),
        log: [{
          event: 'finish', sku: '', order: '', change: '',
          detail: `${summary.packed} packed, ${summary.short} short; picked ${summary.unitsPicked} of ${summary.unitsNeeded} units; ${summary.notesReady} note${summary.notesReady === 1 ? '' : 's'} in Messages`,
        }],
      }, this.now())
      this.saveReceipt(device, key, session.id)
      return job
    })()
    this.outbox.wake(device.shopId)
    this.previewCache.delete(device.shopId)
    // The lens gives Finish 12 s: what the pick wait used comes off this one.
    const left = this.finishWaitMs > 0 ? Math.max(1000, this.finishWaitMs - (this.now() - t0)) : 0
    const done = left > 0 ? await this.outbox.waitFor(queued.id, left) : this.outbox.jobState(queued.id)
    // When the write has landed, the summary takes the Reorder list it found.
    const final = this.savedSummary(session.id)
    log.info('session.finish', { shop: device.shopId, session: session.id, sheet: done?.status ?? 'unknown', ...final })
    const state = this.state(device)
    return { summary: final, state: { ...state, summary: final } }
  }

  /** This device's last finished session's summary, for a while after Finish. */
  private lastFinished(device: Device): Summary | null {
    const row = this.db.prepare(
      `SELECT id FROM sessions WHERE shop_id = ? AND device_id = ? AND phase = 'done' AND summary IS NOT NULL AND finished_at >= ? ORDER BY id DESC LIMIT 1`,
    ).get(device.shopId, device.id, this.now() - FINISHED_KEEP_MS) as { id: number } | undefined
    return row ? this.savedSummary(row.id) : null
  }

  /**
   * A finished session's saved summary. Once its Finish job is done, the Reorder list is the one
   * that job's result records (what the Reorder tab got), so the two can never disagree.
   */
  private savedSummary(sessionId: number): Summary {
    const row = this.db.prepare(`SELECT summary FROM sessions WHERE id = ?`).get(sessionId) as { summary: string | null }
    const summary = row.summary ? JSON.parse(row.summary) as Summary : this.summary(sessionId)
    const job = this.db.prepare(
      `SELECT result FROM outbox WHERE session_id = ? AND status = 'done' AND result IS NOT NULL AND json_extract(job, '$.kind') = 'finish' ORDER BY id DESC LIMIT 1`,
    ).get(sessionId) as { result: string } | undefined
    const result = job ? JSON.parse(job.result) as JobResult : null
    return result && !result.partial ? { ...summary, reorder: reorderNames(result) } : summary
  }

  // ---------- state ----------

  state(device: Device): StateResponse {
    const shop = this.shop(device.shopId)
    const base = {
      shop: { name: shop.s.shopName, sheetTitle: shop.sheet_title, ...(this.demo ? { demo: true } : {}) },
      notice: this.outbox.notice(device.shopId),
      unsaved: this.outbox.unsaved(device.shopId),
    }
    const session = this.sessionFor(device)
    if (!session) {
      return {
        ...base, version: 0, phase: 'ready', sessionId: null,
        counts: { picks: 0, picksDone: 0, picksOpen: 0, orders: 0, ordersHandled: 0 },
        preview: this.previewCache.get(device.shopId)?.preview ?? null,
        picks: [], orders: [], notes: [], summary: null,
        lastSummary: this.lastFinished(device),
      }
    }
    const picks = this.picks(session.id)
    const orders = this.orders(session.id)
    const lines = this.lines(session.id)
    const notes = this.notes(session.id)
    const orderNo = new Map(orders.map(o => [o.id, o.order_no]))
    const pickStatus = new Map(picks.map(p => [p.id, p.status]))
    // Items an upgrade held for a check: changes to them wait for the next session.
    const held = this.outbox.held(device.shopId, session.id)
    const pickHeld = (p: PickRow) => held.skus.has(skuKey(p.sku))

    const pickViews: PickView[] = picks.map(p => ({
      id: p.id, sku: p.sku, item: p.item, shelf: p.shelf, need: p.need, found: p.found, status: p.status, held: pickHeld(p),
      sheetOnHand: p.sheet_on_hand, known: !!p.known, shortDefault: smartDefault(p.need, p.sheet_on_hand),
      orders: lines.filter(l => l.pick_id === p.id)
        .sort((a, b) => (orders.findIndex(o => o.id === a.order_id) - orders.findIndex(o => o.id === b.order_id)) || a.position - b.position)
        .map(l => ({ orderNo: orderNo.get(l.order_id) ?? '', qty: l.qty - l.picked_before, got: l.picked_now })),
    }))
    const noteByOrder = new Map(notes.map(n => [n.order_id, n]))
    const orderViews: OrderView[] = orders.map(o => {
      const ls = lines.filter(l => l.order_id === o.id)
      return {
        id: o.id, orderNo: o.order_no, first: o.customer_first, status: o.status,
        held: o.status === 'open' && (held.orders.has(norm(o.order_no)) || ls.some(l => held.skus.has(skuKey(l.sku)))),
        isShort: ls.some(l => l.pick_id !== null && pickStatus.get(l.pick_id) === 'short' && l.picked_now < l.qty - l.picked_before),
        lines: ls.map(l => {
          const picked = l.picked_before + l.picked_now
          return { item: l.item, qty: l.qty, picked, short: Math.max(0, l.qty - picked) }
        }),
        noteId: noteByOrder.get(o.id)?.id ?? null,
      }
    })
    const firstByOrder = new Map(orders.map(o => [o.id, o.customer_first]))
    const noteViews: NoteView[] = notes.map(n => ({
      id: n.id, orderId: n.order_id, orderNo: orderNo.get(n.order_id) ?? '',
      message: n.status === 'drafting' ? '' : fillCustomer(n.message, firstByOrder.get(n.order_id) ?? ''),
      status: n.status, source: n.source,
    }))
    const done = picks.filter(p => p.status !== 'open' && !pickHeld(p)).length
    const open = picks.filter(p => p.status === 'open' && !pickHeld(p)).length
    return {
      ...base,
      version: session.version,
      phase: session.phase,
      sessionId: session.id,
      counts: {
        picks: picks.length, picksDone: done, picksOpen: open,
        orders: orders.length, ordersHandled: orders.filter(o => o.status !== 'open').length,
      },
      preview: null,
      picks: pickViews,
      orders: orderViews,
      notes: noteViews,
      summary: session.summary ? JSON.parse(session.summary) : null,
    }
  }

  /** The ready screen: the session if this device has one, else a fresh read of the Sheet. */
  async readyState(device: Device): Promise<StateResponse> {
    if (!this.sessionFor(device)) await this.preview(device.shopId)
    return this.state(device)
  }

  /**
   * Demo mode: puts the sample data back in the shop this device is paired with, for another
   * run. Only that device can, and only between sessions with every write landed.
   */
  async resetSample(device: Device, reset: (sheetId: string) => boolean): Promise<StateResponse> {
    if (!this.demo) throw new ToteError(404, 'not_found')
    if (this.openSessionForShop(device.shopId)) throw new ToteError(409, 'busy', 'Finish the session first')
    const pending = this.outbox.unsaved(device.shopId).waiting
    if (pending > 0) throw new ToteError(409, 'writes_pending', `Sheet: ${pending} change${pending === 1 ? '' : 's'} waiting`)
    if (!reset(this.shop(device.shopId).sheet_id)) throw new ToteError(404, 'not_found')
    this.previewCache.delete(device.shopId)
    log.info('demo.reset', { shop: device.shopId, device: device.id })
    return this.readyState(device)
  }

  pickForVoice(device: Device, pickId: number): PickRow {
    return this.pickOf(device, pickId).pick
  }
}
