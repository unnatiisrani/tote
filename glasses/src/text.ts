// Line fitting for the lens. Widths come from @evenrealities/pretext, which mirrors the firmware font.
import { getTextWidth, pxTruncate } from '@evenrealities/pretext'
import { TEXT_W } from './config'

const MAX_BYTES = 62
const enc = new TextEncoder()

export function bytes(s: string): number {
  return enc.encode(s).length
}

export function width(s: string): number {
  return getTextWidth(s)
}

/** One lens line: never wraps, never over 62 UTF-8 bytes. */
export function fit(line: string, maxPx = TEXT_W): string {
  let out = line.replace(/\s+$/, '')
  if (getTextWidth(out) > maxPx) out = pxTruncate(out, maxPx)
  while (bytes(out) > MAX_BYTES) out = out.slice(0, -4) + '...'
  return out
}

/**
 * One lens line of head + name + tail where only the name is cut, so a long product name
 * can't push the quantity or the shortage off the line.
 */
export function fitKeep(head: string, name: string, tail: string, maxPx = TEXT_W): string {
  let n = name
  const room = maxPx - getTextWidth(head) - getTextWidth(tail)
  if (getTextWidth(head + n + tail) > maxPx) n = room > getTextWidth('...') ? pxTruncate(n, room) : ''
  while (n && bytes(head + n + tail) > MAX_BYTES) n = n.length > 4 ? n.slice(0, -4) + '...' : ''
  return fit(head + n + tail, maxPx)
}

/**
 * Word-wraps text into lens lines. A word wider than a line (a long host name) is split
 * at '.', '-' or '/' where it can be, else anywhere. Nothing is cut.
 */
export function wrap(text: string, maxPx = TEXT_W): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const word of para.split(/ +/)) {
      if (!word) continue
      const next = line ? `${line} ${word}` : word
      if (getTextWidth(next) <= maxPx && bytes(next) <= MAX_BYTES) {
        line = next
        continue
      }
      if (line) out.push(line)
      line = ''
      let rest = word
      while (getTextWidth(rest) > maxPx || bytes(rest) > MAX_BYTES) {
        const cut = splitPoint(rest, maxPx)
        out.push(rest.slice(0, cut))
        rest = rest.slice(cut)
      }
      line = rest
    }
    out.push(line)
  }
  return out
}

function splitPoint(word: string, maxPx: number): number {
  let n = 1
  while (n < word.length && getTextWidth(word.slice(0, n + 1)) <= maxPx && bytes(word.slice(0, n + 1)) <= MAX_BYTES) n++
  for (let i = n; i > n / 2; i--) {
    if ('.-/'.includes(word[i - 1])) return i
  }
  return n
}

export function qty(n: number): string {
  return `x${n}`
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** Pads a short string with spaces so it sits in the middle of the line. */
export function center(s: string, maxPx = TEXT_W): string {
  const space = getTextWidth(' ') || 5
  const pad = Math.max(0, Math.floor((maxPx - getTextWidth(s)) / 2 / space))
  return ' '.repeat(pad) + s
}
