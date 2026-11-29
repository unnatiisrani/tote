import { describe, expect, it } from 'vitest'
import type { Ai } from '../src/ai.js'
import { ActionStore } from '../src/actions.js'
import { createApp } from '../src/app.js'
import { openDb } from '../src/db.js'
import { Outbox } from '../src/outbox.js'
import { CODE_TTL_MS, Pairing } from '../src/pairing.js'
import { SheetError } from '../src/sheet/api.js'
import { TABS } from '../src/sheet/schema.js'
import { Tote } from '../src/tote.js'
import { MemorySheets as FakeSheets } from '../src/sheet/memory.js'

const ai: Ai = {
  draftNote: async () => ({ message: 'Hi {customer}, sorry.', source: 'claude' }),
  readCount: async () => ({ understood: true, count: 2 }),
}

function server(opts: { sheetId?: string; sheets?: FakeSheets } = {}) {
  const db = openDb(':memory:')
  const sheets = opts.sheets ?? FakeSheets.sample()
  const clock = { t: Date.now() }
  const now = () => clock.t
  const outbox = new Outbox(db, () => sheets, now)
  outbox.wake = () => {}
  const tote = new Tote(db, () => sheets, outbox, ai, now, 0)
  const pairing = new Pairing(db, now)
  const app = createApp({
    tote, pairing, ai,
    actions: new ActionStore(db, now),
    transcribe: async () => 'only two',
    publicBaseUrl: 'https://tote.example.com',
    sheetId: opts.sheetId ?? '',
    serviceAccountEmail: 'tote@proj.iam.gserviceaccount.com',
  })
  return { app, clock, sheets, db, outbox }
}

const form = (fields: Record<string, string>) => {
  const body = new URLSearchParams(fields)
  return { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
}
const auth = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } })
type Start = { pairingId: number; pairingSecret: string; code: string; setupUrl: string }
const pairStatus = (app: ReturnType<typeof server>['app'], st: Start, secret = st.pairingSecret) =>
  app.request(`/api/pair/status?pairingId=${st.pairingId}`, { headers: { 'X-Pairing-Secret': secret } })
const SHEET = 'https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=0'

async function pair(app: ReturnType<typeof server>['app']) {
  const start = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Start
  const res = await app.request('/setup', form({ code: start.code, sheetUrl: SHEET }))
  expect(res.status).toBe(200)
  const status = await (await pairStatus(app, start)).json() as { status: string; token: string }
  return status.token
}

