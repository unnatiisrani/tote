// Fails the pack when dist/ holds a URL whose origin isn't in app.json's network whitelist.
// The Even Hub host blocks any origin it doesn't list, and review checks the bundle, so a
// stray URL means a broken feature or a rejected build. Run after `vite build`.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Strings that look like URLs but are never fetched (e.g. an SVG namespace). Add one only after
// finding it in dist/ and checking it. None turned up in the current build.
const IGNORED = []

const app = JSON.parse(readFileSync('app.json', 'utf8'))
const net = (app.permissions || []).find(p => p.name === 'network')
const whitelist = new Set((net?.whitelist || []).map(u => new URL(u).origin))

function files(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

const found = new Map()
for (const file of files('dist')) {
  if (!/\.(js|mjs|html|css|json)$/.test(file)) continue
  const text = readFileSync(file, 'utf8')
  for (const m of text.matchAll(/\b(?:https?|wss?):\/\/[^\s"'`)<>\\]+/g)) {
    let origin
    try {
      origin = new URL(m[0]).origin
    } catch {
      continue
    }
    if (!found.has(origin)) found.set(origin, file)
  }
}

let bad = 0
for (const [origin, file] of found) {
  if (whitelist.has(origin)) console.log(`ok       ${origin}`)
  else if (IGNORED.some(i => origin.startsWith(i))) console.log(`ignored  ${origin}  (${file})`)
  else {
    console.error(`MISSING  ${origin}  (${file}) is not in app.json network.whitelist`)
    bad++
  }
}
for (const origin of whitelist) if (!found.has(origin)) console.log(`unused   ${origin} (whitelisted, not in dist)`)
if (bad) process.exit(1)
console.log('dist/ URLs match the whitelist')
