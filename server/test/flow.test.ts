import { copyFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Ai } from '../src/ai.js'
import { openDb, type DB } from '../src/db.js'
import { fallbackNote } from '../src/domain/text.js'
import { FENCE_KEEP_MS, Outbox } from '../src/outbox.js'
import { Pairing } from '../src/pairing.js'
import { SheetError } from '../src/sheet/api.js'
import { TABS } from '../src/sheet/schema.js'
import { prepareSheet } from '../src/sheet/setup.js'
import { Tote, ToteError, type Device } from '../src/tote.js'
import { MemorySheets as FakeSheets } from '../src/sheet/memory.js'

class FakeAi implements Ai {
  inputs: unknown[] = []
  reply: string | null = 'Hi {customer}, 1 Blue mug from order #1043 is out of stock. The rest ships today. Wait 5 days or refund it?'
  /** When set, drafts wait for release() and answer with what they were asked about. */
  held: (() => void)[] | null = null
  async draftNote(input: Parameters<Ai['draftNote']>[0]) {
    this.inputs.push(input)
    if (this.held) {
      await new Promise<void>(r => this.held!.push(r))
      return { message: `Hi {customer}, ${input.missing.map(m => m.item).join(', ')} is short.`, source: 'claude' as const }
    }
    return this.reply ? { message: this.reply, source: 'claude' as const } : { message: fallbackNote(input), source: 'fallback' as const }
  }
  async readCount() { return { understood: false, count: 0 } }
}

interface World { db: DB; sheets: FakeSheets; outbox: Outbox; tote: Tote; ai: FakeAi; pairing: Pairing; device: Device; clock: { t: number } }

function world(opts: { autoRun?: boolean; finishWaitMs?: number } = {}): World {
  const db = openDb(':memory:')
  const sheets = FakeSheets.sample()
  const clock = { t: Date.UTC(2026, 10, 29, 14, 0, 0) }
  const now = () => clock.t
  const outbox = new Outbox(db, () => sheets, now)
  if (!opts.autoRun) outbox.wake = () => {} // tests drain the queue by hand
  const ai = new FakeAi()
  const tote = new Tote(db, () => sheets, outbox, ai, now, opts.finishWaitMs ?? 0)
  const pairing = new Pairing(db, now)
  db.prepare(`INSERT INTO shops (id, sheet_id, sheet_title, settings, created_at) VALUES (1, 'sheet1', 'Clay & Co. stock', '{"shopName":"Clay & Co.","signOff":"Kavya, Clay & Co.","restockPromise":"within 5 days","countryCode":"91"}', 0)`).run()
  const token = pairing.pairDirect(1)
  const device = pairing.authenticate(token)!
  return { db, sheets, outbox, tote, ai, pairing, device, clock }
}

async function drain(w: World) {
  for (let i = 0; i < 50; i++) {
    const r = await w.outbox.runOnce(1)
    if (r === 'empty') return
    if (r === 'retry') throw new Error('unexpected retry')
  }
}

const sessionOf = (w: World) => w.tote.state(w.device).sessionId!
const pickBySku = (w: World, sku: string) => w.tote.state(w.device).picks.find(p => p.sku === sku)!
const onHand = (w: World, sku: string) => w.sheets.cell(TABS.stock, 'SKU', sku, 'On hand')

