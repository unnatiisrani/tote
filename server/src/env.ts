import { config } from 'dotenv'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// One .env at the repo root, shared with the glasses build. A server/.env also works.
const here = dirname(fileURLToPath(import.meta.url))
config({ path: resolve(here, '../../.env'), quiet: true })
config({ path: resolve(here, '../.env'), quiet: true })

export const env = {
  port: Number(process.env.PORT || 8788),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || 'http://127.0.0.1:8788').replace(/\/$/, ''),
  sheetId: process.env.SHEET_ID?.trim() || '',
  databasePath: process.env.DATABASE_PATH || './tote.db',
  googleServiceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  sttProvider: (process.env.STT_PROVIDER || 'local').toLowerCase(),
  deepgramApiKey: process.env.DEEPGRAM_API_KEY || '',
  openaiApiKey: process.env.OPENAI_API_KEY || '',
  /** DEMO_MODE=1: each pair of glasses gets its own in-memory sample shop (the hosted try-it server). */
  demoMode: process.env.DEMO_MODE === '1',
  /** Claude calls allowed in demo mode, per hour and per day, across everyone. */
  claudePerHour: Number(process.env.CLAUDE_PER_HOUR || 120),
  claudePerDay: Number(process.env.CLAUDE_PER_DAY || 600),
  /** A built glasses app (glasses/dist) to serve at /app/, so one HTTPS address serves both. */
  staticDir: process.env.STATIC_DIR || '',
  /** A PNG QR code of the /app/ address, shown on the demo start page. */
  qrPng: process.env.QR_PNG || '',
}
