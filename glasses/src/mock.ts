// DEV ONLY. A fake Tote server on the spec's sample data, for driving every screen in the
// simulator before the real server is up. main.ts imports it only under import.meta.env.DEV,
// so it never reaches dist/. Open the app with ?mock=1, ?mock=pair or ?mock=edge.
import type { NoteView, OrderView, PickView, ShortResult, StateResponse, Summary } from './api-types'
import type { FetchLike } from './api'

interface StockItem { sku: string; item: string; shelf: string; onHand: number; reorderAt: number }
interface Row { date: string; order: string; customer: string; sku: string; qty: number }

const STOCK: StockItem[] = [
  { sku: 'BAG-JUT', item: 'Jute tote bag', shelf: 'A2', onHand: 4, reorderAt: 3 },
  { sku: 'TWL-STR', item: 'Striped tea towel', shelf: 'A4', onHand: 9, reorderAt: 5 },
  { sku: 'CST-CRK', item: 'Cork coaster set', shelf: 'A10', onHand: 15, reorderAt: 6 },
  { sku: 'MUG-BLU', item: 'Blue mug', shelf: 'B2', onHand: 5, reorderAt: 3 },
  { sku: 'MUG-WHT', item: 'White mug', shelf: 'B3', onHand: 12, reorderAt: 4 },
  { sku: 'BWL-TEA', item: 'Tea bowl', shelf: 'B10', onHand: 6, reorderAt: 2 },
  { sku: 'CDL-SND', item: 'Sandalwood candle', shelf: 'C1', onHand: 7, reorderAt: 3 },
  { sku: 'PLT-SML', item: 'Small plate', shelf: 'C3', onHand: 10, reorderAt: 4 },
]

const ROWS: Row[] = [
  { date: '2026-11-28', order: '#1041', customer: 'Meera Iyer', sku: 'MUG-BLU', qty: 1 },
  { date: '2026-11-28', order: '#1041', customer: 'Meera Iyer', sku: 'TWL-STR', qty: 2 },
  { date: '2026-11-28', order: '#1042', customer: 'Rohan Das', sku: 'CDL-SND', qty: 1 },
  { date: '2026-11-28', order: '#1042', customer: 'Rohan Das', sku: 'CST-CRK', qty: 1 },
  { date: '2026-11-29', order: '#1043', customer: 'Ananya Rao', sku: 'MUG-BLU', qty: 2 },
  { date: '2026-11-29', order: '#1043', customer: 'Ananya Rao', sku: 'BWL-TEA', qty: 1 },
  { date: '2026-11-29', order: '#1044', customer: 'Kabir Shah', sku: 'BAG-JUT', qty: 2 },
  { date: '2026-11-29', order: '#1045', customer: 'Isha Menon', sku: 'MUG-WHT', qty: 2 },
  { date: '2026-11-29', order: '#1045', customer: 'Isha Menon', sku: 'PLT-SML', qty: 2 },
  { date: '2026-11-29', order: '#1045', customer: 'Isha Menon', sku: 'CST-CRK', qty: 1 },
  { date: '2026-11-29', order: '#1046', customer: 'Dev Kapoor', sku: 'CDL-SND', qty: 1 },
  { date: '2026-11-29', order: '#1046', customer: 'Dev Kapoor', sku: 'BAG-JUT', qty: 1 },
]

// Extra rows for ?mock=edge: a pick for five orders, a low Sheet count, unknown SKUs, and
// #1050 with ten lines, more than one packing page holds.
const EDGE_ROWS: Row[] = [
  { date: '2026-11-29', order: '#1047', customer: 'Zoya Ali', sku: 'MUG-WHT', qty: 1 },
  { date: '2026-11-29', order: '#1048', customer: 'Arjun Nair', sku: 'MUG-WHT', qty: 1 },
  { date: '2026-11-29', order: '#1049', customer: 'Tara Sen', sku: 'MUG-WHT', qty: 1 },
  { date: '2026-11-29', order: '#1049', customer: 'Tara Sen', sku: 'KEY-RNG', qty: 1 },
  ...['BAG-JUT', 'TWL-STR', 'CST-CRK', 'MUG-BLU', 'MUG-WHT', 'BWL-TEA', 'CDL-SND', 'PLT-SML', 'KEY-RNG', 'TAG-GFT']
    .map(sku => ({ date: '2026-11-29', order: '#1050', customer: 'Neel Roy', sku, qty: 1 })),
]

interface Line { orderId: number; pickId: number; qty: number; got: number }

