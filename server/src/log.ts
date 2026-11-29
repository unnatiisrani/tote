// One JSON line per event, so a job or state change can be traced by shop and session.
type Fields = Record<string, unknown>

function line(level: string, event: string, fields: Fields) {
  return JSON.stringify({ t: new Date().toISOString(), level, event, ...fields })
}

export const log = {
  quiet: process.env.NODE_ENV === 'test' || !!process.env.VITEST,
  info(event: string, fields: Fields = {}) { if (!this.quiet) console.log(line('info', event, fields)) },
  warn(event: string, fields: Fields = {}) { if (!this.quiet) console.warn(line('warn', event, fields)) },
  error(event: string, fields: Fields = {}) { if (!this.quiet) console.error(line('error', event, fields)) },
}