describe('a packing session against the Sheet', () => {
  let w: World
  beforeEach(() => { w = world() })

  it('runs the demo story end to end', async () => {
    const ready = await w.tote.readyState(w.device)
    expect(ready.phase).toBe('ready')
    expect(ready.preview).toMatchObject({ orders: 6, units: 17, picks: 8, oldest: { orderNo: '#1041', label: 'yesterday' } })

    let s = await w.tote.startSession(w.device)
    expect(s.phase).toBe('picking')
    expect(s.picks.map(p => p.shelf)).toEqual(['A2', 'A4', 'A10', 'B2', 'B3', 'B10', 'C1', 'C3'])
    const mug = s.picks.find(p => p.sku === 'MUG-BLU')!
    expect(mug.orders).toEqual([{ orderNo: '#1041', qty: 1, got: 0 }, { orderNo: '#1043', qty: 2, got: 0 }])

    // Tap on Jute tote bag: On hand 4 -> 1, Picked 2 and 1, a Log row.
    const jute = pickBySku(w, 'BAG-JUT')
    s = w.tote.togglePick(w.device, jute.id)
    expect(s.picks[0].status).toBe('picked')
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe(2)
    expect(w.sheets.orderCell('#1046', 'BAG-JUT', 'Picked')).toBe(1)
    const pickLog = w.sheets.rows(TABS.log).at(-1)!
    expect(pickLog.slice(1, 8)).toEqual(['S1', 'pick', 'BAG-JUT', '#1044 x2, #1046 x1', '-3', 4, 1])

    // A second tap undoes it.
    w.tote.togglePick(w.device, jute.id)
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
    expect(w.sheets.rows(TABS.log).at(-1)![2]).toBe('unpick')

    // A retry with the same target changes nothing.
    w.tote.togglePick(w.device, jute.id, 'picked')
    w.tote.togglePick(w.device, jute.id, 'picked')
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)

    // Hold on Blue mug: the short screen starts at 2 (need 3, Sheet says 5).
    expect(mug.shortDefault).toBe(2)
    const shortRes = w.tote.shortPick(w.device, mug.id, 2)
    expect(shortRes.result.orders).toEqual([{ orderNo: '#1041', got: 1, qty: 1 }, { orderNo: '#1043', got: 1, qty: 2 }])
    expect(shortRes.result.drafting).toEqual(['#1043'])
    await Promise.all([...w.tote.drafts])
    await drain(w)
    expect(onHand(w, 'MUG-BLU')).toBe(0)
    expect(w.sheets.orderCell('#1041', 'MUG-BLU', 'Picked')).toBe(1)
    expect(w.sheets.orderCell('#1043', 'MUG-BLU', 'Picked')).toBe(1)
    const shortLog = w.sheets.rows(TABS.log).at(-1)!
    expect(shortLog[2]).toBe('short')
    expect(shortLog[6]).toBe(5) // the Sheet's old On hand
    expect(shortLog[7]).toBe(0)

    // Claude got no customer name or contact.
    const sent = JSON.stringify(w.ai.inputs)
    expect(sent).not.toMatch(/Ananya|Rao|00003/)
    expect(w.ai.inputs[0]).toEqual({ shop: 'Clay & Co.', order: '#1043', missing: [{ item: 'Blue mug', missing: 1, ordered: 2 }], shipping_now: ['Blue mug x1', 'Tea bowl x1'], restock_promise: 'within 5 days' })

    // Tap on a short row is refused.
    expect(() => w.tote.togglePick(w.device, mug.id)).toThrow(ToteError)

    // Start packing refuses while a pick is open.
    expect(() => w.tote.startPacking(w.device, sessionOf(w))).toThrow(/open/)
    for (const p of w.tote.state(w.device).picks.filter(p => p.status === 'open')) w.tote.togglePick(w.device, p.id, 'picked')
    await drain(w)
    s = w.tote.startPacking(w.device, sessionOf(w))
    expect(s.phase).toBe('packing')
    expect(s.orders[0].orderNo).toBe('#1041')
    const o1043 = s.orders.find(o => o.orderNo === '#1043')!
    expect(o1043.isShort).toBe(true)
    expect(o1043.lines.find(l => l.item === 'Blue mug')).toEqual({ item: 'Blue mug', qty: 2, picked: 1, short: 1 })

    for (const o of s.orders) w.tote.orderPacked(w.device, o.id)
    await drain(w)
    expect(w.sheets.orderCell('#1041', 'MUG-BLU', 'Status')).toBe('Packed')
    expect(w.sheets.orderCell('#1043', 'MUG-BLU', 'Status')).toBe('Short')
    expect(w.sheets.orderCell('#1043', 'BWL-TEA', 'Status')).toBe('Short')
    expect(w.sheets.orderCell('#1043', 'MUG-BLU', 'Note')).toBe('Short 1 Blue mug. Note in Messages')

    // The note shows with the first name, and a tap approves it into Messages.
    s = w.tote.state(w.device)
    const note = s.notes.find(n => n.orderNo === '#1043')!
    expect(note.status).toBe('ready')
    expect(note.message.startsWith('Hi Ananya,')).toBe(true)
    w.tote.decideNote(w.device, note.id, 'approved')
    await drain(w)
    const msg = w.sheets.rows(TABS.messages).at(-1)!
    expect(msg[1]).toBe('#1043')
    expect(msg[2]).toBe('Ananya Rao')
    expect(String(msg[4])).toMatch(/^Hi Ananya,.*\nKavya, Clay & Co\.$/s)
    expect(String(msg[5])).toMatch(/^https:\/\/wa\.me\/910000000003\?text=Hi%20Ananya/)
    expect(msg[6]).toBe('Approved')

    // Finish: summary on the lens, Reorder gets Blue mug and Jute tote bag.
    const fin = await w.tote.finish(w.device, sessionOf(w))
    expect(fin.summary).toEqual({ packed: 5, short: 1, unitsPicked: 16, unitsNeeded: 17, notesReady: 1, reorder: ['Blue mug', 'Jute tote bag'] })
    await drain(w)
    expect(w.sheets.rows(TABS.reorder).map(r => [r[1], r[3]])).toEqual([['BAG-JUT', 1], ['MUG-BLU', 0]])
    expect(w.sheets.rows(TABS.log).at(-1)![2]).toBe('finish')
    expect(w.tote.state(w.device).phase).toBe('ready')
  })

  it('applies a stock change to the value read when the job runs', async () => {
    w.tote.startSession(w.device)
    await w.tote.startSession(w.device)
    const g = w.sheets.tab(TABS.stock)
    const c = w.sheets.col(TABS.stock, 'On hand')
    const row = g.findIndex(r => r[0] === 'MUG-BLU')
    g[row][c] = 7 // the seller changed 5 to 7 meanwhile
    w.tote.togglePick(w.device, pickBySku(w, 'MUG-BLU').id) // takes 3
    await drain(w)
    expect(onHand(w, 'MUG-BLU')).toBe(4)
  })

  it('never takes stock below 0, and says so in the Log', async () => {
    await w.tote.startSession(w.device)
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'MUG-BLU')][w.sheets.col(TABS.stock, 'On hand')] = 1
    w.tote.togglePick(w.device, pickBySku(w, 'MUG-BLU').id)
    await drain(w)
    expect(onHand(w, 'MUG-BLU')).toBe(0)
    const last = w.sheets.rows(TABS.log).at(-1)!
    expect(last[6]).toBe(1)
    expect(last[7]).toBe(0)
    expect(String(last[8])).toContain('held at 0')
  })

  it('retries a failing job with backoff and never drops it', async () => {
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    w.sheets.failNext = { error: new SheetError('rate limited', 429, true), times: 3 }
    for (let i = 1; i <= 3; i++) {
      expect(await w.outbox.runOnce(1)).toBe('retry')
      const job = w.db.prepare(`SELECT tries, next_try_at, status FROM outbox ORDER BY id DESC LIMIT 1`).get() as { tries: number; next_try_at: number; status: string }
      expect(job.status).toBe('waiting')
      expect(job.tries).toBe(i)
      expect(job.next_try_at - w.clock.t).toBeGreaterThanOrEqual(800 * 2 ** (i - 1))
    }
    expect(w.outbox.notice(1)).toBe('Sheet not reachable. Retrying')
    w.clock.t += 40000
    expect(w.outbox.unsaved(1)).toEqual({ waiting: 1, oldestAgeSec: 40 })
    expect(await w.outbox.runOnce(1)).toBe('done')
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.outbox.notice(1)).toBeNull()
    expect(w.outbox.unsaved(1).waiting).toBe(0)
  })

  it('never applies a stock change twice when the reply to a landed write is lost', async () => {
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    w.sheets.loseReplies = 1
    expect(await w.outbox.runOnce(1)).toBe('retry')
    expect(onHand(w, 'BAG-JUT')).toBe(1) // the write landed
    expect(await w.outbox.runOnce(1)).toBe('done') // the retry finds its receipt
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.rows(TABS.log).filter(r => r[2] === 'pick')).toHaveLength(1)
    // An undo after that still restores what the pick took, read back from its Log row.
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
  })

  it('undoes only the stock a clamped pick actually took, keeping a restock in between', async () => {
    await w.tote.startSession(w.device)
    const g = w.sheets.tab(TABS.stock)
    const c = w.sheets.col(TABS.stock, 'On hand')
    const row = g.findIndex(r => r[0] === 'BAG-JUT')
    g[row][c] = 1
    const jute = pickBySku(w, 'BAG-JUT')
    w.tote.togglePick(w.device, jute.id) // takes 3 from 1: held at 0
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(0)
    w.tote.togglePick(w.device, jute.id) // undo gives back 1, not 3
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    w.tote.togglePick(w.device, jute.id) // 1 -> 0 again
    await drain(w)
    g[row][c] = 15 // the seller restocks
    w.tote.togglePick(w.device, jute.id)
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(16)
  })

  it("leaves a closed row with the same Order and SKU alone, and restores duplicate rows' Picked on undo", async () => {
    const g = w.sheets.tab(TABS.orders)
    // A closed #1044 row from an earlier session, above the open one.
    g.splice(1, 0, ['2026-11-20', '#1044', 'Kabir Shah', '+91 00000 00004', 'BAG-JUT', 1, 'Packed', 1, ''])
    // #1045 gets a second open White mug row that already has 1 picked.
    g.push(['2026-11-29', '#1045', 'Isha Menon', 'isha@example.com', 'MUG-WHT', 2, '', 1, ''])
    await w.tote.startSession(w.device)
    const mugW = pickBySku(w, 'MUG-WHT')
    expect(mugW.need).toBe(3)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    w.tote.togglePick(w.device, mugW.id)
    await drain(w)
    const o = w.sheets.col(TABS.orders, 'Order'), sk = w.sheets.col(TABS.orders, 'SKU'), pk = w.sheets.col(TABS.orders, 'Picked'), st = w.sheets.col(TABS.orders, 'Status')
    const bags = w.sheets.rows(TABS.orders).filter(r => r[o] === '#1044')
    expect(bags.map(r => [r[st], r[pk]])).toEqual([['Packed', 1], ['', 2]])
    const whites = () => w.sheets.rows(TABS.orders).filter(r => r[o] === '#1045' && r[sk] === 'MUG-WHT').map(r => r[pk])
    expect(whites()).toEqual([2, 2])
    w.tote.togglePick(w.device, mugW.id)
    await drain(w)
    expect(whites()).toEqual(['', 1])
  })

  it('maps Log rows to the Log tab as the seller arranged it', async () => {
    const log = w.sheets.tab(TABS.log)
    const h = log[0] as string[]
    ;[h[2], h[3]] = [h[3], h[2]] // swap Event and SKU
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    await drain(w)
    const row = w.sheets.rows(TABS.log).at(-1)!
    expect(row[2]).toBe('BAG-JUT')
    expect(row[3]).toBe('pick')
  })

  it('refuses a new session while the last one has Sheet writes waiting', async () => {
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    w.db.prepare(`UPDATE sessions SET phase = 'done'`).run()
    await expect(w.tote.startSession(w.device)).rejects.toMatchObject({ status: 409, code: 'writes_pending', lens: 'Sheet: 1 change waiting' })
    await drain(w)
    const s = await w.tote.startSession(w.device)
    expect(s.picks.find(p => p.sku === 'BAG-JUT')).toBeUndefined()
  })

  it('lets only one of two simultaneous starts open a session', async () => {
    const other = w.pairing.authenticate(w.pairing.pairDirect(1))!
    const res = await Promise.allSettled([w.tote.startSession(w.device), w.tote.startSession(other)])
    expect(res.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(res.find(r => r.status === 'rejected')).toMatchObject({ reason: { status: 409, code: 'busy' } })
    expect((w.db.prepare(`SELECT COUNT(*) n FROM sessions WHERE phase = 'picking'`).get() as { n: number }).n).toBe(1)
  })

  it('keeps a note tied to the current shortage when an old draft comes back late', async () => {
    w.ai.held = []
    await w.tote.startSession(w.device)
    const mug = pickBySku(w, 'MUG-BLU')
    const towel = pickBySku(w, 'TWL-STR')
    w.tote.shortPick(w.device, mug.id, 0) // #1041 short on Blue mug: draft A starts
    w.tote.shortPick(w.device, mug.id, 2) // recount: #1041 no longer short, its note goes
    w.tote.shortPick(w.device, towel.id, 1) // #1041 short on the towel: draft B starts
    const [, , releaseB] = w.ai.held
    const releaseA = w.ai.held[0]
    releaseB() // B first, then the stale A
    await Promise.resolve()
    releaseA()
    for (const r of w.ai.held) r()
    await Promise.all([...w.tote.drafts])
    const note = w.tote.state(w.device).notes.find(n => n.orderNo === '#1041')!
    expect(note.message).toBe('Hi Meera, Striped tea towel is short.')
  })

  it('finishes a draft that was in flight when the server restarted', async () => {
    w.ai.held = []
    await w.tote.startSession(w.device)
    w.tote.shortPick(w.device, pickBySku(w, 'MUG-BLU').id, 2)
    expect(w.tote.state(w.device).notes[0].status).toBe('drafting')
    // A new process: same database, the old draft promise is gone.
    const ai = new FakeAi()
    const fresh = new Tote(w.db, () => w.sheets, w.outbox, ai, () => w.clock.t, 0)
    expect(fresh.resumeDrafts()).toBe(1)
    await Promise.all([...fresh.drafts])
    expect(fresh.state(w.device).notes[0].status).toBe('ready')
  })

  it('shows on the lens the Reorder list the Sheet got at Finish', async () => {
    const v = world({ autoRun: true, finishWaitMs: 3000 })
    await v.tote.startSession(v.device)
    for (const p of v.tote.state(v.device).picks) {
      if (p.sku === 'MUG-BLU') v.tote.shortPick(v.device, p.id, 2)
      else v.tote.togglePick(v.device, p.id, 'picked')
    }
    await Promise.all([...v.tote.drafts])
    for (let i = 0; i < 100 && v.outbox.unsaved(1).waiting; i++) await new Promise(r => setTimeout(r, 5))
    // The seller restocks the totes before Finish.
    const g = v.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'BAG-JUT')][v.sheets.col(TABS.stock, 'On hand')] = 15
    v.tote.startPacking(v.device, sessionOf(v))
    for (const o of v.tote.state(v.device).orders) v.tote.orderPacked(v.device, o.id)
    const fin = await v.tote.finish(v.device, sessionOf(v))
    expect(fin.summary.reorder).toEqual(['Blue mug'])
    expect(v.sheets.rows(TABS.reorder).map(r => r[1])).toEqual(['MUG-BLU'])
  })

  it('fails only the job whose key went missing, and goes on with the next', async () => {
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'MUG-BLU').id)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'MUG-BLU')][0] = 'MUG-BLUE' // renamed in the Sheet
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(w.outbox.notice(1)).toBe('Sheet changed: MUG-BLU not found')
    expect(await w.outbox.runOnce(1)).toBe('done')
    expect(onHand(w, 'BAG-JUT')).toBe(1)
  })

  it('writes to the right row after the seller sorts Orders mid-session', async () => {
    await w.tote.startSession(w.device)
    const g = w.sheets.tab(TABS.orders)
    const [header, ...rows] = g
    rows.reverse()
    w.sheets.tabs.set(TABS.orders, [header, ...rows])
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    await drain(w)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe(2)
    expect(w.sheets.orderCell('#1046', 'BAG-JUT', 'Picked')).toBe(1)
    expect(w.sheets.orderCell('#1046', 'CDL-SND', 'Picked')).toBe('')
  })

  it('uses the note fallback when the draft fails a check', async () => {
    w.ai.reply = null
    await w.tote.startSession(w.device)
    w.tote.shortPick(w.device, pickBySku(w, 'MUG-BLU').id, 2)
    await Promise.all([...w.tote.drafts])
    const note = w.tote.state(w.device).notes[0]
    expect(note.source).toBe('fallback')
    expect(note.message).toBe('Hi Ananya, part of order #1043 is out of stock: Blue mug (1). The rest ships today. We can send it within 5 days or refund it. Which would you like?')
  })

  it('re-runs the allocation on a second short, and drops the note of an order no longer short', async () => {
    await w.tote.startSession(w.device)
    const mug = pickBySku(w, 'MUG-BLU')
    w.tote.shortPick(w.device, mug.id, 0)
    await Promise.all([...w.tote.drafts])
    expect(w.tote.state(w.device).notes.map(n => n.orderNo)).toEqual(['#1041', '#1043'])
    w.tote.shortPick(w.device, mug.id, 2)
    await Promise.all([...w.tote.drafts])
    expect(w.tote.state(w.device).notes.map(n => n.orderNo)).toEqual(['#1043'])
    await drain(w)
    expect(w.sheets.orderCell('#1041', 'MUG-BLU', 'Picked')).toBe(1)
    expect(onHand(w, 'MUG-BLU')).toBe(0)
  })

  it('saves the answer of a tap that finds the pick already so: a repeat after a later undo changes nothing', async () => {
    await w.tote.startSession(w.device)
    const jute = pickBySku(w, 'BAG-JUT')
    w.tote.togglePick(w.device, jute.id, 'picked', 'tap-1')
    await drain(w)
    w.tote.togglePick(w.device, jute.id, 'picked', 'tap-2') // already picked: nothing to change
    w.tote.togglePick(w.device, jute.id, 'open', 'tap-3') // the seller undoes it
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    // tap-2's answer never reached the lens (the server stopped first), so the lens sends it again.
    w.tote.togglePick(w.device, jute.id, 'picked', 'tap-2')
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(pickBySku(w, 'BAG-JUT').status).toBe('open')
  })

  it('saves the answer of a Start that took over or resumed a session: a repeat after Finish starts nothing', async () => {
    const other = w.pairing.authenticate(w.pairing.pairDirect(1))!
    const first = await w.tote.startSession(w.device, 'start-a')
    w.clock.t += 11 * 60 * 1000 // the first device went quiet
    const took = await w.tote.startSession(other, 'start-b') // takes the session over
    expect(took.sessionId).toBe(first.sessionId)
    const resumed = await w.tote.startSession(other, 'start-c') // its own session: resumes it
    expect(resumed.sessionId).toBe(first.sessionId)
    w.db.prepare(`UPDATE sessions SET phase = 'done'`).run() // the seller finishes
    w.sheets.tab(TABS.orders).push(['2026-11-29', '#1047', 'Ravi Kumar', 'ravi@example.com', 'MUG-WHT', 1, '', '', ''])
    // Both answers were lost and the lens sends them again: neither opens a session.
    await w.tote.startSession(other, 'start-b')
    await w.tote.startSession(other, 'start-c')
    expect((w.db.prepare(`SELECT COUNT(*) n FROM sessions`).get() as { n: number }).n).toBe(1)
    expect(w.tote.state(other).sessionId).toBeNull()
  })

  it('saves the answer of a Start that found nothing to pick: a repeat after an order arrives starts nothing', async () => {
    const g = w.sheets.tab(TABS.orders)
    const st = w.sheets.col(TABS.orders, 'Status')
    for (const r of g.slice(1)) r[st] = 'Shipped'
    expect((await w.tote.startSession(w.device, 'start-1')).sessionId).toBeNull()
    g.push(['2026-11-29', '#1047', 'Ravi Kumar', 'ravi@example.com', 'MUG-WHT', 1, '', '', ''])
    await w.tote.startSession(w.device, 'start-1')
    expect((w.db.prepare(`SELECT COUNT(*) n FROM sessions`).get() as { n: number }).n).toBe(0)
  })

  it('gives a second device a 409 while the first is picking', async () => {
    await w.tote.startSession(w.device)
    const other = w.pairing.authenticate(w.pairing.pairDirect(1))!
    await expect(w.tote.startSession(other)).rejects.toMatchObject({ status: 409, lens: 'Someone else is picking from this Sheet' })
  })

  it('resumes a session, and picks only what is still missing in the next one', async () => {
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    await drain(w)
    const again = await w.tote.startSession(w.device)
    expect(again.counts.picksDone).toBe(1)
    // A new session (as after Finish) reads Picked from the Sheet.
    w.db.prepare(`UPDATE sessions SET phase = 'done'`).run()
    const next = await w.tote.startSession(w.device)
    expect(next.picks.find(p => p.sku === 'BAG-JUT')).toBeUndefined()
    expect(next.orders.find(o => o.orderNo === '#1044')!.lines[0]).toMatchObject({ qty: 2, picked: 2, short: 0 })
  })
})

