import { serve } from '@hono/node-server'
import { ActionStore } from './actions.js'
import { ClaudeAi } from './ai.js'
import { createApp } from './app.js'
import { openDb, purgeOld } from './db.js'
import { env } from './env.js'
import { log } from './log.js'
import { Outbox } from './outbox.js'
import { Pairing } from './pairing.js'
import { GoogleSheetsApi, serviceAccountEmail, SheetError, type SheetsApi } from './sheet/api.js'
import { MemorySheets } from './sheet/memory.js'
import { transcribe, warmUpStt } from './stt.js'
import { Tote } from './tote.js'

// SHEETS_MEMORY=1 runs against an in-memory copy of the sample shop, for trying Tote without Google. Dev only.
const memory = process.env.SHEETS_MEMORY === '1' ? MemorySheets.sample() : null
let sheetsApi: SheetsApi | null = memory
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
  actions: new ActionStore(db),
  publicBaseUrl: env.publicBaseUrl,
  sheetId: env.sheetId,
  serviceAccountEmail: serviceAccountEmail(env.googleServiceAccountJson),
})

if (memory) {
  // Lets you look at the in-memory Sheet while testing: GET /dev/sheet
  app.get('/dev/sheet', c => c.json(Object.fromEntries(memory.tabs)))
  // Simulates Google being unreachable: POST /dev/outage?seconds=30
  app.post('/dev/outage', c => {
    const seconds = Number(c.req.query('seconds') ?? 30)
    memory.outageUntil = Date.now() + seconds * 1000
    return c.json({ outageUntil: memory.outageUntil })
  })
}

purgeOld(db)
setInterval(() => purgeOld(db), 3600 * 1000).unref()
const adopted = outbox.adoptLegacyJobs()
if (adopted) log.warn('outbox.legacy', { jobs: adopted })
outbox.resumeAll()
// Fences stop late copies of a write; after 15 minutes none can arrive, so they're removed.
const clearFences = () => void outbox.clearOldFences().catch(err => log.warn('fence.clear', { error: String(err) }))
setTimeout(clearFences, 60 * 1000).unref()
setInterval(clearFences, 15 * 60 * 1000).unref()
void warmUpStt()
const resumed = tote.resumeDrafts()
if (resumed) log.info('notes.resumed', { drafts: resumed })

serve({ fetch: app.fetch, port: env.port, hostname: '0.0.0.0' }, info => {
  log.info('server.start', {
    port: info.port,
    publicBaseUrl: env.publicBaseUrl,
    singleSheet: !!env.sheetId,
    sheets: memory ? 'memory' : !!env.googleServiceAccountJson,
    claude: !!env.anthropicApiKey,
    stt: env.sttProvider,
  })
  if (env.sheetId) log.warn('single-sheet mode: any device that reaches this server pairs with SHEET_ID. Dev only.')
})
