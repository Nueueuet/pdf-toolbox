/*
 * Runs the real OCR engine over a real scan and writes what it read.
 *
 *   PLAYWRIGHT=<path to playwright or playwright-core> node ocr-real-scan.cjs <scan.pdf> [pages, e.g. 1,2,3] [out.json]
 *
 * With EXPECT=<file of lines>, every line must appear verbatim in the recognised
 * text — a stray space inside a word is a failure.
 */
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const [pdfPath, pagesArg = '1', outPath = path.join(__dirname, 'output', 'ocr-real-scan.json')] = process.argv.slice(2);
if (!pdfPath) { console.error('usage: node ocr-real-scan.cjs <scan.pdf> [pages] [out.json]'); process.exit(2); }
const wanted = pagesArg.split(',').map(Number);

const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.png': 'image/png', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.json': 'application/json' };
const overrides = JSON.parse(process.env.OVERRIDE || '{}');
const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  if (process.env.LOGREQ && url.includes(process.env.LOGREQ)) console.log('REQ', url);
  // OVERRIDE='{"/vendor/ocr/models/rec.ort":"C:/other/rec.ort"}' swaps files in, for comparing models.
  const swapped = url === '/__scan.pdf' ? pdfPath : overrides[url];
  const file = swapped ?? path.resolve(root, '.' + url);
  if (!swapped && !file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, bytes) => {
    if (err) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    res.end(bytes);
  });
});

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  // BROWSER_ARGS="--disable-gpu" shows the processor fallback; HEADED=1 opens a real window.
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: !process.env.HEADED, args: (process.env.BROWSER_ARGS || '').split(' ').filter(Boolean) });
  try {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.log('PAGEERROR:', e.message));
    page.on('console', (msg) => { if (msg.type() === 'error') console.log('BROWSER:', msg.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/app/index.html`);
    await page.waitForFunction(() => window.pdfToolbox);

    const result = await page.evaluate(async (wanted) => {
      const { ocrPage, loadEngine } = await import('./core/ocr.js');
      const ws = window.pdfToolbox.ws;
      const bytes = new Uint8Array(await (await fetch('/__scan.pdf')).arrayBuffer());
      await ws.addBytes(bytes, 'scan.pdf');
      const { backend, model } = await loadEngine();
      const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
      const out = [{ page: 0, ms: 0, verdict: `backend ${backend}, model ${model}, adapter ${adapter?.info?.vendor} ${adapter?.info?.architecture} ${adapter?.info?.description}`, regions: [], words: [] }];
      for (const number of wanted) {
        const started = performance.now();
        const r = await ocrPage(ws, ws.pages[number - 1]);
        out.push({ page: number, ms: Math.round(performance.now() - started), verdict: r.verdict, regions: r.regions, words: r.words });
      }
      return out;
    }, wanted);

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(result, null, 1));
    let text = '';
    for (const p of result) {
      text += `\n=== ${p.page ? "" : p.verdict + " "}page ${p.page} — ${p.words.length} runs, ${p.regions.length} regions, ${p.ms} ms\n`;
      text += p.words.map((w) => `${w.confidence.toFixed(2)}  ${w.text}`).join('\n') + '\n';
    }
    fs.writeFileSync(outPath.replace(/\.json$/, '.txt'), text);
    console.log(text);

    if (process.env.EXPECT) {
      const all = result.flatMap((p) => p.words.map((w) => w.text)).join('\n');
      const missing = fs.readFileSync(process.env.EXPECT, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !all.includes(l.trim()));
      console.log(missing.length ? `MISSING (${missing.length}):\n${missing.join('\n')}` : 'All expected lines found.');
      process.exitCode = missing.length ? 1 : 0;
    }
  } finally {
    await browser.close();
    server.close();
  }
})();
