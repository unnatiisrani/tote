// The JSON contract between the server and the glasses app.
// glasses/src/api-types.ts is a copy of this file; keep them identical.

export type Phase = 'ready' | 'picking' | 'packing' | 'done'
export type PickStatus = 'open' | 'picked' | 'short'
export type OrderStatus = 'open' | 'packed' | 'short'
export type NoteStatus = 'drafting' | 'ready' | 'approved' | 'skipped'

export interface PickView {
  id: number
  sku: string
  item: string
  /** "?" when the SKU isn't in Stock; "" when Stock has no shelf for it. */
  shelf: string
  need: number
  /** Units found on a short shelf; null until the pick is short. */
  found: number | null
  status: PickStatus
  /**
   * An upgrade held this SKU for the seller to check in the Log (an older Tote may or may not
   * have written a change to it). Taps on it are refused until the next session.
   */
  held?: boolean
  /** On hand in the Sheet when the session started; null for an unknown SKU. */
  sheetOnHand: number | null
  /** False when the SKU isn't in Stock. Such a pick changes no stock. */
  known: boolean
  /** Smart default for the short screen. */
  shortDefault: number
  /** Oldest order first. */
  orders: { orderNo: string; qty: number; got: number }[]
}

export interface OrderLineView {
  item: string
  qty: number
  /** Units picked for this line, before and during this session. */
  picked: number
  short: number
}

export interface OrderView {
  id: number
  orderNo: string
  /** Customer first name, for the lens only. */
  first: string
  status: OrderStatus
  /** An open order that waits for the next session: a change it depends on is held for a check. */
  held?: boolean
  /** True when any line got less than it needs. */
  isShort: boolean
  lines: OrderLineView[]
  noteId: number | null
}

export interface NoteView {
  id: number
  orderId: number
  orderNo: string
  /** The note with the customer's first name filled in. Empty while drafting. */
  message: string
  status: NoteStatus
  source: 'claude' | 'fallback' | null
}

export interface ReadyPreview {
  orders: number
  units: number
  picks: number
  oldest: { orderNo: string; label: string } | null
}

export interface Summary {
  packed: number
  short: number
  unitsPicked: number
  unitsNeeded: number
  notesReady: number
  reorder: string[]
}

export interface StateResponse {
  /** Bumped on every change to the session. 0 when there is no session. */
  version: number
  phase: Phase
  sessionId: number | null
  /** demo: a demo server's sample shop, which its paired glasses can put back between sessions. */
  shop: { name: string; sheetTitle: string; demo?: boolean }
  counts: { picks: number; picksDone: number; picksOpen: number; orders: number; ordersHandled: number }
  /** Only in the ready phase with no open session. */
  preview: ReadyPreview | null
  picks: PickView[]
  orders: OrderView[]
  notes: NoteView[]
  summary: Summary | null
  /**
   * In the ready phase, for 10 minutes after Finish: that session's summary, with the Reorder
   * list its Sheet write found once the write lands. The finished screen refreshes from it.
   */
  lastSummary?: Summary | null
  /** A failure the lens should show, already worded for it. */
  notice: string | null
  unsaved: { waiting: number; oldestAgeSec: number }
}

export interface ShortResult {
  item: string
  found: number
  need: number
  orders: { orderNo: string; got: number; qty: number }[]
  drafting: string[]
}

export interface ApiError {
  error: string
  /** Lens wording for this failure, when there is one. */
  message?: string
}

// Routes (all JSON; Authorization: Bearer <token> except pair/*, /setup, /health)
// Every mutating POST below takes an `Idempotency-Key: <id>` header: one id per user action,
// reused on retries of that action. A repeated id gets the saved 2xx answer, not a second action.
// POST /api/pair/start                 -> { pairingId, pairingSecret, code, expiresAt, setupUrl } | { token, sheetTitle }
// GET  /api/pair/status?pairingId=     (header X-Pairing-Secret: <pairingSecret>)
//                                      -> { status: 'waiting'|'paired'|'expired', token?, sheetTitle? } | 403 { error:'forbidden' }
// GET  /api/state                      -> StateResponse
// POST /api/session/start              -> StateResponse | 409 { error:'busy', message:'Someone else is picking from this Sheet' }
//                                         | 409 { error:'writes_pending', message:'Sheet: N changes waiting' }
// POST /api/picks/:id/toggle  {to?}     -> StateResponse | 409 { error:'short', message:'Hold to change the count' }
// POST /api/picks/:id/short   {found}   -> StateResponse & { result: ShortResult }
// POST /api/voice/count?pickId=  (raw PCM s16le 16k mono) -> { transcript, understood, count }
// POST /api/session/pack   {sessionId} -> StateResponse | 409 { error:'open_picks', message }
//                                         (a repeat for a session already packing or finished changes nothing)
// POST /api/orders/:id/packed          -> StateResponse
// POST /api/notes/:id/approve          -> StateResponse | 409 { error:'drafting', message:'Drafting the note...' }
// POST /api/notes/:id/skip             -> StateResponse
// POST /api/session/finish {sessionId} -> { summary: Summary, state: StateResponse } (waits up to ~8 s for the Sheet;
//                                         a repeat for a finished session gets its summary and changes nothing)
