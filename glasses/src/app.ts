// The Tote glasses app: screens, gestures, polling and the action queue.
import type { EvenAppBridge, EvenHubEvent } from '@evenrealities/even_hub_sdk'
import type { NoteView, OrderView, PickView, ShortResult, StateResponse, Summary } from './api-types'
import { Api, ApiFailure, newActionKey } from './api'
import { MIC_MIN_REOPEN_MS, MIC_WINDOW_MS, POLL_MS, RESULT_MS } from './config'
import { GestureReader, type Gesture } from './input'
import { Lens } from './lens'
import { log } from './log'
import { MicWindow, rawSpeakerRole, type MicEnd } from './mic'
import * as S from './screens'
import { clearToken, loadToken, saveToken } from './token'
import { mirrorLens, setStatus } from './ui'

type Screen =
  | { kind: 'boot' }
  | { kind: 'setup'; pairingId: string; secret: string; code: string; setupUrl: string; expiresAt: number }
  | { kind: 'pairWait'; message: string }
  | { kind: 'ready'; message: string | null }
  | { kind: 'picking' }
  | { kind: 'short'; pickId: number; count: number; voice: string | null; listening: boolean; saving: boolean }
  | { kind: 'result'; result: ShortResult }
  | { kind: 'packing' }
  | { kind: 'note'; noteId: number; orderId: number }
  | { kind: 'finished'; summary: Summary }
  | { kind: 'error'; message: string }

interface Action {
  label: string
  run: () => Promise<unknown>
  /** Called with the response. Most return a StateResponse, which is applied first. */
  done?: (res: unknown) => void
  /** Drops this action's optimistic overlay, on success or failure. */
  settle?: () => void
  /** Called when the server refused the action. */
  fail?: (err: ApiFailure) => void
  /** Don't apply the response's state before done() (finish: its state is already 'ready'). */
  keepScreen?: boolean
}

const SESSION_SCREENS = new Set<Screen['kind']>(['picking', 'short', 'result', 'packing', 'note'])

export class App {
  private screen: Screen = { kind: 'boot' }
  private state: StateResponse | null = null
  private pickCursor = 0
  private packCursor = 0
  /** Page within the current order on the packing screen. */
  private packPage = 0
  private flash: { text: string; until: number } | null = null
  private devError: { text: string; until: number } | null = null
  private offline = false
  /** Bumped on every screen change; async work checks it before navigating. */
  private nav = 0
  private stateKey = ''
  /** A finish is on its way; a poll that already sees phase 'ready' must not leave the screen. */
  private finishing = false
  private tapBlockedUntil = 0

  // Optimistic changes not yet confirmed by the server.
  private pendingPicks = new Map<number, PickView['status']>()
  private pendingOrders = new Map<number, OrderView['status']>()
  private pendingNotes = new Map<number, NoteView['status']>()

  private queue: Action[] = []
  private draining = false
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private polling = false
  private pairTimer: ReturnType<typeof setTimeout> | null = null
  private screenTimer: ReturnType<typeof setTimeout> | null = null
  private flashTimer: ReturnType<typeof setTimeout> | null = null
  private mic: MicWindow | null = null
  /** The short screen's one listening window ends at this time (ms); 0 when it's closed for good. */
  private micDeadline = 0
  private gestures = new GestureReader()
  private closed = false

  constructor(
    private bridge: EvenAppBridge,
    private lens: Lens,
    private api: Api,
  ) {}

  // ───────────────────────── start and pairing ─────────────────────────

  async start(): Promise<void> {
    this.render()
    const token = await loadToken(this.bridge)
    if (!token) return this.pair()
    this.api.token = token
    await this.loadReady(null)
  }

  private async loadReady(message: string | null): Promise<void> {
    this.go({ kind: 'ready', message })
    try {
      const s = await this.api.state()
      this.setOffline(false)
      this.applyState(s, true)
    } catch (err) {
      if (this.isAuth(err)) return
      if (err instanceof ApiFailure && err.kind === 'network') {
        this.setOffline(true)
        this.later(() => this.screen.kind === 'ready' && void this.loadReady(message), POLL_MS)
      } else {
        this.go({ kind: 'ready', message: errorText(err) })
      }
    }
  }

