// HTTP client for the Tote server. The glasses bundle holds only the server URL; every key stays on the server.
import type { ApiError, ShortResult, StateResponse, Summary } from './api-types'
import { SERVER_URL } from './config'

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/** A failed call. kind 'network' means retry; 'auth' means pair again; 'http' carries the server's words. */
export class ApiFailure extends Error {
  constructor(
    readonly kind: 'network' | 'auth' | 'http',
    readonly status: number,
    readonly body: ApiError | null,
  ) {
    super(body?.message || body?.error || `${kind} ${status}`)
  }
  /** Lens wording from the server, when it sent one. */
  get lensMessage(): string | null {
    return this.body?.message ?? null
  }
}

export type PairStart =
  | { pairingId: string | number; pairingSecret: string; code: string; expiresAt: string | number; setupUrl: string }
  | { token: string; sheetTitle: string }

export interface PairStatus {
  status: 'waiting' | 'paired' | 'expired'
  token?: string
  sheetTitle?: string
}

export interface VoiceCount {
  transcript: string
  understood: boolean
  count: number
}

const TIMEOUT_MS = 10000
/** Finish waits on the server for queued Sheet writes, up to about 8 s. */
const FINISH_TIMEOUT_MS = 12000

/**
 * A random key for one user action. Retries of that action reuse it, so the server applies
 * it once. Built with getRandomValues: crypto.randomUUID needs a secure context, and a QR
 * sideload serves the app over plain http.
 */
export function newActionKey(): string {
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('')
}

interface CallOptions {
  body?: unknown
  raw?: Uint8Array
  /** Idempotency-Key for a mutating call. */
  key?: string
  headers?: Record<string, string>
  timeoutMs?: number
  /** What a whole answer looks like. A success that fails this is retried like a lost reply. */
  check?: (v: unknown) => boolean
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isState = (v: unknown): boolean =>
  isObj(v) && typeof v.version === 'number' && typeof v.phase === 'string' && Array.isArray(v.picks) && Array.isArray(v.orders) && Array.isArray(v.notes)
const isSummary = (v: unknown): boolean => isObj(v) && typeof v.packed === 'number' && Array.isArray(v.reorder)

export class Api {
  token: string | null = null

  constructor(private fetcher: FetchLike = (u, i) => fetch(u, i)) {}

  private async call<T>(method: string, path: string, opts: CallOptions = {}): Promise<T> {
    const { body, raw } = opts
    const headers: Record<string, string> = { ...opts.headers }
    if (this.token && !path.startsWith('/api/pair/')) headers.Authorization = `Bearer ${this.token}`
    if (opts.key) headers['Idempotency-Key'] = opts.key
    let payload: BodyInit | undefined
    if (raw) {
      headers['Content-Type'] = 'application/octet-stream'
      payload = raw as unknown as BodyInit
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? TIMEOUT_MS)
    let res: Response
    let text: string | null = null
    try {
      res = await this.fetcher(`${SERVER_URL}${path}`, { method, headers, body: payload, signal: ctrl.signal })
      // The timeout covers the body too: an answer cut off midway is a lost reply, not a success.
      try {
        text = await res.text()
      } catch {
        text = null
      }
    } catch {
      throw new ApiFailure('network', 0, null)
    } finally {
      clearTimeout(timer)
    }
    let json: unknown = null
    let whole = false
    if (text) {
      try {
        json = JSON.parse(text)
        whole = true
      } catch {
        json = null
      }
    }
    if (res.status === 401) throw new ApiFailure('auth', 401, json as ApiError | null)
    if (res.status >= 500 && !(json as ApiError | null)?.message) throw new ApiFailure('network', res.status, json as ApiError | null)
    if (!res.ok) throw new ApiFailure('http', res.status, json as ApiError | null)
    // A success that didn't arrive whole is retried with the same key: the server answers it
    // again without acting twice.
    if (!whole || (opts.check && !opts.check(json))) throw new ApiFailure('network', res.status, null)
    return json as T
  }

  pairStart(): Promise<PairStart> {
    return this.call('POST', '/api/pair/start', { check: isObj })
  }
  /** Only the device that started the pairing holds its secret, so only it gets the token. */
  pairStatus(pairingId: string, secret: string): Promise<PairStatus> {
    return this.call('GET', `/api/pair/status?pairingId=${encodeURIComponent(pairingId)}`, { headers: { 'X-Pairing-Secret': secret }, check: v => isObj(v) && typeof v.status === 'string' })
  }
  state(): Promise<StateResponse> {
    return this.call('GET', '/api/state', { check: isState })
  }
  start(key: string): Promise<StateResponse> {
    return this.call('POST', '/api/session/start', { key, check: isState })
  }
  /** Demo mode: puts this shop's sample data back, between sessions. */
  resetSample(key: string): Promise<StateResponse> {
    return this.call('POST', '/api/demo/reset', { key, check: isState })
  }
  toggle(pickId: number, to: 'picked' | 'open', key: string): Promise<StateResponse> {
    return this.call('POST', `/api/picks/${pickId}/toggle`, { body: { to }, key, check: isState })
  }
  short(pickId: number, found: number, key: string): Promise<StateResponse & { result: ShortResult }> {
    return this.call('POST', `/api/picks/${pickId}/short`, { body: { found }, key, check: v => isState(v) && isObj((v as { result?: unknown }).result) })
  }
  voiceCount(pickId: number, pcm: Uint8Array): Promise<VoiceCount> {
    return this.call('POST', `/api/voice/count?pickId=${pickId}`, { raw: pcm, check: v => isObj(v) && typeof v.understood === 'boolean' })
  }
  /** Names the session, so a repeat that arrives after it moved on changes nothing. */
  pack(sessionId: number, key: string): Promise<StateResponse> {
    return this.call('POST', '/api/session/pack', { body: { sessionId }, key, check: isState })
  }
  packed(orderId: number, key: string): Promise<StateResponse> {
    return this.call('POST', `/api/orders/${orderId}/packed`, { key, check: isState })
  }
  approve(noteId: number, key: string): Promise<StateResponse> {
    return this.call('POST', `/api/notes/${noteId}/approve`, { key, check: isState })
  }
  skip(noteId: number, key: string): Promise<StateResponse> {
    return this.call('POST', `/api/notes/${noteId}/skip`, { key, check: isState })
  }
  /** Names the session, so a repeat after it finished gets its summary and can't end a later one. */
  finish(sessionId: number, key: string): Promise<{ summary: Summary; state: StateResponse }> {
    return this.call('POST', '/api/session/finish', { body: { sessionId }, key, timeoutMs: FINISH_TIMEOUT_MS, check: v => isObj(v) && isSummary(v.summary) && isState(v.state) })
  }
}
