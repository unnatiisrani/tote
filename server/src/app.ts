import { Hono, type Context } from 'hono'
import { cors } from 'hono/cors'
import { readSpokenCount, type Ai } from './ai.js'
import { log } from './log.js'
import type { ActionStore } from './actions.js'
import type { Pairing } from './pairing.js'
import { setupPage } from './setupPage.js'
import { sheetIdFromUrl, toSheetError } from './sheet/api.js'
import { SttUnavailable } from './stt.js'
import { ToteError, type Device, type Tote } from './tote.js'

export interface AppDeps {
  tote: Tote
  pairing: Pairing
  actions: ActionStore
  ai: Ai
  transcribe: (pcm: Uint8Array) => Promise<string>
  publicBaseUrl: string
  /** Single-sheet mode (dev only). */
  sheetId: string
  serviceAccountEmail: string
  /**
   * Demo mode: pairing gives the glasses a new demo shop of their own, with no Sheet to link,
   * and reset puts a demo Sheet's sample data back (false when there's no such Sheet).
   */
  demo?: { create(): Promise<{ shopId: number; title: string }>; reset(sheetId: string): boolean }
}

const MAX_PCM_BYTES = 16000 * 2 * 6 + 3200 // 6 seconds, plus a little slack

type Env = { Variables: { device: Device } }