  private async pair(): Promise<void> {
    this.stopPolling()
    this.api.token = null
    // A new pairing can be a new server or shop, whose session ids start again.
    this.state = null
    this.stateKey = ''
    if (this.pairTimer) clearTimeout(this.pairTimer)
    this.go({ kind: 'pairWait', message: 'Getting a setup code...' })
    try {
      const res = await this.api.pairStart()
      this.setOffline(false)
      if ('token' in res) return this.paired(res.token)
      const expiresAt = typeof res.expiresAt === 'number' ? res.expiresAt : Date.parse(res.expiresAt)
      this.go({ kind: 'setup', pairingId: String(res.pairingId), secret: res.pairingSecret, code: res.code, setupUrl: res.setupUrl, expiresAt })
      this.pairTimer = setTimeout(() => void this.pollPairing(), 2000)
    } catch (err) {
      log(`pair start failed: ${String(err)}`)
      this.setOffline(err instanceof ApiFailure && err.kind === 'network')
      this.go({ kind: 'pairWait', message: errorText(err) })
      this.pairTimer = setTimeout(() => void this.pair(), 3000)
    }
  }

  private async pollPairing(): Promise<void> {
    this.pairTimer = null
    const s = this.screen
    if (s.kind !== 'setup') return
    try {
      const res = await this.api.pairStatus(s.pairingId, s.secret)
      this.setOffline(false)
      if (this.screen !== s) return
      if (res.status === 'paired' && res.token) return this.paired(res.token)
      if (res.status === 'expired' || Date.now() > s.expiresAt) return this.pair()
    } catch (err) {
      this.setOffline(err instanceof ApiFailure && err.kind === 'network')
      // The server no longer knows this pairing (or its secret): start a new one.
      if (err instanceof ApiFailure && err.kind === 'http' && (err.status === 403 || err.status === 404)) {
        if (this.screen === s) return this.pair()
      }
    }
    this.render()
    if (this.screen === s) this.pairTimer = setTimeout(() => void this.pollPairing(), 2000)
  }

  private async paired(token: string): Promise<void> {
    const kept = await saveToken(this.bridge, token)
    log(kept ? 'paired; token stored' : 'paired; token kept for this run only')
    this.api.token = token
    await this.loadReady(null)
  }

  /** On a 401, forget the token and pair again. Returns true when it did. */
  private isAuth(err: unknown): boolean {
    if (err instanceof ApiFailure && err.kind === 'auth') {
      log('server says the token is not valid; pairing again')
      this.queue = []
      this.finishing = false
      void clearToken(this.bridge)
      void this.pair()
      return true
    }
    return false
  }

  // ───────────────────────── state ─────────────────────────

  private applyState(s: StateResponse, force: boolean): void {
    // An answer older than the one applied changes nothing: a poll sent before a tap's answer,
    // or a repeat answered from the server's cache for an earlier session. Session ids only grow.
    const cur = this.state
    if (cur && cur.sessionId !== null && s.sessionId !== null) {
      if (s.sessionId < cur.sessionId || (s.sessionId === cur.sessionId && s.version < cur.version)) {
        log(`stale state for session ${s.sessionId} v${s.version} (have ${cur.sessionId} v${cur.version}): ignored`)
        return
      }
    }
    if (this.screen.kind === 'finished') {
      const last = s.lastSummary
      if (last && JSON.stringify(last) !== JSON.stringify(this.screen.summary)) {
        log(`finish summary updated: reorder ${last.reorder.join(', ') || 'none'}`)
        this.screen = { kind: 'finished', summary: last }
        this.render()
      }
      // Polling on this screen only waits for the Finish write to land.
      if (!last || s.unsaved.waiting === 0) this.stopPolling()
    }
    const waitingNow = this.screen.kind === 'finished' || s.unsaved.oldestAgeSec > 20
    const bucket = s.unsaved.waiting > 0 && waitingNow ? s.unsaved.waiting : 0
    const key = `${s.sessionId ?? '-'}|${s.version}|${s.phase}|${s.notice ?? ''}|${bucket}`
    if (!force && key === this.stateKey) return
    this.stateKey = key
    const before = cur?.sessionId ?? null
    this.state = s
    if (SESSION_SCREENS.has(this.screen.kind) && !this.finishing) {
      // The session ended elsewhere (or was finished): back to ready.
      // ('done' is left to the finish action, which shows the summary.)
      if (s.phase === 'ready') {
        this.go({ kind: 'ready', message: null })
        return
      }
      // The screen follows the server's session and phase: a refused pick reopens picking, and
      // a newer session replaces whatever an older one left on the lens.
      const want = s.phase === 'packing' ? 'packing' : s.phase === 'picking' ? 'picking' : null
      const on = this.screen.kind === 'packing' || this.screen.kind === 'note' ? 'packing' : 'picking'
      if (want && (want !== on || (before !== null && s.sessionId !== before))) {
        log(`server has session ${s.sessionId} in ${s.phase}: leaving ${this.screen.kind}`)
        this.enterSession()
        return
      }
    }
    this.clampCursors()
    this.render()
  }

