/**
 * Printing at the sheet's own size.
 *
 * The page handed to the print dialog is HTML with a CSS paper size, because
 * only that makes the dialog open with the document's size already chosen.
 *
 * Run: node print-exact.cjs   (NODE_PATH must point at a folder holding playwright-core)
 */
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.png': 'image/png', '.ttf': 'font/ttf' };
const server = http.createServer((req, res) => {
  const file = path.resolve(root, '.' + decodeURIComponent(req.url.split('?')[0]));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, bytes) => {
    if (err) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    res.end(bytes);
  });
});

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const result = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/app/index.html`);
    await page.waitForFunction(() => window.pdfToolbox);

    const built = await page.evaluate(async () => {
      const { PDFDocument, rgb } = await import('../vendor/pdf-lib.esm.js');
      const { buildPrintPdf } = await import('./core/printing.js');
      const { buildPrintDocument, printAtPageSize, snapToStandard } = await import('./core/printpage.js');
      const app = window.pdfToolbox, ws = app.ws;
      const checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      ws.reset();

      // Two sheets of different, non-standard sizes: 148 x 210 mm and 100 x 150 mm.
      const doc = await PDFDocument.create();
      doc.addPage([419.53, 595.28]).drawText('A5 page', { x: 30, y: 500 });
      doc.addPage([283.46, 425.2]).drawText('Small page', { x: 20, y: 380 });
      await app.importFiles([new File([await doc.save()], 'custom-size.pdf', { type: 'application/pdf' })]);

      const printPdf = await buildPrintPdf(ws, ws.pages, { paper: 'document', orientation: 'auto', scaling: 'fit', pagesPerSheet: 1 });
      const made = await buildPrintDocument(printPdf.bytes);
      check(made.sheets.length === 2, 'Both sheets are drawn for printing');
      const sizes = made.sheets.map((s) => `${Math.round(s.width)}x${Math.round(s.height)}`).join(' ');
      check(sizes === '148x210 100x150', `The drawn sheets keep their own sizes (${sizes})`);
      check(made.html.includes('size: 148mm 210mm') && made.html.includes('size: 100mm 150mm'), 'Each size gets its own paper rule');
      check((made.html.match(/class="sheet /g) || []).length === 2, 'One printable page per sheet');
      check(made.sheets.every((s) => s.tiles.every((t) => t.url.startsWith('blob:'))), 'Sheets are handed over as images');
      check(made.sheets.every((s) => s.dpi === 1200), 'Small sheets are drawn at 1200 dpi');
      const tileCounts = made.sheets.map((s) => s.tiles.length).join(',');
      check(tileCounts === '6,4', `Large sheets are split into tiles (${tileCounts})`);
      check(makeTilesFit(made.sheets), 'Tiles cover their sheet without a gap');
      check((made.html.match(/<img /g) || []).length === 10, 'Every tile is on the print page');
      check(snapToStandard(209.99, 297).join('x') === '210x297', 'A nearly-A4 sheet is printed as A4');
      check(snapToStandard(296.9, 210.2).join('x') === '297x210', 'A nearly-A4 landscape sheet keeps its orientation');
      check(snapToStandard(100, 150).join('x') === '100x150', 'A truly unusual size stays as it is');

      function makeTilesFit(sheets) {
        for (const sheet of sheets) {
          const lefts = new Set(sheet.tiles.map((t) => Math.round(t.left * 1000)));
          const tops = new Set(sheet.tiles.map((t) => Math.round(t.top * 1000)));
          if (!lefts.has(0) || !tops.has(0)) return false;
          const right = Math.max(...sheet.tiles.map((t) => t.left + t.width));
          const bottom = Math.max(...sheet.tiles.map((t) => t.top + t.height));
          if (right < sheet.width - 0.01 || bottom < sheet.height - 0.01) return false;
          if (right > sheet.width + 0.2 || bottom > sheet.height + 0.2) return false;
        }
        return true;
      }

      let seen = null;
      await printAtPageSize(printPdf.bytes, { send: () => {} });
      const root = document.getElementById('pdf-toolbox-print');
      const images = [...root.querySelectorAll('img')];
      seen = {
        count: images.length,
        widths: images.map((image) => image.naturalWidth),
        sheets: root.querySelectorAll('.sheet').length,
      };
      check(seen && seen.count === 10 && seen.sheets === 2, 'The print page holds both sheets, tiled');
      check(seen.widths.every((width) => width > 500), 'The print images are drawn at a sharp resolution');

      return { checks, html: made.html };
    });
    result.push(...built.checks);

    // The application's own page, with the print layout in it, must really print
    // at those sizes — that is what the dialog receives now.
    const printed = await page.pdf({ preferCSSPageSize: true, printBackground: true });
    const sizes = await page.evaluate(async (data) => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const pdf = await PDFDocument.load(new Uint8Array(data));
      return pdf.getPages().map((p) => { const s = p.getSize(); return [s.width, s.height]; });
    }, [...printed]);
    if (sizes.length !== 2) throw new Error(`Expected 2 printed pages, got ${sizes.length}`);
    const near = (value, want) => Math.abs(value - want) < 1;
    if (!near(sizes[0][0], 419.53) || !near(sizes[0][1], 595.28)) throw new Error(`First printed page is ${sizes[0].join('x')}`);
    if (!near(sizes[1][0], 283.46) || !near(sizes[1][1], 425.2)) throw new Error(`Second printed page is ${sizes[1].join('x')}`);
    result.push('The browser prints each sheet at its own size, not on the printer default');

    await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
    if (await page.locator('#pdf-toolbox-print').count() !== 0) throw new Error('The print layout outlived the dialog');
    result.push('The print layout is removed once the dialog closes');

    // The real panel, through the real button, up to the dialog.
    await page.evaluate(() => window.pdfToolbox.selectTool('print'));
    const exact = page.locator('#panelBody label.check').filter({ hasText: 'Let the dialog use the sheet size' }).locator('input');
    if (!await exact.isChecked()) throw new Error('Exact-size printing must be on by default');
    result.push('The Print panel offers exact-size printing and starts with it on');
    await page.screenshot({ path: path.join(__dirname, 'output/print-exact-size.png') });

    await page.locator('#panelBody').getByRole('button', { name: 'Print', exact: true }).click();
    const toast = await (await page.waitForFunction(() => {
      const text = document.querySelector('.toast .toast__text')?.textContent ?? '';
      return text.includes('printed sides') ? text : false;
    }, null, { timeout: 90_000 })).jsonValue();
    if (!toast.includes('2 printed sides') || !toast.includes('1200 dpi')) throw new Error(`Panel reported: ${toast}`);
    result.push('The Print button builds the sheets and hands them to the dialog');

    await page.evaluate(() => {
      const label = [...document.querySelectorAll('#panelBody label.check')]
        .find((el) => el.textContent.includes('Let the dialog use the sheet size'));
      const box = label.querySelector('input');
      box.checked = false;
      box.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const fallbackNote = page.locator('#panelBody .hint').filter({ hasText: 'paper sizes from the printer' });
    if (await fallbackNote.count() !== 1) throw new Error('Turning exact size off does not explain the fallback');
    result.push('With exact size off, the panel explains that the printer supplies the paper sizes');

    if (errors.length) throw new Error(`Page errors: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  for (const line of result) console.log('PASS', line);
  console.log(`\n${result.length} checks passed`);
})().catch((err) => { console.error('FAIL', err.message); process.exit(1); });
