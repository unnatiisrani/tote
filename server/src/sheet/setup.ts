import type { Grid, SheetsApi } from './api.js'
import { readSettings, type Settings } from './read.js'
import { colLetter, HEADERS, mapHeaders, norm, ORDER_WRITE_COLUMNS, quoteTab, SAMPLE, SETUP_DEFAULTS, TABS, type TabKey } from './schema.js'

export interface PreparedSheet {
  title: string
  settings: Settings
  createdTabs: string[]
  seeded: boolean
}

/**
 * Creates any missing Tote tab with its headers, adds any missing Status/Picked/Note
 * column to Orders, and fills the sample data when asked and the Sheet is empty.
 * Never deletes, sorts or moves the seller's rows. The setup page and
 * scripts/seed-sheet.ts both use this.
 */
export async function prepareSheet(api: SheetsApi, sheetId: string, opts: { sample: boolean }): Promise<PreparedSheet> {
  const meta = await api.meta(sheetId)
  const have = new Set(meta.tabs.map(norm))
  const missing = (Object.keys(TABS) as TabKey[]).filter(k => !have.has(norm(TABS[k])))
  await api.addTabs(sheetId, missing.map(k => TABS[k]))

  const writes: { range: string; values: Grid }[] = []
  for (const k of missing) {
    if (k !== 'setup') writes.push({ range: `${quoteTab(TABS[k])}!A1`, values: [HEADERS[k]] })
  }

  const [stock, orders, setup] = await api.batchGet(sheetId, [
    `${quoteTab(TABS.stock)}!A1:Z`, `${quoteTab(TABS.orders)}!A1:Z`, `${quoteTab(TABS.setup)}!A1:B`,
  ])

  const hasRows = (g: Grid) => g.slice(1).some(r => r?.some(c => c !== '' && c !== null))
  const willSeed = opts.sample && !hasRows(stock) && !hasRows(orders)

  // Orders that came without Tote's columns get them at the end of the header row.
  if (!missing.includes('orders') && !willSeed) {
    const header = orders[0] ?? []
    const found = mapHeaders(header, ORDER_WRITE_COLUMNS)
    const add = ORDER_WRITE_COLUMNS.filter(c => found[c] === undefined)
    if (add.length) writes.push({ range: `${quoteTab(TABS.orders)}!${colLetter(header.length)}1`, values: [add] })
  }

  let seeded = false
  if (willSeed) {
    if (!missing.includes('stock')) writes.push({ range: `${quoteTab(TABS.stock)}!A1`, values: [HEADERS.stock] })
    if (!missing.includes('orders')) writes.push({ range: `${quoteTab(TABS.orders)}!A1`, values: [HEADERS.orders] })
    writes.push({ range: `${quoteTab(TABS.stock)}!A2`, values: SAMPLE.stock })
    writes.push({ range: `${quoteTab(TABS.orders)}!A2`, values: SAMPLE.orders })
    seeded = true
  }
  // Setup gets its keys when it's new or empty: the sample shop when seeding, defaults otherwise.
  if (missing.includes('setup') || !hasRows(setup)) {
    writes.push({ range: `${quoteTab(TABS.setup)}!A1`, values: [HEADERS.setup, ...(seeded ? SAMPLE.setup : SETUP_DEFAULTS)] })
  }

  await api.batchUpdate(sheetId, writes)

  const [setupNow] = await api.batchGet(sheetId, [`${quoteTab(TABS.setup)}!A1:B`])
  return { title: meta.title, settings: readSettings(setupNow), createdTabs: missing.map(k => TABS[k]), seeded }
}
