import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type { DB } from './db.js'
import type { Device } from './tote.js'

// No 0, O, 1 or I, so a code can't be misread off the lens.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const CODE_TTL_MS = 10 * 60 * 1000

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function newCode(): string {
  let s = ''
  for (let i = 0; i < 6; i++) s += ALPHABET[randomInt(ALPHABET.length)]
  return s
}

export class Pairing {
  constructor(private db: DB, private now = () => Date.now()) {}

  private newDevice(shopId: number | null): number {
    return Number(this.db.prepare(`INSERT INTO devices (shop_id, created_at) VALUES (?, ?)`).run(shopId, this.now()).lastInsertRowid)
  }

  /** Issues a random 32-byte token for a device and stores only its hash. */
  private issueToken(deviceId: number): string {
    const token = randomBytes(32).toString('base64url')
    this.db.prepare(`UPDATE devices SET token_hash = ?, last_seen_at = ? WHERE id = ?`).run(hashToken(token), this.now(), deviceId)
    return token
  }

  /**
   * Starts pairing. The code is for the seller's setup form; the secret stays with the
   * glasses that asked, and only they can collect the device token with it.
   */
  start(): { pairingId: number; pairingSecret: string; code: string; expiresAt: number } {
    const deviceId = this.newDevice(null)
    const expiresAt = this.now() + CODE_TTL_MS
    const pairingSecret = randomBytes(32).toString('base64url')
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = newCode()
      // Expired codes free their slot.
      this.db.prepare(`DELETE FROM pairings WHERE code = ? AND (expires_at < ? OR status != 'waiting')`).run(code, this.now())
      try {
        const id = Number(this.db.prepare(`INSERT INTO pairings (code, device_id, status, expires_at, secret_hash) VALUES (?, ?, 'waiting', ?, ?)`).run(code, deviceId, expiresAt, hashToken(pairingSecret)).lastInsertRowid)
        return { pairingId: id, pairingSecret, code, expiresAt }
      } catch { /* code taken; try another */ }
    }
    throw new Error('could not allocate a pairing code')
  }

  /** Single-sheet mode: pairs at once. Dev only. */
  pairDirect(shopId: number): string {
    return this.issueToken(this.newDevice(shopId))
  }

  /**
   * Pairing status for the glasses that started it. Returns null when the secret is wrong.
   * Once paired, the token comes back; asking again with the secret before the code's
   * expiry issues a fresh token (and retires the old one), so a lost reply can recover.
   */
  status(pairingId: number, secret: string): { status: 'waiting' | 'paired' | 'expired'; token?: string } | null {
    const p = this.db.prepare(`SELECT * FROM pairings WHERE id = ?`).get(pairingId) as { id: number; device_id: number; status: string; token_sent: number; expires_at: number; secret_hash: string | null } | undefined
    if (!p) return { status: 'expired' }
    const given = Buffer.from(hashToken(secret ?? ''))
    if (!p.secret_hash || !timingSafeEqual(given, Buffer.from(p.secret_hash))) return null
    if (p.status === 'paired') {
      if (p.expires_at < this.now()) return { status: 'paired' }
      this.db.prepare(`UPDATE pairings SET token_sent = 1 WHERE id = ?`).run(p.id)
      return { status: 'paired', token: this.issueToken(p.device_id) }
    }
    if (p.status === 'expired' || p.expires_at < this.now()) {
      this.db.prepare(`UPDATE pairings SET status = 'expired' WHERE id = ?`).run(p.id)
      return { status: 'expired' }
    }
    return { status: 'waiting' }
  }

  /** Called by the setup page. A code works once and only within 10 minutes. */
  complete(code: string, shopId: number): boolean {
    const c = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
    const p = this.db.prepare(`SELECT * FROM pairings WHERE code = ?`).get(c) as { id: number; device_id: number; status: string; expires_at: number } | undefined
    if (!p || p.status !== 'waiting' || p.expires_at < this.now()) return false
    this.db.transaction(() => {
      this.db.prepare(`UPDATE pairings SET status = 'paired', shop_id = ? WHERE id = ?`).run(shopId, p.id)
      this.db.prepare(`UPDATE devices SET shop_id = ? WHERE id = ?`).run(shopId, p.device_id)
    })()
    return true
  }

  /** Checks a code before the Sheet is opened, so a bad code fails fast. */
  isUsable(code: string): boolean {
    const c = code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
    const p = this.db.prepare(`SELECT status, expires_at FROM pairings WHERE code = ?`).get(c) as { status: string; expires_at: number } | undefined
    return !!p && p.status === 'waiting' && p.expires_at >= this.now()
  }

  authenticate(token: string): Device | null {
    if (!token) return null
    const d = this.db.prepare(`SELECT id, shop_id FROM devices WHERE token_hash = ?`).get(hashToken(token)) as { id: number; shop_id: number | null } | undefined
    if (!d || d.shop_id === null) return null
    this.db.prepare(`UPDATE devices SET last_seen_at = ? WHERE id = ?`).run(this.now(), d.id)
    return { id: d.id, shopId: d.shop_id }
  }
}
