// In-app console: the last lines go to the phone page, since a QR sideload has no inspector.
type Listener = (lines: string[]) => void

const lines: string[] = []
let listener: Listener | null = null

export function log(message: string): void {
  const stamp = new Date().toTimeString().slice(0, 8)
  lines.push(`${stamp} ${message}`)
  if (lines.length > 60) lines.shift()
  console.log(`[tote] ${message}`)
  listener?.(lines)
}

export function onLog(cb: Listener): void {
  listener = cb
  cb(lines)
}
