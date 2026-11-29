// What each screen puts on the lens: a header line and body lines. Pure functions of the model.
import type { NoteView, OrderView, PickView, ReadyPreview, ShortResult, StateResponse, Summary } from './api-types'
import { BODY_LINES, BUILD, READ_W } from './config'
import { center, fit, fitKeep, plural, qty, width, wrap } from './text'

export interface Frame {
  header: string
  body: string[]
}

// Marks probed in the simulator: ○ ● → · ! ? all render.
export const MARK = { open: '○', picked: '●', short: '!', unknown: '?' } as const
/** For an item an upgrade held for a check; the server sends the same words when it refuses a tap. */
export const HELD = 'Held: check the Log first'
const DOT = ' · '
/** The orders line drops orders into "+N more" past this width, to stay easy to read. */
const ORDERS_W = 430

export type Row = { kind: 'pick'; pick: PickView } | { kind: 'action' }

export function rowsOf(picks: PickView[]): Row[] {
  return [...picks.map(pick => ({ kind: 'pick' as const, pick })), { kind: 'action' as const }]
}

/** Pins the hint to the bottom line of the body. */
function withHint(lines: string[], hint: string): string[] {
  const room = BODY_LINES - 1
  const top = lines.slice(0, room)
  while (top.length < room) top.push('')
  return [...top, hint]
}

export function bootFrame(): Frame {
  return { header: 'TOTE', body: ['Starting...'] }
}

