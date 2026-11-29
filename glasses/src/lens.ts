// The lens: a header line and a body, two text containers redrawn in place.
import {
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerProperty,
  TextContainerUpgrade,
  type EvenAppBridge,
} from '@evenrealities/even_hub_sdk'
import { BODY_H, BODY_LINES, BODY_Y, HEADER_H, PAD } from './config'
import { fit } from './text'
import { log } from './log'

const HEADER = { containerID: 1, containerName: 'tote-head' }
const BODY = { containerID: 2, containerName: 'tote-body' }
const DEBOUNCE_MS = 120
/** A bridge call that never answers must not wedge the lens. */
const BRIDGE_TIMEOUT_MS = 4000

function withTimeout<T>(p: Promise<T>, fallback: T, what: string): Promise<T> {
  return new Promise(resolve => {
    const t = setTimeout(() => {
      log(`${what} timed out`)
      resolve(fallback)
    }, BRIDGE_TIMEOUT_MS)
    p.then(
      v => {
        clearTimeout(t)
        resolve(v)
      },
      err => {
        clearTimeout(t)
        log(`${what} failed: ${String(err)}`)
        resolve(fallback)
      },
    )
  })
}

export class Lens {
  private want = { header: '', body: '' }
  private shown: { header: string | null; body: string | null } = { header: null, body: null }
  private timer: ReturnType<typeof setTimeout> | null = null
  private writing = false
  private dirty = false
  /** Bumped on every show(); a write in flight never lands over a newer screen. */
  private gen = 0

  constructor(private bridge: EvenAppBridge) {}

  /** Creates the page. Called once. Shows text at once, so the lens is never blank. */
  async create(header: string, bodyLines: string[]): Promise<number> {
    const header0 = fit(header)
    const body0 = this.bodyText(bodyLines)
    const textObject = [
      new TextContainerProperty({
        ...HEADER, xPosition: 0, yPosition: 0, width: 576, height: HEADER_H,
        paddingLength: PAD, isEventCapture: 0, content: header0,
      }),
      new TextContainerProperty({
        ...BODY, xPosition: 0, yPosition: BODY_Y, width: 576, height: BODY_H,
        paddingLength: PAD, isEventCapture: 1, content: body0,
      }),
    ]
    let result: number = await withTimeout<number>(
      this.bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum: 2, textObject })),
      -1,
      'createStartUpPageContainer',
    )
    if (result !== 0) {
      // A page reload leaves the host's page in place, and create then answers 1 (invalid).
      // Rebuilding the page over it recovers without closing the app.
      log(`createStartUpPageContainer returned ${result}; trying rebuildPageContainer`)
      const rebuilt = await withTimeout(
        this.bridge.rebuildPageContainer(new RebuildPageContainer({ containerTotalNum: 2, textObject })),
        false,
        'rebuildPageContainer',
      )
      if (rebuilt) result = 0
    }
    if (result === 0) {
      this.shown = { header: header0, body: body0 }
      this.want = { header: header0, body: body0 }
    }
    return result
  }

  show(header: string, bodyLines: string[]): void {
    this.want = { header: fit(header), body: this.bodyText(bodyLines) }
    this.gen++
    if (this.timer === null) this.timer = setTimeout(() => void this.flush(), DEBOUNCE_MS)
  }

  /** The text the lens is meant to show now (for the phone page and logs). */
  current(): { header: string; body: string } {
    return { ...this.want }
  }

  private bodyText(lines: string[]): string {
    return lines.slice(0, BODY_LINES).map(l => fit(l)).join('\n')
  }

  private async flush(): Promise<void> {
    this.timer = null
    if (this.writing) {
      this.dirty = true
      return
    }
    this.writing = true
    try {
      do {
        this.dirty = false
        const gen = this.gen
        for (const key of ['header', 'body'] as const) {
          if (gen !== this.gen) break
          const content = this.want[key]
          if (content === this.shown[key]) continue
          const ok = await withTimeout(
            this.bridge.textContainerUpgrade(new TextContainerUpgrade({ ...(key === 'header' ? HEADER : BODY), content })),
            false,
            `textContainerUpgrade(${key})`,
          )
          if (ok) this.shown[key] = content
          else log(`textContainerUpgrade(${key}) returned false`)
        }
        if (gen !== this.gen) this.dirty = true
      } while (this.dirty)
    } catch (err) {
      log(`lens write failed: ${String(err)}`)
    } finally {
      this.writing = false
    }
  }
}
