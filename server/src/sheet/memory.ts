import type { Cell, Commit, Grid, SheetsApi } from './api.js'
import { SheetError } from './api.js'
import { HEADERS, SAMPLE, TABS } from './schema.js'

function colIndex(letters: string): number {
  let n = 0
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

function parseRange(range: string) {
  const m = /^'((?:[^']|'')+)'!([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/.exec(range)
  if (!m) throw new Error(`fake: bad range ${range}`)
  return {
    tab: m[1].replace(/''/g, "'"),
    c0: colIndex(m[2]),
    r0: m[3] ? Number(m[3]) : 1,
    c1: m[4] ? colIndex(m[4]) : null,
    r1: m[5] ? Number(m[5]) : null,
  }
}

/** An in-memory spreadsheet that answers the same calls Tote makes. Used by the tests, and by the server with SHEETS_MEMORY=1 for a demo without Google. */
export class MemorySheets implements SheetsApi {
  tabs = new Map<string, Cell[][]>()
  title = 'Clay & Co. stock'
  calls: { op: string; args: unknown }[] = []
  /** Throw this on the next N calls. */
  failNext: { error: Error; times: number } | null = null
  /** Every call fails like a network error until this time (ms). */
  outageUntil = 0
  /** The next N commits are applied, then fail as if the reply was lost on the network. */
  loseReplies = 0

  private maybeFail(op: string) {
    if (Date.now() < this.outageUntil) throw new SheetError('network unreachable (simulated outage)', null, true)
    if (this.failNext && this.failNext.times > 0) {
      this.failNext.times--
      throw this.failNext.error
    }
    void op
  }

  tab(name: string): Cell[][] {
    const t = this.tabs.get(name)
    if (!t) throw new SheetError(`Unable to parse range: ${name}`, 400, false)
    return t
  }

  async meta() {
    this.calls.push({ op: 'meta', args: null })
    this.maybeFail('meta')
    const tabs = [...this.tabs.keys()]
    return { title: this.title, tabs, ids: Object.fromEntries(tabs.map((t, i) => [t, i])) }
  }

  async batchGet(_id: string, ranges: string[]) {
    this.calls.push({ op: 'batchGet', args: ranges })
    this.maybeFail('batchGet')
    return ranges.map(r => {
      const { tab, c0, r0, c1, r1 } = parseRange(r)
      const grid = this.tab(tab)
      const out: Grid = []
      for (let i = r0 - 1; i < (r1 ?? grid.length); i++) {
        const row = grid[i] ?? []
        const cells = row.slice(c0, c1 === null ? undefined : c1 + 1)
        while (cells.length && (cells[cells.length - 1] === '' || cells[cells.length - 1] == null)) cells.pop()
        out.push(cells.map(c => c ?? ''))
      }
      while (out.length && out[out.length - 1].length === 0) out.pop()
      return out
    })
  }

  async batchUpdate(_id: string, data: { range: string; values: Grid }[]) {
    this.calls.push({ op: 'batchUpdate', args: data })
    this.maybeFail('batchUpdate')
    for (const d of data) {
      const { tab, c0, r0 } = parseRange(d.range)
      const grid = this.tab(tab)
      d.values.forEach((row, i) => {
        const r = r0 - 1 + i
        while (grid.length <= r) grid.push([])
        row.forEach((v, j) => {
          while (grid[r].length <= c0 + j) grid[r].push('')
          grid[r][c0 + j] = v
        })
      })
    }
  }

  async append(_id: string, tab: string, rows: Grid) {
    this.calls.push({ op: 'append', args: { tab, rows } })
    this.maybeFail('append')
    const grid = this.tab(tab)
    let last = grid.length
    while (last > 0 && !(grid[last - 1] ?? []).some(c => c !== '' && c != null)) last--
    grid.splice(last, grid.length - last, ...rows.map(r => [...r]))
  }

  async commit(_id: string, change: Commit) {
    this.calls.push({ op: 'commit', args: change })
    this.maybeFail('commit')
    // All or nothing, like spreadsheets.batchUpdate: check every tab first.
    for (const c of change.cells) this.tab(c.tab)
    for (const a of change.appends) this.tab(a.tab)
    for (const c of change.cells) {
      const grid = this.tab(c.tab)
      while (grid.length < c.row) grid.push([])
      const r = grid[c.row - 1]
      while (r.length <= c.col) r.push('')
      r[c.col] = c.value ?? ''
    }
    for (const a of change.appends) if (a.rows.length) await this.appendNow(a.tab, a.rows)
    if (this.loseReplies > 0) {
      this.loseReplies--
      throw new SheetError('socket hang up (reply lost after the write landed)', null, true)
    }
  }

  private async appendNow(tab: string, rows: Grid) {
    const grid = this.tab(tab)
    let last = grid.length
    while (last > 0 && !(grid[last - 1] ?? []).some(c => c !== '' && c != null)) last--
    grid.splice(last, grid.length - last, ...rows.map(r => [...r]))
  }

  async addTabs(_id: string, titles: string[]) {
    this.calls.push({ op: 'addTabs', args: titles })
    this.maybeFail('addTabs')
    for (const t of titles) this.tabs.set(t, [])
  }

  /** A Sheet already laid out with the sample shop. */
  static sample(): MemorySheets {
    const f = new MemorySheets()
    f.tabs.set(TABS.stock, [[...HEADERS.stock], ...SAMPLE.stock.map(r => [...r])])
    f.tabs.set(TABS.orders, [[...HEADERS.orders], ...SAMPLE.orders.map(r => [...r])])
    f.tabs.set(TABS.setup, [[...HEADERS.setup], ...SAMPLE.setup.map(r => [...r])])
    for (const k of ['messages', 'log', 'reorder'] as const) f.tabs.set(TABS[k], [[...HEADERS[k]]])
    return f
  }

  /** Column of a header in a tab. */
  col(tab: string, header: string): number {
    return this.tab(tab)[0].findIndex(h => String(h).toLowerCase() === header.toLowerCase())
  }

  /** Value of a column on the row whose key column matches. */
  cell(tab: string, keyHeader: string, key: string, header: string, nth = 0): Cell {
    const g = this.tab(tab)
    const k = this.col(tab, keyHeader), c = this.col(tab, header)
    const rows = g.slice(1).filter(r => String(r[k]) === key)
    return rows[nth]?.[c] ?? ''
  }

  orderCell(orderNo: string, sku: string, header: string): Cell {
    const g = this.tab(TABS.orders)
    const o = this.col(TABS.orders, 'Order'), s = this.col(TABS.orders, 'SKU'), c = this.col(TABS.orders, header)
    return g.slice(1).find(r => r[o] === orderNo && r[s] === sku)?.[c] ?? ''
  }

  rows(tab: string): Cell[][] {
    return this.tab(tab).slice(1)
  }
}