describe('pairing', () => {
  it('issues a 6-character code without 0, O, 1 or I, and the setup URL', async () => {
    const { app } = server()
    const res = await (await app.request('/api/pair/start', { method: 'POST' })).json() as { code: string; setupUrl: string; expiresAt: number }
    expect(res.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/)
    expect(res.setupUrl).toBe('https://tote.example.com/setup')
  })

  it('gives the token only to the glasses holding the pairing secret', async () => {
    const { app } = server()
    const start = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Start
    expect(start.pairingSecret.length).toBeGreaterThanOrEqual(40)
    expect(await (await pairStatus(app, start)).json()).toEqual({ status: 'waiting' })
    const page = await app.request('/setup', form({ code: start.code.toLowerCase(), sheetUrl: SHEET }))
    expect(await page.text()).toContain('Linked')
    // Knowing the pairing id is not enough.
    expect((await app.request(`/api/pair/status?pairingId=${start.pairingId}`)).status).toBe(403)
    expect((await pairStatus(app, start, 'guess')).status).toBe(403)
    const first = await (await pairStatus(app, start)).json() as { status: string; token?: string; sheetTitle?: string }
    expect(first.status).toBe('paired')
    expect(first.token).toBeTruthy()
    expect(first.sheetTitle).toBe('Clay & Co. stock')
    expect((await app.request('/api/state', auth(first.token!))).status).toBe(200)
    // If that reply was lost, the same glasses can collect a fresh token; the old one stops working.
    const again = await (await pairStatus(app, start)).json() as { token?: string }
    expect(again.token).toBeTruthy()
    expect(again.token).not.toBe(first.token)
    expect((await app.request('/api/state', auth(first.token!))).status).toBe(401)
    expect((await app.request('/api/state', auth(again.token!))).status).toBe(200)
  })

  it('refuses a reused code', async () => {
    const { app } = server()
    const start = await (await app.request('/api/pair/start', { method: 'POST' })).json() as { code: string }
    expect((await app.request('/setup', form({ code: start.code, sheetUrl: SHEET }))).status).toBe(200)
    const again = await app.request('/setup', form({ code: start.code, sheetUrl: SHEET }))
    expect(again.status).toBe(400)
    expect(await again.text()).toContain('expired or was already used')
  })

  it('refuses an expired code', async () => {
    const { app, clock } = server()
    const start = await (await app.request('/api/pair/start', { method: 'POST' })).json() as Start
    clock.t += CODE_TTL_MS + 1000
    expect((await app.request('/setup', form({ code: start.code, sheetUrl: SHEET }))).status).toBe(400)
    expect(await (await pairStatus(app, start)).json()).toEqual({ status: 'expired' })
  })

  it('tells the seller to share the Sheet on a 403', async () => {
    const sheets = FakeSheets.sample()
    sheets.failNext = { error: new SheetError('forbidden', 403, false), times: 1 }
    const { app } = server({ sheets })
    const start = await (await app.request('/api/pair/start', { method: 'POST' })).json() as { code: string }
    const res = await app.request('/setup', form({ code: start.code, sheetUrl: SHEET }))
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('Share the Sheet with tote@proj.iam.gserviceaccount.com as Editor, then try again')
  })

  it('pairs at once in single-sheet mode', async () => {
    const { app } = server({ sheetId: 'sheet-abc' })
    const res = await (await app.request('/api/pair/start', { method: 'POST' })).json() as { token: string; sheetTitle: string }
    expect(res.token).toBeTruthy()
    expect(res.sheetTitle).toBe('Clay & Co. stock')
  })

  it('rejects the API without a valid token', async () => {
    const { app } = server()
    expect((await app.request('/api/state')).status).toBe(401)
    expect((await app.request('/api/state', auth('nope'))).status).toBe(401)
  })
})

