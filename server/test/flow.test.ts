import { beforeEach, describe, expect, it } from 'vitest'
import type { Ai } from '../src/ai.js'
import { openDb, type DB } from '../src/db.js'
import { fallbackNote } from '../src/domain/text.js'
import { Outbox } from '../src/outbox.js'
import { Pairing } from '../src/pairing.js'
import { SheetError } from '../src/sheet/api.js'
import { TABS } from '../src/sheet/schema.js'
import { prepareSheet } from '../src/sheet/setup.js'
import { Tote, ToteError, type Device } from '../src/tote.js'
import { MemorySheets as FakeSheets } from '../src/sheet/memory.js'

class FakeAi implements Ai {
  inputs: unknown[] = []
  reply: string | null = 'Hi {customer}, 1 Blue mug from order #1043 is out of stock. The rest ships today. Wait 5 days or refund it?'
  async draftNote(input: Parameters<Ai['draftNote']>[0]) {
    this.inputs.push(input)
    return this.reply ? { message: this.reply, source: 'claude' as const } : { message: fallbackNote(input), source: 'fallback' as const }
  }
  async readCount() { return { understood: false, count: 0 } }
}

interface World { db: DB; sheets: FakeSheets; outbox: Outbox; tote: Tote; ai: FakeAi; pairing: Pairing; device: Device; clock: { t: number } }

function world(): World {
  const db = openDb(':memory:')
  const sheets = FakeSheets.sample()
  const clock = { t: Date.UTC(2026, 10, 29, 14, 0, 0) }
  const now = () => clock.t
  const outbox = new Outbox(db, () => sheets, now)
  outbox.wake = () => {} // tests drain the queue by hand
  const ai = new FakeAi()
  const tote = new Tote(db, () => sheets, outbox, ai, now)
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
    expect(() => w.tote.startPacking(w.device)).toThrow(/open/)
    for (const p of w.tote.state(w.device).picks.filter(p => p.status === 'open')) w.tote.togglePick(w.device, p.id, 'picked')
    await drain(w)
    s = w.tote.startPacking(w.device)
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
    const fin = w.tote.finish(w.device)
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

  it('never applies a stock change twice when the append after it fails', async () => {
    await w.tote.startSession(w.device)
    w.tote.togglePick(w.device, pickBySku(w, 'BAG-JUT').id)
    const orig = w.sheets.append.bind(w.sheets)
    let fail = true
    w.sheets.append = async (...a) => { if (fail) { fail = false; throw new SheetError('boom', 503, true) } return orig(...a) }
    expect(await w.outbox.runOnce(1)).toBe('retry')
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(await w.outbox.runOnce(1)).toBe('done')
    expect(onHand(w, 'BAG-JUT')).toBe(1)
    expect(w.sheets.rows(TABS.log).filter(r => r[2] === 'pick')).toHaveLength(1)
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
    expect(f.tab('Log')[0]).toEqual(['Time', 'Session', 'Event', 'SKU', 'Order', 'Change', 'Before', 'After', 'Detail'])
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
