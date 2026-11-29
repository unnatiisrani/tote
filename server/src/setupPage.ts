// The phone-sized setup page: a code from the glasses, a Sheet link, and an optional sample fill.

const esc = (s: string) => s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!))

export function setupPage(opts: {
  code?: string
  sheetUrl?: string
  sample?: boolean
  error?: string
  done?: { title: string; seeded: boolean }
}): string {
  const body = opts.done
    ? `<h1>Linked</h1>
       <p class="ok">Tote is linked to <b>${esc(opts.done.title || 'your Sheet')}</b>${opts.done.seeded ? ', and the sample shop is in it' : ''}.</p>
       <p>Look at the glasses: the ready screen comes up in a few seconds. You can close this page.</p>`
    : `<h1>Link Tote to your Sheet</h1>
       ${opts.error ? `<p class="err">${esc(opts.error)}</p>` : ''}
       <form method="post" action="/setup">
         <label>Code on the glasses
           <input name="code" value="${esc(opts.code ?? '')}" autocomplete="off" autocapitalize="characters" maxlength="6" required placeholder="4F7K2Q">
         </label>
         <label>Google Sheet link
           <input name="sheetUrl" value="${esc(opts.sheetUrl ?? '')}" type="url" required placeholder="https://docs.google.com/spreadsheets/d/...">
         </label>
         <label class="check"><input type="checkbox" name="sample" ${opts.sample ? 'checked' : ''}> Fill an empty Sheet with sample data</label>
         <button type="submit">Link</button>
       </form>
       <p class="hint">Share the Sheet with Tote's service account as Editor first. Tote adds any missing tabs, writes only On hand, Status, Picked and Note, and logs every change.</p>`
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tote setup</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 17px/1.45 -apple-system, system-ui, sans-serif; margin: 0; padding: 24px; max-width: 480px; margin-inline: auto; }
  h1 { font-size: 22px; margin: 8px 0 16px; }
  label { display: block; margin: 0 0 16px; font-weight: 600; }
  input[name] { display: block; width: 100%; box-sizing: border-box; margin-top: 6px; padding: 12px; font-size: 17px; border: 1px solid #8888; border-radius: 10px; }
  input[name=code] { letter-spacing: 0.2em; text-transform: uppercase; font-family: ui-monospace, monospace; }
  .check { font-weight: 400; display: flex; gap: 10px; align-items: center; }
  button { width: 100%; padding: 14px; font-size: 17px; font-weight: 600; border: 0; border-radius: 10px; background: #1a7f37; color: #fff; }
  .err { background: #ff453a22; border: 1px solid #ff453a; padding: 12px; border-radius: 10px; }
  .ok { background: #3cfa4422; border: 1px solid #1a7f37; padding: 12px; border-radius: 10px; }
  .hint { font-size: 14px; opacity: 0.75; }
</style></head>
<body>${body}</body></html>`
}
