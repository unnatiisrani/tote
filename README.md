# Tote

Pick and pack orders from your Google Sheet on Even G2: one tap per pick updates your stock, and a short shelf becomes a customer note Claude drafts for you to approve.

Built from scratch on Nov 29; nothing existed before Nov 23.

**[Watch the Tote demo video](https://drive.google.com/file/d/1ZKszrEGjRYUhuR3FxR7bbGPWs_C0xSTS/view?usp=sharing)** · **Track:** AI Assistants & Work · **Licence:** MIT

## Try it

A hosted copy runs in demo mode at **https://tote-245606453298.us-central1.run.app**. Each pair of glasses that opens it gets its own copy of the sample shop, so you don't need a Google account.

- **In the Even Hub simulator** (Node 20 or later): `npx @evenrealities/evenhub-simulator@0.9.5 https://tote-245606453298.us-central1.run.app/app/`
- **On G2 glasses:** in the Even app's developer mode, scan this code or load `https://tote-245606453298.us-central1.run.app/app/`.
- **Watch the Sheet:** the top line on the glasses says `TOTE · Demo shop XXXX`. Open that shop from the [start page](https://tote-245606453298.us-central1.run.app) to watch its tabs change as you pick, pack and approve notes.

![QR code for the hosted Tote app](docs/try-qr.png)

Demo shops live in memory and vanish when the server restarts; the glasses then pair again by themselves. Claude calls are capped at 120 an hour and 600 a day. Past the cap, notes use the built-in fallback text and spoken counts aren't understood, so scroll to set the count instead. Like the rest of Tote, the hosted demo was tested only in the simulator.

## What it does

Tote is for small online sellers who run their shop from a Google Sheet. At packing time it reads every open order and turns them into one pick list, sorted the way you walk your shelves. At each shelf the glasses show what to take and which orders it's for, and one tap marks it picked and lowers the stock in your Sheet. When a shelf has fewer than the Sheet says, hold and say "only two". Tote gives what's there to the oldest orders, corrects the stock, and Claude drafts a note to each customer left short. Then you pack box by box, approve each note with one tap, and send it yourself from your phone with the WhatsApp or email link Tote leaves in the Sheet.

| Screen | |
| --- | --- |
| Ready | ![Ready](docs/screens/ready.png) |
| Picking | ![Picking](docs/screens/picking.png) |
| Short | ![Short](docs/screens/short.png) |
| Short result | ![Short result](docs/screens/short-result.png) |
| Packing | ![Packing](docs/screens/packing.png) |
| Note | ![Note](docs/screens/note.png) |
| Finished | ![Finished](docs/screens/finished.png) |
| Setup (example address; yours shows your server's) | ![Setup](docs/screens/setup.png) |

## Safety and privacy

Tote touches a shop's stock and orders and nothing else.

- Tote never sends anything to a customer. It drafts notes; the seller reads each one on the lens, approves it into the Messages tab, and sends it from their own phone with the link there.
- Every change Tote makes to the Sheet gets a Log row with the value before and after, so any change can be traced and put back by hand.
- Tote writes only On hand in Stock and Status, Picked and Note in Orders, and otherwise only appends to its own tabs. It never deletes, sorts or moves rows, and it writes with `RAW` input so no cell text runs as a formula.
- Voice never changes stock on its own. A spoken count only moves the number on the short screen, and the tap confirms it.
- By default, speech is transcribed on the seller's own server with whisper.cpp. The audio of a spoken count never leaves that machine; only the transcript goes to Claude, and only when the rules in code can't read it.
- The service account reaches only the Sheets a seller shares with it, with the Sheets scope alone and no Drive access. Removing it from the Sheet's sharing cuts Tote off at once.
- Claude receives item names, quantities, order numbers, the shop name and the restock promise. Customer names and contacts go only to the seller's own Sheet, server and glasses, never to Claude or any other service.
- The server keeps a session's data, including customer first names and contacts, for 7 days for undo and debugging, then deletes it. The Sheet stays the record.
- Pairing codes expire after 10 minutes and work once. Only the glasses that asked for the code can collect the device token, with a random secret they hold. Device tokens are random 32-byte values, stored only as hashes. Only a paired device can start a session, and only one session runs per Sheet at a time.
- Every key stays on the server. The glasses bundle holds only the server URL.
- No payments: Tote never charges, refunds or orders anything.

> **Single-sheet mode is for the demo only.** With `SHEET_ID` set, any device that reaches the server pairs with that Sheet at once, with no code. Leave it empty in any real deployment.

## How the parts fit

```
G2 glasses ⇄ Even app (phone WebView) ── glasses/ (Vite + TS, Even Hub SDK)
                                              │  HTTPS JSON, Bearer device token
                                              ▼
                                         server/ (Node, Hono)
                                          ├─ SQLite: session, pairing, write queue (outbox)
                                          ├─ Google Sheets API (service account, Sheets scope only)
                                          ├─ Claude (note drafts, spoken-count fallback)
                                          └─ whisper.cpp on the same machine (speech to text;
                                             Deepgram or OpenAI optional)
```

- **`glasses/`** is the Even Hub app, started from the official `asr` template. Two text containers: a header and a body redrawn in place. It polls `GET /api/state` every 3 seconds during a session and redraws only when something changed. The mic opens only on the short screen.
- **`server/`** is one Node process. It reads Stock, Orders and Setup in one `values.batchGet`, builds one pick per SKU sorted by shelf, and keeps the session in SQLite so the glasses get an answer at once. Every action writes a job to the `outbox` table in the same transaction as the state change. One worker per shop runs the jobs in order. Each job is one read and one atomic write: it reads the rows, finds them by key (never by a remembered row number, and only among open order rows), and sends every cell change and appended Log, Messages or Reorder row in a single `spreadsheets.batchUpdate`, which Sheets applies all or nothing. The same write also creates a **fence**: a Sheets developer metadata entry with a random id fixed for the job. Sheets refuses a whole batch whose fence id already exists, so a job's changes land at most once, even when a timed-out try arrives after its retry. When a retry is refused that way, the fence's value names the earlier try that landed, and the worker takes that try's saved plan as the result. A retry also reads the fence before it plans anything, so a try whose reply was lost counts as done even when its own changes (an order already marked Packed, say) would now fail the row checks. The job's Log row also carries a random **Op** id, so you can match Log rows to writes. Fences are removed 15 minutes after a job settles. On a 429, a 5xx, a 403 or a network error it retries with backoff (about 1, 2, 4, 8, 16, 32 s, then every 60 s) and never drops a job. A stock change applies to the value read when the job runs, so an edit the seller makes meanwhile is kept; stock never goes below 0; and an undo gives back exactly what the pick took. Each job saves which order rows it changed, by everything in the row except Tote's own columns, so an undo finds those rows wherever a sort has moved them. If a row was edited by hand since, or two duplicate lines can't be told apart, the undo stops before writing anything and the lens says so instead of guessing. Every glasses action carries an `Idempotency-Key`. The server saves the key, the session it acted on and its answer in the same SQLite transaction as the change and its job. A repeat of that request, even after the server stopped before answering, gets the first answer and changes nothing. A new key always acts, so confirming the same short count again puts that shelf count in the Sheet again and redrafts the notes. Start packing and Finish also name their session, so a late repeat can't act on a later one. A reply cut off on the way to the glasses is retried with the same key. The Reorder list on the finished screen is the one the Finish write's result records.
- **`scripts/seed-sheet.ts`** fills an empty Sheet with Tote's tabs and the sample shop, using the same code as the setup page's sample option.

### The Google Sheet

| Tab | Columns | Who writes what |
| --- | --- | --- |
| Stock | SKU, Item, Shelf, On hand, Reorder at | The seller. Tote changes only On hand |
| Orders | Date, Order, Customer, Contact, SKU, Qty, Status, Picked, Note | The seller adds rows. Tote writes only Status, Picked and Note |
| Messages | Time, Order, Customer, Contact, Message, Send link, Status | Tote appends rows; the seller sends |
| Log | Time, Session, Event, SKU, Order, Change, Before, After, Detail, Op | Tote appends only. Op names the write. If you delete the Op column, the next write puts it back |
| Reorder | Time, SKU, Item, On hand, Reorder at | Tote appends at Finish |
| Setup | Key, Value: Shop name, Sign-off, Restock promise, Country code | The seller |

Tote finds columns by header name, ignoring case, so columns can be reordered. It also accepts these aliases: SKU as Code or Item code; Item as Name or Product; Shelf as Location, Bin or Rack; On hand as Stock or Qty on hand; Qty as Quantity or Units; Order as Order ID or Order no. An order row is open when its Status is empty or "New".

## Setup

You need Node 20 or newer, a Google account and an Anthropic API key. For the spoken count, install whisper.cpp once with `./scripts/setup-whisper.sh` (Homebrew, about 150 MB for the model). No speech-to-text account is needed.

### 1. Google service account

1. In the [Google Cloud console](https://console.cloud.google.com/projectcreate), create a project. If an organisation policy blocks key creation, use a project under a personal Google account.
2. Enable the [Google Sheets API](https://console.cloud.google.com/apis/library/sheets.googleapis.com) for it.
3. Under [Service Accounts](https://console.cloud.google.com/iam-admin/serviceaccounts), create a service account. Give it no project role.
4. Open it, then **Keys → Add key → Create new key → JSON**. Keep the file outside the repo.
5. Write it into `.env` as one line:
   ```sh
   node scripts/set-google-key.mjs ~/Downloads/<key-file>.json
   ```

### 2. Keys and settings

Copy `.env.example` to `.env` in the repo root (the script above does this for you), then fill in:

| Name | Use |
| --- | --- |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | The service account key, as one line of JSON |
| `ANTHROPIC_API_KEY` | Claude calls |
| `STT_PROVIDER` | `local` (default: whisper.cpp on this machine), `deepgram` or `openai` |
| `DEEPGRAM_API_KEY` or `OPENAI_API_KEY` | Only for those two providers |
| `PUBLIC_BASE_URL` | The server's HTTPS origin. The glasses build gets it as `VITE_SERVER_URL`, and it goes in `glasses/app.json` under `network.whitelist` |
| `SHEET_ID` | Optional single-sheet mode for the demo. Dev only |
| `DATABASE_PATH` | Defaults to `./tote.db` (inside `server/`) |

### 3. The Sheet

Create an empty Google Sheet and share it with the service account's email (`client_email` in the key) as **Editor**. Then either fill it with the sample shop:

```sh
cd server && npm install
npm run seed -- "https://docs.google.com/spreadsheets/d/<id>/edit"
```

or link your own Sheet from the setup page on your phone (step 5). Setup adds any missing tab and never touches your rows.

### 4. Run it

```sh
# Terminal 1: the server
cd server && npm install && npm start            # http://127.0.0.1:8788, GET /health → ok

# Terminal 2: the glasses app and the simulator
cd glasses && npm install
npm run dev                                      # Vite on 127.0.0.1:5174
npm run sim                                      # Even Hub simulator, automation API on :9898
```

For real glasses, expose the server over HTTPS and point the build at it:

```sh
cloudflared tunnel --url http://localhost:8788   # prints https://<name>.trycloudflare.com
# Put that origin in PUBLIC_BASE_URL in .env and in glasses/app.json network.whitelist, then:
cd glasses && npm run dev -- --host 0.0.0.0
npx evenhub qr --url "http://<your-LAN-IP>:5174"
```

### 5. Pair the glasses

Without `SHEET_ID`, the glasses show a 6-character code and the setup URL. Open `<PUBLIC_BASE_URL>/setup` on your phone, enter the code and your Sheet link, and tick "Fill an empty Sheet with sample data" if you want the sample shop. The code lasts 10 minutes and works once.

### Trying it without Google

`SHEETS_MEMORY=1` runs the server against an in-memory copy of the sample shop. It's for development only. `GET /dev/sheet` shows the tabs, and `POST /dev/outage?seconds=30` makes every Sheets call fail like a network outage, so you can watch the queue hold and catch up.

```sh
cd server && SHEETS_MEMORY=1 SHEET_ID=memory DATABASE_PATH=/tmp/tote-dev.db npm start
```

### Hosting the demo

`DEMO_MODE=1` gives each paired device its own in-memory sample shop, with no Google account or service account on the server. The server then also serves the glasses app from `STATIC_DIR` at `/app/`, a start page at `/`, and a live view of each demo shop's tabs at `/demo/<code>`. The `Dockerfile` builds that image, with whisper.cpp and its `base.en` model inside for speech. It copies `glasses/dist`, so build the glasses app for the server's HTTPS origin first; that origin must also be in `glasses/app.json`'s network whitelist. This is how the hosted copy runs on Cloud Run:

```sh
cd glasses && VITE_SERVER_URL=https://<service-url> npm run pack
cd .. && gcloud builds submit --tag <region>-docker.pkg.dev/<project>/<repo>/server:<tag>
gcloud run deploy tote --image <region>-docker.pkg.dev/<project>/<repo>/server:<tag> --region <region> \
  --allow-unauthenticated --cpu 2 --memory 2Gi --min-instances 1 --max-instances 1 --no-cpu-throttling \
  --set-env-vars DEMO_MODE=1,PUBLIC_BASE_URL=https://<service-url> --set-secrets ANTHROPIC_API_KEY=<secret>:latest
```

Keep it to one instance: sessions live in SQLite inside the container.

### Resetting a demo Sheet between takes

Tote itself never deletes rows. For your own test Sheet only, this script puts back the sample shop and empties Messages, Log and Reorder:

```sh
cd server && npx tsx ../scripts/reset-demo-sheet.ts "<Sheet link>" --yes
```

### Tests

```sh
cd server && npm test
```

The tests run the server logic against an in-memory Sheet: shelf sorting, header aliases, open rows, allocation, the smart default, stock deltas applied at write time, stock held at 0, retries that never drop a job, a lost reply after a landed write and a timed-out write that arrives late (no double write), exact undo after a clamp, a restock or a sort, undo stopping on a hand-edited row or on duplicate lines it can't tell apart, a lost reply to an undo or a pack (recovered from the fence, not failed), the Finish Reorder list taken from the write's result, closed and duplicate order rows, missing keys, a mid-session sort of Orders, Log columns in the seller's order, the spoken-count rules, the note fallback and late drafts, send links, RAW writes, pairing codes and secrets, action keys (a repeated key returns its first answer, a new key with the same count acts again, a late Start packing or Finish can't touch a later session, and a Start or tap that changed nothing still answers a repeat the same way), a refused undo leaving the pick as the Sheet has it and dropping taps queued behind it, Picked never past Qty, duplicate rows told apart by a column past Z and refused when they differ only in case, setup repair, upgrading a database from each earlier build (only proven-unsent work runs, and work that depends on a held job is held too), demo mode, and the one-session-per-Sheet rule.

## Gestures

| Gesture | Picking | Short screen | Packing | Note |
| --- | --- | --- | --- | --- |
| Swipe down / up | Cursor down / up | Count down / up | Next / previous order | Nothing |
| Tap | Picked, or undo on a picked row | Confirm the count | Mark packed | Approve |
| Long press | Open the short screen | Cancel | Nothing | Skip |
| Double tap | Exit, on every screen | | | |

A tap within 1.5 seconds of a scroll is ignored, because the G2 sometimes reports the end of a scroll as a tap, and in Tote a stray tap changes stock.

## Limits and notes

- One picker per Sheet at a time. A device that hasn't been seen for 10 minutes gives up its session, so a re-paired phone can take it over.
- Reading whole tabs suits a Sheet of up to a few thousand rows.
- Rows are found by key when each write runs, never by a remembered row number, and an undo finds the rows its pick changed by their contents (every column, past Z too) and the Picked value it left, wherever a sort moved them. Duplicate lines of one order and SKU that differ only in Status, Picked or Note, or only in letter case or spacing, can't be told apart after a sort; an undo then stops with `Sheet changed: #… duplicate rows` and writes nothing, so fix Picked by hand. The pick then stays picked on the lens, as it is in the Sheet, and taps on it queued behind the undo are dropped. Picked never goes past Qty: a pick whose units no longer fit stops with `Sheet changed: #… already picked`.
- **Keep Stock and Orders unsorted for the whole run, from Start until Finish shows no changes waiting.** A sort in the second or so between one job's read and its write sends that job's changes to the rows that moved into those places. The Sheets API has no conditional write that could check a row first, and the lens shows waiting changes only after 20 seconds, so a normal write is never announced.
- Update the server and the glasses app together. Pack and Finish name their session, so a glasses build from before that gets `Update Tote, then reopen it` instead of acting on a session it didn't mean.
- A database from an earlier build is upgraded in place. Of the jobs it left waiting, only each shop's first could have been sent. It counts as done if its Log receipt is there. Otherwise it's held, since an older build's write can still land late: a `check` row in the Log names it, the lens shows `Sheet changed: check the Log`, and nothing of it is written twice. Waiting jobs that touch the same SKUs or orders are held with it, each with its own `check` row, because what they would write depends on it. The rest run in order. Taps made after the upgrade aren't held, so check those Log rows before picking the items again.
- The fifth review found these gaps in this build. They're fixed and tested on the [`review5`](https://github.com/deedleedo/tote/tree/review5) branch, which isn't merged yet. If the Sheet refuses a pick or a recount (say its SKU row was renamed mid-run), the pick goes back on the lens, but orders already packed from it, a note drafted from it and the Finish totals aren't rebuilt. After an upgrade, a new tap on an item held for a check can still change its stock, and a pick change the previous build (ef791d1) left waiting isn't put back if the Sheet refuses it. An older session's late Pack answer can reopen its packing screen, and the finished screen shows waiting writes only after 20 seconds. In the hosted demo, anyone can reset a demo shop from its live page, and a copy hosted elsewhere shows the hosted copy's QR code.
- Built and tested in the Even Hub simulator; no physical G2 was available. Ring input and locked-phone behaviour are untested.