describe('Sheet writes land exactly once, on the right rows', () => {
  let w: World
  beforeEach(() => { w = world() })
  const lastJob = () => w.db.prepare(`SELECT id FROM outbox ORDER BY id DESC LIMIT 1`).get() as { id: number }
  const pickLogs = () => w.sheets.rows(TABS.log).filter(r => r[2] === 'pick')

  /** #1045 gets a second open White mug row, told apart by its Date, that already has 1 picked: need 3. */
  function twoWhiteRows() {
    w.sheets.tab(TABS.orders).push(['2026-11-27', '#1045', 'Isha Menon', 'isha@example.com', 'MUG-WHT', 2, '', 1, ''])
  }
  const whiteByDate = () => {
    const o = w.sheets.col(TABS.orders, 'Order'), sk = w.sheets.col(TABS.orders, 'SKU'), d = w.sheets.col(TABS.orders, 'Date'), pk = w.sheets.col(TABS.orders, 'Picked')
    return Object.fromEntries(w.sheets.rows(TABS.orders).filter(r => r[o] === '#1045' && r[sk] === 'MUG-WHT').map(r => [String(r[d]), r[pk]]))
  }

  it('refuses a timed-out write that reaches the Sheet after its retry and an undo', async () => {
    await w.tote.startSession(w.device)
    const jute = pickBySku(w, 'BAG-JUT')
    w.tote.togglePick(w.device, jute.id)
    w.sheets.delayNext = 1
    expect(await w.outbox.runOnce(1)).toBe('retry') // try 1 timed out, still on its way
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(await w.outbox.runOnce(1)).toBe('done') // try 2 lands
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    w.tote.togglePick(w.device, jute.id) // undo
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(await w.sheets.deliverDelayed()).toBe(0) // try 1 arrives late: refused whole
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
    expect(pickLogs()).toHaveLength(1)
  })

  it('takes the result of its own earlier try when that write landed first', async () => {
    twoWhiteRows()
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    w.sheets.delayNext = 1
    expect(await w.outbox.runOnce(1)).toBe('retry')
    expect(await w.sheets.deliverDelayed()).toBe(1) // try 1 lands before try 2 is sent
    expect(await w.outbox.runOnce(1)).toBe('done') // try 2 is refused and finds try 1's fence
    expect(w.outbox.jobState(lastJob().id)!.result).toMatchObject({ recovered: true, stock: { 'mug-wht': { before: 12, after: 9 } } })
    expect(onHand(w, 'MUG-WHT')).toBe(9)
    expect(whiteByDate()).toEqual({ '2026-11-29': 2, '2026-11-27': 2 })
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    expect(onHand(w, 'MUG-WHT')).toBe(12)
    expect(whiteByDate()).toEqual({ '2026-11-29': '', '2026-11-27': 1 })
  })

  it('keeps which duplicate row a pick changed when the reply to it was lost', async () => {
    twoWhiteRows()
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    w.sheets.loseReplies = 1
    expect(await w.outbox.runOnce(1)).toBe('retry')
    expect(await w.outbox.runOnce(1)).toBe('done')
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    expect(whiteByDate()).toEqual({ '2026-11-29': '', '2026-11-27': 1 })
  })

  it('undoes the right duplicate row after the seller sorts Orders between the pick and the undo', async () => {
    twoWhiteRows()
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    const [header, ...rows] = w.sheets.tab(TABS.orders)
    w.sheets.tabs.set(TABS.orders, [header, ...rows.reverse()])
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    expect(whiteByDate()).toEqual({ '2026-11-29': '', '2026-11-27': 1 })
    expect(onHand(w, 'MUG-WHT')).toBe(12)
  })

  it('stops an undo when the row it would change was edited by hand', async () => {
    twoWhiteRows()
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    const g = w.sheets.tab(TABS.orders)
    const d = w.sheets.col(TABS.orders, 'Date'), pk = w.sheets.col(TABS.orders, 'Picked')
    g.find(r => r[d] === '2026-11-27')![pk] = 1 // the seller corrects it
    w.tote.togglePick(w.device, white.id)
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(w.outbox.notice(1)).toBe('Sheet changed: #1045 Picked edited')
    expect(onHand(w, 'MUG-WHT')).toBe(9) // nothing of the undo was written
    expect(whiteByDate()).toEqual({ '2026-11-29': 2, '2026-11-27': 1 })
  })

  it('takes the saved plan of an undo whose reply was lost, instead of calling the row edited', async () => {
    await w.tote.startSession(w.device)
    const jute = pickBySku(w, 'BAG-JUT')
    w.tote.togglePick(w.device, jute.id)
    await drain(w)
    w.tote.togglePick(w.device, jute.id) // undo
    w.sheets.loseReplies = 1
    expect(await w.outbox.runOnce(1)).toBe('retry') // the undo landed; its reply was lost
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(await w.outbox.runOnce(1)).toBe('done')
    expect(w.outbox.jobState(lastJob().id)).toMatchObject({ status: 'done', result: { recovered: true, stock: { 'bag-jut': { before: 1, after: 4 } } } })
    expect(w.outbox.notice(1)).toBeNull()
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
    expect(w.sheets.rows(TABS.log).filter(r => r[2] === 'unpick')).toHaveLength(1)
  })

  it('takes the saved plan of a pack whose reply was lost, instead of calling the order missing', async () => {
    await w.tote.startSession(w.device)
    for (const p of w.tote.state(w.device).picks) w.tote.togglePick(w.device, p.id, 'picked')
    await drain(w)
    const s = w.tote.startPacking(w.device, sessionOf(w))
    expect(s.orders[0].orderNo).toBe('#1041')
    w.tote.orderPacked(w.device, s.orders[0].id)
    w.sheets.loseReplies = 1
    expect(await w.outbox.runOnce(1)).toBe('retry') // the pack landed; its reply was lost
    expect(w.sheets.orderCell('#1041', 'MUG-BLU', 'Status')).toBe('Packed')
    expect(await w.outbox.runOnce(1)).toBe('done')
    expect(w.outbox.jobState(lastJob().id)).toMatchObject({ status: 'done', result: { recovered: true } })
    expect(w.outbox.notice(1)).toBeNull()
    expect(w.sheets.rows(TABS.log).filter(r => r[2] === 'packed')).toHaveLength(1)
  })

  it('stops an undo, writing nothing, when duplicate rows differ only in what Tote writes', async () => {
    // Two #1045 White mug lines, the same but for their Notes, one with 1 picked already.
    const g = w.sheets.tab(TABS.orders)
    const o = w.sheets.col(TABS.orders, 'Order'), sk = w.sheets.col(TABS.orders, 'SKU'), pk = w.sheets.col(TABS.orders, 'Picked'), n = w.sheets.col(TABS.orders, 'Note')
    const line = g.find(r => r[o] === '#1045' && r[sk] === 'MUG-WHT')!
    line[n] = 'Gift wrap'
    const twin = [...line]
    twin[pk] = 1
    twin[n] = 'Ship to office'
    g.push(twin)
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    const byNote = () => Object.fromEntries(w.sheets.rows(TABS.orders).filter(r => r[o] === '#1045' && r[sk] === 'MUG-WHT').map(r => [String(r[n]), r[pk]]))
    expect(byNote()).toEqual({ 'Gift wrap': 2, 'Ship to office': 2 })
    const [header, ...rows] = w.sheets.tab(TABS.orders)
    w.sheets.tabs.set(TABS.orders, [header, ...rows.reverse()]) // the seller sorts
    w.tote.togglePick(w.device, white.id) // undo
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(w.outbox.notice(1)).toBe('Sheet changed: #1045 duplicate rows')
    expect(byNote()).toEqual({ 'Gift wrap': 2, 'Ship to office': 2 }) // no line got the other's unit
    expect(onHand(w, 'MUG-WHT')).toBe(9)
  })

  /** Two #1045 White mug lines (Qty 2; Picked blank and 1) that differ only in `col`. */
  function twinWhite(col: number, a: string, b: string) {
    const g = w.sheets.tab(TABS.orders)
    const o = w.sheets.col(TABS.orders, 'Order'), sk = w.sheets.col(TABS.orders, 'SKU'), pk = w.sheets.col(TABS.orders, 'Picked')
    const line = g.find(r => r[o] === '#1045' && r[sk] === 'MUG-WHT')!
    while (line.length <= col) line.push('')
    line[col] = a
    const twin = [...line]
    twin[pk] = 1
    twin[col] = b
    g.push(twin)
    return () => Object.fromEntries(w.sheets.rows(TABS.orders).filter(r => r[o] === '#1045' && r[sk] === 'MUG-WHT').map(r => [String(r[col]), r[pk]]))
  }
  const sortOrders = () => {
    const [header, ...rows] = w.sheets.tab(TABS.orders)
    w.sheets.tabs.set(TABS.orders, [header, ...rows.reverse()])
  }

  it('keeps a pick picked when its undo is refused, so the next tap is the undo again and never a second pick', async () => {
    const byNote = twinWhite(w.sheets.col(TABS.orders, 'Note'), 'Gift wrap', 'Ship to office')
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    expect(onHand(w, 'MUG-WHT')).toBe(9)
    sortOrders()
    w.tote.togglePick(w.device, white.id) // undo: refused, the rows can't be told apart
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(pickBySku(w, 'MUG-WHT').status).toBe('picked') // the lens shows what the Sheet has
    w.tote.togglePick(w.device, white.id) // the next tap
    await drain(w)
    expect(onHand(w, 'MUG-WHT')).toBe(9)
    expect(byNote()).toEqual({ 'Gift wrap': 2, 'Ship to office': 2 })
    expect(pickBySku(w, 'MUG-WHT').status).toBe('picked')
  })

  it('drops a tap queued behind a refused undo, and never puts Picked past Qty', async () => {
    await w.tote.startSession(w.device)
    const jute = pickBySku(w, 'BAG-JUT')
    w.tote.togglePick(w.device, jute.id)
    await drain(w)
    // The seller edits #1044's Picked by hand, so the undo can't find the row as the pick left it.
    w.sheets.tab(TABS.orders).find(r => r[1] === '#1044' && r[4] === 'BAG-JUT')![w.sheets.col(TABS.orders, 'Picked')] = 1
    w.tote.togglePick(w.device, jute.id) // undo
    w.tote.togglePick(w.device, jute.id) // and another tap before the undo was written
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(await w.outbox.runOnce(1)).toBe('empty') // that tap assumed the undo landed
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe(1)
    expect(pickBySku(w, 'BAG-JUT').status).toBe('picked')
  })

  it('stops an undo when duplicate rows differ only in the case of a reference', async () => {
    const byNote = twinWhite(w.sheets.col(TABS.orders, 'Note'), 'Ref AbC7', 'Ref aBc7')
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    expect(byNote()).toEqual({ 'Ref AbC7': 2, 'Ref aBc7': 2 })
    sortOrders()
    w.tote.togglePick(w.device, white.id)
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(w.outbox.notice(1)).toBe('Sheet changed: #1045 duplicate rows')
    expect(byNote()).toEqual({ 'Ref AbC7': 2, 'Ref aBc7': 2 })
  })

  it('tells duplicate rows apart by a seller column past Z, and undoes each one right after a sort', async () => {
    w.sheets.tab(TABS.orders)[0][26] = 'Ref' // column AA
    const byRef = twinWhite(26, 'R-1', 'R-2')
    await w.tote.startSession(w.device)
    const white = pickBySku(w, 'MUG-WHT')
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    expect(byRef()).toEqual({ 'R-1': 2, 'R-2': 2 })
    sortOrders()
    w.tote.togglePick(w.device, white.id)
    await drain(w)
    expect(byRef()).toEqual({ 'R-1': '', 'R-2': 1 })
    expect(onHand(w, 'MUG-WHT')).toBe(12)
  })

  it('shows the Reorder list the Sheet got at Finish, even if saving it to the session never happened', async () => {
    await w.tote.startSession(w.device)
    for (const p of w.tote.state(w.device).picks) {
      if (p.sku === 'MUG-BLU') w.tote.shortPick(w.device, p.id, 2)
      else w.tote.togglePick(w.device, p.id, 'picked')
    }
    await Promise.all([...w.tote.drafts])
    await drain(w)
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'BAG-JUT')][w.sheets.col(TABS.stock, 'On hand')] = 15 // restocked before Finish
    w.tote.startPacking(w.device, sessionOf(w))
    for (const o of w.tote.state(w.device).orders) w.tote.orderPacked(w.device, o.id)
    const fin = await w.tote.finish(w.device, sessionOf(w))
    expect(fin.summary.reorder).toEqual(['Blue mug', 'Jute tote bag']) // the estimate, before the write
    w.outbox.onDone = () => { throw new Error('stopped before saving the summary') }
    await drain(w)
    expect(w.sheets.rows(TABS.reorder).map(r => r[1])).toEqual(['MUG-BLU'])
    expect(w.tote.state(w.device).lastSummary!.reorder).toEqual(['Blue mug'])
  })

  it('puts back a missing Op header in the same write, and moves stock once', async () => {
    const log = w.sheets.tab(TABS.log)
    log[0] = log[0].slice(0, 9) // the seller deleted the Op column
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    w.sheets.loseReplies = 1
    expect(await w.outbox.runOnce(1)).toBe('retry')
    expect(await w.outbox.runOnce(1)).toBe('done')
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.tab(TABS.log)[0].at(-1)).toBe('Op')
    expect(pickLogs()).toHaveLength(1)
    expect(pickLogs()[0][9]).toMatch(/^[0-9a-f]{12}$/)
  })

  it('clears the fences of settled jobs once no late copy can arrive', async () => {
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    await drain(w)
    expect(w.sheets.fences.size).toBe(1)
    expect(await w.outbox.clearOldFences()).toBe(0)
    w.clock.t += FENCE_KEEP_MS + 1000
    expect(await w.outbox.clearOldFences()).toBe(1)
    expect(w.sheets.fences.size).toBe(0)
    expect(w.db.prepare(`SELECT COUNT(*) n FROM outbox WHERE fence IS NOT NULL`).get()).toEqual({ n: 0 })
  })
})

