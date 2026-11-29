import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import { acceptCount, draftIsUsable, fallbackNote, ruleCount, type NoteInput } from './domain/text.js'
import { log } from './log.js'

const MODEL = 'claude-opus-5-5'

const NOTE_SYSTEM = "You write a short message from a small online shop to a customer whose order can't be sent in full because an item is out of stock. Write plainly and warmly, the way the shop owner would text. Say which item is missing and how many, say whether the rest of the order ships today, and offer two choices: wait for the item to come back (use the restock promise if one is given, and never invent a date) or a refund for the missing item. End by asking which they would like. At most 150 characters. Start with 'Hi {customer},' and use {customer} wherever the name goes. No sign-off, no emoji, no links, no prices."

const COUNT_SYSTEM = "A person picking orders in a storeroom said how many units of an item are on the shelf. Return the number they said. 'only two' is 2, 'none left' is 0, 'just the one' is 1, 'do hi hain' is 2. If they didn't say a number, set understood to false and count to 0."

const DraftNote = z.object({
  message: z.string(), // at most 150 characters, starts with "Hi {customer},"
})
const ReadCount = z.object({ understood: z.boolean(), count: z.number() })

/** The two Claude calls. Tests pass a fake. */
export interface Ai {
  draftNote(input: NoteInput): Promise<{ message: string; source: 'claude' | 'fallback' }>
  readCount(input: { item: string; needed: number; transcript: string }): Promise<{ understood: boolean; count: number }>
}

export class ClaudeAi implements Ai {
  private client: Anthropic | null

  constructor(apiKey: string) {
    this.client = apiKey ? new Anthropic({ apiKey }) : null
  }

  async draftNote(input: NoteInput) {
    const fallback = { message: fallbackNote(input), source: 'fallback' as const }
    if (!this.client) return fallback
    const started = Date.now()
    try {
      // Claude gets item names, quantities, the order number, the shop name and the
      // restock promise. Never a customer's name or contact.
      const res = await this.client.messages.parse({
        model: MODEL,
        max_tokens: 2000,
        system: NOTE_SYSTEM,
        messages: [{ role: 'user', content: JSON.stringify(input) }],
        output_config: { effort: 'low', format: zodOutputFormat(DraftNote) },
      }, { timeout: 8000 })
      const message = res.parsed_output?.message?.trim()
      if (res.stop_reason === 'refusal' || !draftIsUsable(message)) {
        log.info('claude.note', { order: input.order, result: 'fallback', reason: res.stop_reason, ms: Date.now() - started })
        return fallback
      }
      log.info('claude.note', { order: input.order, result: 'ok', ms: Date.now() - started })
      return { message, source: 'claude' as const }
    } catch (err) {
      log.warn('claude.note', { order: input.order, result: 'error', error: String(err), ms: Date.now() - started })
      return fallback
    }
  }

  async readCount(input: { item: string; needed: number; transcript: string }) {
    if (!this.client) return { understood: false, count: 0 }
    const started = Date.now()
    try {
      const res = await this.client.messages.parse({
        model: MODEL,
        max_tokens: 2000,
        system: COUNT_SYSTEM,
        messages: [{ role: 'user', content: JSON.stringify(input) }],
        output_config: { effort: 'low', format: zodOutputFormat(ReadCount) },
      }, { timeout: 8000 })
      const out = res.parsed_output
      if (res.stop_reason === 'refusal' || !out) return { understood: false, count: 0 }
      log.info('claude.count', { result: 'ok', understood: out.understood, ms: Date.now() - started })
      return out
    } catch (err) {
      log.warn('claude.count', { result: 'error', error: String(err), ms: Date.now() - started })
      return { understood: false, count: 0 }
    }
  }
}

/** Rules first, then Claude. Accepts only a count from 0 to need - 1. */
export async function readSpokenCount(ai: Ai, item: string, need: number, transcript: string): Promise<{ understood: boolean; count: number }> {
  const t = transcript.trim()
  if (!t) return { understood: false, count: 0 }
  const byRule = ruleCount(t)
  if (byRule !== null) {
    const ok = acceptCount(byRule, need)
    return ok === null ? { understood: false, count: 0 } : { understood: true, count: ok }
  }
  const res = await ai.readCount({ item, needed: need, transcript: t })
  const ok = res.understood ? acceptCount(res.count, need) : null
  return ok === null ? { understood: false, count: 0 } : { understood: true, count: ok }
}
