import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { existsSync, readFileSync } from 'node:fs'
import { ActionStore } from './actions.js'
import { ClaudeAi } from './ai.js'
import { createApp } from './app.js'
import { openDb, purgeOld } from './db.js'
import { CappedAi, DemoSheets, mountDemo, Throttle } from './demo.js'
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
// DEMO_MODE=1 gives each pair of glasses its own in-memory sample shop: the hosted try-it server.
const demo = env.demoMode ? new DemoSheets() : null
let sheetsApi: SheetsApi | null = demo ?? memory
const sheets = (): SheetsApi => {
  if (!sheetsApi) {
    if (!env.googleServiceAccountJson) throw new SheetError('GOOGLE_SERVICE_ACCOUNT_JSON is not set', 401, false)
    sheetsApi = GoogleSheetsApi.fromServiceAccountJson(env.googleServiceAccountJson)
  }
  return sheetsApi
}

const db = openDb(env.databasePath)
const outbox = new Outbox(db, sheets)
const claude = new ClaudeAi(env.anthropicApiKey)
const ai = demo ? new CappedAi(claude, env.claudePerHour, env.claudePerDay) : claude
const tote = new Tote(db, sheets, outbox, ai)
tote.demo = !!demo
const pairing = new Pairing(db)
const newShops = new Throttle(30)
const app = createApp({
  tote, pairing, ai, transcribe,
  actions: new ActionStore(db),
  publicBaseUrl: env.publicBaseUrl,
  sheetId: demo ? '' : env.sheetId,
  serviceAccountEmail: serviceAccountEmail(env.googleServiceAccountJson),
  demo: demo ? {
    create: async () => {
      if (!newShops.take()) throw new Error('too many new demo shops this minute')
      const shop = demo.create(id => !!db.prepare(`SELECT 1 FROM shops WHERE sheet_id = ?`).get(id))
      try {
        return await tote.connectSheet(shop.sheetId, false)
      } catch (err) {
        demo.shops.delete(shop.sheetId)
        throw err
      }
    },
    reset: sheetId => {
      const shop = demo.shops.get(sheetId)
      if (!shop) return false
      demo.reset(shop)
      return true
    },
  } : undefined,
})

if (env.staticDir) {
  // The glasses web app, from the same HTTPS address: load https://…/app/ in the simulator or the Even app.
  app.get('/app', c => c.redirect('/app/'))
  app.use('/app/*', serveStatic({ root: env.staticDir, rewriteRequestPath: p => p.replace(/^\/app/, '') }))
}
if (demo) {
  const qr = env.qrPng && existsSync(env.qrPng) ? readFileSync(env.qrPng) : null
  if (qr) app.get('/qr.png', c => c.body(qr, 200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=3600' }))
  mountDemo(app, { sheets: demo, appUrl: `${env.publicBaseUrl}/app/`, hasQr: !!qr })
}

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
    singleSheet: !demo && !!env.sheetId,
    sheets: demo ? 'demo' : memory ? 'memory' : !!env.googleServiceAccountJson,
    claude: !!env.anthropicApiKey,
    stt: env.sttProvider,
  })
  if (env.sheetId && !demo) log.warn('single-sheet mode: any device that reaches this server pairs with SHEET_ID. Dev only.')
})
