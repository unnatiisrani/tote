import { env } from './env.js'
import { log } from './log.js'

/** Wraps s16le 16 kHz mono PCM in a 44-byte WAV header, so either provider accepts it. */
export function pcmToWav(pcm: Uint8Array, sampleRate = 16000): Buffer {
  const header = Buffer.alloc(44)
  const dataLen = pcm.byteLength
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataLen, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16) // fmt chunk size
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28) // byte rate
  header.writeUInt16LE(2, 32) // block align
  header.writeUInt16LE(16, 34) // bits per sample
  header.write('data', 36)
  header.writeUInt32LE(dataLen, 40)
  return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)])
}

export class SttUnavailable extends Error {}

/** Speech to text through Deepgram nova-3 or OpenAI, picked by STT_PROVIDER. */
export async function transcribe(pcm: Uint8Array): Promise<string> {
  const wav = pcmToWav(pcm)
  const started = Date.now()
  if (env.sttProvider === 'openai') {
    if (!env.openaiApiKey) throw new SttUnavailable('OPENAI_API_KEY is not set')
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'count.wav')
    form.append('model', process.env.OPENAI_STT_MODEL || 'gpt-4o-mini-transcribe')
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.openaiApiKey}` },
      body: form,
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) throw new Error(`openai stt ${res.status}: ${(await res.text()).slice(0, 200)}`)
    const data = await res.json() as { text?: string }
    log.info('stt', { provider: 'openai', ms: Date.now() - started })
    return data.text?.trim() ?? ''
  }
  if (!env.deepgramApiKey) throw new SttUnavailable('DEEPGRAM_API_KEY is not set')
  const lang = process.env.STT_LANGUAGE || 'en'
  const res = await fetch(`https://api.deepgram.com/v1/listen?model=nova-3&language=${encodeURIComponent(lang)}&numerals=true`, {
    method: 'POST',
    headers: { Authorization: `Token ${env.deepgramApiKey}`, 'Content-Type': 'audio/wav' },
    body: new Uint8Array(wav),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`deepgram stt ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const data = await res.json() as { results?: { channels?: { alternatives?: { transcript?: string }[] }[] } }
  log.info('stt', { provider: 'deepgram', ms: Date.now() - started })
  return data.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() ?? ''
}
