/**
 * Blank-page detection: one even colour by default, white only on request.
 *
 * Run: node blank-pages.cjs   (NODE_PATH must point at a folder holding playwright-core)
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

    result.push(...await page.evaluate(async () => {
      const { classifyPixels, isWhiteColour } = await import('./core/blankpages.js');
      const checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      const W = 600, H = 800;
      const paper = (fill = [255, 255, 255]) => {
        const data = new Uint8ClampedArray(W * H * 4);
        for (let i = 0; i < data.length; i += 4) {
          data[i] = fill[0]; data[i + 1] = fill[1]; data[i + 2] = fill[2]; data[i + 3] = 255;
        }
        return data;
      };
      const box = (data, x0, y0, x1, y1, fill) => {
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          const i = (y * W + x) * 4;
          data[i] = fill[0]; data[i + 1] = fill[1]; data[i + 2] = fill[2];
        }
      };
      let seed = 7;
      const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

      const white = classifyPixels(paper(), W, H);
      check(white.blank && isWhiteColour(white.colour), 'An empty white page is blank');

      const black = classifyPixels(paper([0, 0, 0]), W, H);
      check(black.blank && !isWhiteColour(black.colour), 'A solid black page is blank in the default mode but is not white');

      const grey = classifyPixels(paper([176, 176, 176]), W, H);
      check(grey.blank && !isWhiteColour(grey.colour), 'A solid grey page is blank in the default mode but is not white');

      const cream = classifyPixels(paper([247, 243, 232]), W, H);
      check(cream.blank && isWhiteColour(cream.colour), 'An even cream page counts as almost white');

      const tinted = paper([230, 238, 244]);
      check(classifyPixels(tinted, W, H).blank, 'An even pale blue page is blank in the default mode');

      const speckles = paper();
      for (let n = 0; n < 60; n++) {
        const x = (random() * (W - 3)) | 0, y = (random() * (H - 3)) | 0;
        box(speckles, x, y, x + 1 + ((random() * 2) | 0), y + 1 + ((random() * 2) | 0), [40, 40, 40]);
      }
      check(classifyPixels(speckles, W, H).blank, 'Loose specks of dust do not keep a page');

      const noisy = paper();
      for (let i = 0; i < noisy.length; i += 4) {
        noisy[i] -= (random() * 8) | 0; noisy[i + 1] -= (random() * 8) | 0; noisy[i + 2] -= (random() * 8) | 0;
      }
      check(classifyPixels(noisy, W, H).blank, 'Scanner and JPEG noise around white do not keep a page');

      const marked = paper();
      box(marked, 300, 400, 308, 408, [0, 0, 0]);
      check(!classifyPixels(marked, W, H).blank, 'A small real mark keeps the page');

      const line = paper();
      box(line, 100, 500, 114, 501, [0, 0, 0]);
      check(!classifyPixels(line, W, H).blank, 'A faint hairline keeps the page');

      const half = paper();
      box(half, 0, 0, W, H / 2, [0, 0, 0]);
      check(!classifyPixels(half, W, H).blank, 'A half-covered page is not blank');

      const photo = paper();
      for (let y = 0; y < H; y++) box(photo, 0, y, W, y + 1, [(y * 255 / H) | 0, 120, 255 - ((y * 255 / H) | 0)]);
      check(!classifyPixels(photo, W, H).blank, 'A gradient or photograph is not blank');

      return checks;
    }));

    const matrix = await page.evaluate(async () => {
      const { PDFDocument, rgb } = await import('../vendor/pdf-lib.esm.js');
      const { makeAnnot } = await import('./core/annots.js');
      const { findBlankPages } = await import('./core/blankpages.js');
      const app = window.pdfToolbox, ws = app.ws;
      const checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      ws.reset();

      const doc = await PDFDocument.create();
      for (let n = 0; n < 13; n++) doc.addPage([400, 600]);
      doc.getPage(1).drawText('Keep this text', { x: 30, y: 400 });
      const entry = doc.getForm().createTextField('important');
      entry.setText('KEEP FORM ENTRY');
      entry.addToPage(doc.getPage(2), { x: 30, y: 400, width: 220, height: 30 });
      doc.getPage(3).drawRectangle({ x: 200, y: 300, width: 1, height: 1, color: rgb(0, 0, 0) });
      doc.getPage(5).drawRectangle({ x: 100, y: 200, width: 100, height: 1, color: rgb(.96, .96, .96) });

      const canvas = document.createElement('canvas');
      canvas.width = 10; canvas.height = 10;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 10, 10);
      doc.getPage(6).drawImage(await doc.embedPng(canvas.toDataURL()), { x: 0, y: 0, width: 400, height: 600 });
      ctx.fillStyle = '#aabbcc'; ctx.fillRect(0, 0, 10, 10);
      doc.getPage(7).drawImage(await doc.embedPng(canvas.toDataURL()), { x: 0, y: 0, width: 400, height: 600 });
      const empty = doc.getForm().createTextField('empty-form');
      empty.addToPage(doc.getPage(8), { x: 30, y: 300, width: 100, height: 40 });

      doc.getPage(9).drawRectangle({ x: 0, y: 0, width: 400, height: 600, color: rgb(0, 0, 0) });
      doc.getPage(10).drawRectangle({ x: 0, y: 0, width: 400, height: 600, color: rgb(247 / 255, 243 / 255, 232 / 255) });
      doc.getPage(11).drawRectangle({ x: 0, y: 0, width: 400, height: 600, color: rgb(176 / 255, 176 / 255, 176 / 255) });

      // A full-page photograph: noise, not one colour.
      const photo = document.createElement('canvas');
      photo.width = 32; photo.height = 32;
      const pctx = photo.getContext('2d');
      let seed = 3;
      for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        const v = seed % 255;
        pctx.fillStyle = `rgb(${v},${255 - v},${(v * 3) % 255})`;
        pctx.fillRect(x, y, 1, 1);
      }
      doc.getPage(12).drawImage(await doc.embedPng(photo.toDataURL()), { x: 0, y: 0, width: 400, height: 600 });

      await app.importFiles([new File([await doc.save()], 'blank-pages.pdf', { type: 'application/pdf' })]);
      ws.pages[4].annots.push(makeAnnot({ text: 'Keep added note' }));
      await ws.commit('Keep note', () => {});
      ws.toggleCut(3);

      const numbers = (pages) => pages.map((p) => ws.indexOf(p.id) + 1).join();
      const every = await findBlankPages(ws, ws.pages);
      check(numbers(every) === '1,4,7,8,10,11,12',
        `Any one colour counts as blank (found ${numbers(every)})`);
      const whiteOnly = await findBlankPages(ws, ws.pages, { mode: 'white' });
      check(numbers(whiteOnly) === '1,4,7,11',
        `White only keeps the colour pages (found ${numbers(whiteOnly)})`);
      const scoped = await findBlankPages(ws, ws.pages.slice(2, 8), { mode: 'white' });
      check(numbers(scoped) === '4,7', 'The check only looks at the chosen range');
      return checks;
    });
    result.push(...matrix);

    // The same document through the real Remove panel.
    await page.evaluate(() => {
      const app = window.pdfToolbox;
      app.ws.selection = new Set([app.ws.pages[1].id]); app.ws.emit('selection');
      app.showGrid(); app.selectTool('remove');
    });
    const scopeBox = page.locator('#panelBody label.field').filter({ hasText: 'Check for blank pages' }).locator('input');
    const modeBox = page.locator('#panelBody label.field').filter({ hasText: 'Count as blank' }).locator('select');
    if (await scopeBox.inputValue() !== 'all') throw new Error('Blank removal must default to all despite a selection');
    if (await modeBox.inputValue() !== 'colour') throw new Error('Blank removal must start at any single colour');
    result.push('Remove panel offers both blank modes and starts with any single colour');

    await modeBox.selectOption('white');
    await page.getByRole('button', { name: 'Remove blank pages', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 9);
    const keptColour = await page.evaluate(() => {
      const ws = window.pdfToolbox.ws;
      return ws.pages.some((p) => p.srcIndex === 7) && ws.removed.map((p) => p.srcIndex).join() === '0,3,6,10';
    });
    if (!keptColour) throw new Error('White-only removal did not keep the coloured page or removed the wrong pages');
    result.push('White only removes white, black, grey and cream pages and keeps the solid coloured page');

    await page.evaluate(() => window.pdfToolbox.ws.undo());
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 13 && window.pdfToolbox.ws.removed.length === 0);
    result.push('Blank-page removal can be undone in one step');

    await modeBox.selectOption('colour');
    await page.getByRole('button', { name: 'Remove blank pages', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 6);
    const defaults = await page.evaluate(() => {
      const ws = window.pdfToolbox.ws;
      return ws.removed.map((p) => p.srcIndex).join() === '0,3,6,7,9,10,11' && ws.cutList().join() === '2';
    });
    if (!defaults) throw new Error('Default blank removal did not remove every single-colour page or lost the cut');
    result.push('Default mode also removes the solid coloured page and keeps cuts sensible');

    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 6 && window.pdfToolbox.ws.removed.length === 7);
    await page.getByRole('button', { name: 'Restore all', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 13 && window.pdfToolbox.ws.pages.every((p, i) => p.srcIndex === i));
    result.push('Removed blank pages come back in their original order');

    await page.screenshot({ path: path.join(__dirname, 'output/remove-blank-pages.png') });
    if (errors.length) throw new Error(`Page errors: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  for (const line of result) console.log('PASS', line);
  console.log(`\n${result.length} checks passed`);
})().catch((err) => { console.error('FAIL', err.message); process.exit(1); });
