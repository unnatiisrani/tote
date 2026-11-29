// Drives the simulator through the demo flow and saves a 576x288 PNG of each lens screen.
//
//   node scripts/capture-screens.mjs <out-dir> [automation-port]
//
// Start state: the simulator open on the ready screen against a fresh sample shop. That means
// the server with SHEETS_MEMORY=1, or a freshly seeded Sheet, and no session open. For the setup
// screen, launch the simulator on http://127.0.0.1:5174/?mock=pair (DEV build) and run with
// --setup-only.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const setupOnly = args.includes('--setup-only')
const [out = 'screens', port = '9898'] = args.filter(a => !a.startsWith('--'))
const base = `http://127.0.0.1:${port}`
mkdirSync(out, { recursive: true })

const sleep = ms => new Promise(r => setTimeout(r, ms))
async function input(action, wait = 700) {
  const res = await fetch(`${base}/api/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  })
  if (!res.ok) throw new Error(`input ${action}: ${res.status} ${await res.text()}`)
  await sleep(wait)
}
async function shot(name) {
  await sleep(400)
  const res = await fetch(`${base}/api/screenshot/glasses`)
  writeFileSync(join(out, `${name}.png`), Buffer.from(await res.arrayBuffer()))
  console.log(`saved ${name}.png`)
}
// Taps right after a scroll are dropped by the tap guard, so wait it out.
const settle = () => sleep(1700)

if (setupOnly) {
  await shot('01-setup')
  process.exit(0)
}

await shot('02-ready')
await input('click', 1500)
await shot('03-picking')
await input('click', 1200) // Jute tote bag picked
await shot('04-picking-after-tap')
await input('down', 300)
await input('down', 500) // A10 -> B2 Blue mug
await shot('05-picking-blue-mug')
await input('long_press', 300)
await input('long_press_release', 900)
await shot('06-short')
await settle()
await input('click', 1500) // confirm 2
await shot('07-short-result')
await sleep(4500) // the result closes by itself after 4 s
await input('up', 500)
await shot('08-picking-short-row')
for (let i = 0; i < 8; i++) await input('down', 250)
await settle()
await shot('09-start-packing-open')
await input('click', 800) // goes to the first open pick
for (let i = 0; i < 6; i++) await input('click', 600)
await shot('10-picking-done')
await input('click', 1500)
await shot('11-packing')
await input('click', 700) // #1041
await input('click', 900) // #1042
await shot('12-packing-short-order')
await input('click', 1200) // #1043 -> note
await shot('13-note')
await input('click', 1500) // approve
await settle() // the next tap is dropped while the note screen closes
await input('click', 700)
await input('click', 700)
await input('click', 900)
await shot('14-all-handled')
await input('click', 5000) // finish waits for queued Sheet writes
await shot('15-finished')
