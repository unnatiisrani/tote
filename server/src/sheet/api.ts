import { google, type sheets_v4 } from 'googleapis'

export type Cell = string | number | boolean | null
export type Grid = Cell[][]

/** The few Sheets calls Tote makes. GoogleSheetsApi is the real one; tests use a fake. */
export interface SheetsApi {
  /** Spreadsheet title and its tab titles. */
  meta(spreadsheetId: string): Promise<{ title: string; tabs: string[] }>
  /** One values.batchGet. Returns one grid per range, in order. */
  batchGet(spreadsheetId: string, ranges: string[]): Promise<Grid[]>
  /** One values.batchUpdate, with RAW input. */
  batchUpdate(spreadsheetId: string, data: { range: string; values: Grid }[]): Promise<void>
  /** One values.append, with RAW input and INSERT_ROWS. */
  append(spreadsheetId: string, tab: string, rows: Grid): Promise<void>
  /** Adds empty tabs. */
  addTabs(spreadsheetId: string, titles: string[]): Promise<void>
}

export class SheetError extends Error {
  constructor(message: string, readonly status: number | null, readonly retryable: boolean) {
    super(message)
  }
}

/** Classifies a googleapis/gaxios error. 429, 5xx and network errors are retryable. */
export function toSheetError(err: unknown): SheetError {
  if (err instanceof SheetError) return err
  const e = err as { code?: unknown; status?: unknown; response?: { status?: number }; message?: string }
  const status = typeof e?.response?.status === 'number' ? e.response.status
    : typeof e?.status === 'number' ? e.status
    : typeof e?.code === 'number' ? e.code : null
  const retryable = status === null || status === 429 || status >= 500
  return new SheetError(e?.message ?? String(err), status, retryable)
}

export function serviceAccountEmail(json: string): string {
  try { return JSON.parse(json).client_email ?? '' } catch { return '' }
}

export class GoogleSheetsApi implements SheetsApi {
  constructor(private readonly sheets: sheets_v4.Sheets) {}

  static fromServiceAccountJson(json: string): GoogleSheetsApi {
    const auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(json),
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    })
    return new GoogleSheetsApi(google.sheets({ version: 'v4', auth }))
  }

  async meta(spreadsheetId: string) {
    try {
      const res = await this.sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'properties.title,sheets.properties.title',
      })
      return {
        title: res.data.properties?.title ?? '',
        tabs: (res.data.sheets ?? []).map(s => s.properties?.title ?? '').filter(Boolean),
      }
    } catch (err) { throw toSheetError(err) }
  }

  async batchGet(spreadsheetId: string, ranges: string[]) {
    try {
      const res = await this.sheets.spreadsheets.values.batchGet({
        spreadsheetId,
        ranges,
        valueRenderOption: 'UNFORMATTED_VALUE',
        dateTimeRenderOption: 'SERIAL_NUMBER',
      })
      return (res.data.valueRanges ?? []).map(v => (v.values ?? []) as Grid)
    } catch (err) { throw toSheetError(err) }
  }

  async batchUpdate(spreadsheetId: string, data: { range: string; values: Grid }[]) {
    if (!data.length) return
    try {
      await this.sheets.spreadsheets.values.batchUpdate({
        spreadsheetId,
        requestBody: { valueInputOption: 'RAW', data },
      })
    } catch (err) { throw toSheetError(err) }
  }

  async append(spreadsheetId: string, tab: string, rows: Grid) {
    if (!rows.length) return
    try {
      await this.sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `'${tab.replace(/'/g, "''")}'!A1`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values: rows },
      })
    } catch (err) { throw toSheetError(err) }
  }

  /** Used only by scripts/reset-demo-sheet.ts. Tote itself never clears or deletes. */
  async batchClear(spreadsheetId: string, ranges: string[]) {
    try {
      await this.sheets.spreadsheets.values.batchClear({ spreadsheetId, requestBody: { ranges } })
    } catch (err) { throw toSheetError(err) }
  }

  async addTabs(spreadsheetId: string, titles: string[]) {
    if (!titles.length) return
    try {
      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: titles.map(title => ({ addSheet: { properties: { title } } })) },
      })
    } catch (err) { throw toSheetError(err) }
  }
}

export function sheetIdFromUrl(url: string): string | null {
  const m = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(url)
  if (m) return m[1]
  // Accept a bare id too.
  return /^[a-zA-Z0-9-_]{20,}$/.test(url.trim()) ? url.trim() : null
}
