import type { Cell, Grid } from './api.js'
import { HEADERS, mapHeaders, norm } from './schema.js'

export interface StockRow {
  /** 1-based Sheet row. */
  row: number
  sku: string
  key: string
  item: string
  shelf: string
  onHand: number
  reorderAt: number | null
}

export interface OrderRow {
  row: number
  /** Sortable day number; Infinity when the Date is empty or unreadable. */
  day: number
  dateText: string
  orderNo: string
  customer: string
  contact: string
  sku: string
  key: string
  qty: number
  status: string
  picked: number
  /** What tells this row apart wherever a sort moves it: every cell except Status, Picked and Note, which Tote writes. */
  print: string
  /** Every cell, exactly as written. Rows with the same `full` can't be told apart at all, so it can't matter which is which. */
  full: string
}

export interface Settings {
  shopName: string
  signOff: string
  restockPromise: string
  countryCode: string
}

export interface StockCols { sku: number; item?: number; shelf?: number; onHand: number; reorderAt?: number }
export interface OrderCols {
  date?: number; order: number; customer?: number; contact?: number; sku: number; qty: number
  status?: number; picked?: number; note?: number
}

export class HeaderError extends Error {}

export function skuKey(sku: unknown): string {
  return norm(sku)
}

export function toNumber(v: Cell | undefined): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const n = Number(String(v).replace(/,/g, '').trim())
  return Number.isFinite(n) ? n : null
}

function text(v: Cell | undefined): string {
  return v === null || v === undefined ? '' : String(v).trim()
}

/** Days since 1899-12-30, matching the Sheets serial number for a date. */
export function dayNumber(v: Cell | undefined): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v)
  const s = text(v)
  if (!s) return Infinity
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  const ms = iso ? Date.UTC(+iso[1], +iso[2] - 1, +iso[3]) : Date.parse(s)
  if (!Number.isFinite(ms)) return Infinity
  return Math.floor(ms / 86400000) + 25569
}

export function stockColumns(header: Cell[]): StockCols {
  const m = mapHeaders(header, HEADERS.stock)
  if (m['SKU'] === undefined) throw new HeaderError('Stock has no SKU column')
  if (m['On hand'] === undefined) throw new HeaderError('Stock has no On hand column')
  return { sku: m['SKU'], item: m['Item'], shelf: m['Shelf'], onHand: m['On hand'], reorderAt: m['Reorder at'] }
}

export function orderColumns(header: Cell[]): OrderCols {
  const m = mapHeaders(header, HEADERS.orders)
  for (const need of ['Order', 'SKU', 'Qty']) {
    if (m[need] === undefined) throw new HeaderError(`Orders has no ${need} column`)
  }
  return {
    date: m['Date'], order: m['Order'], customer: m['Customer'], contact: m['Contact'], sku: m['SKU'],
    qty: m['Qty'], status: m['Status'], picked: m['Picked'], note: m['Note'],
  }
}

export function readStock(grid: Grid): { cols: StockCols; rows: StockRow[] } {
  const cols = stockColumns(grid[0] ?? [])
  const rows: StockRow[] = []
  for (let i = 1; i < grid.length; i++) {
    const r = grid[i] ?? []
    const sku = text(r[cols.sku])
    if (!sku) continue
    rows.push({
      row: i + 1,
      sku,
      key: skuKey(sku),
      item: cols.item !== undefined ? text(r[cols.item]) || sku : sku,
      shelf: cols.shelf !== undefined ? text(r[cols.shelf]) : '',
      onHand: toNumber(r[cols.onHand]) ?? 0,
      reorderAt: cols.reorderAt !== undefined ? toNumber(r[cols.reorderAt]) : null,
    })
  }
  return { cols, rows }
}

/** A row's cells as text, with the columns Tote writes left out. */
function printOf(r: Cell[], own: Set<number>): string {
  const vals = r.map((c, j) => (own.has(j) ? '' : norm(c)))
  while (vals.length && vals[vals.length - 1] === '') vals.pop()
  return JSON.stringify(vals)
}

/** Every cell of a row exactly as written: case and spacing count. */
function exactOf(r: Cell[]): string {
  const vals = r.map(c => (c === null || c === undefined ? '' : String(c)))
  while (vals.length && vals[vals.length - 1] === '') vals.pop()
  return JSON.stringify(vals)
}

export function readOrders(grid: Grid): { cols: OrderCols; rows: OrderRow[] } {
  const cols = orderColumns(grid[0] ?? [])
  const own = new Set([cols.status, cols.picked, cols.note].filter((c): c is number => c !== undefined))
  const rows: OrderRow[] = []
  for (let i = 1; i < grid.length; i++) {
    const r = grid[i] ?? []
    const orderNo = text(r[cols.order])
    const sku = text(r[cols.sku])
    if (!orderNo || !sku) continue
    rows.push({
      row: i + 1,
      day: cols.date !== undefined ? dayNumber(r[cols.date]) : Infinity,
      dateText: cols.date !== undefined ? text(r[cols.date]) : '',
      orderNo,
      customer: cols.customer !== undefined ? text(r[cols.customer]) : '',
      contact: cols.contact !== undefined ? text(r[cols.contact]) : '',
      sku,
      key: skuKey(sku),
      qty: Math.max(0, Math.round(toNumber(r[cols.qty]) ?? 0)),
      status: cols.status !== undefined ? text(r[cols.status]) : '',
      picked: cols.picked !== undefined ? Math.max(0, Math.round(toNumber(r[cols.picked]) ?? 0)) : 0,
      print: printOf(r, own),
      full: exactOf(r),
    })
  }
  return { cols, rows }
}

/** An order row is open when Status is empty or "New". */
export function isOpen(row: { status: string }): boolean {
  const s = norm(row.status)
  return s === '' || s === 'new'
}

export function readSettings(grid: Grid): Settings {
  const map = new Map<string, string>()
  for (const r of grid.slice(1)) {
    const k = norm(r?.[0])
    if (k) map.set(k, text(r?.[1]))
  }
  return {
    shopName: map.get('shop name') || 'My shop',
    signOff: map.get('sign-off') ?? map.get('sign off') ?? '',
    restockPromise: map.get('restock promise') ?? '',
    countryCode: (map.get('country code') ?? '').replace(/\D/g, ''),
  }
}