export function setupFrame(setupUrl: string, code: string, minutesLeft: number): Frame {
  const host = setupUrl.replace(/^https?:\/\//, '')
  return {
    header: 'TOTE setup',
    body: [
      'On your phone, open',
      ...wrap(host),
      `and enter the code  ${code}`,
      minutesLeft > 0 ? `Code expires in ${plural(minutesLeft, 'min', 'min')}` : 'Code expired. Getting a new one',
      '',
      `build ${BUILD}`,
    ],
  }
}

export function pairingWaitFrame(message: string): Frame {
  return { header: 'TOTE setup', body: [...wrap(message), '', `build ${BUILD}`] }
}

export function readyFrame(state: StateResponse | null, message: string | null): Frame {
  const shop = state?.shop.name || state?.shop.sheetTitle || ''
  const header = shop ? `TOTE${DOT}${shop}` : 'TOTE'
  const extra = message ? ['', ...wrap(message)] : []
  if (!state) return { header, body: ['Loading the Sheet...', ...extra] }
  if (state.phase === 'picking' || state.phase === 'packing') {
    const what = state.phase === 'packing'
      ? `packing ${state.counts.ordersHandled} of ${state.counts.orders}`
      : `${state.counts.picksDone} of ${state.counts.picks} picked`
    return { header, body: ['A session is open on this device.', '', `Tap to resume${DOT}${what}`, ...extra] }
  }
  const p: ReadyPreview | null = state.preview
  if (!p && state.phase === 'done') {
    return { header, body: ['Last session finished.', '', 'Tap to start picking', ...extra] }
  }
  if (!p || p.orders === 0) {
    // A demo shop that's all done offers its sample orders again.
    return { header, body: ['No open orders in the Sheet.', state.shop.demo ? 'Tap to reset the sample shop' : 'Tap to check again', ...extra] }
  }
  return {
    header,
    body: [
      `${plural(p.orders, 'order')}${DOT}${plural(p.units, 'unit')}${DOT}${plural(p.picks, 'pick')}`,
      p.oldest ? `Oldest: ${p.oldest.orderNo}, ${p.oldest.label}` : '',
      '',
      'Tap to start picking',
      ...extra,
    ],
  }
}

function shelfOf(pick: PickView): string {
  return pick.shelf || '-'
}

/** A pick's row. A long item name is cut before the count is. */
export function pickRowText(pick: PickView, prefix = ''): string {
  if (pick.held) return fitKeep(`${prefix}${MARK.unknown} ${shelfOf(pick)}  `, pick.item, ' held')
  if (pick.status === 'short') return fitKeep(`${prefix}${MARK.short} ${shelfOf(pick)}  `, pick.item, ` ${pick.found ?? 0} of ${pick.need}`)
  if (!pick.known) {
    const mark = pick.status === 'picked' ? MARK.picked : MARK.unknown
    return fitKeep(`${prefix}${mark} `, pick.item, ` ${qty(pick.need)}`)
  }
  const mark = pick.status === 'picked' ? MARK.picked : MARK.open
  return fitKeep(`${prefix}${mark} ${shelfOf(pick)}  `, pick.item, ` ${qty(pick.need)}`)
}

/** The line under the current pick: which orders it's for. */
export function ordersLine(pick: PickView): string {
  const indent = '     '
  if (pick.held) return `${indent}${HELD}`
  const part = (o: PickView['orders'][number]) =>
    pick.status === 'short' && o.got < o.qty ? `${o.orderNo} ${o.got} of ${o.qty}` : `${o.orderNo} ${qty(o.qty)}`
  const sheet = pick.known && pick.sheetOnHand !== null && pick.sheetOnHand < pick.need && pick.status === 'open'
    ? `${DOT}sheet: ${pick.sheetOnHand}`
    : ''
  for (let shown = Math.min(3, pick.orders.length); shown >= 1; shown--) {
    const more = pick.orders.length - shown
    const line = indent + pick.orders.slice(0, shown).map(part).join(DOT) + (more > 0 ? ` +${more} more` : '') + sheet
    if (width(line) <= ORDERS_W || shown === 1) return line
  }
  return indent
}

export function pickingFrame(state: StateResponse, cursor: number, flash: string | null): Frame {
  const rows = rowsOf(state.picks)
  // A held pick waits for the next session: neither done nor open.
  const held = state.picks.filter(p => p.held).length
  const done = state.picks.filter(p => p.status !== 'open' && !p.held).length
  const open = state.picks.length - done - held
  const header = `PICKING${DOT}${done} of ${state.picks.length} done${held ? `${DOT}${held} held` : ''}`
  const lines: string[] = []
  const room = BODY_LINES - 1
  for (let i = cursor; i < rows.length && lines.length < room; i++) {
    const row = rows[i]
    const prefix = i === cursor ? '> ' : '  '
    if (row.kind === 'action') {
      lines.push(prefix + (open > 0 ? `Start packing${DOT}${open} open` : 'Start packing'))
      continue
    }
    lines.push(pickRowText(row.pick, prefix))
    if (i === cursor && row.pick.orders.length > 0) lines.push(ordersLine(row.pick))
  }
  const row = rows[cursor]
  let hint: string
  if (row.kind === 'action') hint = open > 0 ? 'Tap to go to the open pick' : 'Tap to start packing'
  else if (row.pick.status === 'short') hint = 'Hold to change the count'
  else if (row.pick.status === 'picked') hint = `Tap to undo${DOT}Hold short`
  else hint = `Tap picked${DOT}Hold short`
  return { header, body: withHint(lines, flash ?? hint) }
}

export interface ShortModel {
  pick: PickView
  count: number
  voice: string | null
  saving: boolean
  /** The mic is listening, or can still listen in this screen's 6 s window. */
  canSpeak: boolean
}

export function shortFrame(m: ShortModel): Frame {
  const lines = [
    'How many are on the shelf?',
    '',
    center(String(m.count)),
    '',
    m.saving ? 'Saving...' : (m.voice ?? ''),
    m.canSpeak ? `Say it or scroll${DOT}Tap to confirm` : `Scroll to set it${DOT}Tap to confirm`,
    'Hold to cancel',
  ]
  return { header: `SHORT${DOT}${m.pick.item}${DOT}need ${m.pick.need}`, body: lines }
}

export function shortResultFrame(r: ShortResult): Frame {
  const lines: string[] = []
  const max = BODY_LINES - 2
  const shown = r.orders.length > max ? r.orders.slice(0, max - 1) : r.orders
  for (const o of shown) {
    lines.push(o.got >= o.qty
      ? `${o.orderNo} gets ${o.got}${DOT}complete`
      : `${o.orderNo} gets ${o.got} of ${o.qty}${DOT}short ${o.qty - o.got}`)
  }
  if (shown.length < r.orders.length) lines.push(`+${r.orders.length - shown.length} more orders`)
  if (r.drafting.length === 1) lines.push(`Drafting a note for ${r.drafting[0]}`)
  else if (r.drafting.length > 1) lines.push(`Drafting ${r.drafting.length} notes`)
  return { header: `${r.item}: ${r.found} of ${r.need} picked`, body: lines }
}

/** Item lines that fit above the hint on one packing page. */
const PACK_LINES = BODY_LINES - 1

function packLines(o: OrderView): string[] {
  const picked = o.lines.reduce((n, l) => n + l.picked, 0)
  if (picked === 0) return ['Nothing to pack. Tap to mark short']
  return o.lines.map(l => {
    const mark = l.picked > 0 ? MARK.picked : MARK.open
    return fitKeep(`${mark} `, l.item, ` ${qty(l.picked)}${l.short > 0 ? ` (${l.short} short)` : ''}`)
  })
}

/** Pages an order needs, so every line is seen before "Tap when packed". */
export function packPages(o: OrderView): number {
  return Math.max(1, Math.ceil(packLines(o).length / PACK_LINES))
}

export function packingFrame(state: StateResponse, cursor: number, page: number, flash: string | null): Frame {
  const orders = state.orders
  // A held order waits for the next session, so it doesn't stop Finish.
  const handled = orders.filter(o => o.status !== 'open' || o.held).length
  if (cursor >= orders.length) {
    const left = orders.length - handled
    return {
      header: `PACK${DOT}${handled} of ${orders.length} handled`,
      body: left === 0
        ? [`All ${orders.length} handled. Tap to finish`, ...(flash ? ['', flash] : [])]
        : [`${plural(left, 'order')} not packed yet.`, 'Tap to go to the next one', '', 'Or scroll orders', ...(flash ? ['', flash] : [])],
    }
  }
  const o: OrderView = orders[cursor]
  const header = fit(`PACK ${cursor + 1} of ${orders.length}${DOT}${o.orderNo}${DOT}${o.first}`)
  const all = packLines(o)
  const pages = packPages(o)
  const p = Math.max(0, Math.min(page, pages - 1))
  const lines = all.slice(p * PACK_LINES, (p + 1) * PACK_LINES)
  const at = pages > 1 ? `${DOT}${p + 1}/${pages}` : ''
  const picked = o.lines.reduce((n, l) => n + l.picked, 0)
  let hint: string
  if (p < pages - 1) hint = `Tap for more${at}`
  else if (o.status === 'packed') hint = `Packed${DOT}Scroll orders${at}`
  else if (o.status === 'short') hint = `Marked short${DOT}Scroll orders${at}`
  else if (o.held) hint = HELD
  else if (picked === 0) hint = `Scroll orders${at}`
  else hint = pages > 1 ? `Tap when packed${at}` : `Tap when packed${DOT}Scroll orders`
  return { header, body: withHint(lines, flash ?? hint) }
}

export function noteFrame(note: NoteView | null, orderNo: string): Frame {
  const header = `NOTE ${orderNo}${DOT}Tap ok${DOT}Hold skip`
  if (!note || note.status === 'drafting' || !note.message) return { header, body: ['Drafting the note...'] }
  return { header, body: wrap(note.message, READ_W) }
}

export function finishedFrame(s: Summary): Frame {
  const body = [
    `Picked ${s.unitsPicked} of ${s.unitsNeeded} units`,
    s.notesReady > 0 ? `${plural(s.notesReady, 'note')} ready in Messages` : 'No notes to send',
    ...(s.reorder.length ? wrap(`Reorder: ${s.reorder.join(', ')}`) : ['Nothing to reorder']),
    'Double-tap to close',
    '',
    `build ${BUILD}`,
  ]
  return { header: `Done${DOT}${s.packed} packed${DOT}${s.short} short`, body }
}

export function errorFrame(message: string): Frame {
  return { header: 'TOTE', body: [...wrap(message), '', 'Double-tap to close'] }
}

/**
 * Header override for failures, most urgent first. Writes on their way show once they're 20 s
 * old, or at once with `waitingNow` (the finished screen: the seller must not sort the Sheet
 * until they've landed).
 */
export function noticeHeader(offline: boolean, state: StateResponse | null, waitingNow = false): string | null {
  if (offline) return 'No connection. Retrying'
  // A notice the seller must act on beats the waiting count; a plain retry doesn't.
  const retrying = state?.notice === 'Sheet not reachable. Retrying'
  if (state?.notice && !retrying) return fit(state.notice)
  if (state && state.unsaved.waiting > 0 && (waitingNow || state.unsaved.oldestAgeSec > 20)) {
    return `Sheet: ${plural(state.unsaved.waiting, 'change')} waiting`
  }
  if (state?.notice) return fit(state.notice)
  return null
}
