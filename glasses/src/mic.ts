// One listening window on the short screen: the mic opens, collects PCM (s16le, 16 kHz, mono),
// and closes after 6 s, after 1 s of silence following speech, or when stop() is called.
import { AudioSpeakerRole, type EvenAppBridge, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import { MAX_PCM_BYTES, MIC_SILENCE_MS, MIC_WINDOW_MS } from './config'
import { log } from './log'

/**
 * How a listening window ended. `guess` is set when the VAD never heard speech start but the
 * window had sound well above the room's level, so the audio goes to the transcriber anyway.
 */
export type MicEnd = { pcm: Uint8Array | null; reason: 'silence' | 'timeout' | 'stopped'; guess?: boolean }

const BYTES_PER_MS = 32 // 16000 samples/s * 2 bytes / 1000
const MIN_SPEECH_MS = 150
/** The mic may click as it opens: these first frames are never taken for speech or for the room. */
const CLICK_MS = 200
/**
 * Until then the room's level is still being measured: nothing is decided, but the frames are
 * kept, so a count said straight away is found once the level is known.
 */
const WARMUP_MS = 800
const MIN_OPEN_RMS = 400
/** Speech opens the VAD at this many times the room's level (about 10 dB). */
const OPEN_FACTOR = 3

export class MicWindow {
  private chunks: Uint8Array[] = []
  private size = 0
  private open = false
  private done = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private noiseFloor = -1
  private heardMs = 0
  private speaking = false
  private loudMs = 0
  private quietMs = 0
  private heardSpeech = false
  /** Level and length of every frame after the click, in order. */
  private frames: { level: number; ms: number }[] = []
  /** Loudest frame after the warm-up, and when it came (ms of audio). */
  private peak = 0
  private peakAt = 0
  /** Set when the VAD missed the start of speech but heard it and the quiet after it. */
  private guessed = false

  constructor(
    private bridge: EvenAppBridge,
    private onEnd: (end: MicEnd) => void,
    /** How long this window may stay open: what's left of the screen's 6 s. */
    private windowMs = MIC_WINDOW_MS,
  ) {}

  /** Opens the mic. Resolves false when the SDK says no. */
  async start(): Promise<boolean> {
    let ok = false
    try {
      ok = await this.bridge.audioControl(true)
    } catch (err) {
      log(`audioControl(true) threw: ${String(err)}`)
    }
    if (!ok) {
      log('audioControl(true) returned false')
      return false
    }
    if (this.done) {
      // stop() came while the mic was opening.
      void this.close()
      return true
    }
    this.open = true
    this.timer = setTimeout(() => void this.finish('timeout'), Math.min(this.windowMs, MIC_WINDOW_MS))
    return true
  }

  /**
   * Feed one PCM frame. `role` is the speaker role the host actually sent, or undefined when
   * the host sent none (older hosts): with a role, only the wearer's own speech ('self') counts.
   */
  feed(pcm: Uint8Array, role: string | undefined): void {
    if (!this.open || this.done) return
    if (role !== undefined && role !== AudioSpeakerRole.Self) return
    if (this.size + pcm.length <= MAX_PCM_BYTES) {
      this.chunks.push(pcm)
      this.size += pcm.length
    }
    this.vad(pcm)
  }

  stop(): void {
    void this.finish('stopped')
  }

  // Voice activity with hysteresis: a high bar to open, about half of it to stay open. The room's
  // level follows the quietest frame: it drops at once and rises slowly, so a count said straight
  // after the hold, while the room is still being measured, isn't taken for the room.
  private vad(pcm: Uint8Array): void {
    const ms = pcm.length / BYTES_PER_MS
    const level = rms(pcm)
    this.heardMs += ms
    if (this.heardMs <= CLICK_MS) return
    this.frames.push({ level, ms })
    if (this.noiseFloor < 0 || level < this.noiseFloor) this.noiseFloor = level
    if (this.heardMs <= WARMUP_MS) return
    if (level > this.peak) {
      this.peak = level
      this.peakAt = this.heardMs
    }
    const openAt = Math.max(MIN_OPEN_RMS, this.noiseFloor * OPEN_FACTOR)
    const stayAt = openAt * 0.5
    if (!this.speaking) {
      this.loudMs = level > openAt ? this.loudMs + ms : 0
      if (this.loudMs >= MIN_SPEECH_MS || this.spokeEarlier(openAt)) {
        this.speaking = true
        this.heardSpeech = true
        // Quiet since then counts toward the second of silence that ends the window.
        this.quietMs = 0
        for (let i = this.frames.length - 1; i >= 0 && this.frames[i].level < stayAt; i--) this.quietMs += this.frames[i].ms
        if (this.quietMs >= MIC_SILENCE_MS) void this.finish('silence')
        return
      }
      // Speech that started before the room was measured: loud then, and quiet for a second now.
      if (this.peak >= openAt && this.heardMs - this.peakAt >= MIC_SILENCE_MS && level < stayAt) {
        this.guessed = true
        void this.finish('silence')
        return
      }
      if (level < stayAt) this.noiseFloor = this.noiseFloor * 0.95 + level * 0.05
      return
    }
    this.quietMs = level < stayAt ? this.quietMs + ms : 0
    if (this.quietMs >= MIC_SILENCE_MS) void this.finish('silence')
  }

  /**
   * Whether any earlier stretch, the warm-up included, was loud for long enough to be speech
   * against the room's level as now known.
   */
  private spokeEarlier(openAt: number): boolean {
    let run = 0
    for (const f of this.frames) {
      run = f.level > openAt ? run + f.ms : 0
      if (run >= MIN_SPEECH_MS) return true
    }
    return false
  }

  /** Whether the loudest sound stood well above the room, as speech does. */
  private soundedLikeSpeech(): boolean {
    return this.noiseFloor >= 0 && this.peak >= Math.max(MIN_OPEN_RMS, this.noiseFloor * OPEN_FACTOR)
  }

  private async finish(reason: MicEnd['reason']): Promise<void> {
    if (this.done) return
    this.done = true
    if (this.timer) clearTimeout(this.timer)
    await this.close()
    // The VAD can miss a count said while the room was still being measured. When the window
    // had sound well above the room, let the transcriber decide.
    const guess = !this.heardSpeech && (this.guessed || (reason === 'timeout' && this.soundedLikeSpeech()))
    const pcm = this.heardSpeech || guess ? concat(this.chunks, this.size) : null
    log(`mic closed (${reason}), ${this.size} bytes, speech ${this.heardSpeech ? 'yes' : guess ? 'maybe' : 'no'}, peak ${Math.round(this.peak)}, floor ${Math.round(this.noiseFloor)}`)
    this.onEnd({ pcm, reason, guess })
  }

  private async close(): Promise<void> {
    if (!this.open && !this.done) return
    this.open = false
    try {
      const ok = await this.bridge.audioControl(false)
      if (!ok) log('audioControl(false) returned false')
    } catch (err) {
      log(`audioControl(false) threw: ${String(err)}`)
    }
  }
}

function rms(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const n = Math.floor(pcm.byteLength / 2)
  if (n === 0) return 0
  let sum = 0
  for (let i = 0; i < n; i++) {
    const s = view.getInt16(i * 2, true)
    sum += s * s
  }
  return Math.sqrt(sum / n)
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size)
  let o = 0
  for (const c of chunks) {
    out.set(c, o)
    o += c.length
  }
  return out
}

/**
 * The speaker role as the host sent it, or undefined when the payload has none. The SDK's
 * AudioEvent fills a missing role with 'unknown', so read the raw payload to tell
 * "no role sent" (accept) from "role sent as unknown" (drop).
 */
export function rawSpeakerRole(event: EvenHubEvent): string | undefined {
  const seen = new Set<unknown>()
  const look = (o: unknown, depth: number): string | undefined => {
    if (!o || typeof o !== 'object' || seen.has(o) || depth > 3) return undefined
    seen.add(o)
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (/^speaker_?role$/i.test(k) && v !== undefined && v !== null && v !== '') return String(v).toLowerCase()
    }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (/pcm/i.test(k)) continue
      const r = look(v, depth + 1)
      if (r !== undefined) return r
    }
    return undefined
  }
  return look((event as { jsonData?: unknown }).jsonData, 0)
}
