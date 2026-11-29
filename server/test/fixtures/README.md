# Test databases

`ef791d1-*.db` were written by Tote at commit `ef791d1` (the release before `79ae70b`), for
the upgrade tests in `flow.test.ts`. Each holds the sample shop's session 1 with pick changes
still queued:

- `ef791d1-pick.db`: a Jute tote bag pick, not yet written.
- `ef791d1-undo.db`: a Jute pick written, then its undo, not yet written.
- `ef791d1-recount.db`: a Blue mug short of 2 written, then a recount to 0, not yet written.

They hold only the sample shop's made-up data. To make them again, check out `ef791d1`, save
this as `server/gen.mts` and run `npx tsx gen.mts <out.db> <pick|undo|recount>` in `server`:

```ts
// Writes a database the way ef791d1 leaves it: a Jute pick queued (mode "pick"), or a Jute pick
// landed and its undo queued (mode "undo"), or a short of Blue mug landed and a recount queued (mode "recount").
import { openDb } from './src/db.js'
import { Outbox } from './src/outbox.js'
import { Tote } from './src/tote.js'
import { Pairing } from './src/pairing.js'
import { MemorySheets } from './src/sheet/memory.js'
const [path, mode] = process.argv.slice(2)
const db = openDb(path)
const sheets = MemorySheets.sample()
const now = () => Date.UTC(2026, 10, 29, 14, 0, 0)
const outbox = new Outbox(db, () => sheets, now)
outbox.wake = () => {}
const ai = { draftNote: async () => ({ message: 'Hi {customer}, sorry.', source: 'claude' as const }), readCount: async () => ({ understood: false, count: 0 }) }
const tote = new Tote(db, () => sheets, outbox, ai as never, now, 0)
const pairing = new Pairing(db, now)
db.prepare(`INSERT INTO shops (id, sheet_id, sheet_title, settings, created_at) VALUES (1, 'sheet1', 'Clay & Co. stock', '{"shopName":"Clay & Co.","signOff":"Kavya, Clay & Co.","restockPromise":"within 5 days","countryCode":"91"}', 0)`).run()
const device = pairing.authenticate(pairing.pairDirect(1))!
await tote.startSession(device)
const pick = (sku: string) => tote.state(device).picks.find(p => p.sku === sku)!
if (mode === 'pick') tote.togglePick(device, pick('BAG-JUT').id, 'picked')
if (mode === 'undo') {
  tote.togglePick(device, pick('BAG-JUT').id, 'picked')
  console.log('ran', await outbox.runOnce(1))
  tote.togglePick(device, pick('BAG-JUT').id, 'open')
}
if (mode === 'recount') {
  tote.shortPick(device, pick('MUG-BLU').id, 2)
  console.log('ran', await outbox.runOnce(1))
  tote.shortPick(device, pick('MUG-BLU').id, 0)
}
await new Promise(r => setTimeout(r, 50))
console.log(JSON.stringify({
  device,
  outbox: db.prepare(`SELECT id, status, op, json_extract(job, '$.kind') kind FROM outbox`).all(),
  picks: db.prepare(`SELECT id, sku, status, last_op, found FROM picks WHERE sku IN ('BAG-JUT','MUG-BLU')`).all(),
  stock: { jute: sheets.cell('Stock', 'SKU', 'BAG-JUT', 'On hand'), mug: sheets.cell('Stock', 'SKU', 'MUG-BLU', 'On hand') },
}))
db.pragma('wal_checkpoint(TRUNCATE)')
db.close()
```
