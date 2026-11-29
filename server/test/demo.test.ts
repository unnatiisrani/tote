import jsQR from 'jsqr'
import { PNG } from 'pngjs'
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
  tote.demo = true
  const pairing = new Pairing(db)
  const app = createApp({
    tote, pairing, ai,
    actions: new ActionStore(db),
    transcribe: async () => '',
    publicBaseUrl: 'https://tote.example.com',
    sheetId: '',
    serviceAccountEmail: '',
    demo: {
      create: async () => tote.connectSheet(sheets.create().sheetId, false),
      reset: id => {
        const shop = sheets.shops.get(id)
        if (shop) sheets.reset(shop)
        return !!shop
      },
    },
  })
  mountDemo(app, { sheets, appUrl: 'https://tote.example.com/app/' })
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

  it("shows a QR code of this server's own app address", async () => {
    const { app } = demoServer()
    const home = await (await app.request('/')).text()
    expect(home).toContain('<img class="qr" src="/qr.png"')
    const res = await app.request('/qr.png')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    const png = PNG.sync.read(Buffer.from(await res.arrayBuffer()))
    expect(jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data).toBe('https://tote.example.com/app/')
  })

  it("keeps the public pages read-only: a visitor can't clear a finished shop's results", async () => {
    const { app, sheets } = demoServer()
    const a = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Paired
    const code = a.sheetTitle.slice(-4)
    const sheet = sheets.byCode(code)!.sheet
    const onHand = sheet.col(TABS.stock, 'On hand')
    sheet.tab(TABS.stock)[1][onHand] = 99
    sheet.tab(TABS.log).push(['x'])
    // The results stay as the glasses left them, whatever a visitor sends.
    const reset = await app.request(`/demo/${code}/reset`, { method: 'POST' })
    expect(reset.status).toBe(404)
    expect(sheet.tab(TABS.stock)[1][onHand]).toBe(99)
    expect(sheet.rows(TABS.log)).toHaveLength(1)
    const live = await (await app.request(`/demo/${code}`)).text()
    expect(live).not.toContain('<button')
    expect(live).not.toContain('/reset')
  })

  it("lets only the paired glasses put their own shop's sample data back, between sessions", async () => {
    const { app, sheets, drain } = demoServer()
    const a = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Paired
    const b = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Paired
    const sheetA = sheets.byCode(a.sheetTitle.slice(-4))!.sheet
    const sheetB = sheets.byCode(b.sheetTitle.slice(-4))!.sheet
    const ready = await (await app.request('/api/state', auth(a.token))).json() as { shop: { demo?: boolean } }
    expect(ready.shop.demo).toBe(true)

    // Shop A runs a session: one pick lands, and every order is packed.
    const s = await (await app.request('/api/session/start', post(a.token))).json() as { sessionId: number; picks: { id: number; sku: string }[] }
    // A reset needs the session finished first.
    const open = await app.request('/api/demo/reset', post(a.token))
    expect(open.status).toBe(409)
    expect(await open.json()).toEqual({ error: 'busy', message: 'Finish the session first' })
    for (const p of s.picks) expect((await app.request(`/api/picks/${p.id}/toggle`, post(a.token, { to: 'picked' }))).status).toBe(200)
    await drain()
    expect((await app.request('/api/session/pack', post(a.token, { sessionId: s.sessionId }))).status).toBe(200)
    const packing = await (await app.request('/api/state', auth(a.token))).json() as { orders: { id: number }[] }
    for (const o of packing.orders) expect((await app.request(`/api/orders/${o.id}/packed`, post(a.token))).status).toBe(200)
    expect((await app.request('/api/session/finish', post(a.token, { sessionId: s.sessionId }))).status).toBe(200)
    // Its writes haven't landed yet: still no reset.
    const waiting = await app.request('/api/demo/reset', post(a.token))
    expect(waiting.status).toBe(409)
    expect((await waiting.json() as { error: string }).error).toBe('writes_pending')
    await drain()
    const finished = await (await app.request('/api/state', auth(a.token))).json() as { preview: { orders: number } }
    expect(finished.preview.orders).toBe(0)
    const juteA = () => sheetA.cell(TABS.stock, 'SKU', 'BAG-JUT', 'On hand')
    expect(juteA()).toBe(1)
    sheetB.tab(TABS.log).push(['B was here'])

    // Without the glasses' token, nothing changes.
    expect((await app.request('/api/demo/reset', { method: 'POST' })).status).toBe(401)
    expect(juteA()).toBe(1)
    // The glasses put shop A back, and only shop A.
    const res = await app.request('/api/demo/reset', post(a.token))
    expect(res.status).toBe(200)
    const back = await res.json() as { phase: string; preview: { orders: number; units: number; picks: number } }
    expect(back.phase).toBe('ready')
    expect(back.preview).toMatchObject({ orders: 6, units: 17, picks: 8 })
    expect(juteA()).toBe(4)
    expect(sheetA.rows(TABS.log)).toHaveLength(0)
    expect(sheetB.rows(TABS.log)).toEqual([['B was here']])
    // And the next session starts from the sample again.
    expect((await app.request('/api/session/start', post(a.token))).status).toBe(200)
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
