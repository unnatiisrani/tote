// Fills an empty Google Sheet with Tote's tabs and the sample shop.
// Uses the same code as the setup page's "Fill an empty Sheet with sample data" option.
//
//   cd server && npm run seed -- "https://docs.google.com/spreadsheets/d/<id>/edit"
import '../server/src/env.js'
import { env } from '../server/src/env.js'
import { GoogleSheetsApi, serviceAccountEmail, sheetIdFromUrl, toSheetError } from '../server/src/sheet/api.js'
import { prepareSheet } from '../server/src/sheet/setup.js'

const link = process.argv.slice(2).find(a => a !== '--') ?? env.sheetId
const sheetId = link ? sheetIdFromUrl(link) : null
if (!sheetId) {
  console.error('Usage: npm run seed -- <Google Sheet link>  (or set SHEET_ID)')
  process.exit(2)
}
if (!env.googleServiceAccountJson) {
  console.error('GOOGLE_SERVICE_ACCOUNT_JSON is not set. Put the key, as one line, in the repo root .env.')
  process.exit(2)
}

try {
  const api = GoogleSheetsApi.fromServiceAccountJson(env.googleServiceAccountJson)
  const res = await prepareSheet(api, sheetId, { sample: true })
  console.log(`Sheet "${res.title}"`)
  console.log(res.createdTabs.length ? `Created tabs: ${res.createdTabs.join(', ')}` : 'All tabs were already there')
  console.log(res.seeded ? 'Filled the sample shop: 8 items, 6 orders, 12 rows' : 'Stock or Orders already had rows, so no sample data was written')
} catch (err) {
  const e = toSheetError(err)
  if (e.status === 403 || e.status === 404) {
    console.error(`Google said ${e.status}. Share the Sheet with ${serviceAccountEmail(env.googleServiceAccountJson)} as Editor, then run this again.`)
  } else {
    console.error(`Failed: ${e.message}`)
  }
  process.exit(1)
}
