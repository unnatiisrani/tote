// Device token storage. setLocalStorage can resolve false without throwing under a QR sideload,
// so check its result and fall back to the WebView's localStorage.
import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { log } from './log'

const KEY = 'tote.deviceToken'

export async function loadToken(bridge: EvenAppBridge): Promise<string | null> {
  try {
    const v = await bridge.getLocalStorage(KEY)
    if (v) return v
  } catch (err) {
    log(`getLocalStorage failed: ${String(err)}`)
  }
  try {
    return localStorage.getItem(KEY) || null
  } catch {
    return null
  }
}

/** Returns false when neither store kept the token; the next launch will pair again. */
export async function saveToken(bridge: EvenAppBridge, token: string): Promise<boolean> {
  let hub = false
  try {
    hub = await bridge.setLocalStorage(KEY, token)
  } catch (err) {
    log(`setLocalStorage threw: ${String(err)}`)
  }
  if (!hub) log('setLocalStorage returned false; using localStorage')
  let web = false
  try {
    localStorage.setItem(KEY, token)
    web = localStorage.getItem(KEY) === token
  } catch {
    web = false
  }
  if (!hub && !web) log('token not stored; the next launch will pair again')
  return hub || web
}

export async function clearToken(bridge: EvenAppBridge): Promise<void> {
  try {
    await bridge.setLocalStorage(KEY, '')
  } catch {
    /* nothing to do */
  }
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* nothing to do */
  }
}
