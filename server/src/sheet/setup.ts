import type { Grid, SheetsApi } from './api.js'
import { readSettings, type Settings } from './read.js'
import { colLetter, HEADERS, mapHeaders, norm, ORDER_WRITE_COLUMNS, quoteTab, SAMPLE, SETUP_DEFAULTS, TABS, type TabKey } from './schema.js'

export interface PreparedSheet {
  title: string
  settings: Settings
  createdTabs: string[]
  seeded: boolean
}

const KEYS = Object.keys(TABS) as TabKey[]

/** Columns Tote needs in a tab that already has a header row. Missing ones go at the end. */
const NEEDED: Partial<Record<TabKey, string[]>> = {
  orders: ORDER_WRITE_COLUMNS,
  messages: HEADERS.messages,
  log: HEADERS.log,
  reorder: HEADERS.reorder,
}

const isBlank = (g: Grid) => !g.some(r => r?.some(c => c !== '' && c !== null && c !== undefined))
const hasRows = (g: Grid) => !isBlank(g.slice(1))

/**
 * Creates any missing Tote tab, writes headers into any tab that is empty (including a
 * tab left empty by an interrupted setup), adds the columns Tote needs to the end of an
 * existing header row, and fills the sample data when asked and Stock and Orders are
 * empty. Never deletes, sorts or moves the seller's rows. Safe to run again. The setup
 * page and scripts/seed-sheet.ts both use this.
 */
export async function prepareSheet(api: SheetsApi, sheetId: string, opts: { sample: boolean }): Promise<PreparedSheet> {
  const meta = await api.meta(sheetId)
  const have = new Set(meta.tabs.map(norm))
  const missing = KEYS.filter(k => !have.has(norm(TABS[k])))
  await api.addTabs(sheetId, missing.map(k => TABS[k]))

  const grids = await api.batchGet(sheetId, KEYS.map(k => `${quoteTab(TABS[k])}!A1:${k === 'setup' ? 'B' : 'Z'}`))
  const grid = Object.fromEntries(KEYS.map((k, i) => [k, grids[i] ?? []])) as Record<TabKey, Grid>
  const writes: { range: string; values: Grid }[] = []
  const at = (k: TabKey, cell: string) => `${quoteTab(TABS[k])}!${cell}`

  const seeded = opts.sample && !hasRows(grid.stock) && !hasRows(grid.orders)
  for (const k of KEYS) {
    if (k === 'setup') continue
    const g = grid[k]
    if (seeded && (k === 'stock' || k === 'orders')) {
      writes.push({ range: at(k, 'A1'), values: [HEADERS[k], ...(k === 'stock' ? SAMPLE.stock : SAMPLE.orders)] })
    } else if (isBlank(g)) {
      writes.push({ range: at(k, 'A1'), values: [HEADERS[k]] })
    } else if (NEEDED[k]) {
      const header = g[0] ?? []
      const found = mapHeaders(header, NEEDED[k]!)
      const add = NEEDED[k]!.filter(c => found[c] === undefined)
      if (add.length) writes.push({ range: at(k, `${colLetter(header.length)}1`), values: [add] })
    }
  }
  // Setup gets its keys when it's new or empty: the sample shop when seeding, defaults otherwise.
  if (!hasRows(grid.setup)) {
    writes.push({ range: at('setup', 'A1'), values: [HEADERS.setup, ...(seeded ? SAMPLE.setup : SETUP_DEFAULTS)] })
  }

  await api.batchUpdate(sheetId, writes)

  const [setupNow] = await api.batchGet(sheetId, [at('setup', 'A1:B')])
  return { title: meta.title, settings: readSettings(setupNow), createdTabs: missing.map(k => TABS[k]), seeded }
}
