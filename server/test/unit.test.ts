import { describe, expect, it } from 'vitest'
import { readSpokenCount, type Ai } from '../src/ai.js'
import { allocate, buildPlan, compareShelf, smartDefault } from '../src/domain/plan.js'
import { draftIsUsable, fallbackNote, fillCustomer, ruleCount, sendLink } from '../src/domain/text.js'
import { backoffMs, spread } from '../src/outbox.js'
import { GoogleSheetsApi } from '../src/sheet/api.js'
import { isOpen, readOrders, readStock } from '../src/sheet/read.js'
import { HEADERS, mapHeaders, SAMPLE } from '../src/sheet/schema.js'
import { pcmToWav } from '../src/stt.js'

describe('shelf sort', () => {
  it('walks shelves naturally, with empty shelves last', () => {
    const shelves = ['B10', '', 'C3', 'A10', 'B2', 'A4', 'C1', 'B3', 'A2']
    expect([...shelves].sort(compareShelf)).toEqual(['A2', 'A4', 'A10', 'B2', 'B3', 'B10', 'C1', 'C3', ''])
  })
  it('puts unknown SKUs ("?") after empty shelves', () => {
    expect(['?', '', 'A1'].sort(compareShelf)).toEqual(['A1', '', '?'])
  })
})

describe('header mapping', () => {
  it('finds columns in any order and case', () => {
    const m = mapHeaders(['reorder AT', 'on HAND', 'shelf', 'ITEM', 'sku'], HEADERS.stock)
    expect(m).toEqual({ SKU: 4, Item: 3, Shelf: 2, 'On hand': 1, 'Reorder at': 0 })
  })
  it('accepts the aliases', () => {
    expect(mapHeaders(['Item code', 'Product', 'Bin', 'Qty on hand'], HEADERS.stock)).toMatchObject({ SKU: 0, Item: 1, Shelf: 2, 'On hand': 3 })
    expect(mapHeaders(['Code', 'Name', 'Rack', 'Stock'], HEADERS.stock)).toMatchObject({ SKU: 0, Item: 1, Shelf: 2, 'On hand': 3 })
    expect(mapHeaders(['Order no', 'Quantity', 'Location'], ['Order', 'Qty', 'Shelf'])).toEqual({ Order: 0, Qty: 1, Shelf: 2 })
    expect(mapHeaders(['Order ID', 'Units'], ['Order', 'Qty'])).toEqual({ Order: 0, Qty: 1 })
  })
  it('matches whole names, never parts of them', () => {
    expect(mapHeaders(['SKU notes', 'Old shelf', 'Order date'], ['SKU', 'Shelf', 'Order'])).toEqual({})
  })
})

describe('reading orders', () => {
  const header = HEADERS.orders
  it('reads only rows with an empty or "New" Status', () => {
    const { rows } = readOrders([
      header,
      ['2026-11-28', '#1', 'A B', 'x', 'S1', 1, '', '', ''],
      ['2026-11-28', '#2', 'A B', 'x', 'S1', 1, 'New', '', ''],
      ['2026-11-28', '#3', 'A B', 'x', 'S1', 1, 'new ', '', ''],
      ['2026-11-28', '#4', 'A B', 'x', 'S1', 1, 'Packed', '', ''],
      ['2026-11-28', '#5', 'A B', 'x', 'S1', 1, 'Short', '', ''],
    ])
    expect(rows.filter(isOpen).map(r => r.orderNo)).toEqual(['#1', '#2', '#3'])
  })
  it('counts a filled Picked as already picked', () => {
    const stock = readStock([HEADERS.stock, ['S1', 'Thing', 'A1', 10, 2]]).rows
    const orders = readOrders([header, ['2026-11-28', '#1', 'A B', 'x', 'S1', 3, '', 2, '']]).rows
    const plan = buildPlan(stock, orders)
    expect(plan.picks[0].need).toBe(1)
    expect(plan.units).toBe(1)
  })
  it('still packs an order whose rows were all picked in an earlier session', () => {
    const stock = readStock([HEADERS.stock, ['S1', 'Thing', 'A1', 10, 2]]).rows
    const orders = readOrders([header, ['2026-11-28', '#1', 'A B', 'x', 'S1', 2, '', 2, '']]).rows
    const plan = buildPlan(stock, orders)
    expect(plan.picks).toHaveLength(0)
    expect(plan.orders).toHaveLength(1)
  })
  it('matches SKUs ignoring case and spaces, and sends unknown SKUs to the end with shelf "?"', () => {
    const stock = readStock([HEADERS.stock, ['MUG-BLU', 'Blue mug', 'B2', 5, 3]]).rows
    const orders = readOrders([header,
      ['2026-11-28', '#1', 'A B', 'x', ' mug-blu ', 1, '', '', ''],
      ['2026-11-28', '#1', 'A B', 'x', 'GHOST', 1, '', '', ''],
    ]).rows
    const plan = buildPlan(stock, orders)
    expect(plan.picks.map(p => [p.sku, p.shelf, p.known])).toEqual([['MUG-BLU', 'B2', true], ['GHOST', '?', false]])
  })
  it('treats two open rows with the same SKU in one order as one line', () => {
    const stock = readStock([HEADERS.stock, ['S1', 'Thing', 'A1', 10, 2]]).rows
    const orders = readOrders([header,
      ['2026-11-28', '#1', 'A B', 'x', 'S1', 1, '', '', ''],
      ['2026-11-28', '#1', 'A B', 'x', 'S1', 2, '', '', ''],
    ]).rows
    const plan = buildPlan(stock, orders)
    expect(plan.orders[0].lines).toHaveLength(1)
    expect(plan.orders[0].lines[0]).toMatchObject({ qty: 3, firstRow: 2 })
  })
  it('builds the sample shop: 6 orders, 17 units, 8 picks in walk order', () => {
    const stock = readStock([HEADERS.stock, ...SAMPLE.stock]).rows
    const orders = readOrders([HEADERS.orders, ...SAMPLE.orders]).rows
    const plan = buildPlan(stock, orders)
    expect(plan.orders).toHaveLength(6)
    expect(plan.units).toBe(17)
    expect(plan.picks.map(p => p.shelf)).toEqual(['A2', 'A4', 'A10', 'B2', 'B3', 'B10', 'C1', 'C3'])
    expect(plan.picks.find(p => p.sku === 'MUG-BLU')!.lines.map(l => l.orderNo)).toEqual(['#1041', '#1043'])
  })
})