describe('glasses API', () => {
  it('gives a second device a 409 on session start', async () => {
    const { app } = server()
    const a = await pair(app)
    const b = await pair(app)
    expect((await app.request('/api/session/start', { method: 'POST', ...auth(a) })).status).toBe(200)
    const res = await app.request('/api/session/start', { method: 'POST', ...auth(b) })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'busy', message: 'Someone else is picking from this Sheet' })
  })

  it('runs the ready, start, toggle, short and voice routes', async () => {
    const { app } = server()
    const t = await pair(app)
    const ready = await (await app.request('/api/state', auth(t))).json() as { phase: string; preview: { orders: number } }
    expect(ready.phase).toBe('ready')
    expect(ready.preview.orders).toBe(6)
    const s = await (await app.request('/api/session/start', { method: 'POST', ...auth(t) })).json() as { sessionId: number; picks: { id: number; sku: string }[] }
    const jute = s.picks.find(p => p.sku === 'BAG-JUT')!
    const mug = s.picks.find(p => p.sku === 'MUG-BLU')!
    const toggled = await (await app.request(`/api/picks/${jute.id}/toggle`, { method: 'POST', body: JSON.stringify({ to: 'picked' }), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` } })).json() as { picks: { status: string }[] }
    expect(toggled.picks[0].status).toBe('picked')
    const voice = await (await app.request(`/api/voice/count?pickId=${mug.id}`, { method: 'POST', body: new Uint8Array(32000), headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${t}` } })).json()
    expect(voice).toEqual({ transcript: 'only two', understood: true, count: 2 })
    const short = await (await app.request(`/api/picks/${mug.id}/short`, { method: 'POST', body: JSON.stringify({ found: 2 }), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` } })).json() as { result: { drafting: string[] } }
    expect(short.result.drafting).toEqual(['#1043'])
    const again = await app.request(`/api/picks/${mug.id}/toggle`, { method: 'POST', ...auth(t) })
    expect(again.status).toBe(409)
    expect(await again.json()).toEqual({ error: 'short', message: 'Hold to change the count' })
    const pack = await app.request('/api/session/pack', { method: 'POST', body: JSON.stringify({ sessionId: s.sessionId }), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` } })
    expect(pack.status).toBe(409)
    // A glasses build from before Pack named its session gets told to update, not a code.
    const old = await app.request('/api/session/pack', { method: 'POST', ...auth(t) })
    expect(old.status).toBe(400)
    expect(await old.json()).toEqual({ error: 'update_required', message: 'Update Tote, then reopen it' })
  })

  it('answers a repeated Idempotency-Key with the saved result instead of acting twice', async () => {
    const { app, db } = server()
    const t = await pair(app)
    const s = await (await app.request('/api/session/start', { method: 'POST', ...auth(t) })).json() as { picks: { id: number; sku: string }[] }
    const mug = s.picks.find(p => p.sku === 'MUG-BLU')!
    const post = (key: string, found = 2) => app.request(`/api/picks/${mug.id}/short`, {
      method: 'POST', body: JSON.stringify({ found }),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, 'Idempotency-Key': key },
    })
    const shortJobs = () => (db.prepare(`SELECT COUNT(*) n FROM outbox WHERE job LIKE '%"kind":"short"%'`).get() as { n: number }).n
    const a = await post('confirm-1')
    const b = await post('confirm-1') // the glasses re-send after a lost reply
    expect(a.status).toBe(200)
    expect(await b.text()).toBe(await a.clone().text())
    expect(shortJobs()).toBe(1)
    const c = await post('confirm-2', 1) // a deliberate recount gets a new key and runs
    expect(c.status).toBe(200)
    expect(shortJobs()).toBe(2)
    const d = await post('confirm-3', 1) // a new confirmation of the same count still counts
    expect(d.status).toBe(200)
    expect(shortJobs()).toBe(3)
  })

  it('puts the shelf count in the Sheet again on a fresh confirmation of the same number', async () => {
    const { app, db, sheets, outbox } = server()
    const t = await pair(app)
    const s = await (await app.request('/api/session/start', { method: 'POST', ...auth(t) })).json() as { picks: { id: number; sku: string }[] }
    const mug = s.picks.find(p => p.sku === 'MUG-BLU')!
    const short = (key: string, found: number) => app.request(`/api/picks/${mug.id}/short`, {
      method: 'POST', body: JSON.stringify({ found }),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, 'Idempotency-Key': key },
    })
    const drain = async () => {
      for (let i = 0; i < 50 && (await outbox.runOnce(1)) !== 'empty'; i++) { /* every queued write */ }
    }
    const attempt = () => (db.prepare(`SELECT attempt FROM notes`).get() as { attempt: string | null }).attempt
    expect((await short('k-1', 2)).status).toBe(200)
    await drain()
    expect(sheets.cell(TABS.stock, 'SKU', 'MUG-BLU', 'On hand')).toBe(0)
    const firstDraft = attempt()
    // The seller types 7 into On hand, then the picker confirms 2 again.
    const g = sheets.tab(TABS.stock)
    g[g.findIndex(r => r[0] === 'MUG-BLU')][sheets.col(TABS.stock, 'On hand')] = 7
    expect((await short('k-2', 2)).status).toBe(200)
    await drain()
    expect(sheets.cell(TABS.stock, 'SKU', 'MUG-BLU', 'On hand')).toBe(0)
    const logEvents = sheets.rows(TABS.log).map(r => r[sheets.col(TABS.log, 'Event')])
    expect(logEvents.filter(e => e === 'short')).toHaveLength(2)
    expect(attempt()).not.toBe(firstDraft) // the unapproved note is drafted again
  })

  it('never lets an old key act again after a newer action', async () => {
    const { app, db } = server()
    const t = await pair(app)
    const s = await (await app.request('/api/session/start', { method: 'POST', ...auth(t) })).json() as { picks: { id: number; sku: string }[] }
    const mug = s.picks.find(p => p.sku === 'MUG-BLU')!
    const jute = s.picks.find(p => p.sku === 'BAG-JUT')!
    const post = (path: string, body: unknown, key: string) => app.request(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, 'Idempotency-Key': key },
    })
    const jobs = (kind: string) => (db.prepare(`SELECT COUNT(*) n FROM outbox WHERE job LIKE ?`).get(`%"kind":"${kind}"%`) as { n: number }).n
    const pick = (id: number) => (db.prepare(`SELECT status, found FROM picks WHERE id = ?`).get(id) as { status: string; found: number | null })

    // A count of 2 goes through, the server stops before saving its answer, then a recount of 1.
    expect((await post(`/api/picks/${mug.id}/short`, { found: 2 }, 'k-two')).status).toBe(200)
    db.prepare(`DELETE FROM actions`).run()
    expect((await post(`/api/picks/${mug.id}/short`, { found: 1 }, 'k-one')).status).toBe(200)
    const replay = await post(`/api/picks/${mug.id}/short`, { found: 2 }, 'k-two')
    expect(replay.status).toBe(200)
    expect((await replay.json() as { result: { found: number } }).result.found).toBe(2) // its own answer
    expect(pick(mug.id).found).toBe(1) // but the newer count stands
    expect(jobs('short')).toBe(2)

    // The same for a pick and its undo.
    expect((await post(`/api/picks/${jute.id}/toggle`, { to: 'picked' }, 'k-pick')).status).toBe(200)
    db.prepare(`DELETE FROM actions`).run()
    expect((await post(`/api/picks/${jute.id}/toggle`, { to: 'open' }, 'k-undo')).status).toBe(200)
    expect((await post(`/api/picks/${jute.id}/toggle`, { to: 'picked' }, 'k-pick')).status).toBe(200)
    expect(pick(jute.id).status).toBe('open')
    expect(jobs('pick')).toBe(1)
    expect(jobs('unpick')).toBe(1)
  })

  it('does not repeat a short or a finish when the server stopped before saving the answer', async () => {
    const { app, db, outbox } = server()
    const t = await pair(app)
    const s = await (await app.request('/api/session/start', { method: 'POST', ...auth(t) })).json() as { sessionId: number; picks: { id: number; sku: string }[] }
    const mug = s.picks.find(p => p.sku === 'MUG-BLU')!
    const short = (key: string) => app.request(`/api/picks/${mug.id}/short`, {
      method: 'POST', body: JSON.stringify({ found: 2 }),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, 'Idempotency-Key': key },
    })
    const count = (kind: string) => (db.prepare(`SELECT COUNT(*) n FROM outbox WHERE job LIKE ?`).get(`%"kind":"${kind}"%`) as { n: number }).n
    const first = await short('k-short')
    expect(first.status).toBe(200)
    // The server stopped after the short was saved but before its answer was: the saved answer is gone.
    db.prepare(`DELETE FROM actions`).run()
    const retry = await short('k-short')
    expect(retry.status).toBe(200)
    expect((await retry.json() as { result: { found: number } }).result.found).toBe(2)
    expect(count('short')).toBe(1)
    expect((db.prepare(`SELECT COUNT(*) n FROM notes`).get() as { n: number }).n).toBe(1)

    for (const p of s.picks.filter(p => p.sku !== 'MUG-BLU')) {
      await app.request(`/api/picks/${p.id}/toggle`, { method: 'POST', body: JSON.stringify({ to: 'picked' }), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` } })
    }
    // Finish waits for the picks to land in the Sheet.
    for (let i = 0; i < 50 && (await outbox.runOnce(1)) !== 'empty'; i++) { /* every queued write */ }
    const session = JSON.stringify({ sessionId: s.sessionId })
    expect((await app.request('/api/session/pack', { method: 'POST', body: session, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` } })).status).toBe(200)
    const finish = () => app.request('/api/session/finish', { method: 'POST', body: session, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}`, 'Idempotency-Key': 'k-finish' } })
    const done = await finish()
    expect(done.status).toBe(200)
    const summary = (await done.json() as { summary: unknown }).summary
    db.prepare(`DELETE FROM actions`).run()
    const again = await finish()
    expect(again.status).toBe(200)
    expect((await again.json() as { summary: unknown }).summary).toEqual(summary)
    expect(count('finish')).toBe(1)
  })

  it('never lets a repeated Start packing or Finish act on a later session', async () => {
    const { app, db, sheets, outbox } = server()
    const t = await pair(app)
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }
    const post = (path: string, body: unknown, key?: string) =>
      app.request(path, { method: 'POST', body: JSON.stringify(body), headers: key ? { ...headers, 'Idempotency-Key': key } : headers })
    type Session = { sessionId: number; picks: { id: number }[] }
    const pickAll = async (s: Session) => {
      for (const p of s.picks) expect((await post(`/api/picks/${p.id}/toggle`, { to: 'picked' })).status).toBe(200)
    }
    const drain = async () => {
      for (let i = 0; i < 50 && (await outbox.runOnce(1)) !== 'empty'; i++) { /* every queued write */ }
    }
    const now = async () => await (await app.request('/api/state', auth(t))).json() as { phase: string; sessionId: number | null }

    const a = await (await post('/api/session/start', {})).json() as Session
    await pickAll(a)
    await drain() // packing an order waits for its picks to land
    const packedA = await post('/api/session/pack', { sessionId: a.sessionId }, 'k-pack-a')
    expect(packedA.status).toBe(200)
    const firstOrder = (await packedA.json() as { orders: { id: number }[] }).orders[0]
    expect((await post(`/api/orders/${firstOrder.id}/packed`, {})).status).toBe(200)
    const finishA = await post('/api/session/finish', { sessionId: a.sessionId }, 'k-finish-a')
    expect(finishA.status).toBe(200)
    const summaryA = (await finishA.json() as { summary: { packed: number } }).summary
    expect(summaryA.packed).toBe(1)
    await drain()

    // The next session starts on a fresh copy of the orders.
    sheets.tabs = FakeSheets.sample().tabs
    const b = await (await post('/api/session/start', {})).json() as Session
    expect(b.sessionId).not.toBe(a.sessionId)
    await pickAll(b)

    // The server stopped before it saved the answers for session A, and those actions come again.
    db.prepare(`DELETE FROM actions`).run()
    const packAgain = await post('/api/session/pack', { sessionId: a.sessionId }, 'k-pack-a')
    expect(packAgain.status).toBe(200)
    expect(await now()).toMatchObject({ phase: 'picking', sessionId: b.sessionId })

    expect((await post('/api/session/pack', { sessionId: b.sessionId }, 'k-pack-b')).status).toBe(200)
    const finishAgain = await post('/api/session/finish', { sessionId: a.sessionId }, 'k-finish-a')
    expect(finishAgain.status).toBe(200)
    expect((await finishAgain.json() as { summary: unknown }).summary).toEqual(summaryA)
    expect(await now()).toMatchObject({ phase: 'packing', sessionId: b.sessionId })
    expect((db.prepare(`SELECT phase FROM sessions WHERE id = ?`).get(b.sessionId) as { phase: string }).phase).toBe('packing')
  })

  it('answers /health', async () => {
    const { app } = server()
    expect(await (await app.request('/health')).text()).toBe('ok')
  })
})
