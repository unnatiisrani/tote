import { serve } from '@hono/node-server'
import { ClaudeAi } from './ai.js'
import { createApp } from './app.js'
import { openDb, purgeOld } from './db.js'
import { env } from './env.js'
import { log } from './log.js'
import { Outbox } from './outbox.js'
import { Pairing } from './pairing.js'
import { GoogleSheetsApi, serviceAccountEmail, SheetError, type SheetsApi } from './sheet/api.js'
import { transcribe } from './stt.js'
import { Tote } from './tote.js'

let sheetsApi: SheetsApi | null = null
const sheets = (): SheetsApi => {
  if (!sheetsApi) {
    if (!env.googleServiceAccountJson) throw new SheetError('GOOGLE_SERVICE_ACCOUNT_JSON is not set', 401, false)
    sheetsApi = GoogleSheetsApi.fromServiceAccountJson(env.googleServiceAccountJson)
  }
  return sheetsApi
}

const db = openDb(env.databasePath)
const outbox = new Outbox(db, sheets)
const ai = new ClaudeAi(env.anthropicApiKey)
const tote = new Tote(db, sheets, outbox, ai)
const pairing = new Pairing(db)
const app = createApp({
  tote, pairing, ai, transcribe,
  publicBaseUrl: env.publicBaseUrl,
  sheetId: env.sheetId,
  serviceAccountEmail: serviceAccountEmail(env.googleServiceAccountJson),
})

purgeOld(db)
setInterval(() => purgeOld(db), 3600 * 1000).unref()
outbox.resumeAll()

serve({ fetch: app.fetch, port: env.port, hostname: '0.0.0.0' }, info => {
  log.info('server.start', {
    port: info.port,
    publicBaseUrl: env.publicBaseUrl,
    singleSheet: !!env.sheetId,
    sheets: !!env.googleServiceAccountJson,
    claude: !!env.anthropicApiKey,
    stt: env.sttProvider,
  })
  if (env.sheetId) log.warn('single-sheet mode: any device that reaches this server pairs with SHEET_ID. Dev only.')
})