describe('a pick change the Sheet refuses', () => {
  let w: World
  beforeEach(() => { w = world() })
  /** The seller renames Blue mug in Stock mid-session, so a write to it is refused. */
  const renameMug = () => {
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'MUG-BLU')][0] = 'MUG-BLUE'
  }
  const countsNote = () => {
    w.ai.draftNote = async input => {
      w.ai.inputs.push(input)
      return { message: `Hi {customer}, ${input.missing.map(m => `${m.missing} ${m.item}`).join(', ')} missing.`, source: 'claude' as const }
    }
  }

  it('drafts the notes again from the restored counts when a recount is refused', async () => {
    countsNote()
    await w.tote.startSession(w.device)
    const mug = pickBySku(w, 'MUG-BLU')
    w.tote.shortPick(w.device, mug.id, 2) // #1043 gets one of two
    await Promise.all([...w.tote.drafts])
    await drain(w)
    w.tote.shortPick(w.device, mug.id, 0) // a recount to none: #1041 and #1043 both short
    await Promise.all([...w.tote.drafts])
    expect(w.tote.state(w.device).notes.map(n => n.message)).toEqual(['Hi Meera, 1 Blue mug missing.', 'Hi Ananya, 2 Blue mug missing.'])
    renameMug()
    expect(await w.outbox.runOnce(1)).toBe('failed') // the recount is refused
    await Promise.all([...w.tote.drafts])
    expect(pickBySku(w, 'MUG-BLU')).toMatchObject({ status: 'short', found: 2 })
    const notes = w.tote.state(w.device).notes
    expect(notes.map(n => [n.orderNo, n.status, n.message])).toEqual([['#1043', 'ready', 'Hi Ananya, 1 Blue mug missing.']])
    w.tote.decideNote(w.device, notes[0].id, 'approved')
    await drain(w)
    expect(String(w.sheets.rows(TABS.messages).at(-1)![4])).toMatch(/^Hi Ananya, 1 Blue mug missing\./)
  })

  it('refuses a note decision while a pick change to its order is on its way', async () => {
    countsNote()
    await w.tote.startSession(w.device)
    const mug = pickBySku(w, 'MUG-BLU')
    w.tote.shortPick(w.device, mug.id, 2)
    await Promise.all([...w.tote.drafts])
    await drain(w)
    w.tote.shortPick(w.device, mug.id, 0)
    await Promise.all([...w.tote.drafts])
    const note = w.tote.state(w.device).notes.find(n => n.orderNo === '#1043')!
    expect(() => w.tote.decideNote(w.device, note.id, 'approved')).toThrow('Saving picks. Tap again in a moment')
    renameMug()
    expect(await w.outbox.runOnce(1)).toBe('failed')
    await Promise.all([...w.tote.drafts])
    // Drafted again from the count the Sheet has; that draft is what gets approved.
    const redrafted = w.tote.state(w.device).notes.find(n => n.orderNo === '#1043')!
    expect(redrafted.message).toBe('Hi Ananya, 1 Blue mug missing.')
    w.tote.decideNote(w.device, redrafted.id, 'approved')
    await drain(w)
    expect(w.sheets.rows(TABS.messages).map(r => String(r[4]).split('\n')[0])).toEqual(['Hi Ananya, 1 Blue mug missing.'])
  })

  it('keeps packing and Finish off a pick still on its way, and goes back to picking when it is refused', async () => {
    await w.tote.startSession(w.device)
    for (const p of w.tote.state(w.device).picks) if (p.sku !== 'MUG-BLU') w.tote.togglePick(w.device, p.id, 'picked')
    await drain(w)
    w.tote.togglePick(w.device, pickBySku(w, 'MUG-BLU').id, 'picked') // all three mugs, not written yet
    const s = w.tote.startPacking(w.device, sessionOf(w))
    const id = (no: string) => s.orders.find(o => o.orderNo === no)!.id
    expect(() => w.tote.orderPacked(w.device, id('#1041'))).toThrow('Saving picks. Tap again in a moment')
    expect(() => w.tote.orderPacked(w.device, id('#1043'))).toThrow('Saving picks. Tap again in a moment')
    w.tote.orderPacked(w.device, id('#1042')) // no mug in it: it packs while the mug pick waits
    await expect(w.tote.finish(w.device, sessionOf(w))).rejects.toThrow('Saving picks. Tap again in a moment')
    renameMug()
    expect(await w.outbox.runOnce(1)).toBe('failed') // the mug pick
    await drain(w)
    const after = w.tote.state(w.device)
    expect(after.phase).toBe('picking')
    expect(pickBySku(w, 'MUG-BLU').status).toBe('open')
    expect(after.orders.filter(o => o.status !== 'open').map(o => o.orderNo)).toEqual(['#1042'])
    expect(w.sheets.orderCell('#1041', 'MUG-BLU', 'Status')).toBe('')
    expect(w.sheets.orderCell('#1043', 'MUG-BLU', 'Status')).toBe('')
    expect(w.sheets.orderCell('#1042', 'CDL-SND', 'Status')).toBe('Packed')
    expect(() => w.tote.orderPacked(w.device, id('#1041'))).toThrow('not_packing')
    // The seller puts the SKU back and picks the mugs again: Finish counts what the Sheet got.
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'MUG-BLUE')][0] = 'MUG-BLU'
    w.tote.togglePick(w.device, pickBySku(w, 'MUG-BLU').id, 'picked')
    await drain(w)
    w.tote.startPacking(w.device, sessionOf(w))
    for (const o of w.tote.state(w.device).orders) if (o.status === 'open') w.tote.orderPacked(w.device, o.id)
    const fin = await w.tote.finish(w.device, sessionOf(w))
    expect(fin.summary).toMatchObject({ packed: 6, short: 0, unitsPicked: 17, unitsNeeded: 17 })
  })

  it('waits a moment for an order\'s last pick to land before packing it, then refuses', async () => {
    w = world({ finishWaitMs: 8000 })
    await w.tote.startSession(w.device)
    for (const p of w.tote.state(w.device).picks) w.tote.togglePick(w.device, p.id, 'picked')
    const s = w.tote.startPacking(w.device, sessionOf(w))
    const jute = s.orders.find(o => o.orderNo === '#1044')!
    // The Sheet doesn't answer within the wait: the tap is refused and nothing is marked.
    const late = w.tote.settleOrder(w.device, { orderId: jute.id })
    w.clock.t += 3001
    await late
    expect(() => w.tote.orderPacked(w.device, jute.id)).toThrow('Saving picks. Tap again in a moment')
    expect(w.tote.state(w.device).orders.find(o => o.id === jute.id)!.status).toBe('open')
    // The Sheet is slow but answers within the wait: the tap packs.
    let settled = false
    const wait = w.tote.settleOrder(w.device, { orderId: jute.id }).then(() => { settled = true })
    await new Promise(r => setTimeout(r, 200))
    expect(settled).toBe(false)
    await drain(w)
    await wait
    expect(w.tote.orderPacked(w.device, jute.id).orders.find(o => o.id === jute.id)!.status).toBe('packed')
  })
})

