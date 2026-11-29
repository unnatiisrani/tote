import { waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { Api, type FetchLike } from './api'
import { App } from './app'
import { BUILD, DEV, SERVER_URL } from './config'
import { Lens } from './lens'
import { log } from './log'
import * as S from './screens'
import { clearToken } from './token'
import { mountUi, setStatus } from './ui'

mountUi()
log(`Tote glasses build ${BUILD}, server ${SERVER_URL}`)

let app: App | null = null
function reportError(text: string): void {
  log(`error: ${text}`)
  if (DEV) app?.showDevError(text)
}
window.addEventListener('error', e => reportError(e.message || String(e.error)))
window.addEventListener('unhandledrejection', e => reportError(String((e as PromiseRejectionEvent).reason)))

async function boot(): Promise<void> {
  let fetcher: FetchLike | undefined
  let forgetToken = false
  if (DEV) {
    // DEV-only fake server: ?mock=1, ?mock=pair or ?mock=edge. Vite drops this branch from dist.
    const mode = new URLSearchParams(location.search).get('mock')
    if (mode) {
      const { createMockFetch } = await import('./mock')
      fetcher = createMockFetch(mode)
      forgetToken = mode === 'pair'
      log(`using the DEV mock server (${mode})`)
    }
  }

  setStatus('Waiting for the Even app')
  const bridge = await waitForEvenAppBridge()
  if (forgetToken) await clearToken(bridge)
  const lens = new Lens(bridge)
  const boot = S.bootFrame()
  const created = await lens.create(boot.header, boot.body)
  if (created !== 0) {
    // 1 invalid, 2 oversize, 3 out of memory. After a hot reload, 1 means stale native state:
    // close the app fully and open it again.
    setStatus(`Display failed (${created})`)
    log(`createStartUpPageContainer returned ${created}`)
    return
  }
  setStatus('Display connected')
  app = new App(bridge, lens, new Api(fetcher))
  const a = app
  const unsubscribe = bridge.onEvenHubEvent(event => a.onEvent(event))
  window.addEventListener('beforeunload', () => {
    a.cleanup()
    unsubscribe()
  })
  await a.start()
}

boot().catch(err => reportError(String(err)))
