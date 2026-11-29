// One listening window on the short screen: the mic opens, collects PCM (s16le, 16 kHz, mono),
// and closes after 6 s, after 1 s of silence following speech, or when stop() is called.
import { AudioSpeakerRole, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { MAX_PCM_BYTES, MIC_SILENCE_MS, MIC_WINDOW_MS } from './config'
import { log } from './log'

export type MicEnd = { pcm: Uint8Array | null; reason: 'silence' | 'timeout' | 'stopped' }

const BYTES_PER_MS = 32 // 16000 samples/s * 2 bytes / 1000
const MIN_SPEECH_MS = 150
/** The mic clicks as it opens; ignore that before judging speech. */
const WARMUP_MS = 800
const MIN_OPEN_RMS = 400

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

  constructor(
    private bridge: EvenAppBridge,
    private onEnd: (end: MicEnd) => void,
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
    this.timer = setTimeout(() => void this.finish('timeout'), MIC_WINDOW_MS)
    return true
  }

  /** Feed one PCM frame. Frames another speaker produced are dropped. */
  feed(pcm: Uint8Array, role?: string): void {
    if (!this.open || this.done) return
    if (role === AudioSpeakerRole.Other) return
    if (this.size + pcm.length <= MAX_PCM_BYTES) {
      this.chunks.push(pcm)
      this.size += pcm.length
    }
    this.vad(pcm)
  }

  stop(): void {
    void this.finish('stopped')
  }

  // Voice activity with hysteresis: a high bar to open, about half of it to stay open.
  private vad(pcm: Uint8Array): void {
    const ms = pcm.length / BYTES_PER_MS
    const level = rms(pcm)
    this.heardMs += ms
    if (this.heardMs <= WARMUP_MS) return
    if (this.noiseFloor < 0) {
      this.noiseFloor = level
      return
    }
    const openAt = Math.max(MIN_OPEN_RMS, this.noiseFloor * 4)
    const stayAt = openAt * 0.5
    if (!this.speaking) {
      this.loudMs = level > openAt ? this.loudMs + ms : 0
      if (this.loudMs >= MIN_SPEECH_MS) {
        this.speaking = true
        this.heardSpeech = true
        this.quietMs = 0
      } else if (level < stayAt) {
        this.noiseFloor = this.noiseFloor * 0.95 + level * 0.05
      }
      return
    }
    this.quietMs = level < stayAt ? this.quietMs + ms : 0
    if (this.quietMs >= MIC_SILENCE_MS) void this.finish('silence')
  }

  private async finish(reason: MicEnd['reason']): Promise<void> {
    if (this.done) return
    this.done = true
    if (this.timer) clearTimeout(this.timer)
    await this.close()
    const pcm = this.heardSpeech ? concat(this.chunks, this.size) : null
    log(`mic closed (${reason}), ${this.size} bytes, speech ${this.heardSpeech ? 'yes' : 'no'}`)
    this.onEnd({ pcm, reason })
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
