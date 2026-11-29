// Rule-based text helpers: spoken counts, send links, and the note fallback.

const WORDS: Record<string, number> = {
  zero: 0, none: 0, nothing: 0, empty: 0, nil: 0,
  one: 1, single: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
}
const PHRASES: [string[], number][] = [
  [['a', 'couple'], 2],
  [['just', 'one'], 1],
  [['only', 'one'], 1],
]

/** Reads a count from a transcript with rules only. Returns null when no rule applies. */
export function ruleCount(transcript: string): number | null {
  const tokens = transcript.toLowerCase().match(/[a-z]+|\d+/g) ?? []
  for (let i = 0; i < tokens.length; i++) {
    for (const [words, n] of PHRASES) {
      if (words.every((w, j) => tokens[i + j] === w)) return n
    }
    const t = tokens[i]
    if (/^\d+$/.test(t)) return Number(t)
    if (t in WORDS) return WORDS[t]
  }
  return null
}

/** Accepts a count only when it's a whole number from 0 to need - 1. */
export function acceptCount(count: number, need: number): number | null {
  if (!Number.isFinite(count)) return null
  const n = Math.round(count)
  return n >= 0 && n <= need - 1 ? n : null
}

export function firstName(customer: string): string {
  return customer.trim().split(/\s+/)[0] ?? ''
}

/** Puts the first name in place of {customer}. Without a name, "Hi {customer}," becomes "Hi,". */
export function fillCustomer(message: string, first: string): string {
  if (first) return message.split('{customer}').join(first)
  return message.replace(/ \{customer\}/g, '').split('{customer}').join('')
}

/** WhatsApp or email link with the note ready to send. */
export function sendLink(contact: string, note: string, opts: { shopName: string; orderNo: string; countryCode: string }): string {
  const c = contact.trim()
  if (!c) return ''
  if (c.includes('@')) {
    const subject = `${opts.shopName} order ${opts.orderNo}`
    return `mailto:${encodeURIComponent(c).replace(/%40/g, "@")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(note)}`
  }
  let digits = c.replace(/\D/g, '').replace(/^0+/, '')
  if (!digits) return ''
  if (digits.length === 10 && opts.countryCode) digits = opts.countryCode + digits
  return `https://wa.me/${digits}?text=${encodeURIComponent(note)}`
}

export interface NoteInput {
  shop: string
  order: string
  missing: { item: string; missing: number; ordered: number }[]
  shipping_now: string[]
  restock_promise: string
}

/** The rule-based note, used when Claude is unavailable or its draft fails a check. Keeps {customer}. */
export function fallbackNote(input: NoteInput): string {
  const missing = input.missing.map(m => `${m.item} (${m.missing})`).join(', ')
  const rest = input.shipping_now.length ? 'The rest ships today.' : 'Nothing else is waiting.'
  const when = input.restock_promise.trim() || "when it's back"
  return `Hi {customer}, part of order ${input.order} is out of stock: ${missing}. ${rest} We can send it ${when} or refund it. Which would you like?`
}

/** A Claude draft is usable when it's at most 150 characters and has {customer}. */
export function draftIsUsable(message: string | undefined | null): message is string {
  return !!message && message.length <= 150 && message.includes('{customer}')
}