describe('allocation', () => {
  it('gives 2 found to #1041 (needs 1) and #1043 (needs 2): one each, only #1043 short', () => {
    const got = allocate([{ id: 1041, need: 1 }, { id: 1043, need: 2 }], 2)
    expect(got.get(1041)).toBe(1)
    expect(got.get(1043)).toBe(1)
    expect(got.get(1041)! < 1).toBe(false)
    expect(got.get(1043)! < 2).toBe(true)
  })
  it('makes both short with 0 found', () => {
    const got = allocate([{ id: 1, need: 1 }, { id: 2, need: 2 }], 0)
    expect([got.get(1), got.get(2)]).toEqual([0, 0])
  })
})

describe('spreading picked units over duplicate rows', () => {
  it('fills each row up to its Qty and never past it', () => {
    expect(spread([{ qty: 2, picked: 0 }, { qty: 2, picked: 1 }], 3)).toEqual([2, 1])
    expect(spread([{ qty: 2, picked: 2 }, { qty: 2, picked: 2 }], 3)).toEqual([0, 0])
    expect(spread([{ qty: 2, picked: 1 }], 2)).toEqual([1])
  })
  it('takes back from the last row first', () => {
    expect(spread([{ qty: 2, picked: 2 }, { qty: 2, picked: 1 }], -2)).toEqual([-1, -1])
  })
})

describe('smart default', () => {
  it("is the Sheet's On hand when that is below the need", () => {
    expect(smartDefault(3, 2)).toBe(2)
    expect(smartDefault(3, 0)).toBe(0)
  })
  it('is otherwise the need minus one', () => {
    expect(smartDefault(3, 5)).toBe(2)
    expect(smartDefault(3, 3)).toBe(2)
    expect(smartDefault(3, null)).toBe(2)
    expect(smartDefault(1, 9)).toBe(0)
  })
})

describe('spoken count rules', () => {
  it('reads "only two" as 2, "none left" as 0 and "just one" as 1', () => {
    expect(ruleCount('only two')).toBe(2)
    expect(ruleCount('none left')).toBe(0)
    expect(ruleCount('just one')).toBe(1)
    expect(ruleCount('a couple of them')).toBe(2)
    expect(ruleCount('single')).toBe(1)
    expect(ruleCount('3 here')).toBe(3)
    expect(ruleCount('nothing')).toBe(0)
    expect(ruleCount('Empty.')).toBe(0)
    expect(ruleCount('twenty')).toBe(20)
  })
  it('leaves "there are a few" to Claude', async () => {
    expect(ruleCount('there are a few')).toBeNull()
    const calls: string[] = []
    const ai: Ai = {
      draftNote: async () => ({ message: '', source: 'fallback' }),
      readCount: async i => { calls.push(i.transcript); return { understood: true, count: 2.4 } },
    }
    expect(await readSpokenCount(ai, 'Blue mug', 3, 'there are a few')).toEqual({ understood: true, count: 2 })
    expect(calls).toEqual(['there are a few'])
  })
  it('accepts only 0 to need minus one', async () => {
    const ai: Ai = { draftNote: async () => ({ message: '', source: 'fallback' }), readCount: async () => ({ understood: true, count: 7 }) }
    expect(await readSpokenCount(ai, 'Blue mug', 3, 'five')).toEqual({ understood: false, count: 0 })
    expect(await readSpokenCount(ai, 'Blue mug', 3, 'hmm')).toEqual({ understood: false, count: 0 })
    expect(await readSpokenCount(ai, 'Blue mug', 3, 'only two')).toEqual({ understood: true, count: 2 })
  })
})

