// The glasses app against a scripted server: no bridge, no simulator. Answers are released by
// hand, so a test can make one arrive late, after the server has moved on.
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { afterEach, describe, expect, it } from 'vitest'
import type { PickView, StateResponse } from '../src/api-types'
import { Api, type FetchLike } from '../src/api'
import { App } from '../src/app'
import type { Lens } from '../src/lens'

/** What the app last put on the lens. */
class FakeLens {
  header = ''
  body = ''
  show(header: string, bodyLines: string[]) {
    this.header = header
    this.body = bodyLines.join('\n')
  }
  current() {
    return { header: this.header, body: this.body }
  }
}

const bridge = {
  getLocalStorage: async () => 'device-token',
  setLocalStorage: async () => true,
  shutDownPageContainer: async () => true,
} as unknown as EvenAppBridge

function pick(id: number, item: string, status: PickView['status']): PickView {
  return {
    id, sku: `SKU-${id}`, item, shelf: `A${id}`, need: 1, found: null, status, held: false,
    sheetOnHand: 5, known: true, shortDefault: 0, orders: [{ orderNo: `#10${40 + id}`, qty: 1, got: status === 'picked' ? 1 : 0 }],
  }
}

function state(sessionId: number | null, phase: 'ready' | 'picking' | 'packing', version: number, picks: PickView[], packed = false): StateResponse {
  const done = picks.filter(p => p.status !== 'open').length
  return {
    version, phase, sessionId,
    shop: { name: 'Clay & Co.', sheetTitle: 'Tote sample' },
    counts: { picks: picks.length, picksDone: done, picksOpen: picks.length - done, orders: picks.length, ordersHandled: 0 },
    preview: null,
    picks,
    orders: picks.map(p => ({
      id: p.id, orderNo: p.orders[0].orderNo, first: 'Asha', status: packed ? 'packed' as const : 'open' as const, held: false, isShort: false,
      lines: [{ item: p.item, qty: 1, picked: p.status === 'picked' ? 1 : 0, short: 0 }], noteId: null,
    })),
    notes: [],
    summary: null,
    notice: null,
    unsaved: { waiting: 0, oldestAgeSec: 0 },
  } as StateResponse
}

type Route = () => unknown | Promise<unknown>

/** Answers each "METHOD /path" with its route's JSON, when the route's promise settles. */
function server(routes: Record<string, Route>) {
  const calls: string[] = []
  const fetcher: FetchLike = async (url, init) => {
    const route = `${init.method ?? 'GET'} ${new URL(url).pathname}`
    calls.push(route)
    const handler = routes[route]
    if (!handler) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })
    return new Response(JSON.stringify(await handler()), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetcher, calls }
}

/** Lets pending answers and their handlers run. */
async function until(ok: () => boolean, what: string) {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 1))
  if (!ok()) throw new Error(`timed out waiting for ${what}`)
}

// The app's private parts, for driving gestures and reading where it is.
type Inside = { screen: { kind: string }; state: StateResponse | null; onGesture(g: string): void; pollOnce(): Promise<void> }
const inside = (app: App) => app as unknown as Inside

let running: App | null = null
afterEach(() => {
  running?.cleanup()
  running = null
})