describe('upgrading from an older database', () => {
  let w: World
  beforeEach(() => { w = world() })
  const oldPick = {
    sessionId: 1, kind: 'pick',
    stock: [{ sku: 'BAG-JUT', delta: -3 }],
    orders: [{ orderNo: '#1044', sku: 'BAG-JUT', picked: 2 }, { orderNo: '#1046', sku: 'BAG-JUT', picked: 1 }],
    log: [{ time: '2026-11-29 18:00:00', event: 'pick', sku: 'BAG-JUT', order: '#1044 x2, #1046 x1', change: '-3', detail: 'Jute tote bag', stockSku: 'BAG-JUT' }],
  }
  const queueOld = (job: object, tries = 0) =>
    w.db.prepare(`INSERT INTO outbox (shop_id, session_id, job, status, tries, next_try_at, created_at) VALUES (1, 1, ?, 'waiting', ?, 0, 0)`).run(JSON.stringify(job), tries)

  const oldWhite = {
    sessionId: 1, kind: 'pick',
    stock: [{ sku: 'MUG-WHT', delta: -1 }],
    orders: [{ orderNo: '#1045', sku: 'MUG-WHT', picked: 1 }],
    log: [{ time: '2026-11-29 18:00:05', event: 'pick', sku: 'MUG-WHT', order: '#1045 x1', change: '-1', detail: 'White mug', stockSku: 'MUG-WHT' }],
  }
  const juteLog = ['2026-11-29 18:00:00', 'S1', 'pick', 'BAG-JUT', '#1044 x2, #1046 x1', '-3', 4, 1, 'Jute tote bag']
  const setOnHand = (sku: string, n: number) => {
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === sku)][w.sheets.col(TABS.stock, 'On hand')] = n
  }

  it('holds the first job even when the older version never marked it tried, and runs the ones behind it', async () => {
    // The older version may have sent the first job and stopped before saving anything.
    queueOld(oldPick)
    queueOld(oldWhite)
    expect(w.outbox.adoptLegacyJobs()).toBe(2)
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
    expect(onHand(w, 'MUG-WHT')).toBe(11)
    expect(w.sheets.orderCell('#1045', 'MUG-WHT', 'Picked')).toBe(1)
    const logs = w.sheets.rows(TABS.log)
    expect(logs.map(r => r[2])).toEqual(['check', 'pick'])
    expect(String(logs[0][8])).toContain('pick BAG-JUT -3 #1044 x2, #1046 x1')
    expect(logs[1].slice(0, 8)).toEqual(['2026-11-29 18:00:05', 'S1', 'pick', 'MUG-WHT', '#1045 x1', '-1', 12, 11])
    expect(w.outbox.notice(1)).toBe('Sheet changed: check the Log')
  })

  it('holds a queued undo behind a held pick, and runs the jobs that are independent of it', async () => {
    // Neither was sent. The pick is held, since the older version may have sent it; its undo depends on it.
    const oldUndo = {
      sessionId: 1, kind: 'unpick',
      stock: [{ sku: 'BAG-JUT', delta: 3 }],
      orders: [{ orderNo: '#1044', sku: 'BAG-JUT', picked: '' }, { orderNo: '#1046', sku: 'BAG-JUT', picked: '' }],
      log: [{ time: '2026-11-29 18:00:02', event: 'unpick', sku: 'BAG-JUT', order: '#1044 x2, #1046 x1', change: '+3', detail: 'Jute tote bag', stockSku: 'BAG-JUT' }],
    }
    queueOld(oldPick)
    queueOld(oldUndo)
    queueOld(oldWhite)
    w.outbox.adoptLegacyJobs()
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
    const logs = w.sheets.rows(TABS.log)
    expect(logs.map(r => r[2])).toEqual(['check', 'check', 'pick'])
    expect(String(logs[1][8])).toContain('"unpick BAG-JUT +3 #1044 x2, #1046 x1" came after a change that needs checking')
    expect(onHand(w, 'MUG-WHT')).toBe(11)
  })

  it('never writes twice the Log rows of a half-done job whose append may have landed', async () => {
    // Its cell changes landed and were saved; its Log append landed too, but the server stopped before saving that.
    setOnHand('BAG-JUT', 1)
    w.sheets.tab(TABS.log).push([...juteLog, ''])
    queueOld({ ...oldPick, progress: { updated: true, logRows: [juteLog], reorderRows: [], appended: [] } }, 1)
    w.outbox.adoptLegacyJobs()
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
    const logs = w.sheets.rows(TABS.log)
    expect(logs.map(r => r[2])).toEqual(['pick', 'check'])
    expect(String(logs[1][8])).toContain('Log rows for "pick BAG-JUT -3 #1044 x2, #1046 x1"')
    expect(w.outbox.notice(1)).toBe('Sheet changed: check the Log')
  })

  it('keeps the progress of a job the older version left half done, and sends the tabs it never reached', async () => {
    setOnHand('BAG-JUT', 1)
    w.sheets.tab(TABS.log).push([...juteLog, ''])
    const message = ['2026-11-29 18:00:00', '#1044', 'Kabir Shah', '+91 00000 00004', 'Hi Kabir', 'https://wa.me/910000000004', 'Approved']
    const reorder = ['2026-11-29 18:00:00', 'BAG-JUT', 'Jute tote bag', 1, 2]
    // Log appended and saved; it stopped while appending Messages, before Reorder.
    queueOld({ ...oldPick, messages: [message], progress: { updated: true, logRows: [juteLog], reorderRows: [reorder], appended: [TABS.log] } }, 1)
    w.outbox.adoptLegacyJobs()
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['pick', 'check'])
    expect(String(w.sheets.rows(TABS.log)[1][8])).toContain('Messages rows')
    expect(w.sheets.rows(TABS.messages)).toHaveLength(0)
    expect(w.sheets.rows(TABS.reorder)).toEqual([reorder])
  })

  it('never runs a job the older version tried, which may have landed, and asks for a check', async () => {
    queueOld(oldPick, 2)
    w.outbox.adoptLegacyJobs()
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
    const row = w.sheets.rows(TABS.log).at(-1)!
    expect(row[2]).toBe('check')
    expect(String(row[8])).toContain('pick BAG-JUT -3 #1044 x2, #1046 x1')
    expect(w.outbox.notice(1)).toBe('Sheet changed: check the Log')
  })

  it('keeps the queue order: adopted jobs run before newer ones', async () => {
    queueOld(oldPick)
    queueOld(oldWhite)
    w.outbox.adoptLegacyJobs()
    await w.tote.startSession(w.device).catch(() => null) // refused: a change is waiting
    await drain(w)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['check', 'pick'])
  })

  /** A job saved by the version with Log receipts but no fences (c926652 to 2ff51c3). */
  const receiptJob = (op: string, sku: string, add: number, orderNo: string) => ({
    v: 2, op, sessionId: 1, kind: 'pick', time: '2026-11-29 18:00:00',
    stock: [{ sku, delta: -add }],
    orders: [{ orderNo, sku, add }],
    log: [{ event: 'pick', sku, order: `${orderNo} x${add}`, change: `-${add}`, detail: '', stockSku: sku }],
  })
  const queueReceipt = (job: { op: string }, tries = 0) =>
    w.db.prepare(`INSERT INTO outbox (shop_id, session_id, op, job, status, tries, next_try_at, created_at) VALUES (1, 1, ?, ?, 'waiting', ?, 0, 0)`).run(job.op, JSON.stringify(job), tries)

  it('holds a job whose write may have landed without a receipt, when the Log had no Op column', async () => {
    // The older version's pick landed (Jute 4 to 1, #1044 Picked 2) in a Log with no Op column, and its reply was lost.
    const log = w.sheets.tab(TABS.log)
    log[0] = log[0].slice(0, 9)
    setOnHand('BAG-JUT', 1)
    const g = w.sheets.tab(TABS.orders)
    g.find(r => r[1] === '#1044' && r[4] === 'BAG-JUT')![w.sheets.col(TABS.orders, 'Picked')] = 2
    log.push(['2026-11-29 18:00:00', 'S1', 'pick', 'BAG-JUT', '#1044 x2', '-2', 3, 1, ''])
    queueReceipt(receiptJob('aaaaaaaaaaaa', 'BAG-JUT', 2, '#1044'), 1)
    queueReceipt(receiptJob('bbbbbbbbbbbb', 'MUG-WHT', 1, '#1045'))
    w.outbox.adoptLegacyJobs()
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe(2)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['pick', 'check', 'pick'])
    expect(onHand(w, 'MUG-WHT')).toBe(11) // the job behind it never ran, so it runs
    expect(w.outbox.notice(1)).toBe('Sheet changed: check the Log')
  })

  it('holds the undo of a pick held for a check when the Log had no Op column, writing no false Log row', async () => {
    const log = w.sheets.tab(TABS.log)
    log[0] = log[0].slice(0, 9)
    setOnHand('BAG-JUT', 1)
    w.sheets.tab(TABS.orders).find(r => r[1] === '#1044' && r[4] === 'BAG-JUT')![w.sheets.col(TABS.orders, 'Picked')] = 2
    log.push(['2026-11-29 18:00:00', 'S1', 'pick', 'BAG-JUT', '#1044 x2', '-2', 3, 1, ''])
    queueReceipt(receiptJob('aaaaaaaaaaaa', 'BAG-JUT', 2, '#1044'), 1)
    const undo = {
      v: 2, op: 'eeeeeeeeeeee', sessionId: 1, kind: 'unpick', time: '2026-11-29 18:00:03',
      stock: [{ sku: 'BAG-JUT', undoOf: 'aaaaaaaaaaaa' }],
      orders: [{ orderNo: '#1044', sku: 'BAG-JUT', undoOf: 'aaaaaaaaaaaa' }],
      log: [{ event: 'unpick', sku: 'BAG-JUT', order: '#1044 x2', change: '+2', detail: '', stockSku: 'BAG-JUT' }],
    }
    queueReceipt(undo)
    w.outbox.adoptLegacyJobs()
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe(2)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['pick', 'check', 'check'])
  })

  it('holds the first job of the older version even when the Log shows no receipt, since it can still land, and recovers one that did', async () => {
    queueReceipt(receiptJob('cccccccccccc', 'BAG-JUT', 2, '#1044'), 1)
    w.outbox.adoptLegacyJobs()
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4) // no receipt proves nothing: the older build may have sent it
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['check'])
    expect(w.outbox.notice(1)).toBe('Sheet changed: check the Log')
    const v = world()
    v.sheets.tab(TABS.log).push(['2026-11-29 18:00:00', 'S1', 'pick', 'BAG-JUT', '#1044 x2', '-2', 4, 2, '', 'dddddddddddd'])
    const g = v.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'BAG-JUT')][v.sheets.col(TABS.stock, 'On hand')] = 2
    v.db.prepare(`INSERT INTO outbox (shop_id, session_id, op, job, status, tries, next_try_at, created_at) VALUES (1, 1, ?, ?, 'waiting', 1, 0, 0)`).run('dddddddddddd', JSON.stringify(receiptJob('dddddddddddd', 'BAG-JUT', 2, '#1044')))
    v.outbox.adoptLegacyJobs()
    await drain(v)
    expect(onHand(v, 'BAG-JUT')).toBe(2) // its receipt is in the Log: not written again
    expect(v.sheets.rows(TABS.log)).toHaveLength(1)
  })

  it('opens a database where two sessions were left open, keeping the newest', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'tote-')), 'old.db')
    const old = openDb(path)
    old.exec(`DROP INDEX one_open_session`)
    old.prepare(`INSERT INTO shops (id, sheet_id, created_at) VALUES (1, 's', 0)`).run()
    old.prepare(`INSERT INTO devices (id, shop_id, created_at) VALUES (1, 1, 0), (2, 1, 0)`).run()
    old.prepare(`INSERT INTO sessions (id, shop_id, device_id, phase, started_at) VALUES (1, 1, 1, 'picking', 0), (2, 1, 2, 'packing', 1)`).run()
    old.close()
    const db = openDb(path)
    expect(db.prepare(`SELECT id, phase FROM sessions ORDER BY id`).all()).toEqual([{ id: 1, phase: 'done' }, { id: 2, phase: 'packing' }])
    expect(() => db.prepare(`INSERT INTO sessions (shop_id, device_id, phase, started_at) VALUES (1, 1, 'picking', 2)`).run()).toThrow(/UNIQUE/)
    db.close()
  })
})

