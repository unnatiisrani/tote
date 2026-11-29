// Tote's tabs, their headers, and the header aliases. The one place these live.

export const TABS = {
  stock: 'Stock',
  orders: 'Orders',
  messages: 'Messages',
  log: 'Log',
  reorder: 'Reorder',
  setup: 'Setup',
} as const
export type TabKey = keyof typeof TABS

export const HEADERS: Record<TabKey, string[]> = {
  stock: ['SKU', 'Item', 'Shelf', 'On hand', 'Reorder at'],
  orders: ['Date', 'Order', 'Customer', 'Contact', 'SKU', 'Qty', 'Status', 'Picked', 'Note'],
  messages: ['Time', 'Order', 'Customer', 'Contact', 'Message', 'Send link', 'Status'],
  // Op is Tote's receipt for a Sheet write: a retry that finds its Op here knows the write landed.
  log: ['Time', 'Session', 'Event', 'SKU', 'Order', 'Change', 'Before', 'After', 'Detail', 'Op'],
  reorder: ['Time', 'SKU', 'Item', 'On hand', 'Reorder at'],
  setup: ['Key', 'Value'],
}

/** Columns Tote writes in Orders. Setup adds any that are missing to the end of the header row. */
export const ORDER_WRITE_COLUMNS = ['Status', 'Picked', 'Note']

/** Whole-name aliases, compared case-insensitively. The canonical name is always accepted too. */
export const ALIASES: Record<string, string[]> = {
  sku: ['Code', 'Item code'],
  item: ['Name', 'Product'],
  shelf: ['Location', 'Bin', 'Rack'],
  'on hand': ['Stock', 'Qty on hand'],
  qty: ['Quantity', 'Units'],
  order: ['Order ID', 'Order no'],
}

export const SETUP_DEFAULTS: [string, string][] = [
  ['Shop name', 'My shop'],
  ['Sign-off', ''],
  ['Restock promise', ''],
  ['Country code', '91'],
]

export function norm(s: unknown): string {
  return String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Maps canonical header names to 0-based column indexes. Matches whole names only,
 * ignoring case and extra spaces. The first matching column wins.
 */
export function mapHeaders(headerRow: unknown[], wanted: string[]): Record<string, number> {
  const cells = headerRow.map(norm)
  const out: Record<string, number> = {}
  for (const name of wanted) {
    const key = norm(name)
    const names = [key, ...(ALIASES[key] ?? []).map(norm)]
    for (const n of names) {
      const i = cells.indexOf(n)
      if (i >= 0) { out[name] = i; break }
    }
  }
  return out
}

/** 0-based column index to A1 letters. */
export function colLetter(i: number): string {
  let s = ''
  let n = i + 1
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

/** A1 range for one cell; tab names are always quoted. */
export function cellRange(tab: string, col: number, row: number): string {
  return `${quoteTab(tab)}!${colLetter(col)}${row}`
}

export function quoteTab(tab: string): string {
  return `'${tab.replace(/'/g, "''")}'`
}

// Sample data, used by the setup page's sample option and scripts/seed-sheet.ts.
export const SAMPLE = {
  stock: [
    ['BAG-JUT', 'Jute tote bag', 'A2', 4, 3],
    ['TWL-STR', 'Striped tea towel', 'A4', 9, 5],
    ['CST-CRK', 'Cork coaster set', 'A10', 15, 6],
    ['MUG-BLU', 'Blue mug', 'B2', 5, 3],
    ['MUG-WHT', 'White mug', 'B3', 12, 4],
    ['BWL-TEA', 'Tea bowl', 'B10', 6, 2],
    ['CDL-SND', 'Sandalwood candle', 'C1', 7, 3],
    ['PLT-SML', 'Small plate', 'C3', 10, 4],
  ],
  orders: [
    ['2026-11-28', '#1041', 'Meera Iyer', '+91 00000 00001', 'MUG-BLU', 1, '', '', ''],
    ['2026-11-28', '#1041', 'Meera Iyer', '+91 00000 00001', 'TWL-STR', 2, '', '', ''],
    ['2026-11-28', '#1042', 'Rohan Das', 'rohan@example.com', 'CDL-SND', 1, '', '', ''],
    ['2026-11-28', '#1042', 'Rohan Das', 'rohan@example.com', 'CST-CRK', 1, '', '', ''],
    ['2026-11-29', '#1043', 'Ananya Rao', '+91 00000 00003', 'MUG-BLU', 2, '', '', ''],
    ['2026-11-29', '#1043', 'Ananya Rao', '+91 00000 00003', 'BWL-TEA', 1, '', '', ''],
    ['2026-11-29', '#1044', 'Kabir Shah', '+91 00000 00004', 'BAG-JUT', 2, '', '', ''],
    ['2026-11-29', '#1045', 'Isha Menon', 'isha@example.com', 'MUG-WHT', 2, '', '', ''],
    ['2026-11-29', '#1045', 'Isha Menon', 'isha@example.com', 'PLT-SML', 2, '', '', ''],
    ['2026-11-29', '#1045', 'Isha Menon', 'isha@example.com', 'CST-CRK', 1, '', '', ''],
    ['2026-11-29', '#1046', 'Dev Kapoor', '+91 00000 00006', 'CDL-SND', 1, '', '', ''],
    ['2026-11-29', '#1046', 'Dev Kapoor', '+91 00000 00006', 'BAG-JUT', 1, '', '', ''],
  ],
  setup: [
    ['Shop name', 'Clay & Co.'],
    ['Sign-off', 'Kavya, Clay & Co.'],
    ['Restock promise', 'within 5 days'],
    ['Country code', '91'],
  ],
}