describe('notes', () => {
  const input = {
    shop: 'Clay & Co.', order: '#1043',
    missing: [{ item: 'Blue mug', missing: 1, ordered: 2 }],
    shipping_now: ['Blue mug x1', 'Tea bowl x1'],
    restock_promise: 'within 5 days',
  }
  it('builds the fallback the spec gives', () => {
    expect(fallbackNote(input)).toBe('Hi {customer}, part of order #1043 is out of stock: Blue mug (1). The rest ships today. We can send it within 5 days or refund it. Which would you like?')
    expect(fallbackNote({ ...input, shipping_now: [], restock_promise: '' })).toContain("Nothing else is waiting. We can send it when it's back")
  })
  it('rejects a draft over 150 characters or without {customer}', () => {
    expect(draftIsUsable('Hi {customer}, short note.')).toBe(true)
    expect(draftIsUsable('Hi Ananya, short note.')).toBe(false)
    expect(draftIsUsable(`Hi {customer}, ${'x'.repeat(140)}`)).toBe(false)
  })
  it('fills in the first name after the call', () => {
    expect(fillCustomer('Hi {customer}, 1 Blue mug is out.', 'Ananya')).toBe('Hi Ananya, 1 Blue mug is out.')
    expect(fillCustomer('Hi {customer}, 1 Blue mug is out.', '')).toBe('Hi, 1 Blue mug is out.')
  })
})

describe('send links', () => {
  const opts = { shopName: 'Clay & Co.', orderNo: '#1043', countryCode: '91' }
  it('builds the same WhatsApp link from three ways of writing a number', () => {
    for (const n of ['+91 98765 43210', '09876543210', '9876543210']) {
      expect(sendLink(n, 'Hi Ananya', opts)).toBe('https://wa.me/919876543210?text=Hi%20Ananya')
    }
  })
  it('builds a mailto link for an email', () => {
    expect(sendLink('rohan@example.com', 'Hi Rohan\nKavya', opts)).toBe('mailto:rohan@example.com?subject=Clay%20%26%20Co.%20order%20%231043&body=Hi%20Rohan%0AKavya')
  })
})

describe('Sheets client', () => {
  it('writes every cell RAW, so "=SUM(A1)" stays text', async () => {
    const seen: Record<string, unknown>[] = []
    const stub = {
      spreadsheets: {
        values: {
          batchUpdate: async (p: Record<string, unknown>) => { seen.push({ op: 'batchUpdate', ...p }); return { data: {} } },
          append: async (p: Record<string, unknown>) => { seen.push({ op: 'append', ...p }); return { data: {} } },
        },
      },
    }
    const api = new GoogleSheetsApi(stub as never)
    await api.batchUpdate('id', [{ range: "'Orders'!I2", values: [['=SUM(A1)']] }])
    await api.append('id', 'Log', [['t', 'S1', 'pick', 'X', '#1', '-1', 5, 4, '=SUM(A1)']])
    expect((seen[0].requestBody as { valueInputOption: string }).valueInputOption).toBe('RAW')
    expect((seen[0].requestBody as { data: { values: unknown[][] }[] }).data[0].values[0][0]).toBe('=SUM(A1)')
    expect(seen[1].valueInputOption).toBe('RAW')
    expect(seen[1].insertDataOption).toBe('INSERT_ROWS')
  })
})

describe('backoff', () => {
  it('goes about 1, 2, 4, 8, 16, 32 seconds, then every 60', () => {
    const mid = () => 0.5
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(t => backoffMs(t, mid))).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
    expect(backoffMs(1, () => 0)).toBe(800)
    expect(backoffMs(1, () => 1)).toBe(1200)
  })
})

describe('WAV header', () => {
  it('wraps PCM in a 44-byte header', () => {
    const wav = pcmToWav(new Uint8Array(32000))
    expect(wav.byteLength).toBe(32044)
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
    expect(wav.readUInt32LE(24)).toBe(16000)
    expect(wav.readUInt32LE(40)).toBe(32000)
  })
})