export function createApp(deps: AppDeps) {
  const { tote, pairing } = deps
  const app = new Hono<Env>()
  app.use('*', cors())

  app.onError((err, c) => {
    if (err instanceof ToteError) {
      return c.json({ error: err.code, ...(err.lens ? { message: err.lens } : {}) }, err.status)
    }
    log.error('http.error', { path: c.req.path, error: String(err), stack: (err as Error)?.stack?.split('\n').slice(0, 4).join(' | ') })
    return c.json({ error: 'internal' }, 500)
  })

  app.get('/health', c => c.text('ok'))

  // ---------- pairing and setup ----------

  let singleShop: Promise<{ shopId: number; title: string }> | null = null
  const connectSingle = () => {
    singleShop ??= tote.connectSheet(deps.sheetId, false).catch(err => { singleShop = null; throw err })
    return singleShop
  }

  app.post('/api/pair/start', async c => {
    if (deps.demo) {
      try {
        const shop = await deps.demo.create()
        log.info('demo.paired', { shop: shop.shopId, title: shop.title })
        return c.json({ token: pairing.pairDirect(shop.shopId), sheetTitle: shop.title })
      } catch (err) {
        log.warn('demo.pair', { error: String(err) })
        return c.json({ error: 'demo_busy', message: 'Demo is busy. Retrying' }, 503)
      }
    }
    if (deps.sheetId) {
      try {
        const shop = await connectSingle()
        return c.json({ token: pairing.pairDirect(shop.shopId), sheetTitle: shop.title })
      } catch (err) {
        const e = toSheetError(err)
        log.warn('pair.single', { status: e.status, error: e.message })
        const message = e.status === 403 ? 'Share the Sheet with Tote again' : 'Sheet not reachable. Retrying'
        return c.json({ error: 'sheet', message }, 502)
      }
    }
    const p = pairing.start()
    return c.json({ ...p, setupUrl: `${deps.publicBaseUrl}/setup` })
  })

  app.get('/api/pair/status', c => {
    const id = Number(c.req.query('pairingId'))
    if (!Number.isInteger(id)) return c.json({ error: 'bad_request' }, 400)
    const res = pairing.status(id, c.req.header('x-pairing-secret') ?? '')
    if (!res) return c.json({ error: 'forbidden' }, 403)
    if (res.token) {
      const device = pairing.authenticate(res.token)
      const title = device ? tote.state(device).shop.sheetTitle : ''
      return c.json({ ...res, sheetTitle: title })
    }
    return c.json(res)
  })

  app.get('/setup', c => c.html(setupPage({ code: c.req.query('code') ?? '' })))

  app.post('/setup', async c => {
    const form = await c.req.parseBody()
    const code = String(form.code ?? '').trim().toUpperCase()
    const sheetUrl = String(form.sheetUrl ?? '').trim()
    const sample = form.sample === 'on' || form.sample === 'true' || form.sample === '1'
    const fail = (error: string, status: 400 | 403 | 502 = 400) => c.html(setupPage({ code, sheetUrl, sample, error }), status)
    if (!pairing.isUsable(code)) return fail('That code has expired or was already used. Double-tap on the glasses to close Tote, open it again, and use the new code.')
    const sheetId = sheetIdFromUrl(sheetUrl)
    if (!sheetId) return fail("That doesn't look like a Google Sheet link. Copy it from the browser's address bar.")
    let connected
    try {
      connected = await tote.connectSheet(sheetId, sample)
    } catch (err) {
      const e = toSheetError(err)
      log.warn('setup.sheet', { status: e.status, error: e.message })
      if (e.status === 403 || e.status === 404) {
        return fail(`Share the Sheet with ${deps.serviceAccountEmail || 'the Tote service account'} as Editor, then try again.`, 403)
      }
      return fail('Google Sheets is not reachable right now. Try again in a minute.', 502)
    }
    if (!pairing.complete(code, connected.shopId)) return fail('That code has expired or was already used.')
    log.info('setup.paired', { shop: connected.shopId, seeded: connected.seeded })
    return c.html(setupPage({ done: { title: connected.title, seeded: connected.seeded } }))
  })

  // ---------- glasses API ----------

  const api = new Hono<Env>()
  api.use('*', async (c, next) => {
    if (c.req.path.startsWith('/api/pair/')) return next()
    const auth = c.req.header('authorization') ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const device = pairing.authenticate(token)
    if (!device) return c.json({ error: 'unauthorized' }, 401)
    c.set('device', device)
    await next()
  })

  // Idempotency: the glasses send one Idempotency-Key per user action and reuse it on
  // retries, so a repeated request gets the saved answer instead of acting twice. This saves
  // the exact HTTP answer. Tote also saves a receipt in the same transaction as the change, so a
  // repeat still acts once when the server stopped before this answer was saved.
  const inflight = new Map<string, Promise<{ status: number; body: string }>>()
  api.use('*', async (c, next) => {
    const key = c.req.header('idempotency-key')
    if (c.req.method !== 'POST' || !key || c.req.path.startsWith('/api/voice/')) return next()
    const device = c.get('device')
    if (!device) return next()
    const saved = deps.actions.get(device.id, key)
    const replay = (r: { status: number; body: string }) => new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } })
    if (saved) return replay(saved)
    const slot = `${device.id}:${key}`
    const running = inflight.get(slot)
    if (running) return replay(await running)
    let resolve!: (r: { status: number; body: string }) => void
    inflight.set(slot, new Promise(r => { resolve = r }))
    try {
      await next()
      const body = await c.res.clone().text()
      const out = { status: c.res.status, body }
      // Only successes are kept. Every error is raised before anything changes, and some
      // (writes pending, another picker) clear up, so a retry should run again.
      if (c.res.status >= 200 && c.res.status < 300) deps.actions.save(device.id, key, out)
      resolve(out)
    } catch (err) {
      resolve({ status: 500, body: JSON.stringify({ error: 'internal' }) })
      throw err
    } finally {
      inflight.delete(slot)
    }
  })

  const dev = (c: Context<Env>) => c.get('device')
  const idParam = (c: Context<Env>) => {
    const id = Number(c.req.param('id'))
    if (!Number.isInteger(id)) throw new ToteError(400, 'bad_id')
    return id
  }
  const jsonBody = async (c: Context<Env>): Promise<Record<string, unknown>> => {
    try { return await c.req.json() } catch { return {} }
  }

  api.get('/state', async c => {
    try {
      return c.json(await tote.readyState(dev(c)))
    } catch (err) {
      if (err instanceof ToteError && err.lens) {
        // The Sheet can't be read for the ready screen: show the state with the notice.
        return c.json({ ...tote.state(dev(c)), notice: err.lens })
      }
      throw err
    }
  })
  // The action's key also goes to Tote, which saves a receipt with the change it makes.
  const keyOf = (c: Context<Env>) => c.req.header('idempotency-key') || undefined
  api.post('/session/start', async c => c.json(await tote.startSession(dev(c), keyOf(c))))
  // Demo mode: the paired glasses put their shop's sample data back. The public pages only show it.
  api.post('/demo/reset', async c => {
    if (!deps.demo) return c.json({ error: 'not_found' }, 404)
    const demo = deps.demo
    return c.json(await tote.resetSample(dev(c), id => demo.reset(id)))
  })
  api.post('/picks/:id/toggle', async c => {
    const body = await jsonBody(c)
    const to = body.to === 'picked' || body.to === 'open' ? body.to : undefined
    return c.json(tote.togglePick(dev(c), idParam(c), to, keyOf(c)))
  })
  api.post('/picks/:id/short', async c => {
    const body = await jsonBody(c)
    return c.json(tote.shortPick(dev(c), idParam(c), Number(body.found), keyOf(c)))
  })
  api.post('/voice/count', async c => {
    const pick = tote.pickForVoice(dev(c), Number(c.req.query('pickId')))
    const buf = new Uint8Array(await c.req.arrayBuffer())
    if (buf.byteLength > MAX_PCM_BYTES) return c.json({ error: 'too_long' }, 413)
    if (buf.byteLength < 3200) return c.json({ transcript: '', understood: false, count: 0 })
    let transcript = ''
    try {
      transcript = await deps.transcribe(buf)
    } catch (err) {
      log.warn('voice.stt', { error: String(err) })
      if (err instanceof SttUnavailable) return c.json({ error: 'stt_unavailable', message: 'Mic not available. Scroll instead' }, 503)
      return c.json({ transcript: '', understood: false, count: 0 })
    }
    const res = await readSpokenCount(deps.ai, pick.item, pick.need, transcript)
    log.info('voice.count', { pick: pick.id, understood: res.understood, count: res.count, bytes: buf.byteLength })
    return c.json({ transcript, ...res })
  })
  // Start packing and Finish name their session, so a late repeat can't act on a newer one.
  const sessionParam = async (c: Context<Env>) => {
    const body = await jsonBody(c)
    // Glasses builds before this rule send no session. Acting for them could hit a later
    // session, so they're told to update (the server and the glasses app update together).
    if (body.sessionId === undefined) throw new ToteError(400, 'update_required', 'Update Tote, then reopen it')
    const id = Number(body.sessionId)
    if (!Number.isInteger(id)) throw new ToteError(400, 'bad_session')
    return id
  }
  api.post('/session/pack', async c => c.json(tote.startPacking(dev(c), await sessionParam(c), keyOf(c))))
  // Packing an order and deciding its note wait a moment for that order's picks to land first.
  api.post('/orders/:id/packed', async c => {
    const id = idParam(c)
    await tote.settleOrder(dev(c), { orderId: id })
    return c.json(tote.orderPacked(dev(c), id, keyOf(c)))
  })
  for (const [path, decision] of [['approve', 'approved'], ['skip', 'skipped']] as const) {
    api.post(`/notes/:id/${path}`, async c => {
      const id = idParam(c)
      await tote.settleOrder(dev(c), { noteId: id })
      return c.json(tote.decideNote(dev(c), id, decision, keyOf(c)))
    })
  }
  api.post('/session/finish', async c => c.json(await tote.finish(dev(c), await sessionParam(c), keyOf(c))))

  app.route('/api', api)
  return app
}
