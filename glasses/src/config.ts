// Build-time constants. vite.config.ts defines VITE_SERVER_URL and VITE_BUILD from the repo root .env.
export const SERVER_URL: string = import.meta.env.VITE_SERVER_URL
export const BUILD: string = import.meta.env.VITE_BUILD
export const DEV: boolean = import.meta.env.DEV

// Layout. Measured in the simulator: line height 27 px, 576 x 288 canvas.
export const LINE_PX = 27
export const PAD = 4
export const HEADER_H = 36
export const BODY_Y = HEADER_H
export const BODY_H = 288 - HEADER_H
/** Text width inside a container, less a few pixels for the scrollbar gutter. */
export const TEXT_W = 576 - 2 * PAD - 8
/** Width for prose such as the customer note: about 33 characters, easy to read at a glance. */
export const READ_W = 360
/** Body lines that fit without a scrollbar. */
export const BODY_LINES = Math.floor((BODY_H - 2 * PAD) / LINE_PX)

export const POLL_MS = 3000
export const TAP_AFTER_SCROLL_MS = 1500
export const TAP_AFTER_HOLD_MS = 500
export const RESULT_MS = 4000
export const MIC_WINDOW_MS = 6000
export const MIC_SILENCE_MS = 1000
/** Reopen the mic for another try only when at least this much of the 6 s window is left. */
export const MIC_MIN_REOPEN_MS = 1500
export const MAX_PCM_BYTES = 6 * 16000 * 2
