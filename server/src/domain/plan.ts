import { isOpen, type OrderRow, type StockRow } from '../sheet/read.js'

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export const UNKNOWN_SHELF = '?'

/** Natural shelf order: A2, A4, A10, B2. Empty shelves sort last, unknown SKUs ("?") after them. */
export function compareShelf(a: string, b: string): number {
  const rank = (s: string) => (s === UNKNOWN_SHELF ? 2 : s.trim() === '' ? 1 : 0)
  const ra = rank(a), rb = rank(b)
  if (ra !== rb) return ra - rb
  return collator.compare(a.trim(), b.trim())
}

export interface PlanLine {
  orderNo: string
  key: string
  sku: string
  /** Qty across the order's open rows for this SKU. */
  qty: number
  /** Picked already in the Sheet. */
  pickedBefore: number
  need: number
  firstRow: number
}

export interface PlanOrder {
  orderNo: string
  day: number
  dateText: string
  firstRow: number
  customer: string
  contact: string
  lines: PlanLine[]
}

export interface PlanPick {
  key: string
  sku: string
  item: string
  shelf: string
  known: boolean
  sheetOnHand: number | null
  reorderAt: number | null
  need: number
  /** Oldest order first. */
  lines: PlanLine[]
}

export interface Plan {
  orders: PlanOrder[]
  picks: PlanPick[]
  units: number
}

export function compareAge(a: { day: number; firstRow: number }, b: { day: number; firstRow: number }): number {
  if (a.day !== b.day) return a.day < b.day ? -1 : 1
  return a.firstRow - b.firstRow
}

/** Builds the session's orders and picks from the open rows. Pure. */
export function buildPlan(stock: StockRow[], orderRows: OrderRow[]): Plan {
  const stockByKey = new Map<string, StockRow>()
  for (const s of stock) if (!stockByKey.has(s.key)) stockByKey.set(s.key, s)

  const orders = new Map<string, PlanOrder>()
  for (const r of orderRows) {
    if (!isOpen(r)) continue
    let o = orders.get(r.orderNo)
    if (!o) {
      o = { orderNo: r.orderNo, day: r.day, dateText: r.dateText, firstRow: r.row, customer: r.customer, contact: r.contact, lines: [] }
      orders.set(r.orderNo, o)
    }
    if (r.day < o.day) { o.day = r.day; o.dateText = r.dateText }
    o.firstRow = Math.min(o.firstRow, r.row)
    if (!o.customer && r.customer) o.customer = r.customer
    if (!o.contact && r.contact) o.contact = r.contact
    const line = o.lines.find(l => l.key === r.key)
    if (line) {
      // Two open rows with the same SKU make one line; Picked goes to the first row.
      line.qty += r.qty
      line.pickedBefore += r.picked
      line.firstRow = Math.min(line.firstRow, r.row)
    } else {
      o.lines.push({ orderNo: r.orderNo, key: r.key, sku: r.sku, qty: r.qty, pickedBefore: r.picked, need: 0, firstRow: r.row })
    }
  }
  const orderList = [...orders.values()].sort(compareAge)
  for (const o of orderList) {
    for (const l of o.lines) l.need = Math.max(0, l.qty - l.pickedBefore)
  }

  const picks = new Map<string, PlanPick>()
  for (const o of orderList) {
    for (const l of o.lines) {
      if (l.need <= 0) continue
      let p = picks.get(l.key)
      if (!p) {
        const s = stockByKey.get(l.key)
        p = {
          key: l.key,
          sku: s?.sku ?? l.sku,
          item: s?.item ?? l.sku,
          shelf: s ? s.shelf : UNKNOWN_SHELF,
          known: !!s,
          sheetOnHand: s ? s.onHand : null,
          reorderAt: s ? s.reorderAt : null,
          need: 0,
          lines: [],
        }
        picks.set(l.key, p)
      }
      p.need += l.need
      p.lines.push(l) // orders are already in age order
    }
  }
  const pickList = [...picks.values()].sort((a, b) => compareShelf(a.shelf, b.shelf) || collatorCompare(a.item, b.item))
  return { orders: orderList, picks: pickList, units: pickList.reduce((n, p) => n + p.need, 0) }
}

function collatorCompare(a: string, b: string) {
  return collator.compare(a, b)
}

/** Short screen's starting count: the Sheet's On hand when below the need, else the need minus one. */
export function smartDefault(need: number, sheetOnHand: number | null): number {
  const max = Math.max(0, need - 1)
  if (sheetOnHand !== null && sheetOnHand < need) return Math.max(0, Math.min(max, Math.floor(sheetOnHand)))
  return max
}

export interface AllocLine { id: number; need: number }

/** Gives found units to lines in the given (oldest-first) order. Returns units per line id. */
export function allocate(lines: AllocLine[], found: number): Map<number, number> {
  let left = Math.max(0, Math.floor(found))
  const out = new Map<number, number>()
  for (const l of lines) {
    const got = Math.min(l.need, left)
    out.set(l.id, got)
    left -= got
  }
  return out
}
