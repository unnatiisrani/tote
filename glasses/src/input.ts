// Turns SDK events into gestures, with the guards the G2 needs.
import { OsEventTypeList, type EvenHubEvent } from '@evenrealities/even_hub_sdk'
import { TAP_AFTER_HOLD_MS, TAP_AFTER_SCROLL_MS } from './config'

export type Gesture = 'tap' | 'up' | 'down' | 'hold' | 'double' | 'foreground' | 'background' | 'exit'

// CLICK_EVENT is 0, and protobuf drops zero values, so a tap arrives with no eventType.
// Resolve the default inside the envelope check: an event with no sysEvent/textEvent
// (an audio frame) must never read as a tap.
function typeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

export class GestureReader {
  private lastScrollAt = 0
  private lastHoldAt = 0

  constructor(private now: () => number = () => Date.now()) {}

  /** Returns the gesture in this event, or null. Stray taps after a scroll or hold return null. */
  read(event: EvenHubEvent): Gesture | null {
    const types = [typeOf(event.sysEvent), typeOf(event.textEvent)].filter((t): t is OsEventTypeList => t !== null)
    if (types.length === 0) return null
    const has = (t: OsEventTypeList) => types.includes(t)
    const t = this.now()

    if (has(OsEventTypeList.DOUBLE_CLICK_EVENT)) return 'double'
    if (has(OsEventTypeList.SYSTEM_EXIT_EVENT) || has(OsEventTypeList.ABNORMAL_EXIT_EVENT)) return 'exit'
    if (has(OsEventTypeList.FOREGROUND_ENTER_EVENT)) return 'foreground'
    if (has(OsEventTypeList.FOREGROUND_EXIT_EVENT)) return 'background'
    if (has(OsEventTypeList.LONG_PRESS_EVENT)) {
      this.lastHoldAt = t
      return 'hold'
    }
    if (has(OsEventTypeList.LONG_PRESS_RELEASE_EVENT)) {
      this.lastHoldAt = t
      return null
    }
    if (has(OsEventTypeList.SCROLL_TOP_EVENT)) {
      this.lastScrollAt = t
      return 'up'
    }
    if (has(OsEventTypeList.SCROLL_BOTTOM_EVENT)) {
      this.lastScrollAt = t
      return 'down'
    }
    if (has(OsEventTypeList.CLICK_EVENT)) {
      // The G2 sometimes reports one swipe in a run of scrolls as a tap, a little past 1 s
      // after the last scroll. A stray tap here changes stock, so drop it.
      if (t - this.lastScrollAt < TAP_AFTER_SCROLL_MS) return null
      if (t - this.lastHoldAt < TAP_AFTER_HOLD_MS) return null
      return 'tap'
    }
    return null
  }
}
