// DEV ONLY. Puts a demo Sheet back to the sample shop between takes: rewrites Stock, Orders
// and Setup, and clears the rows under the headers of Messages, Log and Reorder.
// Tote itself never deletes rows; this script is for your own test Sheet only.
//
//   cd server && npx tsx ../scripts/reset-demo-sheet.ts <Sheet link> --yes
import { env } from '../server/src/env.js'
import { GoogleSheetsApi, sheetIdFromUrl } from '../server/src/sheet/api.js'
import { HEADERS, quoteTab, SAMPLE, TABS } from '../server/src/sheet/schema.js'

const args = process.argv.slice(2).filter(a => a !== '--')
const sheetId = sheetIdFromUrl(args.find(a => !a.startsWith('--')) ?? env.sheetId)
if (!sheetId || !args.includes('--yes')) {
  console.error('Usage: npx tsx ../scripts/reset-demo-sheet.ts <Sheet link> --yes   (clears Messages, Log and Reorder rows)')
  process.exit(2)
}
const api = GoogleSheetsApi.fromServiceAccountJson(env.googleServiceAccountJson)
const q = quoteTab
await api.batchClear(sheetId, [`${q(TABS.stock)}!A1:Z`, `${q(TABS.orders)}!A1:Z`, `${q(TABS.setup)}!A1:B`, `${q(TABS.messages)}!A2:Z`, `${q(TABS.log)}!A2:Z`, `${q(TABS.reorder)}!A2:Z`])
await api.batchUpdate(sheetId, [
  { range: `${q(TABS.stock)}!A1`, values: [HEADERS.stock, ...SAMPLE.stock] },
  { range: `${q(TABS.orders)}!A1`, values: [HEADERS.orders, ...SAMPLE.orders] },
  { range: `${q(TABS.setup)}!A1`, values: [HEADERS.setup, ...SAMPLE.setup] },
])
console.log('Demo Sheet reset to the sample shop. Messages, Log and Reorder are empty.')
