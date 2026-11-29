// Demo mode (DEMO_MODE=1), for the hosted try-it server: every pair of glasses that pairs gets
// its own in-memory copy of the sample shop. No Google account and no Sheet sharing. A web page
// shows each demo shop's tabs live, so you can watch the glasses write to them.

import { randomInt } from 'node:crypto'
import type { Hono } from 'hono'
import type { Ai } from './ai.js'
import type { DB } from './db.js'
import { fallbackNote, type NoteInput } from './domain/text.js'
import { log } from './log.js'
import { SheetError, type Cell, type Commit, type Grid, type SheetsApi } from './sheet/api.js'
import { MemorySheets } from './sheet/memory.js'
import { TABS } from './sheet/schema.js'

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const DAY_MS = 86400000

export interface DemoShop { code: string; sheetId: string; createdAt: number; sheet: MemorySheets }

/** The server's local date, as the sample Sheet writes it: 2026-11-29. */
const isoDay = (t: number) => new Date(t - new Date(t).getTimezoneOffset() * 60000).toISOString().slice(0, 10)

/** The sample shop, named for its code, with its first two orders from yesterday and the rest from today. */
function demoSheet(code: string, now: number): MemorySheets {
  const sheet = MemorySheets.sample()
  sheet.title = `Tote demo ${code}`
  for (const row of sheet.rows(TABS.setup)) if (row[0] === 'Shop name') row[1] = `Demo shop ${code}`
  // The sample's oldest orders become yesterday's and the rest today's, so the lens reads naturally.
  const date = sheet.col(TABS.orders, 'Date')
  const orders = sheet.rows(TABS.orders)
  const oldest = orders[0]?.[date]
  for (const row of orders) row[date] = isoDay(row[date] === oldest ? now - DAY_MS : now)
  return sheet
}

/** Routes each Sheets call to the demo shop whose Sheet it names. */
export class DemoSheets implements SheetsApi {
  readonly shops = new Map<string, DemoShop>()

  constructor(private max = 2000, private now = () => Date.now()) {}

