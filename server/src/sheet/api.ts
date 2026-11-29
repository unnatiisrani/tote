import { google, type sheets_v4 } from 'googleapis'

export type Cell = string | number | boolean | null
export type Grid = Cell[][]

/** One cell to write: 1-based row, 0-based column. '' or null clears the cell. */
export interface CellWrite { tab: string; row: number; col: number; value: Cell }

/**
 * A marker that lets a job's write land at most once. It is developer metadata with a fixed id,
 * created in the same atomic batchUpdate as the job's changes. Sheets refuses the whole batch
 * when that id already exists, so a retry or a late duplicate of a write that landed changes nothing.
 */
export interface Fence { id: number; value: string }

/** Everything one job writes. Applied all-or-nothing. */
export interface Commit {
  cells: CellWrite[]
  appends: { tab: string; rows: Grid }[]
  fence?: Fence
}

export const FENCE_KEY = 'tote.op'

/** True when Sheets refused a batch because this fence already exists: an earlier write of the job landed. */
export function isFenceTaken(err: unknown, id: number): boolean {
  const e = err as { status?: number | null; message?: string }
  return e?.status === 400 && /developer metadata with that ID already exists/i.test(e.message ?? '') && (e.message ?? '').includes(`[${id}]`)
}

/** The few Sheets calls Tote makes. GoogleSheetsApi is the real one; MemorySheets is the fake. */
export interface SheetsApi {
  /** Spreadsheet title, its tab titles, and each tab's numeric id. */
  meta(spreadsheetId: string): Promise<{ title: string; tabs: string[]; ids: Record<string, number> }>
  /** One values.batchGet. Returns one grid per range, in order. */
  batchGet(spreadsheetId: string, ranges: string[]): Promise<Grid[]>
  /** One values.batchUpdate, with RAW input. */
  batchUpdate(spreadsheetId: string, data: { range: string; values: Grid }[]): Promise<void>
  /** One values.append, with RAW input and INSERT_ROWS. */
  append(spreadsheetId: string, tab: string, rows: Grid): Promise<void>
  /** Adds empty tabs. */
  addTabs(spreadsheetId: string, titles: string[]): Promise<void>
  /**
   * One spreadsheets.batchUpdate holding every cell write and appended row of a job.
   * Sheets applies a batchUpdate all-or-nothing, so the Log row that carries the job's
   * Op lands together with the stock and order changes, or none of them does.
   */
  commit(spreadsheetId: string, change: Commit): Promise<void>
  /** The value of a fence, or null when there is none with that id. */
  fenceValue(spreadsheetId: string, id: number): Promise<string | null>
  /** Removes fences that are no longer needed. Ids that don't exist are fine. */
  clearFences(spreadsheetId: string, ids: number[]): Promise<void>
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
  // 403 is retried too: the seller can share the Sheet again and the queue carries on.
  const retryable = status === null || status === 429 || status === 403 || status >= 500
  return new SheetError(e?.message ?? String(err), status, retryable)
}

export function serviceAccountEmail(json: string): string {
  try { return JSON.parse(json).client_email ?? '' } catch { return '' }
}

/** A cell value as Sheets CellData. stringValue is never parsed, so "=SUM(A1)" stays text (the RAW rule). */
function cellData(v: Cell): sheets_v4.Schema$CellData {
  if (v === null || v === '') return {}
  if (typeof v === 'number') return { userEnteredValue: { numberValue: v } }
  if (typeof v === 'boolean') return { userEnteredValue: { boolValue: v } }
  return { userEnteredValue: { stringValue: v } }
}

export class GoogleSheetsApi implements SheetsApi {
  private ids = new Map<string, Record<string, number>>()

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
        fields: 'properties.title,sheets.properties(title,sheetId)',
      })
      const ids: Record<string, number> = {}
      for (const sh of res.data.sheets ?? []) {
        if (sh.properties?.title && typeof sh.properties.sheetId === 'number') ids[sh.properties.title] = sh.properties.sheetId
      }
      this.ids.set(spreadsheetId, ids)
      return { title: res.data.properties?.title ?? '', tabs: Object.keys(ids), ids }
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

  async commit(spreadsheetId: string, change: Commit) {
    if (!change.cells.length && !change.appends.some(a => a.rows.length) && !change.fence) return
    let ids = this.ids.get(spreadsheetId) ?? (await this.meta(spreadsheetId)).ids
    const idOf = async (tab: string) => {
      if (ids[tab] === undefined) ids = (await this.meta(spreadsheetId)).ids
      if (ids[tab] === undefined) throw new SheetError(`tab ${tab} not found`, 400, false)
      return ids[tab]
    }
    const requests: sheets_v4.Schema$Request[] = []
    if (change.fence) {
      requests.push({
        createDeveloperMetadata: {
          developerMetadata: { metadataId: change.fence.id, metadataKey: FENCE_KEY, metadataValue: change.fence.value, location: { spreadsheet: true }, visibility: 'DOCUMENT' },
        },
      })
    }
    for (const c of change.cells) {
      requests.push({
        updateCells: {
          range: { sheetId: await idOf(c.tab), startRowIndex: c.row - 1, endRowIndex: c.row, startColumnIndex: c.col, endColumnIndex: c.col + 1 },
          rows: [{ values: [cellData(c.value)] }],
          fields: 'userEnteredValue',
        },
      })
    }
    for (const a of change.appends) {
      if (!a.rows.length) continue
      requests.push({ appendCells: { sheetId: await idOf(a.tab), rows: a.rows.map(r => ({ values: r.map(cellData) })), fields: 'userEnteredValue' } })
    }
    try {
      await this.sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } })
    } catch (err) {
      const e = toSheetError(err)
      if (e.status === 400) this.ids.delete(spreadsheetId) // a tab may have been recreated
      throw e
    }
  }

  async fenceValue(spreadsheetId: string, id: number) {
    try {
      const res = await this.sheets.spreadsheets.developerMetadata.get({ spreadsheetId, metadataId: id })
      return res.data.metadataValue ?? ''
    } catch (err) {
      const e = toSheetError(err)
      if (e.status === 404) return null
      throw e
    }
  }

  async clearFences(spreadsheetId: string, ids: number[]) {
    if (!ids.length) return
    try {
      await this.sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: ids.map(metadataId => ({ deleteDeveloperMetadata: { dataFilter: { developerMetadataLookup: { metadataId } } } })) },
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
