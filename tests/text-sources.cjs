/**
 * Two kinds of text, shown on request.
 *
 * A page can carry the PDF's own text and text that OCR read. Both have to be
 * selectable and copyable, the recognised one must stay empty until OCR has run,
 * and a recognised line has to be markable word by word rather than only as a
 * whole line.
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

    const pdfSpans = '.viewer__page .textlayer:not(.ocrtextlayer) span';
    await page.waitForSelector(pdfSpans);
    const before = await page.evaluate(() => ({
      pdf: document.querySelectorAll('.viewer__page .textlayer:not(.ocrtextlayer) span').length,
      pdfShown: document.querySelector('.viewer__page .textlayer:not(.ocrtextlayer)').classList.contains('is-shown'),
      ocr: document.querySelectorAll('.viewer__page .ocrtextlayer span').length,
      ocrHidden: document.querySelector('.viewer__page .ocrtextlayer')?.hidden,
    }));
    if (before.pdf === 0) throw new Error('The PDF’s own text was not laid over the page');
    if (before.pdfShown) throw new Error('The PDF text is marked out before anyone asked');
    if (before.ocr !== 0 || before.ocrHidden !== true) throw new Error(`OCR text before recognition: ${JSON.stringify(before)}`);
    result.push('The PDF’s own text is there from the start, unmarked; the OCR layer is empty and hidden');

    // Selecting the original text works before anything is switched on.
    const original = page.locator(pdfSpans).first();
    const obox = await original.boundingBox();
    await page.mouse.move(obox.x + 2, obox.y + obox.height / 2);
    await page.mouse.down();
    await page.mouse.move(obox.x + obox.width - 2, obox.y + obox.height / 2, { steps: 6 });
    await page.mouse.up();
    const originalText = await page.evaluate(() => window.getSelection().toString());
    if (!originalText.includes('Original')) throw new Error(`Selecting the original text gave ${JSON.stringify(originalText)}`);
    if (await page.evaluate(() => document.querySelectorAll('.viewer__page .selmark').length) === 0) {
      throw new Error('The selection is not drawn over the page');
    }
    result.push('The PDF’s own text can be selected and copied from the start, and the selection is shown');

    await page.evaluate(() => window.pdfToolbox.selectTool('viewer'));
    const pdfBox = page.locator('#panelBody label.check').filter({ hasText: 'PDF’s own text' }).locator('input');
    const ocrBox = page.locator('#panelBody label.check').filter({ hasText: 'Recognised (OCR) text' }).locator('input');
    if (await pdfBox.isChecked()) throw new Error('The PDF text switch is on by default');
    if (await ocrBox.isChecked() || !await ocrBox.isDisabled()) throw new Error('The OCR switch is not off and disabled before recognition');

    // Switching the PDF's own text on has to mark it, or it looks broken.
    await pdfBox.check();
    await page.waitForTimeout(150);
    if (!await page.evaluate(() => document.querySelector('.viewer__page .textlayer:not(.ocrtextlayer)').classList.contains('is-shown'))) {
      throw new Error('Switching the PDF text on does not mark it over the page');
    }
    await pdfBox.uncheck();
    result.push('The Viewer offers both switches; the PDF one marks the text, the OCR one waits for a run');

    // The OCR tool's own Result section must offer the same choices.
    await page.evaluate(() => window.pdfToolbox.selectTool('ocr'));
    await page.waitForTimeout(700);
    const ocrPanel = page.locator('#panelBody');
    const panelPdf = ocrPanel.locator('label.check').filter({ hasText: 'Show the PDF’s own text' });
    const panelOcr = ocrPanel.locator('label.check').filter({ hasText: 'Show recognised text' });
    const panelBoxes = ocrPanel.locator('label.check').filter({ hasText: 'Show what OCR added' });
    if (!await panelPdf.count()) throw new Error('The OCR panel has no switch for the PDF’s own text');
    if (await panelPdf.locator('input').isChecked()) throw new Error('The PDF text switch is on by default in the OCR panel');
    if (!await panelOcr.locator('input').isDisabled()) throw new Error('The OCR text switch is usable before recognition');
    if (!await panelBoxes.locator('input').isDisabled()) throw new Error('The OCR boxes switch is usable before recognition');
    result.push('The OCR panel offers both texts, and its box overlay waits for a run');

    // What OCR leaves behind, without waiting for the engine: one recognised
    // line, which has to be markable as its two words.
    await page.evaluate(() => {
      const ws = window.pdfToolbox.ws;
      ws.pages[0].meta.ocrScan = 'partial';
      ws.pages[0].ocr = { at: Date.now(), words: [
        { text: 'Hallo Welt', x: .52, y: .5, w: .3, h: .05 },
      ], regions: [], verdict: 'partial' };
      ws.emit('ocr');
    });
    await page.waitForFunction(() => document.querySelectorAll('.viewer__page .ocrtextlayer span').length === 2);
    await page.evaluate(() => window.pdfToolbox.showOcrText());
    await page.waitForTimeout(300);

    if (await page.evaluate(() => document.querySelector('.viewer__page .ocrtextlayer').hidden)) {
      throw new Error('Recognised text is still hidden after recognition');
    }
    if (!await page.evaluate(() => document.querySelector('.viewer__page .ocrtextlayer').classList.contains('is-shown'))) {
      throw new Error('Recognised text is not marked after recognition');
    }
    result.push('Recognised words appear once OCR has run, one word at a time');

    await page.evaluate(() => window.pdfToolbox.selectTool('viewer'));
    await page.waitForTimeout(200);
    const state = await page.evaluate(() => {
      const pdf = document.querySelector('.viewer__page .textlayer:not(.ocrtextlayer)');
      const ocr = document.querySelector('.viewer__page .ocrtextlayer');
      return {
        pdfHidden: pdf.hidden, pdfShown: pdf.classList.contains('is-shown'),
        ocrHidden: ocr.hidden, ocrShown: ocr.classList.contains('is-shown'),
      };
    });
    if (state.pdfHidden || state.ocrHidden) throw new Error(`A text layer is hidden when it should not be: ${JSON.stringify(state)}`);
    if (state.pdfShown || !state.ocrShown) throw new Error(`The switches do not mark one without the other: ${JSON.stringify(state)}`);
    result.push('Either kind of text can be marked without the other');

    // With both kinds marked, the one switched on last is the one a drag marks.
    await page.evaluate(() => window.pdfToolbox.viewer.setTextSources({ pdf: true }));
    await page.waitForTimeout(200);
    const pdfSpot = await page.locator(pdfSpans).first().boundingBox();
    await page.mouse.move(pdfSpot.x + 2, pdfSpot.y + pdfSpot.height / 2);
    await page.mouse.down();
    await page.mouse.move(pdfSpot.x + pdfSpot.width - 2, pdfSpot.y + pdfSpot.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const pdfDrag = await page.evaluate(() => window.getSelection().toString());
    if (!pdfDrag.includes('Original') || pdfDrag.includes('Hallo')) throw new Error(`Switching the PDF text on last did not make it the one marked: ${JSON.stringify(pdfDrag)}`);
    result.push('With both kinds marked, the one switched on last is the one a drag marks');

    // And the other way round: recognised text switched on last takes the drag.
    await page.evaluate(() => { window.pdfToolbox.viewer.setTextSources({ ocr: false }); window.pdfToolbox.viewer.setTextSources({ ocr: true }); });
    await page.waitForTimeout(200);

    // A recognised word has to be markable character by character, not only as
    // a whole word or a line.
    const first = page.locator('.viewer__page .ocrtextlayer span').first();
    const box = await first.boundingBox();
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const selected = await page.evaluate(() => window.getSelection().toString());
    const piece = selected.trim();
    if (piece.includes('Welt')) throw new Error(`Selecting part of a word took the line: ${JSON.stringify(selected)}`);
    if (!'Hallo'.includes(piece) || piece.length === 0) throw new Error(`Selecting part of a word gave ${JSON.stringify(selected)}`);
    if (piece.length >= 'Hallo'.length) throw new Error(`The whole word was taken where part was asked for: ${JSON.stringify(selected)}`);

    // Double-click still takes the whole word.
    await page.mouse.dblclick(box.x + box.width * 0.5, box.y + box.height / 2);
    await page.waitForTimeout(200);
    const word = await page.evaluate(() => window.getSelection().toString());
    if (word.trim() !== 'Hallo') throw new Error(`Double-click gave ${JSON.stringify(word)}`);
    result.push('A recognised word is marked character by character; double-click takes the word');

    // The OCR tool must not call a page with some text "no selectable text".
    await page.evaluate(() => window.pdfToolbox.selectTool('ocr'));
    await page.waitForTimeout(700);
    const summary = await page.locator('#panelBody').innerText();
    if (!summary.includes('Text recognised') && !summary.includes('Text partly selectable')) {
      throw new Error(`OCR summary: ${summary.slice(0, 240)}`);
    }
    result.push('The OCR summary accounts for pages that already carry text');

    if (errors.length) throw new Error(`Page errors: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  for (const line of result) console.log('PASS', line);
  console.log(`\n${result.length} checks passed`);
})().catch((err) => { console.error('FAIL', err.message); process.exit(1); });