describe('items an upgrade held for a check', () => {
  let w: World
  beforeEach(() => { w = world() })
  const setOnHand = (sku: string, n: number) => {
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === sku)][w.sheets.col(TABS.stock, 'On hand')] = n
  }
  const setPicked = (orderNo: string, sku: string, n: number) => {
    w.sheets.tab(TABS.orders).find(r => r[1] === orderNo && r[4] === sku)![w.sheets.col(TABS.orders, 'Picked')] = n
  }
  const juteLog = { event: 'pick', sku: 'BAG-JUT', order: '#1044 x2, #1046 x1', change: '-3', detail: '', stockSku: 'BAG-JUT' }
  const queueV2 = (job: { op: string; sessionId: number }) =>
    w.db.prepare(`INSERT INTO outbox (shop_id, session_id, op, job, status, tries, next_try_at, created_at) VALUES (1, ?, ?, ?, 'waiting', 0, 0, 0)`)
      .run(job.sessionId, job.op, JSON.stringify(job))
  const jutePickV2 = (sessionId: number) => ({
    v: 2, op: 'aaaaaaaaaaaa', sessionId, kind: 'pick', time: '2026-11-29 18:00:00',
    stock: [{ sku: 'BAG-JUT', delta: -3 }],
    orders: [{ orderNo: '#1044', sku: 'BAG-JUT', add: 2 }, { orderNo: '#1046', sku: 'BAG-JUT', add: 1 }],
    log: [juteLog],
  })
  /** The version with receipts but no fences marked Jute picked on the lens and queued its write; it never sent it. */
  const oldJutePick = async () => {
    await w.tote.startSession(w.device)
    const jute = pickBySku(w, 'BAG-JUT')
    w.db.prepare(`UPDATE picks SET status = 'picked', last_op = NULL WHERE id = ?`).run(jute.id)
    w.db.prepare(`UPDATE lines SET picked_now = qty - picked_before WHERE pick_id = ?`).run(jute.id)
    queueV2(jutePickV2(sessionOf(w)))
    w.outbox.adoptLegacyJobs()
    await drain(w)
    return jute.id
  }

  it('refuses an undo or recount of a pick held for a check, so untouched stock stays as it was', async () => {
    const jute = await oldJutePick()
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['check'])
    expect(() => w.tote.togglePick(w.device, jute, 'open')).toThrow('Held: check the Log first')
    expect(() => w.tote.shortPick(w.device, jute, 1)).toThrow('Held: check the Log first')
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(pickBySku(w, 'BAG-JUT')).toMatchObject({ status: 'picked', held: true })
    // The older request was still on its way, and lands now: Tote changes nothing back.
    setOnHand('BAG-JUT', 1)
    setPicked('#1044', 'BAG-JUT', 2)
    setPicked('#1046', 'BAG-JUT', 1)
    expect(() => w.tote.togglePick(w.device, jute, 'open')).toThrow('Held: check the Log first')
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe(2)
  })

  it('lets the other items carry on, and leaves the held orders for the next session', async () => {
    await oldJutePick()
    // Candles are in #1046 with the bag, but picking them doesn't depend on the bag.
    for (const p of w.tote.state(w.device).picks) if (p.sku !== 'BAG-JUT') w.tote.togglePick(w.device, p.id, 'picked')
    await drain(w)
    expect(onHand(w, 'CDL-SND')).toBe(5)
    const s = w.tote.startPacking(w.device, sessionOf(w))
    expect(s.orders.filter(o => o.held).map(o => o.orderNo)).toEqual(['#1044', '#1046'])
    expect(() => w.tote.orderPacked(w.device, s.orders.find(o => o.orderNo === '#1046')!.id)).toThrow('Held: check the Log first')
    for (const o of s.orders) if (!o.held) w.tote.orderPacked(w.device, o.id)
    await drain(w)
    const fin = await w.tote.finish(w.device, sessionOf(w))
    expect(fin.summary).toMatchObject({ packed: 4, short: 0, unitsPicked: 14 })
    await drain(w)
    expect(w.sheets.orderCell('#1046', 'CDL-SND', 'Picked')).toBe(1)
    expect(w.sheets.orderCell('#1046', 'CDL-SND', 'Status')).toBe('')
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Status')).toBe('')
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    // The next session reads the Sheet as it is, with nothing held.
    await w.tote.startSession(w.device)
    const next = w.tote.state(w.device)
    expect(next.picks.map(p => [p.sku, p.need, p.held])).toEqual([['BAG-JUT', 3, false]])
    expect(next.orders.map(o => o.orderNo)).toEqual(['#1044', '#1046'])
  })

  it('holds an older undo left unconverted by a restart part way through the upgrade', async () => {
    // The version before receipts queued a Jute pick and its undo, and sent neither.
    const old = (job: object) => w.db.prepare(`INSERT INTO outbox (shop_id, session_id, job, status, tries, next_try_at, created_at) VALUES (1, 1, ?, 'waiting', 0, 0, 0)`).run(JSON.stringify(job))
    old({ sessionId: 1, kind: 'pick', stock: [{ sku: 'BAG-JUT', delta: -3 }], orders: [{ orderNo: '#1044', sku: 'BAG-JUT', picked: 2 }, { orderNo: '#1046', sku: 'BAG-JUT', picked: 1 }], log: [{ time: '2026-11-29 18:00:00', ...juteLog }] })
    w.outbox.adoptLegacyJobs() // the pick is held for a check, then the server stops...
    old({ sessionId: 1, kind: 'unpick', stock: [{ sku: 'BAG-JUT', delta: 3 }], orders: [{ orderNo: '#1044', sku: 'BAG-JUT', picked: '' }, { orderNo: '#1046', sku: 'BAG-JUT', picked: '' }], log: [{ time: '2026-11-29 18:00:02', ...juteLog, event: 'unpick', change: '+3' }] })
    w.outbox.adoptLegacyJobs() // ...with the undo behind it not yet converted
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['check', 'check'])
  })

  it('holds a queued undo after a restart between holding a pick and the changes behind it', async () => {
    queueV2(jutePickV2(1))
    queueV2({ v: 2, op: 'ffffffffffff', sessionId: 1, kind: 'unpick', time: '2026-11-29 18:00:02', stock: [{ sku: 'BAG-JUT', delta: 3 }], orders: [{ orderNo: '#1044', sku: 'BAG-JUT', add: -2 }, { orderNo: '#1046', sku: 'BAG-JUT', add: -1 }], log: [{ ...juteLog, event: 'unpick', change: '+3' }] } as never)
    w.outbox.adoptLegacyJobs()
    // The server stops right after holding the pick, before it holds the undo behind it.
    const ob = w.outbox as unknown as { holdDependents: () => void }
    ob.holdDependents = () => { throw new Error('stopped') }
    await w.outbox.runOnce(1).catch(() => null)
    const restarted = new Outbox(w.db, () => w.sheets, () => w.clock.t)
    restarted.wake = () => {}
    restarted.adoptLegacyJobs()
    for (let i = 0; i < 10 && (await restarted.runOnce(1)) !== 'empty'; i++) { /* drain */ }
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['check', 'check'])
  })
})

