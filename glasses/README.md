# Tote glasses app

The Even Hub app for Even Realities G2. It started from the official `asr` template. Every key stays on the Tote server: this bundle holds only the server URL and never calls Google, Anthropic or a speech-to-text provider.

## Run it

```bash
npm install
npm run dev     # Vite on http://127.0.0.1:5174
npm run sim     # simulator, automation API on 127.0.0.1:9898
```

The shared launcher does both: run `./Start-G2.command Tote` from `Device Test Setup`.

The server URL comes from `VITE_SERVER_URL` or `PUBLIC_BASE_URL` in the repo root `.env`, and defaults to `http://127.0.0.1:8788`. The build stamp is the git short hash. The setup and finish screens show it.

To run on real glasses, use `npx evenhub qr --url http://<LAN-IP>:5174`. The server must be reachable from the phone over HTTPS, for example through the tunnel.

### DEV mock server

`npm run dev` builds include a fake server on the spec's sample shop, so every screen can be driven without the real server. Point the simulator at one of these URLs:

| URL | What it does |
| --- | --- |
| `http://127.0.0.1:5174/?mock=1` | Pairs at once and serves the 6-order sample |
| `http://127.0.0.1:5174/?mock=pair` | Forgets the token and shows the setup code. It pairs after about 8 seconds |
| `http://127.0.0.1:5174/?mock=edge` | Adds a pick for five orders, a low Sheet count ("sheet: 2") and a SKU missing from Stock |

The mock sits behind `import.meta.env.DEV`, so Vite drops it from `dist/`.

The simulator can't change its URL after launch, so relaunch it for each mode. A Vite hot reload leaves the simulator's display in a stale state (`createStartUpPageContainer` returns 1), so relaunch the simulator after a code change.

## Pack

```bash
npm run pack    # build, check every URL in dist/ against app.json, then evenhub pack -> tote.ehpk
```

Before packing, put the server's HTTPS origin in `app.json` under `network.whitelist`. `scripts/check-urls.mjs` fails the pack when `dist/` holds an origin the whitelist doesn't list.

## How it's built

| File | Role |
| --- | --- |
| `src/main.ts` | Boot: bridge, page, error handlers, the DEV mock switch |
| `src/app.ts` | Screens, gestures, the 3-second state poll and the action queue |
| `src/screens.ts` | What each screen puts on the lens. Pure functions |
| `src/lens.ts` | Two text containers (header and body). Debounced `textContainerUpgrade` with a generation counter |
| `src/input.ts` | Turns SDK events into gestures, with the tap guards |
| `src/mic.ts` | One listening window on the short screen, with a voice activity detector |
| `src/api.ts`, `src/api-types.ts` | Server client and the shared contract. `api-types.ts` is a copy of `server/src/api-types.ts` |
| `src/token.ts` | Device token in `setLocalStorage`, falling back to `localStorage` |
| `src/text.ts` | Fits lines to the lens with `@evenrealities/pretext` |
| `src/ui.ts` | The phone-side status page |

### Lens layout

- The header container is 36 px tall. The body is 252 px and is the only container with `isEventCapture: 1`.
- Lines are 27 px, so the body holds 9 lines. The hint sits on the last line.
- Every line is fitted to the lens width and kept under 63 bytes of UTF-8.
- ○ ● → · ! ? all render in the simulator, so no ASCII fallback is needed.

### Gestures

| Gesture | Picking | Short | Packing | Note |
| --- | --- | --- | --- | --- |
| Swipe down / up | Cursor down / up | Count down / up | Next / previous page, then order | Nothing |
| Tap | Picked, undo, or the row's action | Confirm the count | Next page, or mark packed on the last page | Approve |
| Hold | Short screen for this pick | Cancel | Nothing | Skip |
| Double tap | Exit (`shutDownPageContainer(1)`) | Exit | Exit | Exit |

The app ignores a tap within 1.5 s of a scroll, because the G2 sometimes reports a swipe as a tap. It also ignores a tap within 0.5 s of a long press.

### Reliability

- Picking, packing and note taps update the lens at once, then go through a queue that sends one action at a time. A network failure retries the same action with backoff, so a tap is never lost. Each action carries an `Idempotency-Key` made once per tap and reused on every retry, so the server applies it once even when a reply is lost. A deliberate recount is a new action with a new key.
- An order with more lines than fit on the lens is paged. The wearer sees every line before "Tap when packed", which appears only on the last page.
- Pairing: the glasses keep a random pairing secret from `POST /api/pair/start` in memory, and send it with every status poll, so only the device that showed the code can collect the token.
- During a session the app polls `GET /api/state` every 3 seconds, with a single guarded timer. It redraws only when the version, the notice or the waiting-changes count changes.
- The mic opens only on the short screen, for one 6-second window per opening of that screen. It closes after 6 seconds, after 1 second of silence that follows speech, when the screen closes, or when the app goes to the background. If a phrase wasn't understood and at least 1.5 s of the window is left, it listens again for the rest of that window, never longer. Once the window is over, the lens says "Scroll to set it"; holding again reopens the short screen with a new window. A spoken count only moves the number; the tap confirms it.
- Speech detection compares each 100 ms frame with the room's level, taken from the quietest frame so far. A count said straight after the hold, while the room is still being measured, is still sent to speech-to-text once a second of quiet follows it, or when the window ends.
- When the host labels audio frames with a speaker role, only the wearer's own speech (`self`) is kept. Frames that carry no role at all are kept: the simulator sends none, and the SDK reports such frames as `unknown`.
