/**
 * Filling a PDF's own form fields in the normal viewer.
 *
 * A field is clicked and typed into directly — no tool — and the value is
 * written back into the PDF's own fields, so the saved file stays a form.
 *
 * Run: node forms.cjs   (NODE_PATH must point at a folder holding playwright-core)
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
      const page = doc.addPage([500, 700]);
      page.drawText('Anmeldung', { x: 40, y: 640, size: 20 });
      const form = doc.getForm();
      const name = form.createTextField('name');
      name.setText('Max');
      name.addToPage(page, { x: 40, y: 560, width: 301, height: 29 });
      form.createTextField('empty').addToPage(page, { x: 40, y: 500, width: 301, height: 29 });
      form.createCheckBox('agree').addToPage(page, { x: 40, y: 450, width: 21, height: 21 });
      await app.importFiles([new File([await doc.save()], 'form.pdf', { type: 'application/pdf' })]);
      app.selectTool('viewer');
      app.viewer.setLayout('single');
      app.viewer.setZoom(1);
    });

    await page.waitForSelector('.viewer__form .formfield');
    const fields = page.locator('.viewer__form .formfield');
    if (await fields.count() !== 3) throw new Error(`Expected 3 form fields, found ${await fields.count()}`);
    result.push('A form page shows an input for each prepared field');

    const first = fields.nth(0);
    if (await first.inputValue() !== 'Max') throw new Error(`The filled field lost its value: ${await first.inputValue()}`);
    result.push('A filled field comes up with its value');

    // The first field is [40..341] x [560..589] on a 500 x 700 page.
    const box = await first.boundingBox();
    const frame = await page.locator('.viewer__page').first().boundingBox();
    const left = (box.x - frame.x) / frame.width;
    const width = box.width / frame.width;
    const top = (box.y - frame.y) / frame.height;
    if (Math.abs(left - .08) > .01 || Math.abs(width - .602) > .01 || Math.abs(top - .1586) > .01) {
      throw new Error(`Field sits at ${left.toFixed(3)}/${top.toFixed(3)} (${width.toFixed(3)} wide)`);
    }
    result.push('The input sits exactly over the field it belongs to');

    // Saving a form without touching it must keep the form as it was.
    const untouched = await page.evaluate(async () => {
      const { buildPdf } = await import('./core/export.js');
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const ws = window.pdfToolbox.ws;
      const out = await PDFDocument.load(await buildPdf(ws, ws.pages));
      const form = out.getForm();
      return { fields: form.getFields().map((f) => f.getName()), name: form.getTextField('name').getText(), empty: form.getTextField('empty').getText() };
    });
    if (untouched.fields.join() !== 'name,empty,agree' || untouched.name !== 'Max' || (untouched.empty ?? '') !== '') {
      throw new Error(`An untouched form saved as ${JSON.stringify(untouched)}`);
    }
    result.push('Saving an untouched form keeps every field and value');

    const empty = fields.nth(1);
    await empty.click();
    if (!await page.evaluate(() => document.activeElement?.classList.contains('formfield'))) throw new Error('Clicking a field does not put the caret in it');
    if (await page.evaluate(() => window.pdfToolbox.activeToolId) !== 'form') throw new Error('Clicking a field does not open the Form tool');
    result.push('Clicking a field puts the caret in it and opens the Form tool');

    // The Form tool's colour, font and size are what the typed value is written in.
    await page.locator('#panelBody input[type=color]').first().evaluate((el) => {
      el.value = '#c00000';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#panelBody select').nth(0).selectOption('Times');
    await page.locator('#panelBody select').nth(1).selectOption('18');
    const style = await page.evaluate(() => window.pdfToolbox.ws.formStyle);
    if (style.color !== '#c00000' || style.family !== 'Times' || style.size !== 18) throw new Error(`Form style: ${JSON.stringify(style)}`);
    const shown = await empty.evaluate((el) => ({ color: el.style.color, size: el.style.fontSize, family: el.style.fontFamily }));
    if (!shown.color.includes('192') || shown.size !== '18px' || !shown.family.includes('Times')) throw new Error(`Field look: ${JSON.stringify(shown)}`);
    result.push('The Form tool sets colour, font and size on the field being typed in');

    await empty.fill('Erika Muster');
    await page.keyboard.press('Tab');
    const typed = await page.evaluate(() => window.pdfToolbox.ws.pages[0].formValues);
    if (typed.empty !== 'Erika Muster') throw new Error(`Typed value not kept: ${JSON.stringify(typed)}`);
    if (!await page.evaluate(() => window.pdfToolbox.ws.hasUnsavedChanges)) throw new Error('Typing in a field does not count as an unsaved change');
    result.push('Typing into a field is kept, and counts as an unsaved change');

    await fields.nth(2).check();
    if (!await page.evaluate(() => window.pdfToolbox.ws.pages[0].formValues.agree)) throw new Error('Checkbox state not kept');
    result.push('A checkbox in the form can be set');

    const saved = await page.evaluate(async () => {
      const { buildPdf } = await import('./core/export.js');
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const ws = window.pdfToolbox.ws;
      const bytes = await buildPdf(ws, ws.pages);
      const out = await PDFDocument.load(bytes);
      const form = out.getForm();
      return {
        fields: form.getFields().map((f) => f.getName()),
        name: form.getTextField('name').getText(),
        empty: form.getTextField('empty').getText(),
        agree: form.getCheckBox('agree').isChecked(),
        da: form.getTextField('empty').acroField.getDefaultAppearance(),
        bytes: bytes.length,
      };
    });
    if (saved.fields.join() !== 'name,empty,agree') throw new Error(`Saved form fields: ${saved.fields.join()}`);
    if (saved.name !== 'Max' || saved.empty !== 'Erika Muster' || saved.agree !== true) {
      throw new Error(`Saved values: ${JSON.stringify(saved)}`);
    }
    if (!/Times-Roman 18 Tf/.test(saved.da) || !/0\.7529/.test(saved.da)) throw new Error(`Saved appearance is ${JSON.stringify(saved.da)}`);
    result.push('Saving keeps a real form with the typed values and their colour, font and size');

    // Turning the page: the input has to follow the field, value and all.
    await page.evaluate(() => {
      const app = window.pdfToolbox;
      app.selectTool('viewer');
      app.currentPageId = app.ws.pages[0].id;
      app.viewer.currentPageId = app.ws.pages[0].id;
      app.turnCurrentPage(90);
    });
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[0].rotate === 90);
    await page.waitForTimeout(400);
    const turned = page.locator('.viewer__form .formfield');
    if (await turned.count() !== 3) throw new Error(`After the turn there are ${await turned.count()} inputs`);
    const turnedEmpty = turned.nth(1);
    if (await turnedEmpty.inputValue() !== 'Erika Muster') throw new Error('The typed value was lost on turning the page');
    const turnedBox = await turnedEmpty.boundingBox();
    const turnedFrame = await page.locator('.viewer__page').first().boundingBox();
    const turnedLeft = (turnedBox.x - turnedFrame.x) / turnedFrame.width;
    const turnedTop = (turnedBox.y - turnedFrame.y) / turnedFrame.height;
    if (Math.abs(turnedLeft - .714) > .02 || Math.abs(turnedTop - .079) > .02) {
      throw new Error(`After the turn the field sits at ${turnedLeft.toFixed(3)}/${turnedTop.toFixed(3)}`);
    }
    result.push('Turning the page carries the fields and the values with it');

    // The pen must be able to draw across a form without clicking into fields.
    await page.evaluate(() => window.pdfToolbox.selectTool('pen'));
    if (await page.locator('.viewer__form.is-locked').count() !== 1) throw new Error('Form fields are not locked while the pen is in hand');
    result.push('With the pen in hand, fields do not swallow the stroke');

    if (errors.length) throw new Error(`Page errors: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  for (const line of result) console.log('PASS', line);
  console.log(`\n${result.length} checks passed`);
})().catch((err) => { console.error('FAIL', err.message); process.exit(1); });
