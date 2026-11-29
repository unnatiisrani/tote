import { describe, expect, it } from 'vitest'
import type { Ai } from '../src/ai.js'
import { ActionStore } from '../src/actions.js'
import { createApp } from '../src/app.js'
import { openDb } from '../src/db.js'
import { Outbox } from '../src/outbox.js'
import { CODE_TTL_MS, Pairing } from '../src/pairing.js'
import { SheetError } from '../src/sheet/api.js'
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
  return { app, clock, sheets, db }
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
    const s = await (await app.request('/api/session/start', { method: 'POST', ...auth(t) })).json() as { picks: { id: number; sku: string }[] }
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
    const pack = await app.request('/api/session/pack', { method: 'POST', ...auth(t) })
    expect(pack.status).toBe(409)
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
    const d = await post('confirm-3', 1) // the same count again changes nothing
    expect(d.status).toBe(200)
    expect(shortJobs()).toBe(2)
  })

  it('does not repeat a short or a finish when the server stopped before saving the answer', async () => {
    const { app, db } = server()
    const t = await pair(app)
    const s = await (await app.request('/api/session/start', { method: 'POST', ...auth(t) })).json() as { picks: { id: number; sku: string }[] }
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
    expect((await app.request('/api/session/pack', { method: 'POST', ...auth(t) })).status).toBe(200)
    const finish = () => app.request('/api/session/finish', { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Idempotency-Key': 'k-finish' } })
    const done = await finish()
    expect(done.status).toBe(200)
    const summary = (await done.json() as { summary: unknown }).summary
    db.prepare(`DELETE FROM actions`).run()
    const again = await finish()
    expect(again.status).toBe(200)
    expect((await again.json() as { summary: unknown }).summary).toEqual(summary)
    expect(count('finish')).toBe(1)
  })

  it('answers /health', async () => {
    const { app } = server()
    expect(await (await app.request('/health')).text()).toBe('ok')
  })
})
