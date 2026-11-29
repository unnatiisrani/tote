import { describe, expect, it } from 'vitest'
import type { Ai } from '../src/ai.js'
import { ActionStore } from '../src/actions.js'
import { createApp } from '../src/app.js'
import { openDb } from '../src/db.js'
import { CappedAi, DemoSheets, mountDemo, Throttle } from '../src/demo.js'
import { Outbox } from '../src/outbox.js'
import { Pairing } from '../src/pairing.js'
import { TABS } from '../src/sheet/schema.js'
import { Tote } from '../src/tote.js'

const ai: Ai = {
  draftNote: async () => ({ message: 'Hi {customer}, sorry.', source: 'claude' }),
  readCount: async () => ({ understood: true, count: 2 }),
}

function demoServer() {
  const db = openDb(':memory:')
  const sheets = new DemoSheets()
  const outbox = new Outbox(db, () => sheets)
  outbox.wake = () => {}
  const tote = new Tote(db, () => sheets, outbox, ai, undefined, 0)
  const pairing = new Pairing(db)
  const app = createApp({
    tote, pairing, ai,
    actions: new ActionStore(db),
    transcribe: async () => '',
    publicBaseUrl: 'https://tote.example.com',
    sheetId: '',
    serviceAccountEmail: '',
    demo: { create: async () => tote.connectSheet(sheets.create().sheetId, false) },
  })
  mountDemo(app, { sheets, db, appUrl: 'https://tote.example.com/app/', hasQr: false })
  const drain = async () => {
    for (const { id } of db.prepare(`SELECT id FROM shops`).all() as { id: number }[]) {
      for (let i = 0; i < 50 && (await outbox.runOnce(id)) !== 'empty'; i++) { /* every queued write */ }
    }
  }
  return { app, sheets, drain }
}

const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } })
const post = (token: string, body?: unknown) => ({
  method: 'POST',
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
})
type Paired = { token: string; sheetTitle: string }
type Tab = { name: string; rows: (string | number | null)[][] }

describe('demo mode', () => {
  it('gives each pair of glasses its own sample shop, with no Sheet to link', async () => {
    const { app, sheets, drain } = demoServer()
    const a = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Paired
    const b = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Paired
    expect(a.sheetTitle).toMatch(/^Tote demo [A-HJ-NP-Z2-9]{4}$/)
    expect(b.sheetTitle).toMatch(/^Tote demo [A-HJ-NP-Z2-9]{4}$/)
    expect(a.sheetTitle).not.toBe(b.sheetTitle)
    const codeA = a.sheetTitle.slice(-4), codeB = b.sheetTitle.slice(-4)

    const ready = await (await app.request('/api/state', auth(a.token))).json() as { shop: { name: string }; preview: { orders: number; oldest: { label: string } } }
    expect(ready.shop.name).toBe(`Demo shop ${codeA}`)
    expect(ready.preview.orders).toBe(6)
    expect(ready.preview.oldest.label).toBe('yesterday')

    // Both start picking at once: different shops, so neither is busy.
    const sa = await (await app.request('/api/session/start', post(a.token))).json() as { picks: { id: number; sku: string }[] }
    expect((await app.request('/api/session/start', post(b.token))).status).toBe(200)
    const jute = sa.picks.find(p => p.sku === 'BAG-JUT')!
    expect((await app.request(`/api/picks/${jute.id}/toggle`, post(a.token, { to: 'picked' }))).status).toBe(200)
    await drain()

    const onHand = (code: string) => sheets.byCode(code)!.sheet.cell(TABS.stock, 'SKU', 'BAG-JUT', 'On hand')
    expect(onHand(codeA)).toBe(1)
    expect(onHand(codeB)).toBe(4)
    // The live page's data shows shop A's Log row, and nothing in shop B's.
    const sheetA = await (await app.request(`/demo/${codeA.toLowerCase()}/sheet.json`)).json() as { tabs: Tab[] }
    const logA = sheetA.tabs.find(t => t.name === TABS.log)!
    expect(logA.rows).toHaveLength(2)
    const sheetB = await (await app.request(`/demo/${codeB}/sheet.json`)).json() as { tabs: Tab[] }
    expect(sheetB.tabs.find(t => t.name === TABS.log)!.rows).toHaveLength(1)
    expect(sheetB.tabs.map(t => t.name)).toEqual([TABS.orders, TABS.stock, TABS.messages, TABS.log, TABS.reorder, TABS.setup])
  })

  it('lists the demo shops and their live pages, and says when one is gone', async () => {
    const { app } = demoServer()
    const a = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Paired
    const code = a.sheetTitle.slice(-4)
    const home = await (await app.request('/')).text()
    expect(home).toContain('https://tote.example.com/app/')
    expect(home).toContain(`href="/demo/${code}"`)
    const live = await app.request(`/demo/${code}`)
    expect(live.status).toBe(200)
    expect(await live.text()).toContain(`Demo shop ${code}`)
    expect((await app.request('/demo/ZZZZ')).status).toBe(404)
    expect((await app.request('/demo/ZZZZ/sheet.json')).status).toBe(404)
  })

  it('resets the sample data, but not while a session is open on the glasses', async () => {
    const { app, sheets } = demoServer()
    const a = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Paired
    const code = a.sheetTitle.slice(-4)
    const sheet = sheets.byCode(code)!.sheet
    const stock = sheet.tab(TABS.stock)
    stock[1][sheet.col(TABS.stock, 'On hand')] = 99
    sheet.tab(TABS.log).push(['x'])
    expect((await app.request(`/demo/${code}/reset`, { method: 'POST' })).status).toBe(200)
    expect(sheet.tab(TABS.stock)[1][sheet.col(TABS.stock, 'On hand')]).not.toBe(99)
    expect(sheet.rows(TABS.log)).toHaveLength(0)

    expect((await app.request('/api/session/start', post(a.token))).status).toBe(200)
    const busy = await app.request(`/demo/${code}/reset`, { method: 'POST' })
    expect(busy.status).toBe(409)
    expect(await busy.json()).toEqual({ error: 'busy', message: 'Finish the session on the glasses first.' })
  })

  it('caps Claude calls, falling back to the template note and the scroll count', async () => {
    let t = 0
    const capped = new CappedAi(ai, 2, 3, () => t)
    const input = { shop: 'Demo', order: '#1', missing: [{ item: 'Mug', missing: 1, ordered: 2 }], shipping_now: [], restock_promise: '' }
    expect((await capped.draftNote(input)).source).toBe('claude')
    expect(await capped.readCount({ item: 'Mug', needed: 3, transcript: 'two' })).toEqual({ understood: true, count: 2 })
    // Two calls this hour: the third falls back.
    expect((await capped.draftNote(input)).source).toBe('fallback')
    expect(await capped.readCount({ item: 'Mug', needed: 3, transcript: 'two' })).toEqual({ understood: false, count: 0 })
    t += 3600 * 1000
    expect((await capped.draftNote(input)).source).toBe('claude')
    // Three calls today: the day's cap holds even in a new hour.
    t += 3600 * 1000
    expect((await capped.draftNote(input)).source).toBe('fallback')
  })

  it('limits how fast new demo shops are made', () => {
    let t = 0
    const throttle = new Throttle(2, () => t)
    expect([throttle.take(), throttle.take(), throttle.take()]).toEqual([true, true, false])
    t += 60 * 1000
    expect(throttle.take()).toBe(true)
  })
})