export function createMockFetch(mode: string): FetchLike {
  const edge = mode === 'edge'
  const stock = STOCK.map(s => ({ ...s, onHand: edge && s.sku === 'MUG-WHT' ? 2 : s.onHand }))
  const rows = edge ? [...ROWS, ...EDGE_ROWS] : ROWS
  let version = 0
  let phase: StateResponse['phase'] = 'ready'
  let picks: PickView[] = []
  let orders: (OrderView & { customer: string })[] = []
  let lines: Line[] = []
  let notes: NoteView[] = []
  let pairPolls = 0
  let summary: Summary | null = null

  function build(): void {
    const orderNos = [...new Set(rows.map(r => r.order))]
    orders = orderNos.map((no, i) => {
      const r = rows.find(x => x.order === no)!
      return { id: i + 1, orderNo: no, first: r.customer.split(' ')[0], customer: r.customer, status: 'open', isShort: false, lines: [], noteId: null }
    })
    const skus = [...new Set(rows.map(r => r.sku))]
    const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
    const built = skus.map(sku => {
      const st = stock.find(s => s.sku === sku)
      const need = rows.filter(r => r.sku === sku).reduce((n, r) => n + r.qty, 0)
      const onHand = st ? st.onHand : null
      return {
        sku, item: st?.item ?? sku, shelf: st?.shelf ?? '?', need, found: null, status: 'open' as const,
        sheetOnHand: onHand, known: !!st, shortDefault: onHand !== null && onHand < need ? onHand : need - 1, orders: [],
      }
    })
    built.sort((a, b) => (a.known !== b.known ? (a.known ? -1 : 1) : coll.compare(a.shelf, b.shelf)))
    picks = built.map((p, i) => ({ ...p, id: i + 1 }))
    lines = rows.map(r => ({
      orderId: orders.find(o => o.orderNo === r.order)!.id,
      pickId: picks.find(p => p.sku === r.sku)!.id,
      qty: r.qty,
      got: 0,
    }))
    notes = []
    summary = null
  }

  function state(): StateResponse {
    const outPicks = picks.map(p => ({
      ...p,
      orders: lines.filter(l => l.pickId === p.id).map(l => ({ orderNo: orders.find(o => o.id === l.orderId)!.orderNo, qty: l.qty, got: l.got })),
    }))
    const outOrders = orders.map(o => {
      const ls = lines.filter(l => l.orderId === o.id)
      const isShort = ls.some(l => picks.find(p => p.id === l.pickId)!.status === 'short' && l.got < l.qty)
      return {
        id: o.id, orderNo: o.orderNo, first: o.first, status: o.status, isShort,
        noteId: notes.find(n => n.orderId === o.id)?.id ?? null,
        lines: ls.map(l => {
          const p = picks.find(x => x.id === l.pickId)!
          const picked = p.status === 'open' ? 0 : l.got
          return { item: p.item, qty: l.qty, picked, short: p.status === 'short' ? l.qty - l.got : 0 }
        }),
      }
    })
    const units = rows.reduce((n, r) => n + r.qty, 0)
    return {
      version, phase, sessionId: phase === 'ready' ? null : 1,
      shop: { name: 'Clay & Co.', sheetTitle: 'Clay & Co. stock' },
      counts: {
        picks: picks.length, picksDone: picks.filter(p => p.status !== 'open').length,
        picksOpen: picks.filter(p => p.status === 'open').length,
        orders: orders.length, ordersHandled: orders.filter(o => o.status !== 'open').length,
      },
      preview: phase === 'ready'
        ? { orders: new Set(rows.map(r => r.order)).size, units, picks: new Set(rows.map(r => r.sku)).size, oldest: { orderNo: '#1041', label: 'yesterday' } }
        : null,
      picks: phase === 'ready' ? [] : outPicks,
      orders: phase === 'ready' ? [] : outOrders,
      notes, summary, notice: null, unsaved: { waiting: 0, oldestAgeSec: 0 },
    }
  }

  function draft(orderId: number): void {
    const o = orders.find(x => x.id === orderId)!
    const missing = lines
      .filter(l => l.orderId === orderId && l.got < l.qty && picks.find(p => p.id === l.pickId)!.status === 'short')
      .map(l => `${picks.find(p => p.id === l.pickId)!.item} (${l.qty - l.got})`)
    let note = notes.find(n => n.orderId === orderId)
    if (!note) {
      note = { id: notes.length + 1, orderId, orderNo: o.orderNo, message: '', status: 'drafting', source: null }
      notes.push(note)
    } else if (note.status === 'approved') return
    note.status = 'drafting'
    note.message = ''
    const n = note
    setTimeout(() => {
      n.message = `Hi ${o.first}, part of order ${o.orderNo} is out of stock: ${missing.join(', ')}. The rest ships today. We can send it within 5 days or refund it. Which would you like?`
      n.status = 'ready'
      n.source = 'fallback'
      version++
    }, 2500)
  }

  function short(pickId: number, found: number): ShortResult {
    const p = picks.find(x => x.id === pickId)!
    p.status = 'short'
    p.found = found
    let left = found
    const res: ShortResult = { item: p.item, found, need: p.need, orders: [], drafting: [] }
    for (const l of lines.filter(x => x.pickId === pickId)) {
      l.got = Math.min(l.qty, left)
      left -= l.got
      const o = orders.find(x => x.id === l.orderId)!
      res.orders.push({ orderNo: o.orderNo, got: l.got, qty: l.qty })
      if (l.got < l.qty) {
        res.drafting.push(o.orderNo)
        draft(o.id)
      }
    }
    return res
  }

  function finish(): Summary {
    const packed = orders.filter(o => o.status === 'packed').length
    const shortN = orders.filter(o => o.status === 'short').length
    const unitsNeeded = lines.reduce((n, l) => n + l.qty, 0)
    const unitsPicked = lines.reduce((n, l) => n + (picks.find(p => p.id === l.pickId)!.status === 'open' ? 0 : l.got), 0)
    const reorder = picks
      .filter(p => p.known && p.status !== 'open')
      .filter(p => {
        const st = stock.find(s => s.sku === p.sku)!
        const left = p.status === 'short' ? 0 : st.onHand - p.need
        return left <= st.reorderAt
      })
      .map(p => p.item)
    return { packed, short: shortN, unitsPicked, unitsNeeded, notesReady: notes.filter(n => n.status === 'approved').length, reorder }
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  return async (url, init) => {
    await new Promise(r => setTimeout(r, 120))
    const u = new URL(url)
    const path = u.pathname
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
    const id = Number(path.split('/')[3])

    if (path === '/api/pair/start') {
      if (mode !== 'pair') return json({ token: 'mock-token', sheetTitle: 'Clay & Co. stock' })
      pairPolls = 0
      return json({ pairingId: 'p1', pairingSecret: 'mock-secret', code: '4F7K2Q', expiresAt: Date.now() + 10 * 60000, setupUrl: 'https://tote-demo-long-subdomain-name.trycloudflare.com/setup' })
    }
    if (path === '/api/pair/status') {
      if ((init.headers as Record<string, string> | undefined)?.['X-Pairing-Secret'] !== 'mock-secret') return json({ error: 'forbidden' }, 403)
      pairPolls++
      return json(pairPolls >= 4 ? { status: 'paired', token: 'mock-token', sheetTitle: 'Clay & Co. stock' } : { status: 'waiting' })
    }
    if (!init.headers || !(init.headers as Record<string, string>).Authorization) return json({ error: 'unauthorized' }, 401)

    if (path === '/api/state') return json(state())
    if (path === '/api/session/start' && method === 'POST') {
      if (phase === 'ready' || phase === 'done') {
        build()
        phase = 'picking'
      }
      version++
      return json(state())
    }
    if (path.endsWith('/toggle')) {
      const p = picks.find(x => x.id === id)!
      if (p.status === 'short') return json({ error: 'short', message: 'Hold to change the count' }, 409)
      p.status = body.to === 'open' ? 'open' : 'picked'
      for (const l of lines.filter(x => x.pickId === id)) l.got = p.status === 'picked' ? l.qty : 0
      version++
      return json(state())
    }
    if (path.endsWith('/short')) {
      const result = short(id, Number(body.found))
      version++
      return json({ ...state(), result })
    }
    if (path === '/api/voice/count') return json({ transcript: 'only two', understood: true, count: 2 })
    if (path === '/api/session/pack') {
      const open = picks.filter(p => p.status === 'open').length
      if (open) return json({ error: 'open_picks', open, message: `Start packing · ${open} open` }, 409)
      phase = 'packing'
      version++
      return json(state())
    }
    if (path.endsWith('/packed')) {
      const o = orders.find(x => x.id === id)!
      const s = state().orders.find(x => x.id === id)!
      const picked = s.lines.reduce((n, l) => n + l.picked, 0)
      o.status = s.isShort || picked === 0 ? 'short' : 'packed'
      version++
      return json(state())
    }
    if (path.endsWith('/approve') || path.endsWith('/skip')) {
      const n = notes.find(x => x.id === id)!
      n.status = path.endsWith('/approve') ? 'approved' : 'skipped'
      version++
      return json(state())
    }
    if (path === '/api/session/finish') {
      summary = finish()
      phase = 'done'
      version++
      return json({ summary, state: state() })
    }
    return json({ error: 'not_found' }, 404)
  }
}
