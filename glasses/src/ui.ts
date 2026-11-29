// The phone-side page: a small status view for the seller and for debugging.
import { BUILD, SERVER_URL } from './config'
import { onLog } from './log'

let statusEl: HTMLDivElement
let lensEl: HTMLPreElement
let logEl: HTMLPreElement

export function mountUi(): void {
  const app = document.querySelector<HTMLDivElement>('#app')!
  app.innerHTML = `
    <main class="panel">
      <header>
        <h1>Tote</h1>
        <div id="status" class="status">Starting</div>
      </header>
      <p class="hint">Tote runs on your G2 glasses. Tap the temple to pick, hold for a short shelf, double-tap to exit.</p>
      <section>
        <h2>On the lens</h2>
        <pre id="lens" class="lens"></pre>
      </section>
      <section>
        <h2>Log</h2>
        <pre id="log" class="log"></pre>
      </section>
      <footer>Build ${BUILD} · ${SERVER_URL}</footer>
    </main>
  `
  statusEl = app.querySelector('#status')!
  lensEl = app.querySelector('#lens')!
  logEl = app.querySelector('#log')!
  injectStyles()
  onLog(lines => {
    logEl.textContent = lines.slice(-25).join('\n')
  })
}

export function setStatus(text: string): void {
  if (statusEl) statusEl.textContent = text
}

export function mirrorLens(header: string, body: string): void {
  if (lensEl) lensEl.textContent = `${header}\n${body}`
}

function injectStyles(): void {
  const css = `
    :root { color-scheme: dark; }
    html, body { margin: 0; background: #232323; color: #E5E5E5;
      font: 15px/1.4 -apple-system, BlinkMacSystemFont, 'Helvetica Neue', system-ui, sans-serif; }
    .panel { max-width: 640px; margin: 0 auto; padding: 20px; box-sizing: border-box;
      display: flex; flex-direction: column; gap: 14px; }
    header { display: flex; align-items: center; justify-content: space-between; }
    h1 { font-size: 20px; margin: 0; }
    h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: #919191; margin: 0 0 6px; }
    .status { font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid #3CFA44; color: #3CFA44; }
    .hint { color: #A7A7A7; margin: 0; }
    pre { margin: 0; white-space: pre-wrap; word-break: break-word; border-radius: 10px; padding: 12px; }
    .lens { background: #000; color: #3CFA44; font: 14px/1.5 ui-monospace, Menlo, monospace; min-height: 120px; }
    .log { background: #2E2E2E; color: #C7C7C7; font: 11px/1.4 ui-monospace, Menlo, monospace; max-height: 260px; overflow: auto; }
    footer { font-size: 11px; color: #7B7B7B; text-align: center; }
  `
  const style = document.createElement('style')
  style.textContent = css
  document.head.appendChild(style)
}
