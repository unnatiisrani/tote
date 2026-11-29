import { config } from 'dotenv'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// One .env at the repo root, shared with the glasses build. A server/.env also works.
const here = dirname(fileURLToPath(import.meta.url))
config({ path: resolve(here, '../../.env'), quiet: true })
config({ path: resolve(here, '../.env'), quiet: true })

export const env = {
  port: Number(process.env.PORT || 8787),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, ''),
  sheetId: process.env.SHEET_ID?.trim() || '',
  databasePath: process.env.DATABASE_PATH || './tote.db',
  googleServiceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  sttProvider: (process.env.STT_PROVIDER || 'deepgram').toLowerCase(),
  deepgramApiKey: process.env.DEEPGRAM_API_KEY || '',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
}