  /** The server state with optimistic changes on top. */
  private view(): StateResponse | null {
    const s = this.state
    if (!s) return null
    if (!this.pendingPicks.size && !this.pendingOrders.size && !this.pendingNotes.size) return s
    return {
      ...s,
      picks: s.picks.map(p => (this.pendingPicks.has(p.id) ? { ...p, status: this.pendingPicks.get(p.id)! } : p)),
      orders: s.orders.map(o => (this.pendingOrders.has(o.id) ? { ...o, status: this.pendingOrders.get(o.id)! } : o)),
      notes: s.notes.map(n => (this.pendingNotes.has(n.id) ? { ...n, status: this.pendingNotes.get(n.id)! } : n)),
    }
  }

  private startPolling(): void {
    if (this.pollTimer !== null) return
    this.pollTimer = setInterval(() => void this.pollOnce(), POLL_MS)
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  private async pollOnce(): Promise<void> {
    if (this.polling || !this.api.token) return
    this.polling = true
    try {
      const s = await this.api.state()
      if (!this.queue.length) this.setOffline(false)
      this.applyState(s, false)
    } catch (err) {
      if (this.isAuth(err)) return
      if (err instanceof ApiFailure && err.kind === 'network') this.setOffline(true)
    } finally {
      this.polling = false
    }
  }

  // ───────────────────────── action queue ─────────────────────────
  // Actions run one at a time, in order. A network failure retries the same action with
  // backoff, so a tap is never lost; every action is safe to repeat.

  private enqueue(action: Action): void {
    this.queue.push(action)
    void this.drain()
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    let delay = 1000
    try {
      while (this.queue.length && !this.closed) {
        const a = this.queue[0]
        let res: unknown
        try {
          res = await a.run()
        } catch (err) {
          if (this.isAuth(err)) return
          if (err instanceof ApiFailure && err.kind === 'network') {
            // No answer, or one cut off: the same action again, with the same key.
            log(`${a.label}: no connection, retrying in ${delay} ms`)
            this.setOffline(true)
            await sleep(delay)
            delay = Math.min(delay * 2, 8000)
            continue
          }
          this.queue.shift()
          log(`${a.label} refused: ${String(err)}`)
          try {
            a.settle?.()
            a.fail?.(err instanceof ApiFailure ? err : new ApiFailure('http', 0, null))
          } catch (e) {
            log(`${a.label}: ${String(e)}`)
          }
          void this.pollOnce()
          this.render()
          continue
        }
        // A whole, checked answer (see Api.call): the action is done, and leaves the queue once.
        this.queue.shift()
        delay = 1000
        try {
          if (this.offline) this.setOffline(false)
          a.settle?.()
          const state = stateOf(res)
          if (state && !a.keepScreen) this.applyState(state, true)
          a.done?.(res)
        } catch (err) {
          log(`${a.label}: ${String(err)}`)
          this.render()
        }
      }
    } finally {
      this.draining = false
    }
  }

  // ───────────────────────── events ─────────────────────────

  private loggedAudioShape = false

  onEvent(event: EvenHubEvent): void {
    const audio = event.audioEvent
    if (audio?.audioPcm) {
      const role = rawSpeakerRole(event)
      if (!this.loggedAudioShape) {
        this.loggedAudioShape = true
        const raw = (event as { jsonData?: Record<string, unknown> }).jsonData
        log(`first audio frame: raw keys [${raw ? Object.keys(raw).join(', ') : 'none'}], role sent: ${role ?? 'none'}, SDK role: ${audio.speakerRole}`)
      }
      this.mic?.feed(audio.audioPcm, role)
    }
    const g = this.gestures.read(event)
    if (g) this.onGesture(g)
  }

  private onGesture(g: Gesture): void {
    log(`gesture ${g} on ${this.screen.kind}`)
    if (g === 'double') {
      // Exit only. Clean up on SYSTEM_EXIT_EVENT, since the wearer can still cancel.
      void this.bridge.shutDownPageContainer(1)
      return
    }
    if (g === 'exit') return this.cleanup()
    if (g === 'background') {
      this.closeMic()
      return
    }
    if (g === 'foreground') {
      if (this.screen.kind === 'ready') void this.loadReady(null)
      else void this.pollOnce()
      return
    }
    if (this.devError) {
      this.devError = null
      this.render()
    }
    if (g === 'tap' && Date.now() < this.tapBlockedUntil) return
    switch (this.screen.kind) {
      case 'ready':
        if (g === 'tap') void this.tapReady()
        return
      case 'picking':
        return this.onPicking(g)
      case 'short':
        return this.onShort(g)
      case 'result':
        if (g === 'tap') this.leaveResult()
        return
      case 'packing':
        return this.onPacking(g)
      case 'note':
        return this.onNote(g)
      case 'error':
        if (g === 'tap') void this.loadReady(null)
        return
      default:
        return
    }
  }

  // ───────────────────────── ready ─────────────────────────

  private starting = false

  private async tapReady(): Promise<void> {
    const s = this.state
    if (this.starting) return
    if (!s) return this.loadReady(null)
    const resume = s.phase === 'picking' || s.phase === 'packing'
    const afterDone = s.phase === 'done' && !s.preview
    if (!resume && !afterDone && s.shop.demo && s.preview?.orders === 0) return this.resetSample()
    if (!resume && !afterDone && (!s.preview || s.preview.orders === 0)) return this.loadReady(null)
    this.starting = true
    this.go({ kind: 'ready', message: resume ? 'Resuming...' : 'Reading the Sheet...' })
    try {
      // Each attempt is its own action: a refused start (writes pending) must not be replayed.
      const res = await this.api.start(newActionKey())
      this.setOffline(false)
      this.state = null
      this.applyState(res, true)
      this.enterSession()
    } catch (err) {
      if (this.isAuth(err)) return
      if (err instanceof ApiFailure && err.kind === 'network') this.setOffline(true)
      if (err instanceof ApiFailure && err.body?.error === 'writes_pending') {
        // The last session's changes are still on their way to the Sheet. Try again by itself.
        const screen: Screen = { kind: 'ready', message: err.lensMessage ?? 'Saving the last session...' }
        this.go(screen)
        this.later(() => {
          if (this.screen === screen) void this.tapReady()
        }, POLL_MS)
        return
      }
      this.go({ kind: 'ready', message: err instanceof ApiFailure && err.kind === 'network' ? 'Tap to try again' : errorText(err) })
    } finally {
      this.starting = false
    }
  }

  /** Demo mode, with every order done: the server puts the sample shop back for another run. */
  private async resetSample(): Promise<void> {
    this.starting = true
    this.go({ kind: 'ready', message: 'Resetting the sample shop...' })
    try {
      const res = await this.api.resetSample(newActionKey())
      this.setOffline(false)
      this.applyState(res, true)
      this.go({ kind: 'ready', message: 'Sample shop reset' })
    } catch (err) {
      if (this.isAuth(err)) return
      const network = err instanceof ApiFailure && err.kind === 'network'
      if (network) this.setOffline(true)
      this.go({ kind: 'ready', message: network ? 'Tap to try again' : errorText(err) })
    } finally {
      this.starting = false
    }
  }

  private enterSession(): void {
    const s = this.view()
    if (!s) return
    if (s.phase === 'packing') {
      this.packCursor = this.nextUnhandled(-1)
      this.packPage = 0
      this.go({ kind: 'packing' })
    } else {
      this.pickCursor = this.nextOpen(-1)
      this.go({ kind: 'picking' })
    }
    this.startPolling()
  }

  // ───────────────────────── picking ─────────────────────────

  private rows(): S.Row[] {
    return S.rowsOf(this.view()?.picks ?? [])
  }

  /** The next open pick after `from`, wrapping round; the action row when none is open. */
  private nextOpen(from: number): number {
    const picks = this.view()?.picks ?? []
    const open = (p: PickView) => p.status === 'open' && !p.held
    for (let i = from + 1; i < picks.length; i++) if (open(picks[i])) return i
    for (let i = 0; i <= Math.min(from, picks.length - 1); i++) if (open(picks[i])) return i
    return picks.length
  }

  private onPicking(g: Gesture): void {
    const rows = this.rows()
    if (g === 'up') this.pickCursor = Math.max(0, this.pickCursor - 1)
    else if (g === 'down') this.pickCursor = Math.min(rows.length - 1, this.pickCursor + 1)
    else if (g === 'tap') return this.tapPick(rows[this.pickCursor])
    else if (g === 'hold') {
      const row = rows[this.pickCursor]
      if (row?.kind === 'pick' && row.pick.held) return this.showFlash(S.HELD)
      if (row?.kind === 'pick') this.openShort(row.pick)
      return
    }
    this.render()
  }

  private tapPick(row: S.Row | undefined): void {
    if (!row) return
    if (row.kind === 'action') {
      const open = this.nextOpen(-1)
      if (open < (this.view()?.picks.length ?? 0)) {
        this.pickCursor = open
        this.render()
        return
      }
      return this.startPacking()
    }
    const pick = row.pick
    if (pick.held) return this.showFlash(S.HELD)
    if (pick.status === 'short') return this.showFlash('Hold to change the count')
    const to = pick.status === 'open' ? 'picked' : 'open'
    this.pendingPicks.set(pick.id, to)
    if (to === 'picked') this.pickCursor = this.nextOpen(this.pickCursor)
    this.render()
    const key = newActionKey()
    this.enqueue({
      label: `toggle ${pick.sku} -> ${to}`,
      run: () => this.api.toggle(pick.id, to, key),
      settle: () => {
        if (this.pendingPicks.get(pick.id) === to) this.pendingPicks.delete(pick.id)
      },
      fail: err => this.showFlash(err.lensMessage ?? (err.status === 409 ? 'Hold to change the count' : errorText(err))),
    })
  }

  private startPacking(): void {
    const sessionId = this.state?.sessionId
    if (sessionId == null) return this.showFlash('No session open. Tap to start')
    const nav = this.nav
    this.showFlash('Starting packing...')
    const key = newActionKey()
    this.enqueue({
      label: 'pack',
      run: () => this.api.pack(sessionId, key),
      done: res => {
        if (this.nav !== nav) return
        this.flash = null
        // The answer says where the server is. A late repeat can come back for a newer session
        // still picking (say, one started since): stay with that, and don't open packing on it.
        const s = stateOf(res)
        if (!s || s.sessionId !== sessionId || s.phase !== 'packing' || this.state?.sessionId !== sessionId) {
          log(`pack answered session ${s?.sessionId ?? 'none'} in ${s?.phase ?? 'unknown'}: not packing ${sessionId}`)
          void this.pollOnce()
          this.render()
          return
        }
        this.packCursor = this.nextUnhandled(-1)
        this.packPage = 0
        this.go({ kind: 'packing' })
      },
      fail: err => {
        const open = this.nextOpen(-1)
        if (open < (this.view()?.picks.length ?? 0)) this.pickCursor = open
        this.showFlash(err.lensMessage ?? errorText(err))
      },
    })
  }

  // ───────────────────────── short ─────────────────────────

  private openShort(pick: PickView): void {
    const max = Math.max(0, pick.need - 1)
    const start = pick.status === 'short' && pick.found !== null ? pick.found : pick.shortDefault
    this.go({ kind: 'short', pickId: pick.id, count: clamp(start, 0, max), voice: null, listening: false, saving: false })
    // One listening window per opening of the short screen, 6 s in all.
    this.micDeadline = Date.now() + MIC_WINDOW_MS
    void this.listen()
  }

  private shortPick(): PickView | null {
    const s = this.screen
    if (s.kind !== 'short') return null
    return this.view()?.picks.find(p => p.id === s.pickId) ?? null
  }

  private onShort(g: Gesture): void {
    const s = this.screen
    const pick = this.shortPick()
    if (s.kind !== 'short' || !pick || s.saving) return
    const max = Math.max(0, pick.need - 1)
    if (g === 'up') s.count = clamp(s.count + 1, 0, max)
    else if (g === 'down') s.count = clamp(s.count - 1, 0, max)
    else if (g === 'hold') {
      this.closeMic()
      this.go({ kind: 'picking' })
      return
    } else if (g === 'tap') return this.confirmShort(pick, s.count)
    this.render()
  }

  private confirmShort(pick: PickView, found: number): void {
    const s = this.screen
    if (s.kind !== 'short') return
    s.saving = true
    this.closeMic()
    this.render()
    const nav = this.nav
    // A new key per confirmation: a deliberate recount is a new action; a retry of this one is not.
    const key = newActionKey()
    this.enqueue({
      label: `short ${pick.sku} found ${found}`,
      run: () => this.api.short(pick.id, found, key),
      done: res => {
        if (this.nav !== nav) return
        const result = (res as { result?: ShortResult }).result
        const idx = this.view()?.picks.findIndex(p => p.id === pick.id) ?? -1
        this.pickCursor = this.nextOpen(idx)
        if (!result) return this.go({ kind: 'picking' })
        this.go({ kind: 'result', result })
        this.screenTimer = setTimeout(() => {
          // A tap meant for the result screen can land just after it closes; don't let it pick.
          this.tapBlockedUntil = Date.now() + 800
          this.leaveResult()
        }, RESULT_MS)
      },
      fail: err => {
        if (this.nav !== nav) return
        s.saving = false
        s.voice = err.lensMessage ?? errorText(err)
        this.render()
      },
    })
  }

  private leaveResult(): void {
    if (this.screen.kind !== 'result') return
    this.go({ kind: 'picking' })
  }

  private async listen(): Promise<void> {
    const s = this.screen
    if (s.kind !== 'short' || s.saving || this.mic) return
    // The window never outlives the 6 s the screen opened with.
    const left = this.micDeadline - Date.now()
    if (left < MIC_MIN_REOPEN_MS) return
    const mic = new MicWindow(this.bridge, end => void this.heard(s, end), left)
    this.mic = mic
    s.listening = true
    this.render()
    const ok = await mic.start()
    if (!ok) {
      if (this.mic === mic) this.mic = null
      s.listening = false
      if (this.screen === s) {
        s.voice = 'Mic not available. Scroll instead'
        this.micDeadline = 0
        this.render()
      }
    }
  }

  private async heard(s: Extract<Screen, { kind: 'short' }>, end: MicEnd): Promise<void> {
    this.mic = null
    s.listening = false
    if (this.screen !== s) return
    if (end.reason === 'stopped') return this.render()
    const pick = this.shortPick()
    if (end.pcm && pick) {
      s.voice = 'Hearing it...'
      this.render()
      try {
        const res = await this.api.voiceCount(pick.id, end.pcm)
        if (this.screen !== s || s.saving) return
        const n = Math.round(res.count)
        if (res.understood && n >= 0 && n <= pick.need - 1) {
          s.count = n
          s.voice = `Heard: "${res.transcript.trim()}"`
          // Voice set the count; the tap confirms it. Nothing more to listen for.
          this.micDeadline = 0
        } else if (end.guess && !res.transcript.trim()) {
          // A guessed window that held no words: nothing was said, so say nothing.
          s.voice = null
        } else {
          s.voice = "Didn't catch that"
        }
      } catch (err) {
        if (this.screen !== s) return
        log(`voice count failed: ${String(err)}`)
        if (err instanceof ApiFailure && err.lensMessage) {
          // The server can't hear at all (e.g. "Mic not available. Scroll instead"): stop listening.
          s.voice = err.lensMessage
          this.micDeadline = 0
        } else {
          s.voice = "Didn't catch that"
        }
      }
    }
    this.render()
    // Another utterance is welcome only inside the same 6 s window.
    if (this.screen === s && !s.saving && this.micTimeLeft()) void this.listen()
  }

  private micTimeLeft(): boolean {
    return this.micDeadline - Date.now() >= MIC_MIN_REOPEN_MS
  }

  private closeMic(): void {
    this.micDeadline = 0
    const mic = this.mic
    this.mic = null
    mic?.stop()
  }

  // ───────────────────────── packing ─────────────────────────

  /** The next order not yet handled after `from`, wrapping; the finish row when all are handled. */
  private nextUnhandled(from: number): number {
    const orders = this.view()?.orders ?? []
    const open = (o: OrderView) => o.status === 'open' && !o.held
    for (let i = from + 1; i < orders.length; i++) if (open(orders[i])) return i
    for (let i = 0; i <= Math.min(from, orders.length - 1); i++) if (open(orders[i])) return i
    return orders.length
  }

  /** Pages the order at `index` takes on the lens; the finish row has one. */
  private pagesOf(index: number): number {
    const o = this.view()?.orders[index]
    return o ? S.packPages(o) : 1
  }

  private onPacking(g: Gesture): void {
    const orders = this.view()?.orders ?? []
    if (g === 'down') {
      // Next page of this order, then the next order.
      if (this.packPage < this.pagesOf(this.packCursor) - 1) this.packPage++
      else if (this.packCursor < orders.length) {
        this.packCursor++
        this.packPage = 0
      }
    } else if (g === 'up') {
      // Previous page, then the previous order's last page.
      if (this.packPage > 0) this.packPage--
      else if (this.packCursor > 0) {
        this.packCursor--
        this.packPage = this.pagesOf(this.packCursor) - 1
      }
    } else if (g === 'tap') return this.tapPack(orders)
    else return
    this.render()
  }

  private tapPack(orders: OrderView[]): void {
    if (this.packCursor >= orders.length) {
      const next = this.nextUnhandled(-1)
      if (next < orders.length) {
        this.packCursor = next
        this.packPage = 0
        this.render()
        return
      }
      return this.finish()
    }
    // The wearer must see every line before packing: a tap on an earlier page shows the next one.
    if (this.packPage < this.pagesOf(this.packCursor) - 1) {
      this.packPage++
      this.render()
      return
    }
    const o = orders[this.packCursor]
    if (o.status !== 'open') {
      const note = this.noteFor(o)
      if (o.status === 'short' && note && (note.status === 'drafting' || note.status === 'ready')) {
        this.go({ kind: 'note', noteId: note.id, orderId: o.id })
        return
      }
      return this.showFlash(o.status === 'packed' ? 'Already packed' : 'Already marked short')
    }
    if (o.held) return this.showFlash(S.HELD)
    const picked = o.lines.reduce((n, l) => n + l.picked, 0)
    const status: OrderView['status'] = o.isShort || picked === 0 ? 'short' : 'packed'
    this.pendingOrders.set(o.id, status)
    const key = newActionKey()
    this.enqueue({
      label: `packed ${o.orderNo}`,
      run: () => this.api.packed(o.id, key),
      settle: () => {
        if (this.pendingOrders.get(o.id) === status) this.pendingOrders.delete(o.id)
      },
      fail: err => this.showFlash(err.lensMessage ?? errorText(err)),
    })
    const note = status === 'short' ? this.noteFor(o) : null
    if (note) {
      this.go({ kind: 'note', noteId: note.id, orderId: o.id })
      return
    }
    this.packCursor = this.nextUnhandled(this.packCursor)
    this.packPage = 0
    this.render()
  }

  private noteFor(o: OrderView): NoteView | null {
    const notes = this.view()?.notes ?? []
    return notes.find(n => (o.noteId !== null ? n.id === o.noteId : n.orderId === o.id)) ?? null
  }

  private onNote(g: Gesture): void {
    const s = this.screen
    if (s.kind !== 'note') return
    const note = this.view()?.notes.find(n => n.id === s.noteId) ?? null
    if (g === 'tap') {
      if (!note || note.status === 'drafting' || !note.message) return this.showFlash('Still drafting the note')
      return this.decideNote(s.noteId, s.orderId, 'approved')
    }
    if (g === 'hold') return this.decideNote(s.noteId, s.orderId, 'skipped')
  }

  private decideNote(noteId: number, orderId: number, status: 'approved' | 'skipped'): void {
    this.pendingNotes.set(noteId, status)
    const key = newActionKey()
    this.enqueue({
      label: `note ${noteId} ${status}`,
      run: () => (status === 'approved' ? this.api.approve(noteId, key) : this.api.skip(noteId, key)),
      settle: () => {
        if (this.pendingNotes.get(noteId) === status) this.pendingNotes.delete(noteId)
      },
      fail: err => this.showFlash(err.lensMessage ?? errorText(err)),
    })
    const idx = this.view()?.orders.findIndex(o => o.id === orderId) ?? -1
    this.packCursor = this.nextUnhandled(idx)
    this.packPage = 0
    this.go({ kind: 'packing' })
  }

  private finish(): void {
    if (this.finishing) return
    const sessionId = this.state?.sessionId
    if (sessionId == null) return this.showFlash('No session open. Tap to start')
    this.finishing = true
    // The server waits for queued Sheet writes before it answers, so this can take a few seconds.
    this.showFlash('Finishing...', 15000)
    // One key for every try: a retry after a lost or cut-off answer gets the same summary.
    const key = newActionKey()
    this.enqueue({
      label: 'finish',
      run: () => this.api.finish(sessionId, key),
      keepScreen: true,
      settle: () => {
        this.finishing = false
      },
      done: res => {
        const { summary, state } = res as { summary: Summary; state: StateResponse }
        this.state = state
        this.go({ kind: 'finished', summary })
        // The Sheet write may land after this answer: until it does, keep asking for the
        // summary the server saves when it lands, with the Reorder list the Sheet got.
        if (state.unsaved.waiting > 0) this.startPolling()
      },
      fail: err => this.showFlash(err.lensMessage ?? errorText(err)),
    })
  }

  // ───────────────────────── rendering ─────────────────────────

  private go(screen: Screen): void {
    if (this.screenTimer) clearTimeout(this.screenTimer)
    this.screenTimer = null
    if (this.screen.kind === 'short' && screen.kind !== 'short') this.closeMic()
    this.screen = screen
    this.nav++
    this.flash = null
    if (SESSION_SCREENS.has(screen.kind)) this.startPolling()
    else this.stopPolling()
    this.render()
  }

  private showFlash(text: string, ms = 2500): void {
    this.flash = { text, until: Date.now() + ms }
    if (this.flashTimer) clearTimeout(this.flashTimer)
    this.flashTimer = setTimeout(() => {
      this.flashTimer = null
      this.render()
    }, ms + 100)
    this.render()
  }

  showDevError(text: string): void {
    this.devError = { text, until: Date.now() + 8000 }
    this.later(() => this.render(), 8100)
    this.render()
  }

  private setOffline(on: boolean): void {
    if (this.offline === on) return
    this.offline = on
    this.render()
  }

  private clampCursors(): void {
    const s = this.view()
    if (!s) return
    this.pickCursor = clamp(this.pickCursor, 0, s.picks.length)
    this.packCursor = clamp(this.packCursor, 0, s.orders.length)
    this.packPage = clamp(this.packPage, 0, this.pagesOf(this.packCursor) - 1)
  }

  private render(): void {
    if (this.closed) return
    const frame = this.frame()
    const now = Date.now()
    if (this.devError && this.devError.until > now) {
      frame.header = 'DEV ERROR'
      frame.body = [...S.errorFrame(this.devError.text).body]
    } else if (!['boot', 'setup', 'pairWait'].includes(this.screen.kind)) {
      const notice = S.noticeHeader(this.offline, this.view(), this.screen.kind === 'finished')
      if (notice) frame.header = notice
    } else if (this.offline) {
      frame.header = 'No connection. Retrying'
    }
    this.lens.show(frame.header, frame.body)
    const shown = this.lens.current()
    mirrorLens(shown.header, shown.body)
    setStatus(this.screen.kind)
  }

  private frame(): S.Frame {
    const sc = this.screen
    const s = this.view()
    const flash = this.flash && this.flash.until > Date.now() ? this.flash.text : null
    switch (sc.kind) {
      case 'boot':
        return S.bootFrame()
      case 'pairWait':
        return S.pairingWaitFrame(sc.message)
      case 'setup':
        return S.setupFrame(sc.setupUrl, sc.code, Math.ceil((sc.expiresAt - Date.now()) / 60000))
      case 'ready':
        return S.readyFrame(s, sc.message)
      case 'picking':
        return s ? S.pickingFrame(s, Math.min(this.pickCursor, s.picks.length), flash) : S.bootFrame()
      case 'short': {
        const pick = this.shortPick()
        if (!pick) return S.bootFrame()
        const voice = sc.voice ?? (sc.listening ? 'Listening...' : null)
        // Once the 6 s window is over, the mic stays closed until the screen opens again.
        const canSpeak = sc.listening || this.micTimeLeft()
        return S.shortFrame({ pick, count: sc.count, voice, saving: sc.saving, canSpeak })
      }
      case 'result':
        return S.shortResultFrame(sc.result)
      case 'packing':
        return s ? S.packingFrame(s, Math.min(this.packCursor, s.orders.length), this.packPage, flash) : S.bootFrame()
      case 'note': {
        const note = s?.notes.find(n => n.id === sc.noteId) ?? null
        const order = s?.orders.find(o => o.id === sc.orderId)
        const f = S.noteFrame(note, order?.orderNo ?? '')
        if (flash) f.body = [...f.body.slice(0, 7), '', flash]
        return f
      }
      case 'finished':
        return S.finishedFrame(sc.summary)
      case 'error':
        return S.errorFrame(sc.message)
    }
  }

  private later(fn: () => void, ms: number): void {
    setTimeout(() => {
      if (!this.closed) fn()
    }, ms)
  }

  cleanup(): void {
    if (this.closed) return
    this.closeMic()
    this.stopPolling()
    if (this.pairTimer) clearTimeout(this.pairTimer)
    if (this.screenTimer) clearTimeout(this.screenTimer)
    this.closed = true
    log('app closed')
  }
}

function stateOf(res: unknown): StateResponse | null {
  if (!res || typeof res !== 'object') return null
  const r = res as Partial<StateResponse> & { state?: StateResponse }
  if (typeof r.version === 'number' && Array.isArray(r.picks)) return r as StateResponse
  if (r.state && typeof r.state.version === 'number') return r.state
  return null
}

function errorText(err: unknown): string {
  if (err instanceof ApiFailure) {
    if (err.lensMessage) return err.lensMessage
    if (err.kind === 'network') return 'No connection. Retrying'
    return `Server said ${err.status}. Try again`
  }
  return 'Something went wrong. Try again'
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n))
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}