describe('a database the previous release (ef791d1) left with pick changes queued', () => {
  // Written by ef791d1 itself (session 1, the sample shop): a Jute pick queued; a Jute pick
  // landed and its undo queued; a Blue mug short of 2 landed and a recount to 0 queued.
  function worldFrom(fixture: string, edit?: (db: Database.Database) => void): World {
    const path = join(mkdtempSync(join(tmpdir(), 'tote-')), 'old.db')
    copyFileSync(fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)), path)
    if (edit) { const raw = new Database(path); edit(raw); raw.close() }
    const db = openDb(path)
    const sheets = FakeSheets.sample()
    const clock = { t: Date.UTC(2026, 10, 29, 14, 0, 0) }
    const outbox = new Outbox(db, () => sheets, () => clock.t)
    outbox.wake = () => {}
    const ai = new FakeAi()
    const tote = new Tote(db, () => sheets, outbox, ai, () => clock.t, 0)
    return { db, sheets, outbox, tote, ai, pairing: new Pairing(db, () => clock.t), device: { id: 1, shopId: 1 }, clock }
  }
  const rename = (w: World, from: string) => {
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === from)][0] = `${from}-OLD`
  }
  const set = (w: World, sku: string, onHand: number, picked: [string, number][]) => {
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === sku)][w.sheets.col(TABS.stock, 'On hand')] = onHand
    for (const [orderNo, n] of picked) w.sheets.tab(TABS.orders).find(r => r[1] === orderNo && r[4] === sku)![w.sheets.col(TABS.orders, 'Picked')] = n
  }

  it('puts a refused pick back to open, as the Sheet has it', async () => {
    const w = worldFrom('ef791d1-pick.db')
    expect(pickBySku(w, 'BAG-JUT').status).toBe('picked')
    rename(w, 'BAG-JUT')
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(pickBySku(w, 'BAG-JUT').status).toBe('open')
    expect(pickBySku(w, 'BAG-JUT').orders.map(o => o.got)).toEqual([0, 0])
    expect(pickBySku(w, 'BAG-JUT').held).toBe(false)
    expect(w.sheets.cell(TABS.stock, 'SKU', 'BAG-JUT-OLD', 'On hand')).toBe(4)
  })

  it('puts a refused undo back to picked, as the Sheet has it', async () => {
    const w = worldFrom('ef791d1-undo.db')
    set(w, 'BAG-JUT', 1, [['#1044', 2], ['#1046', 1]]) // the pick landed
    expect(pickBySku(w, 'BAG-JUT').status).toBe('open')
    rename(w, 'BAG-JUT')
    expect(await w.outbox.runOnce(1)).toBe('failed')
    expect(pickBySku(w, 'BAG-JUT').status).toBe('picked')
    expect(pickBySku(w, 'BAG-JUT').orders.map(o => o.got)).toEqual([2, 1])
    // Undoing it again reverses exactly what the landed pick did.
    const g = w.sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'BAG-JUT-OLD')][0] = 'BAG-JUT'
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id, 'open')
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.orderCell('#1044', 'BAG-JUT', 'Picked')).toBe('')
  })

  it('puts a refused recount back to the short that landed, with its note', async () => {
    const w = worldFrom('ef791d1-recount.db')
    set(w, 'MUG-BLU', 0, [['#1041', 1], ['#1043', 1]]) // the short of 2 landed
    expect(pickBySku(w, 'MUG-BLU')).toMatchObject({ status: 'short', found: 0 })
    rename(w, 'MUG-BLU')
    expect(await w.outbox.runOnce(1)).toBe('failed')
    await Promise.all([...w.tote.drafts])
    expect(pickBySku(w, 'MUG-BLU')).toMatchObject({ status: 'short', found: 2 })
    expect(pickBySku(w, 'MUG-BLU').orders.map(o => o.got)).toEqual([1, 1])
    expect(w.tote.state(w.device).notes.map(n => [n.orderNo, n.status])).toEqual([['#1043', 'ready']])
  })

  it('holds a pick whose queued change it can\'t read, and writes nothing for it', async () => {
    const w = worldFrom('ef791d1-pick.db', raw => {
      const job = JSON.parse((raw.prepare(`SELECT job FROM outbox WHERE id = 1`).get() as { job: string }).job)
      job.orders = [{ orderNo: '#9999', sku: 'BAG-JUT', add: 3 }]
      raw.prepare(`UPDATE outbox SET job = ? WHERE id = 1`).run(JSON.stringify(job))
    })
    expect(pickBySku(w, 'BAG-JUT')).toMatchObject({ status: 'picked', held: true })
    expect(() => w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id, 'open')).toThrow('Held: check the Log first')
    await drain(w)
    expect(onHand(w, 'BAG-JUT')).toBe(4)
    expect(w.sheets.rows(TABS.log).map(r => r[2])).toEqual(['check'])
  })
})

