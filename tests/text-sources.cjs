/**
 * Two kinds of text, shown on request.
 *
 * A page can carry the PDF's own text and text that OCR read. Both have to be
 * selectable and copyable, and the recognised one must stay empty until OCR has
 * run — mixing them made a copied line come out twice.
 *
 * Run: node text-sources.cjs   (NODE_PATH must point at a folder holding playwright-core)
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
    const page = await browser.newPage({ viewport: { width: 1400, height: 950 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/app/index.html`);
    await page.waitForFunction(() => window.pdfToolbox);

    await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const app = window.pdfToolbox, ws = app.ws;
      ws.reset();
      const doc = await PDFDocument.create();
      const only = doc.addPage([500, 700]);
      only.drawText('Original text on the page', { x: 40, y: 640, size: 16 });
      await app.importFiles([new File([await doc.save()], 'text.pdf', { type: 'application/pdf' })]);
      app.selectTool('viewer');
      app.viewer.setLayout('single');
      app.viewer.setZoom(1);
    });

    await page.waitForSelector('.viewer__page .textsource--pdf span');
    const before = await page.evaluate(() => ({
      pdf: document.querySelectorAll('.viewer__page .textsource--pdf span').length,
      ocr: document.querySelectorAll('.viewer__page .textsource--ocr span').length,
      ocrHidden: document.querySelector('.viewer__page .textsource--ocr')?.hidden,
    }));
    if (before.pdf === 0) throw new Error('The PDF’s own text was not laid over the page');
    if (before.ocr !== 0 || before.ocrHidden !== true) throw new Error(`OCR text before recognition: ${JSON.stringify(before)}`);
    result.push('The PDF’s own text is there from the start; the OCR layer is empty and hidden');

    // A page with some text but not all of it is not "no selectable text".
    await page.evaluate(() => { window.pdfToolbox.ws.pages[0].meta.ocrScan = 'partial'; });
    await page.evaluate(() => window.pdfToolbox.selectTool('ocr'));
    await page.waitForTimeout(700);
    const summary = await page.locator('#panelBody').innerText();
    if (!summary.includes('Text partly selectable')) throw new Error(`OCR summary: ${summary.slice(0, 200)}`);
    result.push('A page with some text is reported as partly selectable, not as having none');

    await page.evaluate(() => window.pdfToolbox.selectTool('viewer'));
    const pdfBox = page.locator('#panelBody label.check').filter({ hasText: 'PDF’s own text' }).locator('input');
    const ocrBox = page.locator('#panelBody label.check').filter({ hasText: 'Recognised (OCR) text' }).locator('input');
    if (!await pdfBox.isChecked()) throw new Error('The PDF text switch is not on by default');
    if (await ocrBox.isChecked() || !await ocrBox.isDisabled()) throw new Error('The OCR switch is not off and disabled before recognition');
    result.push('The Viewer offers both switches, with OCR disabled until there is anything to show');

    // What OCR leaves behind, without waiting for the engine.
    await page.evaluate(() => {
      const ws = window.pdfToolbox.ws;
      ws.pages[0].meta.ocrScan = 'partial';
      ws.pages[0].ocr = { words: [
        { text: 'Hallo', x: .52, y: .5, w: .18, h: .05 },
        { text: 'Welt', x: .72, y: .5, w: .12, h: .05 },
      ], regions: [], verdict: 'partial' };
      ws.emit('ocr');
    });
    await page.waitForFunction(() => document.querySelectorAll('.viewer__page .textsource--ocr span').length === 2);
    // The OCR tool shows what it just read, so the result is visible at once.
    await page.evaluate(() => window.pdfToolbox.showOcrText());
    await page.waitForTimeout(300);

    if (!await ocrBox.isEnabled()) throw new Error('The OCR switch stayed disabled after recognition');
    if (await page.evaluate(() => document.querySelector('.viewer__page .textsource--ocr').hidden)) {
      throw new Error('Recognised text is still hidden after recognition');
    }
    result.push('Recognised words appear once OCR has run, and the switch can be used');

    await ocrBox.check();
    await pdfBox.uncheck();
    await page.waitForTimeout(150);
    const state = await page.evaluate(() => ({
      pdfHidden: document.querySelector('.viewer__page .textsource--pdf').hidden,
      ocrHidden: document.querySelector('.viewer__page .textsource--ocr').hidden,
    }));
    if (!state.pdfHidden || state.ocrHidden) throw new Error(`Switches do not separate the two: ${JSON.stringify(state)}`);
    result.push('Either kind of text can be shown without the other');

    const halo = page.locator('.viewer__page .textsource--ocr span').first();
    const box = await halo.boundingBox();
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    const selected = await page.evaluate(() => window.getSelection().toString());
    if (!selected.includes('Hallo')) throw new Error(`Selecting recognised text gave ${JSON.stringify(selected)}`);
    result.push('Recognised text can be selected and copied like any other');

    if (errors.length) throw new Error(`Page errors: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  for (const line of result) console.log('PASS', line);
  console.log(`\n${result.length} checks passed`);
})().catch((err) => { console.error('FAIL', err.message); process.exit(1); });