describe('glasses app', () => {
  it("stays on a newer session when the older session's Pack answer arrives late, from the server's cache", async () => {
    const oldPicked = [pick(1, 'Blue mug', 'picked'), pick(2, 'Jute tote bag', 'picked')]
    const s1 = state(1, 'picking', 4, oldPicked)
    // Session 1's Pack, as the server saved it: a repeat of the request gets this same answer.
    const s1Packing = state(1, 'packing', 5, oldPicked)
    const s2 = state(2, 'picking', 1, [pick(3, 'Sand candle', 'open'), pick(4, 'Tea bowl', 'open')])
    let now = s1
    let answerPack: ((v: unknown) => void) | null = null
    const { fetcher, calls } = server({
      'GET /api/state': () => now,
      'POST /api/session/start': () => now,
      'POST /api/session/pack': () => new Promise(resolve => { answerPack = resolve }),
    })
    const lens = new FakeLens()
    const app = new App(bridge, lens as unknown as Lens, new Api(fetcher))
    running = app
    const a = inside(app)

    await app.start()
    expect(a.screen.kind).toBe('ready')
    a.onGesture('tap') // resume session 1
    await until(() => a.screen.kind === 'picking', 'picking')
    expect(lens.header).toMatch(/^PICKING/)

    // Every pick is done, so the cursor is on Start packing. Its answer is slow.
    a.onGesture('tap')
    await until(() => answerPack !== null, 'the Pack request')
    expect(calls).toContain('POST /api/session/pack')

    // Meanwhile the server has moved on to session 2, still picking, and a poll brings it.
    now = s2
    await a.pollOnce()
    expect(a.state?.sessionId).toBe(2)
    expect(a.screen.kind).toBe('picking')

    // Then session 1's saved Pack answer arrives.
    answerPack!(s1Packing)
    await new Promise(r => setTimeout(r, 20))

    expect(a.screen.kind).toBe('picking')
    expect(a.state?.sessionId).toBe(2)
    expect(a.state?.phase).toBe('picking')
    expect(lens.header).toMatch(/^PICKING/)
    expect(lens.body).toContain('Sand candle')
    expect(lens.body).not.toContain('Blue mug')
  })

  it('shows writes still on their way to the Sheet as soon as Finish answers', async () => {
    const picks = [pick(1, 'Blue mug', 'picked'), pick(2, 'Jute tote bag', 'picked')]
    const packing = state(1, 'packing', 9, picks, true)
    const summary = { packed: 2, short: 0, unitsPicked: 2, unitsNeeded: 2, notesReady: 0, reorder: [] }
    // Finish answered before its write landed: the seller mustn't sort the Sheet yet.
    const after = { ...state(null, 'ready', 0, []), unsaved: { waiting: 2, oldestAgeSec: 0 }, lastSummary: summary }
    let now: StateResponse = packing
    const { fetcher, calls } = server({
      'GET /api/state': () => now,
      'POST /api/session/start': () => now,
      'POST /api/session/finish': () => {
        now = after
        return { summary, state: after }
      },
    })
    const lens = new FakeLens()
    const app = new App(bridge, lens as unknown as Lens, new Api(fetcher))
    running = app
    const a = inside(app)

    await app.start()
    a.onGesture('tap') // resume: every order is packed, so the cursor is on Finish
    await until(() => a.screen.kind === 'packing', 'packing')
    a.onGesture('tap')
    await until(() => a.screen.kind === 'finished', 'the finished screen')
    expect(calls).toContain('POST /api/session/finish')
    expect(lens.header).toBe('Sheet: 2 changes waiting')
    expect(lens.body).toContain('Picked 2 of 2 units')
  })

  it('offers to reset a demo shop once every order is done', async () => {
    const demo = (orders: number): StateResponse => ({
      ...state(null, 'ready', 0, []),
      shop: { name: 'Demo shop K7QZ', sheetTitle: 'Tote demo K7QZ', demo: true },
      preview: orders ? { orders, units: 17, picks: 8, oldest: { orderNo: '#1041', label: 'yesterday' } } : { orders: 0, units: 0, picks: 0, oldest: null },
    })
    let now = demo(0)
    const { fetcher, calls } = server({
      'GET /api/state': () => now,
      'POST /api/demo/reset': () => {
        now = demo(6)
        return now
      },
    })
    const lens = new FakeLens()
    const app = new App(bridge, lens as unknown as Lens, new Api(fetcher))
    running = app
    const a = inside(app)

    await app.start()
    expect(lens.body).toContain('No open orders in the Sheet.')
    expect(lens.body).toContain('Tap to reset the sample shop')
    a.onGesture('tap')
    await until(() => lens.body.includes('Sample shop reset'), 'the reset')
    expect(calls.filter(c => c === 'POST /api/demo/reset')).toHaveLength(1)
    expect(lens.body).toContain('6 orders')
    expect(lens.body).toContain('Tap to start picking')
  })
})