describe('notes after a restart', () => {
  it('never leaves a note for the old count when the server stops right after a recount', async () => {
    const w = world()
    await w.tote.startSession(w.device)
    const mug = pickBySku(w, 'MUG-BLU')
    w.tote.shortPick(w.device, mug.id, 0)
    await Promise.all([...w.tote.drafts])
    const before = w.tote.state(w.device).notes.find(n => n.orderNo === '#1043')!
    expect(before.status).toBe('ready')
    w.ai.held = [] // the recount's draft never comes back: the server stops
    w.tote.shortPick(w.device, mug.id, 2)
    const fresh = new Tote(w.db, () => w.sheets, w.outbox, new FakeAi(), () => w.clock.t, 0)
    const note = fresh.state(w.device).notes.find(n => n.orderNo === '#1043')!
    expect(note.status).toBe('drafting')
    expect(() => fresh.decideNote(w.device, note.id, 'approved')).toThrow(/Drafting/)
    expect(fresh.state(w.device).notes.map(n => n.orderNo)).toEqual(['#1043'])
    fresh.resumeDrafts()
    await Promise.all([...fresh.drafts])
    const ai = (fresh as unknown as { ai: FakeAi }).ai
    expect(ai.inputs.at(-1)).toMatchObject({ order: '#1043', missing: [{ item: 'Blue mug', missing: 1, ordered: 2 }] })
    expect(fresh.state(w.device).notes.find(n => n.orderNo === '#1043')!.status).toBe('ready')
  })
})

describe('no open orders', () => {
  it('stays on the ready screen with zero orders', async () => {
    const w = world()
    const g = w.sheets.tab(TABS.orders)
    const c = w.sheets.col(TABS.orders, 'Status')
    for (const r of g.slice(1)) r[c] = 'Packed'
    const s = await w.tote.startSession(w.device)
    expect(s.phase).toBe('ready')
    expect(s.preview).toEqual({ orders: 0, units: 0, picks: 0, oldest: null })
  })
})

describe('setup', () => {
  it('fills an empty Sheet with the six tabs and the sample shop', async () => {
    const f = new FakeSheets()
    f.tabs.set('Sheet1', [])
    const res = await prepareSheet(f, 'id', { sample: true })
    expect(res.createdTabs).toEqual(['Stock', 'Orders', 'Messages', 'Log', 'Reorder', 'Setup'])
    expect(res.seeded).toBe(true)
    expect(f.rows('Stock')).toHaveLength(8)
    expect(f.rows('Orders')).toHaveLength(12)
    expect(res.settings).toEqual({ shopName: 'Clay & Co.', signOff: 'Kavya, Clay & Co.', restockPromise: 'within 5 days', countryCode: '91' })
    expect(f.tab('Log')[0]).toEqual(['Time', 'Session', 'Event', 'SKU', 'Order', 'Change', 'Before', 'After', 'Detail', 'Op'])
  })

  it('repairs tabs left empty by an interrupted setup', async () => {
    const f = new FakeSheets()
    for (const t of ['Stock', 'Orders', 'Messages', 'Log', 'Reorder', 'Setup']) f.tabs.set(t, [])
    const res = await prepareSheet(f, 'id', { sample: false })
    expect(res.createdTabs).toEqual([])
    expect(f.tab('Stock')[0]).toEqual(['SKU', 'Item', 'Shelf', 'On hand', 'Reorder at'])
    expect(f.tab('Orders')[0]).toEqual(['Date', 'Order', 'Customer', 'Contact', 'SKU', 'Qty', 'Status', 'Picked', 'Note'])
    expect(f.tab('Log')[0].at(-1)).toBe('Op')
    expect(res.settings.shopName).toBe('My shop')
  })

  it('adds the Op column to a Log tab made before it existed', async () => {
    const f = FakeSheets.sample()
    f.tabs.set('Log', [['Time', 'Session', 'Event', 'SKU', 'Order', 'Change', 'Before', 'After', 'Detail'], ['t', 'S1', 'pick', 'X', '#1', '-1', 2, 1, '']])
    await prepareSheet(f, 'id', { sample: false })
    expect(f.tab('Log')[0]).toEqual([...['Time', 'Session', 'Event', 'SKU', 'Order', 'Change', 'Before', 'After', 'Detail'], 'Op'])
    expect(f.tab('Log')[1][2]).toBe('pick')
  })

  it("adds missing tabs and columns without touching the seller's rows", async () => {
    const f = new FakeSheets()
    f.tabs.set('Stock', [['Code', 'Name', 'Bin', 'Stock'], ['X1', 'Thing', 'A1', 3]])
    f.tabs.set('Orders', [['Order no', 'Code', 'Quantity'], ['#9', 'X1', 1]])
    const res = await prepareSheet(f, 'id', { sample: true })
    expect(res.seeded).toBe(false)
    expect(f.tab('Stock')).toEqual([['Code', 'Name', 'Bin', 'Stock'], ['X1', 'Thing', 'A1', 3]])
    expect(f.tab('Orders')[0]).toEqual(['Order no', 'Code', 'Quantity', 'Status', 'Picked', 'Note'])
    expect(f.tab('Orders')[1]).toEqual(['#9', 'X1', 1])
    expect(res.settings.shopName).toBe('My shop')
  })
})
