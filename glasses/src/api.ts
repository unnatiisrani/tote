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
  | { pairingId: string; code: string; expiresAt: string | number; setupUrl: string }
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

export class Api {
  token: string | null = null

  constructor(private fetcher: FetchLike = (u, i) => fetch(u, i)) {}

  private async call<T>(method: string, path: string, body?: unknown, raw?: Uint8Array): Promise<T> {
    const headers: Record<string, string> = {}
    if (this.token && !path.startsWith('/api/pair/')) headers.Authorization = `Bearer ${this.token}`
    let payload: BodyInit | undefined
    if (raw) {
      headers['Content-Type'] = 'application/octet-stream'
      payload = raw as unknown as BodyInit
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
    let res: Response
    try {
      res = await this.fetcher(`${SERVER_URL}${path}`, { method, headers, body: payload, signal: ctrl.signal })
    } catch {
      throw new ApiFailure('network', 0, null)
    } finally {
      clearTimeout(timer)
    }
    let json: unknown = null
    try {
      json = await res.json()
    } catch {
      json = null
    }
    if (res.status === 401) throw new ApiFailure('auth', 401, json as ApiError | null)
    if (res.status >= 500 && !(json as ApiError | null)?.message) throw new ApiFailure('network', res.status, json as ApiError | null)
    if (!res.ok) throw new ApiFailure('http', res.status, json as ApiError | null)
    return json as T
  }

  pairStart(): Promise<PairStart> {
    return this.call('POST', '/api/pair/start')
  }
  pairStatus(pairingId: string): Promise<PairStatus> {
    return this.call('GET', `/api/pair/status?pairingId=${encodeURIComponent(pairingId)}`)
  }
  state(): Promise<StateResponse> {
    return this.call('GET', '/api/state')
  }
  start(): Promise<StateResponse> {
    return this.call('POST', '/api/session/start')
  }
  toggle(pickId: number, to: 'picked' | 'open'): Promise<StateResponse> {
    return this.call('POST', `/api/picks/${pickId}/toggle`, { to })
  }
  short(pickId: number, found: number): Promise<StateResponse & { result: ShortResult }> {
    return this.call('POST', `/api/picks/${pickId}/short`, { found })
  }
  voiceCount(pickId: number, pcm: Uint8Array): Promise<VoiceCount> {
    return this.call('POST', `/api/voice/count?pickId=${pickId}`, undefined, pcm)
  }
  pack(): Promise<StateResponse> {
    return this.call('POST', '/api/session/pack')
  }
  packed(orderId: number): Promise<StateResponse> {
    return this.call('POST', `/api/orders/${orderId}/packed`)
  }
  approve(noteId: number): Promise<StateResponse> {
    return this.call('POST', `/api/notes/${noteId}/approve`)
  }
  skip(noteId: number): Promise<StateResponse> {
    return this.call('POST', `/api/notes/${noteId}/skip`)
  }
  finish(): Promise<{ summary: Summary; state: StateResponse }> {
    return this.call('POST', '/api/session/finish')
  }
}
