#!/usr/bin/env node
// Puts a downloaded service account key into the repo root .env as one line.
//   node scripts/set-google-key.mjs ~/Downloads/tote-demo-1234.json
import { chmodSync, existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const file = process.argv[2]
if (!file) { console.error('Usage: node scripts/set-google-key.mjs <key.json>'); process.exit(2) }
const key = JSON.parse(readFileSync(file, 'utf8'))
if (key.type !== 'service_account' || !key.client_email || !key.private_key) {
  console.error('That file is not a service account key.'); process.exit(1)
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const envPath = resolve(root, '.env')
if (!existsSync(envPath)) copyFileSync(resolve(root, '.env.example'), envPath)
const line = `GOOGLE_SERVICE_ACCOUNT_JSON='${JSON.stringify(key)}'`
const lines = readFileSync(envPath, 'utf8').split('\n')
const i = lines.findIndex(l => l.startsWith('GOOGLE_SERVICE_ACCOUNT_JSON='))
if (i >= 0) lines[i] = line; else lines.push(line)
writeFileSync(envPath, lines.join('\n'))
chmodSync(envPath, 0o600)
console.log(`Wrote the key to .env. Share your Sheet with ${key.client_email} as Editor.`)