  /** A new demo shop. taken says whether the database already has a shop with that Sheet id. */
  create(taken: (sheetId: string) => boolean = () => false): DemoShop {
    if (this.shops.size >= this.max) throw new SheetError('The demo is full', 503, true)
    let code: string
    do code = Array.from({ length: 4 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('')
    while (this.shops.has(`demo-${code}`) || taken(`demo-${code}`))
    const shop = { code, sheetId: `demo-${code}`, createdAt: this.now(), sheet: demoSheet(code, this.now()) }
    this.shops.set(shop.sheetId, shop)
    return shop
  }

  byCode(code: string): DemoShop | undefined {
    return this.shops.get(`demo-${code.trim().toUpperCase()}`)
  }

  /** Puts the sample data back, for another run. */
  reset(shop: DemoShop) {
    shop.sheet.tabs = demoSheet(shop.code, this.now()).tabs
    shop.sheet.fences.clear()
  }

  private sheet(id: string): MemorySheets {
    const shop = this.shops.get(id)
    if (!shop) throw new SheetError(`Requested entity was not found: ${id}`, 404, false)
    // MemorySheets records every call for the tests; a long-running demo doesn't need them.
    if (shop.sheet.calls.length > 100) shop.sheet.calls.splice(0)
    return shop.sheet
  }

  meta(id: string) { return this.sheet(id).meta() }
  batchGet(id: string, ranges: string[]) { return this.sheet(id).batchGet(id, ranges) }
  batchUpdate(id: string, data: { range: string; values: Grid }[]) { return this.sheet(id).batchUpdate(id, data) }
  append(id: string, tab: string, rows: Grid) { return this.sheet(id).append(id, tab, rows) }
  addTabs(id: string, titles: string[]) { return this.sheet(id).addTabs(id, titles) }
  commit(id: string, change: Commit) { return this.sheet(id).commit(id, change) }
  fenceValue(id: string, fence: number) { return this.sheet(id).fenceValue(id, fence) }
  clearFences(id: string, ids: number[]) { return this.sheet(id).clearFences(id, ids) }
}

/**
 * Caps Claude calls on a public server, so a busy demo can't run up the API bill. Past the cap a
 * note falls back to the plain template and a spoken count needs a number the rules can read.
 */
export class CappedAi implements Ai {
  private calls: number[] = []

  constructor(private inner: Ai, readonly perHour: number, readonly perDay: number, private now = () => Date.now()) {}

  private allow(what: string): boolean {
    const t = this.now()
    this.calls = this.calls.filter(c => t - c < DAY_MS)
    const lastHour = this.calls.filter(c => t - c < 3600000).length
    if (this.calls.length >= this.perDay || lastHour >= this.perHour) {
      log.warn('claude.cap', { what, lastHour, lastDay: this.calls.length })
      return false
    }
    this.calls.push(t)
    return true
  }

  async draftNote(input: NoteInput) {
    if (!this.allow('note')) return { message: fallbackNote(input), source: 'fallback' as const }
    return this.inner.draftNote(input)
  }

  async readCount(input: { item: string; needed: number; transcript: string }) {
    if (!this.allow('count')) return { understood: false, count: 0 }
    return this.inner.readCount(input)
  }
}

/** At most this many new demo shops a minute, across everyone. */
export class Throttle {
  private times: number[] = []
  constructor(private perMinute: number, private now = () => Date.now()) {}
  take(): boolean {
    const t = this.now()
    this.times = this.times.filter(x => t - x < 60000)
    if (this.times.length >= this.perMinute) return false
    this.times.push(t)
    return true
  }
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!))

const TAB_ORDER = [TABS.orders, TABS.stock, TABS.messages, TABS.log, TABS.reorder, TABS.setup]

function ago(ms: number): string {
  const m = Math.floor(ms / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`
}

const STYLE = `
  :root { color-scheme: light dark; --line: #8884; --mark: #f5c51855; --accent: #1a7f37; }
  body { font: 15px/1.45 -apple-system, system-ui, sans-serif; margin: 0 auto; padding: 20px; max-width: 1100px; }
  h1 { font-size: 24px; margin: 4px 0 8px; } h2 { font-size: 17px; margin: 22px 0 8px; }
  a { color: inherit; } p { margin: 8px 0; } .dim { opacity: .7; } code, pre { font-family: ui-monospace, monospace; font-size: 13px; }
  pre { background: #8881; padding: 10px 12px; border-radius: 8px; overflow-x: auto; }
  table { border-collapse: collapse; font-size: 13px; min-width: 50%; }
  th, td { border: 1px solid var(--line); padding: 4px 8px; text-align: left; white-space: nowrap; max-width: 420px; overflow: hidden; text-overflow: ellipsis; }
  th { background: #8882; } td.changed { background: var(--mark); transition: background 2s; }
  .tabs { display: flex; flex-wrap: wrap; gap: 24px; } .tab { overflow-x: auto; max-width: 100%; }
  .shops a { display: inline-block; margin: 0 10px 8px 0; padding: 6px 10px; border: 1px solid var(--line); border-radius: 8px; text-decoration: none; }
  button { font: inherit; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--line); background: #8881; cursor: pointer; }
  .steps li { margin-bottom: 8px; } img.qr { width: 180px; height: 180px; image-rendering: pixelated; background: #fff; padding: 8px; border-radius: 8px; }
`

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`
}

export interface DemoRoutes {
  sheets: DemoSheets
  db: DB
  /** The address of the glasses web app on this server, such as https://…/app/ */
  appUrl: string
  /** True when a QR code image of appUrl is served at /qr.png */
  hasQr: boolean
  now?: () => number
}

/** The landing page, each demo shop's live view, and its reset button. */
export function mountDemo(app: Hono<any>, d: DemoRoutes) {
  const now = d.now ?? (() => Date.now())
  const shopIdOf = (shop: DemoShop) =>
    (d.db.prepare(`SELECT id FROM shops WHERE sheet_id = ?`).get(shop.sheetId) as { id: number } | undefined)?.id

  app.get('/', c => {
    const shops = [...d.sheets.shops.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 24)
    const list = shops.length
      ? `<p class="shops">${shops.map(s => `<a href="/demo/${s.code}">Demo shop <b>${s.code}</b> <span class="dim">${ago(now() - s.createdAt)}</span></a>`).join('')}</p>`
      : '<p class="dim">No demo shops yet. Open Tote on the glasses or in the simulator and one appears here.</p>'
    return c.html(page('Tote: try it', `
      <h1>Tote</h1>
      <p>Pick, pack and message customers from Even Realities G2 glasses, with a Google Sheet as the shop's stock and orders. This server runs Tote in <b>demo mode</b>: each pair of glasses that opens Tote gets its own copy of a sample shop, so you don't need a Google account.</p>
      <h2>1. Open Tote</h2>
      <ol class="steps">
        <li><b>In the Even Hub simulator</b> (no glasses needed; Node 20 or later):<pre>npx @evenrealities/evenhub-simulator@0.9.5 ${esc(d.appUrl)}</pre></li>
        <li><b>On G2 glasses</b>: in the Even app's developer mode, scan this code, or load <code>${esc(d.appUrl)}</code>.<br>${d.hasQr ? `<img class="qr" src="/qr.png" alt="QR code for ${esc(d.appUrl)}">` : ''}</li>
      </ol>
      <h2>2. Watch your shop's Sheet</h2>
      <p>The top line of the glasses says <b>TOTE · Demo shop XXXX</b>. Open the shop with that code. Its tabs update as you pick, pack and approve messages.</p>
      ${list}
      <h2>How to use it</h2>
      <p>Tap to start picking. Tap marks an item picked; tap again undoes it. Hold on an item to report a short shelf, then scroll or say the count you found. After picking, pack each order and approve or skip the customer message Claude drafted for any order that's short. Double-tap closes Tote.</p>
      <p class="dim">Demo shops live in memory and disappear when the server restarts. Source: <a href="https://github.com/deedleedo/tote">github.com/deedleedo/tote</a></p>`))
  })

  app.get('/demo/:code/sheet.json', c => {
    const shop = d.sheets.byCode(c.req.param('code'))
    if (!shop) return c.json({ error: 'not_found' }, 404)
    const tabs = TAB_ORDER.filter(t => shop.sheet.tabs.has(t)).map(t => ({ name: t, rows: shop.sheet.tabs.get(t)! as Cell[][] }))
    return c.json({ code: shop.code, title: shop.sheet.title, tabs })
  })

  app.post('/demo/:code/reset', c => {
    const shop = d.sheets.byCode(c.req.param('code'))
    if (!shop) return c.json({ error: 'not_found' }, 404)
    const shopId = shopIdOf(shop)
    if (shopId !== undefined) {
      const open = d.db.prepare(`SELECT 1 FROM sessions WHERE shop_id = ? AND phase IN ('picking','packing')`).get(shopId)
      const waiting = d.db.prepare(`SELECT 1 FROM outbox WHERE shop_id = ? AND status = 'waiting'`).get(shopId)
      if (open || waiting) return c.json({ error: 'busy', message: 'Finish the session on the glasses first.' }, 409)
    }
    d.sheets.reset(shop)
    log.info('demo.reset', { code: shop.code })
    return c.json({ ok: true })
  })

  app.get('/demo/:code', c => {
    const shop = d.sheets.byCode(c.req.param('code'))
    if (!shop) return c.html(page('Tote demo', `<h1>No demo shop ${esc(c.req.param('code'))}</h1><p>It may have gone when the server restarted. Open Tote again on the glasses to get a new one, then pick it on the <a href="/">start page</a>.</p>`), 404)
    return c.html(page(`Tote demo ${shop.code}`, `
      <p><a href="/">← Tote</a></p>
      <h1>Demo shop ${esc(shop.code)} <span class="dim" style="font-size:14px;font-weight:400">· live, refreshes every 2 seconds</span></h1>
      <p class="dim">This is the shop's Sheet. Tote reads Stock and Orders, writes On hand, Status, Picked and Note, and adds rows to Messages, Log and Reorder. Changed cells flash yellow.
      <button id="reset">Reset sample data</button> <span id="msg"></span></p>
      <div class="tabs" id="tabs">Loading…</div>
      <script>
        const code = ${JSON.stringify(shop.code)};
        let last = {};
        const esc = s => String(s ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
        async function load() {
          try {
            const res = await fetch('/demo/' + code + '/sheet.json', { cache: 'no-store' });
            if (!res.ok) { document.getElementById('tabs').textContent = 'This demo shop is gone. Open Tote again on the glasses.'; return; }
            const data = await res.json();
            const next = {};
            document.getElementById('tabs').innerHTML = data.tabs.map(t => {
              const [head, ...rows] = t.rows;
              const width = Math.max(head ? head.length : 0, ...rows.map(r => r.length));
              const cell = (v, r, c) => { const k = t.name + ':' + r + ':' + c; next[k] = v; const changed = k in last ? last[k] !== v : Object.keys(last).length > 0; return '<td' + (changed ? ' class="changed"' : '') + '>' + esc(v) + '</td>'; };
              return '<div class="tab"><h2>' + esc(t.name) + ' <span class="dim">(' + rows.length + ' rows)</span></h2><table><tr>' +
                Array.from({ length: width }, (_, c) => '<th>' + esc(head ? head[c] : '') + '</th>').join('') + '</tr>' +
                rows.map((r, i) => '<tr>' + Array.from({ length: width }, (_, c) => cell(r[c], i, c)).join('') + '</tr>').join('') + '</table></div>';
            }).join('');
            last = next;
          } catch (e) { /* try again on the next tick */ }
        }
        document.getElementById('reset').onclick = async () => {
          const res = await fetch('/demo/' + code + '/reset', { method: 'POST' });
          const body = await res.json().catch(() => ({}));
          document.getElementById('msg').textContent = res.ok ? 'Sample data restored.' : (body.message || 'Could not reset.');
          last = {}; load();
        };
        load(); setInterval(load, 2000);
      </script>`))
  })
}
