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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') console.log('BROWSER:', msg.text()); });
    await page.goto(`http://127.0.0.1:${server.address().port}/app/index.html`);
    await page.waitForFunction(() => window.pdfToolbox);
    const result = await page.evaluate(async () => {
      const { PDFDocument, rgb, degrees } = await import('../vendor/pdf-lib.esm.js');
      const { applyPagesPerSheet, planSheets, composeSheets, sheetLayout } = await import('./core/sheets.js');
      const { resizePages, resizedGeometry } = await import('./core/resize.js');
      const { buildPdf } = await import('./core/export.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const { renderPageCanvas } = await import('./core/render.js');
      const app = window.pdfToolbox, ws = app.ws;
      const checks = [];
      function check(ok, label) { if (!ok) throw new Error(label); checks.push(label); }
      async function fixture(count, name = 'example.pdf', size = [400, 600], rotation = 0) {
        const doc = await PDFDocument.create();
        for (let n = 1; n <= count; n++) {
          const p = doc.addPage(size);
          p.drawRectangle({ x: 12, y: 12, width: size[0] - 24, height: size[1] - 24, borderColor: rgb(0.1, 0.3, 0.7), borderWidth: 2 });
          p.drawText(`PAGE ${n}`, { x: 30, y: size[1] - 65, size: 28 });
          p.drawText('Bottom left - plan dimensions', { x: 30, y: 28, size: 11 });
          p.setRotation(degrees(rotation));
        }
        return new File([await doc.save()], name, { type: 'application/pdf' });
      }
      await app.importFiles([await fixture(22)]);
      app.showGrid(); app.grid.setView('files');
      check(document.querySelectorAll('.filecard').length === 1, 'First imported file visible');
      const transfer = new DataTransfer();
      transfer.items.add(await fixture(2, 'dropped.pdf'));
      window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      for (let i = 0; i < 100 && document.querySelectorAll('.filecard').length !== 2; i++) await new Promise(r => setTimeout(r, 30));
      check(ws.pageCount === 24 && document.querySelectorAll('.filecard').length === 2, 'Dropped file immediately visible in Files');
      ws.toggleCut(10);
      check(document.querySelectorAll('.filecard').length === 3, 'Cut immediately creates separate file cards');
      check(document.querySelector('#docMeta').textContent.includes('3 files'), 'Document file count follows cuts');
      const first = ws.fileGroups()[0], second = ws.fileGroups()[1];
      document.querySelector('.filecard').click();
      check(ws.selection.size === 10, 'File selection only selects its split part');
      await ws.commit('Move split part', () => ws.moveFile(second.id, first.id, false));
      check(ws.pages[0].srcIndex === 10 && ws.cutList()[0] === 12, 'Split part can move independently and carries its cut');
      ws.undo();
      check(ws.pages[0].srcIndex === 0 && ws.cutList()[0] === 10, 'Undo restores part order and cuts');
      app.removePages(ws.fileGroups()[0].pages);
      await new Promise(r => setTimeout(r, 0));
      check(ws.pageCount === 14 && ws.pages[0].srcIndex === 10, 'Removing one part keeps the other part');
      ws.undo();
      check(ws.pageCount === 24, 'Undo restores removed part and file cards');
      ws.setCuts([]);
      const original = [...ws.pages];
      await applyPagesPerSheet(ws, ws.pages.slice(2, 20));
      check(ws.pageCount === 15, 'Pages 3–20 become 9 sheets, other pages retained');
      check(ws.pages[0] === original[0] && ws.pages[1] === original[1] && ws.pages[11] === original[20], 'Pages outside range keep original identity and geometry');
      check(ws.fileGroups().length === 2, 'Layout retains logical file groups');
      const exported = await buildPdf(ws, ws.pages);
      const parsed = await openDocument(exported.slice());
      const text = (await (await parsed.getPage(3)).getTextContent()).items.map(x => x.str).join(' ');
      check(text.includes('PAGE 3') && text.includes('PAGE 4'), 'Both vector text pages survive save');
      const p3 = await parsed.getPage(3);
      check(p3.view[2] > p3.view[3], 'Two-up uses landscape paper');
      await parsed.destroy();
      ws.undo(); check(ws.pageCount === 24, 'Undo restores original pages after two-up');
      ws.redo(); check(ws.pageCount === 15, 'Redo restores two-up sheets');
      ws.undo();
      for (const count of [2, 3, 4, 6, 8, 10]) {
        for (const orientation of ['landscape', 'portrait']) {
          await applyPagesPerSheet(ws, ws.pages.slice(2, 20), { pagesPerSheet: count, orientation });
          const sheets = Math.ceil(18 / count);
          check(ws.pageCount === 6 + sheets, `${count}-up ${orientation}: range and remainder sheet count`);
          const generated = ws.pages.slice(2, 2 + sheets);
          const pdf = await openDocument((await buildPdf(ws, generated)).slice());
          const { columns, rows } = sheetLayout(count, orientation);
          const labels = [];
          for (let n = 1; n <= pdf.numPages; n++) {
            const rendered = await pdf.getPage(n);
            const width = rendered.view[2], height = rendered.view[3];
            const text = (await rendered.getTextContent()).items.filter(item => /^PAGE \d+$/.test(item.str));
            text.forEach((item, slot) => {
              const x = item.transform[4], y = item.transform[5];
              const col = slot % columns, row = Math.floor(slot / columns);
              if (!(x >= col * width / columns && x < (col + 1) * width / columns
                && y > height - (row + 1) * height / rows && y <= height - row * height / rows)) {
                throw new Error(`${count}-up ${orientation}: text outside its cell`);
              }
            });
            labels.push(...text.map(item => item.str));
          }
          check(labels.join() === Array.from({ length: 18 }, (_, i) => `PAGE ${i + 3}`).join(), `${count}-up ${orientation}: all pages in reading order and inside cells`);
          await pdf.destroy();
          await applyPagesPerSheet(ws, generated, { pagesPerSheet: 1 });
          check(ws.pageCount === 24 && ws.pages.slice(0, 22).every((p, i) => p.srcIndex === i && p.base.w === 400 && p.base.h === 600), `${count}-up ${orientation}: 1-up restores original pages and dimensions`);
          check(new Set(ws.pages.map(p => p.id)).size === 24, `${count}-up ${orientation}: restored page identities are unique`);
          ws.undo(); check(ws.pageCount === 6 + sheets, `${count}-up ${orientation}: restoration can be undone`);
          ws.undo();
        }
      }
      await applyPagesPerSheet(ws, ws.pages.slice(2, 20), { pagesPerSheet: 2 });
      await applyPagesPerSheet(ws, ws.pages.slice(2, 11), { pagesPerSheet: 4 });
      check(ws.pageCount === 11 && ws.pages[2].sheetPages.length === 4 && !ws.pages[2].sheetPages[0].sheetPages, 'Changing 2-up to 4-up rearranges originals without nesting');
      await resizePages(ws, [ws.pages[2]], { paper: 'a4' });
      await applyPagesPerSheet(ws, ws.pages, { pagesPerSheet: 1 });
      check(ws.pageCount === 24, '1-up restoration still works after resizing a combined sheet');
      ws.undo(); ws.undo(); ws.undo(); ws.undo();
      const oddPlan = planSheets(ws, ws.pages.slice(2, 5));
      check(oddPlan.filter(x => x.arranged).map(x => x.pages.length).join() === '2,1', 'Odd ranges keep final page in a separate sheet');
      const gaps = planSheets(ws, [ws.pages[2], ws.pages[4]]);
      check(gaps.filter(x => x.arranged).every(x => x.pages.length === 1), 'Disjoint ranges do not consume intervening pages');
      ws.setCuts([3]);
      check(planSheets(ws, ws.pages.slice(2, 5)).filter(x => x.arranged).map(x => x.pages.length).join() === '1,2', 'Pairing respects split boundary');
      await applyPagesPerSheet(ws, ws.pages.slice(2, 5));
      check(ws.cutList().join() === '3' && ws.fileGroups().length === 3, 'Cuts survive changed page count');
      ws.undo(); ws.setCuts([]);
      await resizePages(ws, [ws.pages[0]], { mode: 'format', paper: 'a4', orientation: 'portrait', margin: 0 });
      check(Math.abs(ws.pages[0].base.w - 210 * 72 / 25.4) < .01, 'Custom-size page fits A4');
      check(ws.pages[1].base.w === 400 && ws.pageCount === 24, 'Resize affects only chosen pages');
      check(ws.fileGroups().length === 2, 'Resize preserves file groups');
      ws.undo();
      await resizePages(ws, [ws.pages[0]], { mode: 'percent', percent: 200 });
      check(ws.pages[0].base.w === 800 && ws.pages[0].base.h === 1200, '200% doubles page dimensions');
      ws.undo();
      await resizePages(ws, [ws.pages[0]], { mode: 'percent', percent: 50 });
      check(ws.pages[0].base.w === 200 && ws.pages[0].base.h === 300, '50% halves page dimensions');
      ws.undo();
      check(resizedGeometry(ws.pages[0], { paper: 'a4' }).scale > 1, 'Fit-to-format supports enlarging');
      let invalid = false;
      try { resizedGeometry(ws.pages[0], { mode: 'percent', percent: NaN }); } catch { invalid = true; }
      check(invalid, 'Invalid percentage is rejected');
      // A rotated architecture plan exercises scaling down and visible page bounds.
      await app.importFiles([await fixture(1, 'architecture-plan.pdf', [1800, 1200], 90)]);
      const plan = ws.pages.at(-1);
      check(resizedGeometry(plan, { paper: 'a4' }).scale < 1, 'Large plan scales down to A4');
      await resizePages(ws, [plan], { paper: 'a4', orientation: 'auto', margin: 5 });
      const displayedPlan = ws.pages.at(-1);
      // Pixel comparisons catch incorrect translation/rotation of nonzero crop boxes.
      for (const rotation of [0, 90, 180, 270]) {
        const doc = await PDFDocument.create();
        const p = doc.addPage([400, 600]);
        p.setCropBox(40, 50, 300, 450);
        p.drawRectangle({ x: 50, y: 70, width: 130, height: 210, color: rgb(.8, .1, .2) });
        p.drawRectangle({ x: 185, y: 300, width: 145, height: 175, color: rgb(.1, .2, .8) });
        p.drawText('CROP TEST', { x: 80, y: 280, size: 18 });
        p.setRotation(degrees(rotation));
        await ws.addFiles([new File([await doc.save()], `crop-${rotation}.pdf`, { type: 'application/pdf' })]);
        const originalPage = ws.pages.at(-1);
        originalPage.crop = { left: .1, top: .1, right: .9, bottom: .9 };
        const before = (await renderPageCanvas(ws, originalPage, { scale: 1 })).canvas;
        await resizePages(ws, [originalPage], { mode: 'percent', percent: 50 });
        const after = (await renderPageCanvas(ws, ws.pages.at(-1), { scale: 2 })).canvas;
        check(before.width === after.width && before.height === after.height, `Crop dimensions preserved at rotation ${rotation}`);
        const a = before.getContext('2d').getImageData(0, 0, before.width, before.height).data;
        const b = after.getContext('2d').getImageData(0, 0, after.width, after.height).data;
        let diff = 0;
        for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
        check(diff / a.length < 2, `Crop content and position preserved at rotation ${rotation}`);
        ws.undo();
        ws.pages.pop(); ws.emit('pages');
      }
      const blank = await PDFDocument.create(); blank.addPage([400, 600]); blank.addPage([400, 600]);
      await ws.addFiles([new File([await blank.save()], 'blank.pdf', { type: 'application/pdf' })]);
      await applyPagesPerSheet(ws, ws.pages.slice(-2));
      check(ws.pages.at(-1).base.w > ws.pages.at(-1).base.h, 'Blank PDF pages can be composed');
      ws.undo(); ws.pages.splice(-2); ws.emit('pages');
      const pic = document.createElement('canvas'); pic.width = 80; pic.height = 120;
      pic.getContext('2d').fillRect(5, 5, 60, 100);
      const png = await new Promise(r => pic.toBlob(r));
      await ws.addFiles([new File([png], 'scan.png', { type: 'image/png' })]);
      await resizePages(ws, [ws.pages.at(-1)], { paper: 'a4', orientation: 'portrait' });
      check(ws.source(ws.pages.at(-1)).kind === 'pdf', 'Image pages can be resized and saved as PDF');
      ws.undo(); ws.pages.pop(); ws.emit('pages');
      const canvas = (await renderPageCanvas(ws, displayedPlan, { scale: 1 })).canvas;
      canvas.id = 'qa-plan'; canvas.style.cssText = 'position:fixed;inset:0;z-index:99999;background:white;';
      document.body.append(canvas);
      window.qaChecks = checks;
      return checks;
    });
    fs.mkdirSync(path.join(__dirname, 'output'), { recursive: true });
    await page.locator('#qa-plan').screenshot({ path: path.join(__dirname, 'output/plan-a4.png') });
    await page.evaluate(() => { document.querySelector('#qa-plan').remove(); window.pdfToolbox.selectTool('resize'); });
    await page.screenshot({ path: path.join(__dirname, 'output/format-panel.png') });
    // Exercise panel input validation and application through actual UI.
    await page.locator('#panelBody .rangefield input').fill('3-20');
    await page.locator('#panelBody select').nth(0).selectOption('percent');
    await page.locator('#panelBody input[type=number]').last().fill('125');
    await page.getByRole('button', { name: 'Apply format & scale', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[2].base.w === 500);
    await page.evaluate(() => { window.pdfToolbox.ws.undo(); window.pdfToolbox.selectTool('sheets'); });
    await page.locator('#panelBody .rangefield input').fill('3-20');
    await page.getByRole('button', { name: 'Apply 2 pages per sheet', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 16);
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(__dirname, 'output/sheets-panel.png') });
    result.push('Both new tool panels apply ranges through real controls');
    await page.locator('#panelBody select').first().selectOption('1');
    await page.getByRole('button', { name: 'Restore 1 page per sheet', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 25);
    result.push('1 page per sheet restores originals through the dropdown');
    for (const count of [3, 4, 6, 8, 10]) {
      await page.locator('#panelBody .rangefield input').fill('3-20');
      await page.locator('#panelBody select').first().selectOption(String(count));
      await page.getByRole('button', { name: `Apply ${count} pages per sheet`, exact: true }).click();
      await page.waitForFunction(expected => window.pdfToolbox.ws.pageCount === expected, 7 + Math.ceil(18 / count));
      if (count === 10) {
        await page.waitForTimeout(500);
        await page.screenshot({ path: path.join(__dirname, 'output/ten-per-sheet.png') });
      }
      await page.locator('#panelBody select').first().selectOption('1');
      await page.getByRole('button', { name: 'Restore 1 page per sheet', exact: true }).click();
      await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 25);
      result.push(`${count} pages per sheet can be applied and restored through the dropdown`);
    }
    await page.locator('#panelBody select').first().click();
    await page.screenshot({ path: path.join(__dirname, 'output/rounded-dropdown.png') });
    await page.keyboard.press('Escape');
    const interactions = await page.evaluate(async () => {
      const app = window.pdfToolbox, ws = app.ws, v = app.viewer;
      const checks = [];
      const check = (ok, message) => { if (!ok) throw new Error(message); checks.push(message); };
      const { pageScope } = await import('./tools/organize.js');
      const { loadViewerSettings } = await import('./tools/viewer.js');
      const { buildPrintPdf } = await import('./core/printing.js');
      const { openDocument } = await import('./core/pdfjs.js');
      ws.selection = new Set([ws.pages[2].id, ws.pages[4].id]); ws.emit('selection');
      const cleanups = [];
      const ctx = { ws, onClose: fn => cleanups.push(fn) };
      const scope = pageScope(ctx);
      check(scope.resolve().map(p => ws.indexOf(p.id) + 1).join() === '3,5', 'Tool scope defaults to selected pages');
      ws.selection = new Set([ws.pages[6].id]); ws.emit('selection');
      check(scope.resolve()[0] === ws.pages[6], 'Default scope follows selection changes');
      const input = scope.el.querySelector('input');
      input.value = '2-4'; input.dispatchEvent(new Event('input', { bubbles: true }));
      ws.selection = new Set([ws.pages[8].id]); ws.emit('selection');
      check(scope.resolve().map(p => ws.indexOf(p.id) + 1).join() === '2,3,4', 'An explicitly entered range survives selection changes');
      const save = pageScope(ctx, { defaultScope: 'all' });
      check(save.resolve().length === ws.pageCount, 'Save scope defaults to all despite selection');
      ws.selection.clear(); ws.emit('selection');
      check(pageScope(ctx).resolve().length === ws.pageCount, 'Without a selection tools cover the document');
      cleanups.forEach(fn => fn());
      ws.selection = new Set([ws.pages[2].id, ws.pages[4].id]); ws.emit('selection');
      for (const id of ['rotate', 'mirror', 'crop', 'remove', 'merge', 'split', 'compress', 'upscale', 'print', 'resize', 'sheets', 'protect']) {
        app.selectTool(id);
        const range = document.querySelector('#panelBody .rangefield input');
        check(range?.value === '3, 5', `${id} panel opens with the selected pages`);
      }
      app.selectTool('save');
      check(document.querySelector('#panelBody .rangefield input').value === 'all', 'Save panel alone opens with all pages');
      app.selectTool('viewer');
      v.layout = 'single'; v.currentPageId = ws.pages[0].id; app.currentPageId = ws.pages[0].id;
      await v.render(); v.setZoom(4);
      v.zoomBy(1); check(v.zoom === 4.5, 'Zoom goes from 400 to 450 percent');
      v.zoomBy(1); check(v.zoom === 5, 'Zoom goes from 450 to 500 percent');
      v.zoomBy(-1); check(v.zoom === 4.5, 'Zoom out uses 50 percentage points');
      v.setZoom(6); v.zoomBy(1); check(v.zoom === 6.5, 'High zoom levels keep 50-point increments');
      check(v.zoomStops().slice(0, 5).join() === '0.1,0.25,0.5,0.75,1'
        && v.zoomStops().slice(5).every((z, i) => z === 1.5 + i / 2), 'Zoom uses 10,25,50,75,100 then regular 50-point steps');
      check(v.zoomStops().at(-1) === 20, 'The zoom stops reach 2000 percent');
      v.setZoom(19.5); v.zoomBy(1); check(v.zoom === 20, 'Zooming in stops at 2000 percent');
      v.zoomBy(1); check(v.zoom === 20, 'Zooming past 2000 percent does nothing');
      v.setZoom(4);
      const s = v.scroller;
      const wheel = (data) => s.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, ...data }));
      v.scrollChangesPage = true;
      s.scrollTop = s.scrollHeight; s.scrollLeft = 0;
      const firstId = v.currentPageId;
      wheel({ deltaX: 40, deltaY: 60 });
      check(s.scrollLeft === 40 && v.currentPageId === firstId, 'Mixed-axis side wheel moves horizontally without turning pages');
      s.scrollLeft = 0; wheel({ deltaX: 3, deltaMode: 1 });
      check(s.scrollLeft === 48, 'Side-wheel line units are converted to pixels');
      s.scrollLeft = 0; wheel({ deltaX: 1, deltaMode: 2 });
      check(Math.abs(s.scrollLeft - s.clientWidth) < 2, 'Side-wheel page units use horizontal viewport width');
      s.scrollLeft = 0; v.wheelRemainderX = 0;
      for (let i = 0; i < 10; i++) wheel({ deltaX: .2 });
      check(s.scrollLeft >= 1, 'Fine side-wheel deltas accumulate instead of disappearing');
      s.scrollLeft = 0; wheel({ deltaY: 3, deltaMode: 1, shiftKey: true });
      check(s.scrollLeft === 48, 'Shift-wheel pans horizontally');
      const zoom = v.zoom; wheel({ deltaX: 5, ctrlKey: true });
      check(v.zoom === zoom, 'Ctrl plus horizontal-only wheel does not change zoom');
      v.scrollChangesPage = false; s.scrollTop = s.scrollHeight;
      wheel({ deltaY: 200 });
      check(v.currentPageId === firstId, 'Single-page scrolling does not turn pages at the bottom by default');
      v.setZoom(null); wheel({ deltaY: 200 });
      check(v.currentPageId === firstId, 'Single-page fit view does not turn pages by default');
      v.scrollChangesPage = true; v.lastPageTurn = -Infinity; wheel({ deltaY: 200 });
      check(v.currentPageId === ws.pages[1].id, 'Opting in enables wheel page turns');
      await app.persistViewerSettings();
      check((await loadViewerSettings()).scrollChangesPage === true, 'Wheel page-turn preference is persisted');
      v.scrollChangesPage = false; await app.persistViewerSettings();
      check((await loadViewerSettings()).scrollChangesPage === false, 'Disabled wheel page-turn preference is persisted');
      const originalPages = [...ws.pages], originalHistory = ws.history.length;
      const chosen = ws.pages.slice(0, 5);
      const print = await buildPrintPdf(ws, chosen, { pagesPerSheet: 4, paper: 'a4', orientation: 'landscape' });
      check(print.pageCount === 2 && print.width > print.height, 'Print layout combines selected pages on landscape A4');
      const pdf = await openDocument(print.bytes.slice());
      const labels = (await (await pdf.getPage(1)).getTextContent()).items.filter(i => /^PAGE/.test(i.str)).map(i => i.str);
      check(labels.join() === 'PAGE 1,PAGE 2,PAGE 3,PAGE 4', 'Print layout retains vector text in reading order');
      await pdf.destroy();
      const scaled = await buildPrintPdf(ws, [ws.pages[0]], { scaling: 'percent', percent: 50 });
      const half = await openDocument(scaled.bytes.slice());
      const label = (await (await half.getPage(1)).getTextContent()).items.find(i => i.str === 'PAGE 1');
      check(Math.abs(label.transform[0] - 14) < .01, 'Print custom 50 percent scales content exactly');
      await half.destroy();
      const gray = await buildPrintPdf(ws, [ws.pages[0]], { grayscale: true, dpi: 150 });
      const grayPdf = await openDocument(gray.bytes.slice());
      const grayPage = await grayPdf.getPage(1);
      const canvas = document.createElement('canvas'); const viewport = grayPage.getViewport({ scale: .4 });
      canvas.width = viewport.width; canvas.height = viewport.height;
      const c = canvas.getContext('2d'); await grayPage.render({ canvasContext: c, viewport, intent: 'print' }).promise;
      const pixels = c.getImageData(0, 0, canvas.width, canvas.height).data;
      let colored = false, ink = 0;
      for (let i = 0; i < pixels.length; i += 4) { if (pixels[i] !== pixels[i + 1] || pixels[i] !== pixels[i + 2]) colored = true; if (pixels[i] < 240) ink++; }
      check(!colored && ink > 50, 'Grayscale print preparation preserves visible content without color');
      await grayPdf.destroy();
      check(ws.history.length === originalHistory && ws.pages.every((p, i) => p === originalPages[i]), 'Print preparation leaves workspace and undo history untouched');
      ws.selection = new Set([ws.pages[2].id, ws.pages[4].id]); ws.emit('selection');
      app.selectTool('print');
      return checks;
    });
    result.push(...interactions);
    await page.screenshot({ path: path.join(__dirname, 'output/print-options.png') });
    await page.locator('#panelBody select').nth(2).selectOption('2');
    await page.locator('#panelBody select').nth(1).selectOption('landscape');
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save print preview', exact: true }).click();
    const download = await downloadPromise;
    const savedPrintPath = path.join(__dirname, 'output/print-preview.pdf');
    await download.saveAs(savedPrintPath);
    const printVerified = await page.evaluate(async data => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const bytes = new Uint8Array(data), parsed = await PDFDocument.load(bytes);
      if (parsed.getPageCount() !== 1 || parsed.getPage(0).getWidth() < parsed.getPage(0).getHeight()) return false;
      const doc = await openDocument(bytes.slice());
      const labels = (await (await doc.getPage(1)).getTextContent()).items.filter(i => /^PAGE/.test(i.str)).map(i => i.str).join();
      await doc.destroy(); return labels === 'PAGE 3,PAGE 5';
    }, [...fs.readFileSync(savedPrintPath)]);
    if (!printVerified) throw new Error('Print preview download did not match the panel settings');
    result.push('Downloaded print preview uses selected pages, 2-up and landscape from the real panel');
    await page.evaluate(() => { const a = window.pdfToolbox; a.viewer.layout = 'single'; a.selectTool('viewer'); });
    await page.getByLabel('Allow scrolling to change pages', { exact: true }).check();
    await page.waitForFunction(() => window.pdfToolbox.viewer.scrollChangesPage === true);
    await page.getByLabel('Allow scrolling to change pages', { exact: true }).uncheck();
    await page.waitForFunction(() => window.pdfToolbox.viewer.scrollChangesPage === false);
    await page.screenshot({ path: path.join(__dirname, 'output/viewer-settings.png') });
    result.push('Wheel page turning can be toggled through the real viewer checkbox');
    // Real pointer events exercise focus changes and text-selection cleanup.
    await page.evaluate(async () => {
      const a = window.pdfToolbox;
      a.viewer.layout = 'single'; a.viewer.currentPageId = a.ws.pages[0].id;
      await a.viewer.render(); a.viewer.setZoom(3);
      a.viewer.scroller.scrollLeft = 0; a.viewer.scroller.scrollTop = 0;
    });
    const scrollBox = await page.locator('.viewer__scroll').boundingBox();
    await page.mouse.move(scrollBox.x + 150, scrollBox.y + 170);
    await page.mouse.wheel(120, 0);
    await page.waitForFunction(() => window.pdfToolbox.viewer.scroller.scrollLeft > 0);
    await page.mouse.click(scrollBox.x + 150, scrollBox.y + 170);
    const afterClick = await page.evaluate(() => {
      const s = window.pdfToolbox.viewer.scroller;
      return { left: s.scrollLeft, focused: document.activeElement === s };
    });
    if (!afterClick.focused) throw new Error('Document scroller lost focus after left click');
    await page.mouse.wheel(120, 0);
    await page.waitForFunction(before => window.pdfToolbox.viewer.scroller.scrollLeft > before, afterClick.left);
    result.push('Native horizontal wheel still scrolls after a real left click');
    const fallbackWheel = await page.evaluate(() => {
      const s = window.pdfToolbox.viewer.scroller; const left = s.scrollLeft;
      document.body.dispatchEvent(new WheelEvent('wheel', { deltaX: 40, bubbles: true, cancelable: true }));
      return s.scrollLeft === left + 40;
    });
    if (!fallbackWheel) throw new Error('Focus-addressed hardware wheel was not routed to the document');
    result.push('Focus-addressed horizontal wheel reaches the document after clicking');
    const formChecks = await page.evaluate(async () => {
      const { PDFDocument, PDFName, rgb, degrees } = await import('../vendor/pdf-lib.esm.js');
      const { Workspace } = await import('./core/workspace.js');
      const { buildPrintPdf } = await import('./core/printing.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const { resizePages } = await import('./core/resize.js');
      const { applyPagesPerSheet } = await import('./core/sheets.js');
      const { buildPdf } = await import('./core/export.js');
      const { makeAnnot } = await import('./core/annots.js');
      const checks = [];
      function check(ok, label) { if (!ok) throw new Error(label); checks.push(label); }
      async function text(bytes) {
        const doc = await openDocument(bytes.slice());
        try { return (await (await doc.getPage(1)).getTextContent()).items.map(i => i.str).join(' '); }
        finally { await doc.destroy(); }
      }
      const doc = await PDFDocument.create();
      const page = doc.addPage([500, 700]);
      page.drawText('BASE DOCUMENT', { x: 45, y: 640, size: 20 });
      const form = doc.getForm();
      const field = form.createTextField('entries.name'); field.setText('ASTRA FORM ENTRY');
      field.addToPage(page, { x: 45, y: 540, width: 300, height: 40, textColor: rgb(.1, .2, .7) });
      field.acroField.getWidgets()[0].dict.set(PDFName.of('F'), doc.context.obj(0));
      const canonical = await doc.save();
      for (const kind of ['canonical', 'orphan', 'missing-appearance', 'rotated']) {
        const input = await PDFDocument.load(canonical);
        if (kind === 'missing-appearance') input.getForm().getTextField('entries.name').acroField.getWidgets()[0].dict.delete(PDFName.of('AP'));
        if (kind === 'rotated') input.getPage(0).setRotation(degrees(90));
        if (kind === 'orphan') input.catalog.delete(PDFName.of('AcroForm'));
        const original = await input.save({ updateFieldAppearances: false });
        const ws = new Workspace(); await ws.addBytes(original, `${kind}-form.pdf`);
        const before = ws.sources.values().next().value.bytes.slice();
        const included = await buildPrintPdf(ws, ws.pages);
        check((await text(included.bytes)).includes('ASTRA FORM ENTRY'), `${kind}: form entries are included by default even without print flags`);
        const omitted = await buildPrintPdf(ws, ws.pages, { includePdfAnnots: false });
        const cleanText = await text(omitted.bytes);
        check(cleanText.includes('BASE DOCUMENT') && !cleanText.includes('ASTRA FORM ENTRY'), `${kind}: form entries can be omitted without removing base text`);
        const nup = await buildPrintPdf(ws, ws.pages, { pagesPerSheet: 2, orientation: 'landscape' });
        check((await text(nup.bytes)).includes('ASTRA FORM ENTRY'), `${kind}: form entries survive multiple pages per sheet`);
        check(ws.sources.values().next().value.bytes.every((b, i) => b === before[i]), `${kind}: printing never modifies original PDF bytes`);
        if (kind === 'canonical') {
          async function bluePixels(bytes) {
            const pdf = await openDocument(bytes.slice());
            try {
              const p = await pdf.getPage(1), viewport = p.getViewport({ scale: .6 });
              const canvas = document.createElement('canvas'); canvas.width = viewport.width; canvas.height = viewport.height;
              const ctx = canvas.getContext('2d'); await p.render({ canvasContext: ctx, viewport, intent: 'print' }).promise;
              const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
              let blue = 0;
              for (let i = 0; i < data.length; i += 4) if (data[i + 2] > data[i] + 40) blue++;
              return blue;
            } finally { await pdf.destroy(); }
          }
          const rasterIncluded = await buildPrintPdf(ws, ws.pages, { exportOptions: { forceRaster: true } });
          const rasterOmitted = await buildPrintPdf(ws, ws.pages, { includePdfAnnots: false, exportOptions: { forceRaster: true } });
          check(await bluePixels(rasterIncluded.bytes) > 100 && await bluePixels(rasterOmitted.bytes) === 0,
            'Raster printing includes or omits non-printable form entries according to the checkbox');
        }
        // Save renders for visual inspection of the actual form-entry output.
        if (kind === 'canonical') {
          const shown = await openDocument(included.bytes.slice());
          const pdfPage = await shown.getPage(1); const viewport = pdfPage.getViewport({ scale: 1 });
          const canvas = document.createElement('canvas'); canvas.width = viewport.width; canvas.height = viewport.height;
          await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport, intent: 'print' }).promise;
          canvas.id = 'qa-form-print'; canvas.style.cssText = 'position:fixed;inset:0;z-index:99999;background:white;';
          document.body.append(canvas); await shown.destroy();
        }
        ws.pages[0].annots.push(makeAnnot({ text: 'TOOLBOX NOTE', y: .4 }));
        for (const options of [{ mode: 'format', paper: 'a4' }, { mode: 'percent', percent: 50 }, { mode: 'percent', percent: 200 }]) {
          const originalPage = JSON.stringify(ws.pages[0]);
          await resizePages(ws, ws.pages, options);
          const resizedText = await text(await buildPdf(ws, ws.pages));
          check(resizedText.includes('BASE DOCUMENT') && resizedText.includes('ASTRA FORM ENTRY') && resizedText.includes('TOOLBOX NOTE'),
            `${kind}: ${options.mode} ${options.percent ?? 'A4'} retains original text, form entries and toolbox notes`);
          ws.undo();
          check(JSON.stringify(ws.pages[0]) === originalPage, `${kind}: undo resizing restores the original page and editable note`);
        }
        await applyPagesPerSheet(ws, ws.pages, { pagesPerSheet: 2 });
        const sheetText = await text(await buildPdf(ws, ws.pages));
        check(sheetText.includes('ASTRA FORM ENTRY') && sheetText.includes('TOOLBOX NOTE'), `${kind}: combining pages retains form entries and toolbox notes`);
        ws.reset();
      }
      return checks;
    });
    result.push(...formChecks);
    await page.locator('#qa-form-print').screenshot({ path: path.join(__dirname, 'output/form-print.png') });
    await page.evaluate(() => { document.querySelector('#qa-form-print').remove(); window.pdfToolbox.selectTool('print'); });
    if (!await page.getByLabel('Include PDF form entries and comments', { exact: true }).isChecked()) {
      throw new Error('Source-form printing must default to enabled');
    }
    result.push('Form-entry printing checkbox is enabled by default');
    const sheetPrintChecks = await page.evaluate(async () => {
      const { PDFDocument, degrees } = await import('../vendor/pdf-lib.esm.js');
      const { applyPagesPerSheet } = await import('./core/sheets.js');
      const { buildPrintPdf } = await import('./core/printing.js');
      const { buildPdf } = await import('./core/export.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      const app = window.pdfToolbox;
      app.ws.reset();
      const source = await PDFDocument.create();
      for (let n = 1; n <= 5; n++) {
        const p = source.addPage([595.28, 841.89]);
        p.drawText(`SHEET TEST ${n}`, { x: 35, y: 760, size: 24 });
        p.drawRectangle({ x: 20, y: 20, width: 555.28, height: 801.89, borderWidth: 1 });
        if (n === 4) p.setRotation(degrees(90));
        if (n === 5) p.setCropBox(10, 15, 500, 700);
      }
      await app.importFiles([new File([await source.save()], 'mixed-sheet-layout.pdf', { type: 'application/pdf' })]);
      const ws = app.ws;
      await applyPagesPerSheet(ws, ws.pages.slice(0, 2), { pagesPerSheet: 2 });
      const before = await openDocument((await buildPdf(ws, ws.pages)).slice());
      const prepared = await buildPrintPdf(ws, ws.pages);
      const after = await openDocument(prepared.bytes.slice());
      check(after.numPages === 4, 'Printing already combined sheets never combines them again');
      for (let n = 1; n <= 4; n++) {
        const original = await before.getPage(n), printed = await after.getPage(n);
        const expected = original.getViewport({ scale: 1 }), actual = printed.getViewport({ scale: 1 });
        check(Math.abs(expected.width - actual.width) < .01 && Math.abs(expected.height - actual.height) < .01,
          `Sheet ${n}: default printing retains preview dimensions, rotation and crop`);
        const render = async p => {
          const v = p.getViewport({ scale: .7 }), c = document.createElement('canvas');
          c.width = Math.ceil(v.width); c.height = Math.ceil(v.height);
          const ctx = c.getContext('2d'); await p.render({ canvasContext: ctx, viewport: v, intent: 'print' }).promise;
          return ctx.getImageData(0, 0, c.width, c.height).data;
        };
        const a = await render(original), b = await render(printed);
        let difference = 0;
        for (let i = 0; i < a.length; i++) difference += Math.abs(a[i] - b[i]);
        check(difference / a.length < .15, `Sheet ${n}: printed content matches preview size and position`);
      }
      await before.destroy(); await after.destroy();
      const gray = await buildPrintPdf(ws, ws.pages.slice(0, 2), { grayscale: true, dpi: 150 });
      const grayDoc = await PDFDocument.load(gray.bytes);
      check(grayDoc.getPage(0).getWidth() > grayDoc.getPage(0).getHeight()
        && grayDoc.getPage(1).getWidth() < grayDoc.getPage(1).getHeight(), 'Image-quality printing retains mixed page orientations');
      const explicit = await buildPrintPdf(ws, [ws.pages[0]], { paper: 'a4', orientation: 'portrait', margin: 5 });
      check(explicit.width < explicit.height, 'Explicit portrait printing remains available');
      const combine = await buildPrintPdf(ws, ws.pages.slice(1, 3), { paper: 'a4', pagesPerSheet: 2 });
      check(combine.width > combine.height && combine.pageCount === 1, 'Print-only two-up chooses landscape automatically');
      app.showGrid(); app.selectTool('print');
      return checks;
    });
    result.push(...sheetPrintChecks);
    if (await page.locator('#panelBody select').nth(0).inputValue() !== 'document'
      || await page.locator('#panelBody select').nth(1).inputValue() !== 'auto'
      || await page.locator('#panelBody select').nth(2).inputValue() !== '1') {
      throw new Error('Print panel must default to the document layout');
    }
    result.push('Print panel defaults to original paper size, automatic orientation and one existing sheet per page');
    const matchingDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Save print preview', exact: true }).click();
    const matchingPath = path.join(__dirname, 'output/matching-sheet-print.pdf');
    await (await matchingDownload).saveAs(matchingPath);
    const matching = await page.evaluate(async data => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const pdf = await PDFDocument.load(new Uint8Array(data));
      const p = pdf.getPage(0), second = pdf.getPage(1);
      return pdf.getPageCount() === 4 && Math.abs(p.getWidth() - 841.89) < .01 && Math.abs(p.getHeight() - 595.28) < .01
        && second.getWidth() < second.getHeight();
    }, [...fs.readFileSync(matchingPath)]);
    if (!matching) throw new Error('Real print panel changed the existing landscape sheet');
    result.push('Real print panel produces landscape two-up exactly as in the document plus unchanged portrait pages');
    const blankChecks = await page.evaluate(async () => {
      const { PDFDocument, rgb } = await import('../vendor/pdf-lib.esm.js');
      const { makeAnnot } = await import('./core/annots.js');
      const { findBlankPages } = await import('./core/blankpages.js');
      const app = window.pdfToolbox, ws = app.ws, checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      ws.reset();
      const doc = await PDFDocument.create();
      for (let n = 0; n < 10; n++) doc.addPage([400, 600]);
      doc.getPage(1).drawText('Keep this text', { x: 30, y: 400 });
      const entry = doc.getForm().createTextField('important'); entry.setText('KEEP FORM ENTRY');
      entry.addToPage(doc.getPage(3), { x: 30, y: 400, width: 220, height: 30 });
      doc.getPage(4).drawRectangle({ x: 200, y: 300, width: 1, height: 1, color: rgb(0, 0, 0) });
      doc.getPage(6).drawRectangle({ x: 100, y: 200, width: 100, height: 1, color: rgb(.96, .96, .96) });
      const canvas = document.createElement('canvas'); canvas.width = 10; canvas.height = 10;
      const ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 10, 10);
      const whiteImage = await doc.embedPng(canvas.toDataURL());
      doc.getPage(7).drawImage(whiteImage, { x: 0, y: 0, width: 400, height: 600 });
      ctx.fillStyle = '#aabbcc'; ctx.fillRect(0, 0, 10, 10);
      const coloredImage = await doc.embedPng(canvas.toDataURL());
      doc.getPage(8).drawImage(coloredImage, { x: 0, y: 0, width: 400, height: 600 });
      const empty = doc.getForm().createTextField('empty-form');
      empty.addToPage(doc.getPage(9), { x: 30, y: 300, width: 100, height: 40 });
      await app.importFiles([new File([await doc.save()], 'blank-pages.pdf', { type: 'application/pdf' })]);
      ws.pages[5].annots.push(makeAnnot({ text: 'Keep added note' }));
      // Capture the note in a regular undo baseline before removing anything.
      await ws.commit('Keep note', () => {});
      ws.toggleCut(3);
      const blank = await findBlankPages(ws, ws.pages);
      check(blank.map(p => ws.indexOf(p.id) + 1).join() === '1,3,5,8,9', 'Blank detection takes any single colour and keeps text, fields, notes, faint lines, pictures and form outlines');
      const whiteOnly = await findBlankPages(ws, ws.pages, { mode: 'white' });
      check(whiteOnly.map(p => ws.indexOf(p.id) + 1).join() === '1,3,5,8', 'White-only blank detection keeps the solid coloured page');
      const scoped = await findBlankPages(ws, ws.pages.slice(2, 8));
      check(scoped.map(p => ws.indexOf(p.id) + 1).join() === '3,5,8', 'Blank detection only checks the chosen range');
      let guarded = false;
      try {
        await findBlankPages(ws, [ws.pages[0]], { onProgress: fraction => { if (fraction === 0) ws.pages[0].annots.push(makeAnnot({ text: 'New content' })); } });
      } catch (err) { guarded = err.message.includes('document changed'); }
      check(guarded, 'Blank-page scan rejects its result when document content changes during checking');
      ws.pages[0].annots = [];
      ws.selection = new Set([ws.pages[1].id]); ws.emit('selection');
      app.showGrid(); app.selectTool('remove');
      return checks;
    });
    result.push(...blankChecks);
    const blankScope = page.locator('#panelBody label.field').filter({ hasText: 'Check for blank pages' }).locator('input');
    if (await blankScope.inputValue() !== 'all') throw new Error('Blank removal must default to all despite a selection');
    result.push('Remove blank pages defaults to all independently of the normal remove selection');
    await blankScope.fill('3-8');
    await page.getByRole('button', { name: 'Remove blank pages', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 7);
    const scopedRemoval = await page.evaluate(() => {
      const ws = window.pdfToolbox.ws;
      return ws.pages[0].srcIndex === 0 && ws.removed.map(p => p.srcIndex).join() === '2,4,7' && ws.cutList().join() === '2';
    });
    if (!scopedRemoval) throw new Error('Range blank removal removed protected pages or lost cut boundaries');
    result.push('Real Remove panel removes only blanks in range, retains blanks outside it and remaps cuts');
    await page.evaluate(() => window.pdfToolbox.ws.undo());
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 10 && window.pdfToolbox.ws.removed.length === 0);
    result.push('Blank-page removal can be undone in one step');
    await page.evaluate(() => window.pdfToolbox.ws.redo());
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 7);
    await page.getByRole('button', { name: 'Restore all', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 10);
    if (!await page.evaluate(() => window.pdfToolbox.ws.pages.every((p, i) => p.srcIndex === i))) throw new Error('Restore did not retain page order');
    result.push('Blank pages can be restored from Removed pages in their original order');
    await blankScope.fill('all');
    await page.getByRole('button', { name: 'Remove blank pages', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 5);
    result.push('All-pages blank removal removes every blank and retains all content pages');
    await page.screenshot({ path: path.join(__dirname, 'output/remove-blank-pages.png') });
    await page.evaluate(() => window.pdfToolbox.selectTool('viewer'));
    const toolbarZoom = page.locator('#viewerZoom');
    const panelZoom = page.getByRole('textbox', { name: 'Viewer zoom (%)', exact: true });
    await toolbarZoom.fill('83'); await toolbarZoom.press('Enter');
    if (await panelZoom.inputValue() !== '83%' || !await page.evaluate(() => window.pdfToolbox.viewer.zoom === .83)) throw new Error('Toolbar custom zoom failed');
    result.push('Toolbar accepts an exact custom percentage and synchronizes the Viewer panel');
    await panelZoom.fill('83,5 %'); await panelZoom.press('Enter');
    if (await toolbarZoom.inputValue() !== '83.5%' || !await page.evaluate(() => window.pdfToolbox.viewer.zoom === .835)) throw new Error('Decimal zoom failed');
    result.push('Viewer panel accepts decimal percentages with comma and optional percent sign');
    await panelZoom.fill('62.25'); await page.locator('#panelTitle').click();
    if (await toolbarZoom.inputValue() !== '62.25%') throw new Error('Zoom did not apply on blur');
    result.push('Custom zoom is applied when leaving the field');
    await toolbarZoom.fill('220'); await toolbarZoom.press('Escape');
    if (await toolbarZoom.inputValue() !== '62.25%' || !await page.evaluate(() => window.pdfToolbox.surface === 'viewer')) throw new Error('Escape did not cancel zoom editing');
    result.push('Escape cancels zoom editing without leaving the viewer');
    for (const invalid of ['', 'abc', '9', '2001', 'NaN']) {
      await toolbarZoom.fill(invalid); await toolbarZoom.press('Enter');
      if (!await page.evaluate(() => window.pdfToolbox.viewer.zoom === .6225)) throw new Error('Invalid zoom changed document view');
      await toolbarZoom.press('Escape');
    }
    result.push('Empty, non-numeric and out-of-range zoom values cannot corrupt the viewer');
    await toolbarZoom.fill('10%'); await toolbarZoom.press('Enter');
    for (const value of [25, 50, 75, 100, 150]) {
      await page.locator('#viewerZoomIn').click();
      if (await toolbarZoom.inputValue() !== `${value}%` || await panelZoom.inputValue() !== `${value}%`) throw new Error('Wrong increasing viewer zoom stop');
    }
    for (const value of [100, 75, 50, 25, 10]) {
      await page.locator('#viewerZoomOut').click();
      if (await toolbarZoom.inputValue() !== `${value}%`) throw new Error('Wrong decreasing viewer zoom stop');
    }
    result.push('Real viewer buttons follow all small zoom steps in both directions');
    await toolbarZoom.fill('2000'); await toolbarZoom.press('Enter');
    if (await toolbarZoom.inputValue() !== '2000%' || !await page.evaluate(() => window.pdfToolbox.viewer.zoom === 20)) throw new Error('2000 percent zoom was not accepted');
    result.push('The viewer zooms to 2000 percent');
    await toolbarZoom.fill('2001'); await toolbarZoom.press('Enter');
    if (!await page.evaluate(() => window.pdfToolbox.viewer.zoom === 20)) throw new Error('2001 percent was accepted');
    result.push('Zoom above 2000 percent is refused');
    await toolbarZoom.fill('37'); await toolbarZoom.press('Enter');
    await page.locator('#viewerZoomIn').click();
    if (await toolbarZoom.inputValue() !== '50%') throw new Error('Custom zoom did not move to the next preset');
    const savedZoom = await page.evaluate(async () => {
      const { loadViewerSettings } = await import('./tools/viewer.js');
      return (await loadViewerSettings()).zoom;
    });
    if (savedZoom !== .37) throw new Error('Typed zoom was not persisted');
    result.push('Custom zoom persists and Plus advances to the next preset');
    await toolbarZoom.fill('83.5'); await toolbarZoom.press('Enter');
    await page.screenshot({ path: path.join(__dirname, 'output/editable-zoom.png') });
    await page.evaluate(() => window.pdfToolbox.showGrid());
    const gridZoom = page.locator('#zoomValue');
    await gridZoom.fill('42.5%'); await gridZoom.press('Enter');
    if (!await page.evaluate(() => window.pdfToolbox.grid.zoom === .425)) throw new Error('Overview custom zoom failed');
    await gridZoom.fill('10'); await gridZoom.press('Enter');
    for (const value of [25, 50, 75, 100, 150]) {
      await page.locator('#zoomIn').click();
      if (await gridZoom.inputValue() !== `${value}%`) throw new Error('Wrong overview zoom stop');
    }
    result.push('Overview toolbar supports custom percentages and the same small zoom stops');
    const saveChecks = await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const { makeAnnot } = await import('./core/annots.js');
      const { waitForDownload } = await import('./core/download.js');
      const checks = [], app = window.pdfToolbox, ws = app.ws;
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      window.closeWarning = () => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event); return event.defaultPrevented;
      };
      ws.reset(); check(!window.closeWarning(), 'Empty workspace closes without a warning');
      const doc = await PDFDocument.create();
      doc.addPage([400, 600]).drawText('SAVE TEST'); doc.addPage([400, 600]);
      await app.importFiles([new File([await doc.save()], 'save-test.pdf', { type: 'application/pdf' })]);
      check(!window.closeWarning(), 'Opening an unchanged PDF does not trigger an unsaved-changes warning');
      await ws.commit('Add a note', () => ws.pages[0].annots.push(makeAnnot({ text: 'UNSAVED NOTE' })));
      check(window.closeWarning(), 'Editing the PDF triggers the close warning');
      ws.markSaved(ws.captureSaveState([ws.pages[0]]));
      check(window.closeWarning(), 'Saving only some pages does not clear unsaved document changes');
      ws.markSaved(ws.captureSaveState(ws.pages, { includeAnnots: false }));
      check(window.closeWarning(), 'Saving without added notes does not clear unsaved notes');
      const snapshot = ws.captureSaveState(ws.pages);
      await ws.commit('Change while saving', () => { ws.pages[0].rotate = 90; });
      ws.markSaved(snapshot);
      check(window.closeWarning(), 'Changes made during saving remain unsaved');
      ws.undo(); check(!window.closeWarning(), 'Undo back to the saved content clears the warning');
      ws.redo(); check(window.closeWarning(), 'Redo away from saved content restores the warning');
      ws.undo();
      ws.selection.add(ws.pages[0].id); app.setZoom(.5); ws.pages[0].meta.ocrScan = 'text';
      check(!window.closeWarning(), 'Selection, zoom and automatic text analysis do not mark the document unsaved');
      const obsolete = ws.captureSaveState(ws.pages);
      ws.reset(); ws.markSaved(obsolete);
      check(!window.closeWarning(), 'A save finishing after workspace reset cannot mark the new workspace dirty');
      const mockDownloads = initial => {
        const listeners = new Set();
        return { listeners, onChanged: { addListener: f => listeners.add(f), removeListener: f => listeners.delete(f) },
          search: async () => [{ id: 7, state: initial }],
          emit: (state, id = 7) => { for (const f of [...listeners]) f({ id, state: { current: state } }); } };
      };
      const pending = mockDownloads('in_progress'); let completed = false;
      const waiting = waitForDownload(7, pending).then(() => { completed = true; });
      await Promise.resolve(); pending.emit('complete', 8); await Promise.resolve();
      check(!completed && pending.listeners.size === 1, 'Starting a download or completing another download does not count as saving');
      pending.emit('complete'); await waiting;
      check(completed && pending.listeners.size === 0, 'Successful download completion resolves saving and removes its listener');
      const interrupted = mockDownloads('in_progress');
      const failed = waitForDownload(7, interrupted).then(() => false, () => true);
      interrupted.emit('interrupted');
      check(await failed && interrupted.listeners.size === 0, 'Cancelled or interrupted downloads reject saving');
      const already = mockDownloads('complete'); await waitForDownload(7, already);
      check(already.listeners.size === 0, 'Downloads completed before listener registration are recognized');
      await app.importFiles([new File([await doc.save()], 'save-test.pdf', { type: 'application/pdf' })]);
      await ws.commit('Rotate', () => { ws.pages[0].rotate = 90; });
      app.selectTool('save');
      return checks;
    });
    result.push(...saveChecks);
    const fullSave = page.waitForEvent('download');
    await page.locator('#panelBody').getByRole('button', { name: 'Save PDF', exact: true }).click();
    await (await fullSave).saveAs(path.join(__dirname, 'output/saved-document.pdf'));
    await page.waitForFunction(() => !window.pdfToolbox.ws.hasUnsavedChanges);
    if (await page.evaluate(() => window.closeWarning())) throw new Error('Save panel did not clear close warning');
    result.push('Saving the full PDF through the Save panel removes the close warning');
    await page.evaluate(async () => {
      const ws = window.pdfToolbox.ws;
      await ws.commit('Rotate again', () => { ws.pages[0].rotate = 180; });
    });
    if (!await page.evaluate(() => window.closeWarning())) throw new Error('Further edits must warn again');
    result.push('A new edit after saving restores the close warning');
    const shortcutSave = page.waitForEvent('download');
    await page.locator('#exportBtn').click();
    await page.locator('.modal').getByRole('button', { name: 'Save', exact: true }).click();
    await (await shortcutSave).saveAs(path.join(__dirname, 'output/saved-from-toolbar.pdf'));
    await page.waitForFunction(() => !window.pdfToolbox.ws.hasUnsavedChanges);
    result.push('Toolbar Save PDF also clears the close warning after saving all pages');
    const paperChecks = await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const { PAPER_FORMATS } = await import('./core/paper.js');
      const { composeSheets } = await import('./core/sheets.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const app = window.pdfToolbox, checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      const doc = await PDFDocument.create();
      const [w, h] = PAPER_FORMATS.a0;
      for (let n = 1; n <= 2; n++) {
        const p = doc.addPage([w, h]);
        p.drawText(`A0 PLAN ${n}`, { x: 80, y: h - 150, size: 64 });
        p.drawText(`BOTTOM ${n}`, { x: 80, y: 60, size: 40 });
      }
      const bytes = await doc.save();
      for (const [paper, dimensions] of Object.entries(PAPER_FORMATS)) {
        for (const orientation of ['portrait', 'landscape']) {
          const combined = await composeSheets(bytes, [2], { paper, orientation, pagesPerSheet: 2 });
          const expected = orientation === 'landscape' ? [...dimensions].reverse() : dimensions;
          check(Math.abs(combined.width - expected[0]) < .001 && Math.abs(combined.height - expected[1]) < .001,
            `${paper} ${orientation}: pages per sheet uses the selected paper dimensions`);
          const pdf = await openDocument(combined.bytes.slice());
          const text = (await (await pdf.getPage(1)).getTextContent()).items.filter(i => i.str.trim());
          check(['A0 PLAN 1', 'A0 PLAN 2', 'BOTTOM 1', 'BOTTOM 2'].every(label => text.some(i => i.str === label))
            && text.every(i => i.transform[4] >= 0 && i.transform[4] + i.width <= expected[0] + .01
              && i.transform[5] >= 0 && i.transform[5] + i.height <= expected[1] + .01),
            `${paper} ${orientation}: both complete A0 plans stay within the sheet`);
          await pdf.destroy();
        }
      }
      let rejected = false;
      try { await composeSheets(bytes, [2], { paper: 'invalid' }); } catch { rejected = true; }
      check(rejected, 'Unknown paper formats are rejected instead of silently becoming A4');
      app.ws.reset();
      await app.importFiles([new File([bytes], 'two-A0-plans.pdf', { type: 'application/pdf' })]);
      app.showGrid(); app.setZoom(.3); app.selectTool('sheets');
      return checks;
    });
    result.push(...paperChecks);
    for (const [tool, index] of [['sheets', 1], ['resize', 1], ['print', 0]]) {
      await page.evaluate(tool => window.pdfToolbox.selectTool(tool), tool);
      const formats = await page.locator('#panelBody select').nth(index).locator('option').evaluateAll(options => options.map(o => o.value));
      if (!['a0','a1','a2','a3','a4','a5','a6','letter','legal'].every(value => formats.includes(value))) throw new Error(`${tool} is missing paper formats`);
    }
    result.push('Pages per sheet, Format & scale and Print offer the same complete paper-format list');
    await page.evaluate(() => window.pdfToolbox.selectTool('sheets'));
    await page.locator('#panelBody select').nth(1).selectOption('a1');
    await page.getByRole('button', { name: 'Apply 2 pages per sheet', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 1);
    const planResult = await page.evaluate(async () => {
      const { buildPdf } = await import('./core/export.js');
      const { buildPrintPdf } = await import('./core/printing.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const { PAPER_FORMATS } = await import('./core/paper.js');
      const ws = window.pdfToolbox.ws, [a1h, a1w] = PAPER_FORMATS.a1;
      const bytes = await buildPdf(ws, ws.pages);
      const pdf = await openDocument(bytes.slice()), p = await pdf.getPage(1);
      const viewport = p.getViewport({ scale: 1 });
      const text = (await p.getTextContent()).items.filter(i => /^A0 PLAN/.test(i.str));
      const expectedScale = Math.min((a1w - 48) / 2 / PAPER_FORMATS.a0[0], (a1h - 36) / PAPER_FORMATS.a0[1]);
      const ok = Math.abs(viewport.width - a1w) < .001 && Math.abs(viewport.height - a1h) < .001
        && text.length === 2 && text[1].transform[4] > text[0].transform[4]
        && text.every(i => Math.abs(i.transform[0] - 64 * expectedScale) < .01);
      await pdf.destroy();
      const printed = await buildPrintPdf(ws, ws.pages);
      return ok && Math.abs(printed.width - a1w) < .001 && Math.abs(printed.height - a1h) < .001;
    });
    if (!planResult) throw new Error('Two A0 pages did not become A1 landscape with proportional content and matching printing');
    result.push('Real UI places two A0 plans side by side on A1, preserving proportions and A1 size in Save and Print');
    await page.screenshot({ path: path.join(__dirname, 'output/a0-plans-on-a1.png') });
    await page.evaluate(() => window.pdfToolbox.ws.undo());
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 2);
    result.push('Undo restores both original A0 pages');
    const manualChecks = await page.evaluate(async () => {
      const { PDFDocument, rgb } = await import('../vendor/pdf-lib.esm.js');
      const { prepareManualSheet, composeManualSheet, fitManualSheet, applyManualSheet } = await import('./core/manualsheet.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const app = window.pdfToolbox, ws = app.ws, checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      ws.reset();
      const files = [];
      for (let n = 0; n < 2; n++) {
        const doc = await PDFDocument.create(), p = doc.addPage([400, 500]);
        p.drawRectangle({ x: 0, y: 0, width: 400, height: 500, color: n ? rgb(0,0,1) : rgb(1,0,0) });
        p.drawText(`SCAN ${n + 1}`, { x: 30, y: 440, size: 25 });
        files.push(new File([await doc.save()], `scan-${n + 1}.pdf`, { type: 'application/pdf' }));
      }
      await app.importFiles(files);
      const draft = await prepareManualSheet(ws, ws.pages, 400, 300);
      Object.assign(draft.items[0], { x: 200, y: 150, scale: .3, angle: 0 });
      Object.assign(draft.items[1], { x: 200, y: 150, scale: .3, angle: 10 });
      async function inspect(d) {
        const pdf = await openDocument((await composeManualSheet(d)).slice());
        const p = await pdf.getPage(1), viewport = p.getViewport({ scale: 1 });
        const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 300;
        const ctx = canvas.getContext('2d'); await p.render({ canvasContext: ctx, viewport, intent: 'print' }).promise;
        const centre = [...ctx.getImageData(200, 150, 1, 1).data];
        const text = (await p.getTextContent()).items;
        await pdf.destroy(); return { centre, text };
      }
      const front = await inspect(draft);
      check(front.centre[2] > 240 && front.centre[0] < 10, 'Manual overlap paints the top scan over the lower scan');
      const rotated = front.text.find(t => t.str === 'SCAN 2');
      check(rotated && Math.abs(rotated.transform[0] - 7.5 * Math.cos(Math.PI / 18)) < .001
        && Math.abs(rotated.transform[1] + 7.5 * Math.sin(Math.PI / 18)) < .001, 'Manual rotation and scaling preserve vector text with the exact transform');
      draft.items.reverse();
      const back = await inspect(draft);
      check(back.centre[0] > 240 && back.centre[2] < 10, 'Changing manual layer order changes the actual exported overlap');
      fitManualSheet(draft);
      check(draft.width > 120 && draft.height > 150 && draft.width < 160, 'Fit sheet to parts includes rotated corners without changing scan scale');
      const state = ws.documentState(), selected = [...ws.pages];
      await applyManualSheet(ws, selected, draft, state);
      check(ws.pageCount === 1 && ws.pages[0].manualSheet.items[0].index === 1, 'Manual joining can combine scans from separate files and stores their layer order');
      const reopened = await prepareManualSheet(ws, ws.pages, 595, 842);
      check(JSON.stringify(reopened.items) === JSON.stringify(draft.items) && reopened.width === draft.width, 'Reopening manual layout preserves positions, rotation, scale and sheet dimensions');
      ws.undo();
      check(ws.pageCount === 2 && ws.pages.every(p => p.base.w === 400 && p.base.h === 500), 'Undo manual joining restores both original scans');
      let guarded = false;
      const obsolete = ws.documentState();
      await ws.commit('Rotate during manual edit', () => { ws.pages[0].rotate = 90; });
      try { await applyManualSheet(ws, ws.pages, draft, obsolete); } catch { guarded = true; }
      check(guarded && ws.pageCount === 2, 'Manual apply refuses to overwrite document changes made while editing');
      ws.undo();
      app.showGrid(); app.selectTool('sheets');
      window.manualBefore = ws.documentState();
      ws.markSaved(ws.captureSaveState(ws.pages));
      return checks;
    });
    result.push(...manualChecks);
    await page.getByRole('button', { name: 'Arrange scans manually', exact: true }).click();
    await page.getByRole('button', { name: 'Apply arrangement', exact: true }).waitFor();
    const scanSelect = page.getByLabel('Selected scan part', { exact: true });
    await scanSelect.selectOption('1');
    const scanX = page.getByLabel('Part X (mm)', { exact: true });
    const scanAngle = page.getByLabel('Part rotation (degrees)', { exact: true });
    await scanAngle.fill('3.5'); await scanAngle.press('Tab');
    if (!await page.evaluate(() => window.closeWarning())) throw new Error('Unsaved manual draft must warn before closing');
    const beforeNudge = Number(await scanX.inputValue());
    const scanPart = page.locator('.manual-sheet__part[data-part="1"]');
    await scanPart.focus(); await scanPart.press('ArrowRight'); await scanPart.press('Shift+ArrowRight');
    if (Math.abs(Number(await scanX.inputValue()) - beforeNudge - 1.1) > .002) throw new Error('Manual arrow keys use incorrect precision');
    result.push('Manual editor supports 0.1 mm arrow nudges and 1 mm Shift nudges');
    const box = await scanPart.boundingBox();
    const beforeDrag = Number(await scanX.inputValue());
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 - 30, box.y + box.height / 2 + 12, { steps: 4 }); await page.mouse.up();
    if (Number(await scanX.inputValue()) >= beforeDrag) throw new Error('Manual drag did not move the scan');
    result.push('Real mouse dragging moves the selected scan precisely');
    await page.getByRole('button', { name: 'Send to back', exact: true }).click();
    if (await scanPart.evaluate(n => n.style.zIndex) !== '0') throw new Error('Layer controls failed');
    await page.locator('.manual-sheet').getByRole('button', { name: 'Undo', exact: true }).click();
    if (await scanPart.evaluate(n => n.style.zIndex) !== '1') throw new Error('Local undo failed');
    result.push('Layer controls and local undo work inside the manual editor');
    await page.getByLabel('See through selected part for alignment', { exact: true }).check();
    if (await scanPart.evaluate(n => n.style.opacity) !== '0.5') throw new Error('Alignment transparency failed');
    await page.screenshot({ path: path.join(__dirname, 'output/manual-scan-editor.png') });
    await page.locator('.manual-sheet').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.backdrop'));
    if (!await page.evaluate(() => window.pdfToolbox.ws.documentState() === window.manualBefore)) throw new Error('Cancel changed the document');
    if (await page.evaluate(() => window.closeWarning())) throw new Error('Cancelled draft left a stale close warning');
    result.push('Cancelling the manual editor discards all draft changes');
    result.push('Unsaved manual drafts warn before closing; cancelling clears that draft warning');
    await page.getByRole('button', { name: 'Arrange scans manually', exact: true }).click();
    await page.getByRole('button', { name: 'Apply arrangement', exact: true }).waitFor();
    await page.getByLabel('Selected scan part', { exact: true }).selectOption('1');
    await page.getByLabel('Part rotation (degrees)', { exact: true }).fill('3.5');
    await page.getByLabel('Part rotation (degrees)', { exact: true }).press('Tab');
    await page.getByRole('button', { name: 'Apply arrangement', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 1);
    if (!await page.evaluate(() => window.pdfToolbox.ws.pages[0].manualSheet.items[1].angle === 3.5)) throw new Error('Manual UI apply lost rotation');
    result.push('Manual editor applies the exact draft as an undoable combined PDF page');
    await page.waitForFunction(() => !document.querySelector('.backdrop'));
    await page.getByRole('button', { name: 'Arrange scans manually', exact: true }).click();
    await page.getByRole('button', { name: 'Apply arrangement', exact: true }).waitFor();
    await page.getByLabel('Selected scan part', { exact: true }).selectOption('1');
    if (await page.getByLabel('Part rotation (degrees)', { exact: true }).inputValue() !== '3.5') throw new Error('Reopening UI lost manual edits');
    await page.locator('.manual-sheet').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.backdrop'));
    result.push('Previously joined scans can be reopened and adjusted again');
    await page.evaluate(async () => {
      const a = window.pdfToolbox; a.selectTool('viewer'); a.viewer.layout = 'single';
      await a.viewer.render(); a.viewer.setZoom(3); a.viewer.scroller.scrollLeft = 0;
    });
    await page.locator('#viewerZoomIn').click();
    const focusWheel = await page.evaluate(() => {
      const s = window.pdfToolbox.viewer.scroller;
      const before = s.scrollLeft;
      document.querySelector('#viewerZoomIn').dispatchEvent(new WheelEvent('wheel', { deltaX: 40, bubbles: true, cancelable: true }));
      const afterButton = s.scrollLeft;
      document.body.focus();
      document.body.dispatchEvent(new WheelEvent('wheel', { deltaX: 40, bubbles: true, cancelable: true }));
      return afterButton === before + 40 && s.scrollLeft === afterButton + 40;
    });
    if (!focusWheel) throw new Error('Horizontal wheel was discarded after toolbar focus');
    result.push('Horizontal wheel works when the driver targets a clicked toolbar button or the body');
    const previousLeft = await page.evaluate(() => window.pdfToolbox.viewer.scroller.scrollLeft);
    await page.locator('#viewerZoomIn').hover(); await page.mouse.wheel(120, 0);
    await page.waitForFunction(left => window.pdfToolbox.viewer.scroller.scrollLeft > left, previousLeft);
    result.push('Native horizontal wheel pans the PDF after a toolbar click even while hovering over the toolbar');
    const mergedChecks = await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const { applyPagesPerSheet, planSheets } = await import('./core/sheets.js');
      const { buildPdf } = await import('./core/export.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const app = window.pdfToolbox, ws = app.ws, checks = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); checks.push(label); };
      ws.reset();
      const files = [];
      for (let n = 1; n <= 2; n++) {
        const doc = await PDFDocument.create();
        doc.addPage([600, 400]).drawText(`FILE ${n}`, { x: 50, y: 300, size: 30 });
        files.push(new File([await doc.save()], `document-${n}.pdf`, { type: 'application/pdf' }));
      }
      await app.importFiles(files);
      for (const rotation of [0, 90, 180, 270]) {
        await ws.commit('Rotate both files', () => { for (const p of ws.pages) p.rotate = rotation; });
        check(planSheets(ws, ws.pages, 2).length === 1, `${rotation} degrees: imported file boundary does not split a two-up sheet`);
        await applyPagesPerSheet(ws, ws.pages, { pagesPerSheet: 2 });
        check(ws.pageCount === 1 && ws.pages[0].sheetPages.length === 2, `${rotation} degrees: two separate documents occupy one sheet`);
        const pdf = await openDocument((await buildPdf(ws, ws.pages)).slice());
        const p = await pdf.getPage(1), width = p.getViewport({ scale: 1 }).width;
        const labels = (await p.getTextContent()).items.filter(i => /^FILE/.test(i.str));
        check(labels.length === 2 && labels[0].str === 'FILE 1' && labels[1].str === 'FILE 2'
          && labels[0].transform[4] < width / 2 && labels[1].transform[4] > width / 2,
          `${rotation} degrees: both document contents occupy the left and right halves`);
        const radians = -rotation * Math.PI / 180;
        check(labels.every(i => {
          const scale = Math.hypot(i.transform[0], i.transform[1]);
          return Math.abs(i.transform[0] / scale - Math.cos(radians)) < .001
            && Math.abs(i.transform[1] / scale - Math.sin(radians)) < .001;
        }), `${rotation} degrees: source rotation survives two-up export`);
        await pdf.destroy();
        await applyPagesPerSheet(ws, ws.pages, { pagesPerSheet: 1 });
        check(ws.pageCount === 2 && ws.fileGroups().length === 2 && ws.pages.every(p => p.rotate === rotation), `${rotation} degrees: restore individual pages retains both original files and rotation`);
        ws.undo(); ws.undo(); ws.undo();
      }
      ws.setCuts([1]);
      check(planSheets(ws, ws.pages, 2).length === 2, 'An explicit cut still separates imported documents when combining pages');
      ws.setCuts([]); app.showGrid(); app.selectTool('rotate');
      return checks;
    });
    result.push(...mergedChecks);
    await page.getByRole('button', { name: '↻ 90° right', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pages.every(p => p.rotate === 90));
    await page.evaluate(() => window.pdfToolbox.selectTool('sheets'));
    await page.getByRole('button', { name: 'Apply 2 pages per sheet', exact: true }).click();
    await page.waitForFunction(() => window.pdfToolbox.ws.pageCount === 1);
    result.push('Real Rotate and Pages per sheet controls combine two imported documents onto one sheet');
    await page.screenshot({ path: path.join(__dirname, 'output/merged-rotated-two-up.png') });
    await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const a = window.pdfToolbox; a.ws.reset();
      const doc = await PDFDocument.create();
      doc.addPage([400, 500]).drawText('PEN TEST', { x: 35, y: 440 });
      doc.addPage([400, 500]).drawText('SECOND PAGE', { x: 35, y: 440 });
      await a.importFiles([new File([await doc.save()], 'pen-test.pdf', { type: 'application/pdf' })]);
      a.selectTool('pen'); a.viewer.setLayout('single'); a.viewer.setZoom(2);
    });
    await page.locator('#panelBody input[type="color"]').evaluate(input => {
      input.value = '#0066ff'; input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator('#panelBody select').first().selectOption('1');
    await page.locator('#panelBody input[type="range"]').fill('40');
    await page.waitForFunction(() => {
      const v = window.pdfToolbox.viewer;
      return v.frames.get(v.currentPageId)?.querySelector('.viewer__canvas canvas');
    });
    const drawStroke = async dy => {
      const s = await page.locator('.viewer__scroll').boundingBox();
      await page.mouse.move(s.x + s.width / 2 - 40, s.y + s.height / 2 + dy);
      await page.mouse.down();
      await page.mouse.move(s.x + s.width / 2 + 40, s.y + s.height / 2 + dy + 15, { steps: 8 });
      await page.mouse.up();
    };
    await drawStroke(0);
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[0].annots.length === 1);
    await page.evaluate(() => {
      const v = window.pdfToolbox.viewer;
      window.penBefore = { frame: v.frames.get(v.currentPageId), canvas: v.frames.get(v.currentPageId).querySelector('canvas'),
        layer: v.layer, token: v.renderToken, left: v.scroller.scrollLeft, top: v.scroller.scrollTop };
    });
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[0].annots.length === 0);
    if (!await page.evaluate(() => {
      const v = window.pdfToolbox.viewer, before = window.penBefore;
      return v.frames.get(v.currentPageId) === before.frame && before.canvas.isConnected && v.layer === before.layer
        && v.renderToken === before.token && v.scroller.scrollLeft === before.left && v.scroller.scrollTop === before.top
        && v.layer.page === window.pdfToolbox.ws.pages[0] && v.layer.el.querySelectorAll('.inkstroke').length === 0;
    })) throw new Error('Undo a stroke rebuilt the PDF or left stale overlays');
    result.push('Real Ctrl+Z removes only the stroke without replacing the PDF canvas, page frame, layer or scroll position');
    await page.keyboard.press('Control+Shift+z');
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[0].annots.length === 1);
    if (!await page.evaluate(() => window.penBefore.canvas.isConnected && window.pdfToolbox.viewer.layer.el.querySelectorAll('.inkstroke').length === 1)) throw new Error('Redo rebuilt the canvas or did not restore the stroke');
    result.push('Redo restores the stroke on the existing PDF canvas');
    await page.keyboard.press('Control+z'); await drawStroke(25);
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[0].annots.length === 1);
    if (!await page.evaluate(() => {
      const a = window.pdfToolbox.ws.pages[0].annots[0];
      return a.color === '#0066ff' && a.width === 1 && a.opacity === .4 && window.pdfToolbox.ws.future.length === 0;
    })) throw new Error('Drawing after undo lost the chosen pen settings');
    result.push('Drawing after undo keeps blue, fine and 40% opacity and replaces the redo branch');
    await page.getByLabel('Eraser', { exact: true }).check();
    await page.evaluate(async () => {
      const a = window.pdfToolbox;
      await a.ws.commit('Rotate with pen active', () => { a.ws.pages[0].rotate = 90; });
    });
    await page.waitForFunction(() => {
      const style = window.pdfToolbox.viewer.layer?.inkStyle;
      return style?.color === '#0066ff' && style.width === 1 && style.opacity === .4 && style.erase === true;
    });
    result.push('A necessary page rebuild retains pen color, width, opacity and eraser mode');
    await page.evaluate(() => window.pdfToolbox.viewer.step(1));
    await page.waitForFunction(() => window.pdfToolbox.viewer.currentPageId === window.pdfToolbox.ws.pages[1].id);
    if (!await page.evaluate(() => {
      const s = window.pdfToolbox.viewer.layer.inkStyle; return s.color === '#0066ff' && s.width === 1 && s.erase;
    })) throw new Error('New page did not inherit pen settings');
    result.push('Switching pages preserves the active pen settings');
    await page.evaluate(() => { const a = window.pdfToolbox; a.selectTool('viewer'); a.selectTool('pen'); });
    if (await page.locator('#panelBody input[type="color"]').inputValue() !== '#0066ff'
      || await page.locator('#panelBody select').first().inputValue() !== '1') throw new Error('Reopening Pen lost settings');
    await drawStroke(0);
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[1].annots.length === 1);
    if (!await page.evaluate(() => {
      const stroke = window.pdfToolbox.ws.pages[1].annots[0]; return stroke.color === '#0066ff' && stroke.width === 1;
    })) throw new Error('Reopened Pen controls did not match actual drawing');
    result.push('Reopening Pen keeps its controls and actual stroke style synchronized');
    await page.screenshot({ path: path.join(__dirname, 'output/pen-after-undo.png') });
    await page.locator('[data-tool="highlighter"]').click();
    await drawStroke(40);
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[1].annots.length === 2);
    if (!await page.evaluate(() => {
      const a = window.pdfToolbox.ws.pages[1].annots[1];
      return a.color === '#ffeb3b' && a.width === 14 && a.opacity === .4 && a.blendMode === 'Multiply';
    })) throw new Error('Highlighter did not create a transparent yellow mark');
    result.push('Highlighter toolbar tool draws broad transparent yellow marks');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[1].annots.length === 1);
    await page.keyboard.press('Control+Shift+z');
    await page.waitForFunction(() => window.pdfToolbox.ws.pages[1].annots.length === 2);
    result.push('Highlighter marks support individual undo and redo');
    await page.locator('#panelBody select').first().selectOption('22');
    await page.locator('[data-tool="pen"]').click();
    if (!await page.evaluate(() => {
      const s = window.pdfToolbox.viewer.inkStyle;
      return s.color === '#0066ff' && s.width === 1 && s.opacity === .4 && s.blendMode === 'Normal';
    })) throw new Error('Highlighter overwrote pen settings');
    await page.locator('[data-tool="highlighter"]').click();
    if (await page.locator('#panelBody select').first().inputValue() !== '22') throw new Error('Highlighter forgot its width');
    result.push('Pen and highlighter remember independent settings when switching tools');
    result.push(...await page.evaluate(async () => {
      const { PDFDocument, rgb } = await import('../vendor/pdf-lib.esm.js');
      const { makeInk } = await import('./core/annots.js');
      const { renderPageCanvas } = await import('./core/render.js');
      const { buildPdf } = await import('./core/export.js');
      const { buildPrintPdf } = await import('./core/printing.js');
      const { openDocument } = await import('./core/pdfjs.js');
      const a = window.pdfToolbox, ws = a.ws, checks = [];
      const check = (ok, text) => { if (!ok) throw new Error(text); checks.push(text); };
      ws.reset();
      const doc = await PDFDocument.create(), p = doc.addPage([400, 500]);
      p.drawText('Highlight this text', { x: 40, y: 295, size: 20 });
      p.drawRectangle({ x: 90, y: 245, width: 20, height: 10, color: rgb(0, 0, 0) });
      await a.importFiles([new File([await doc.save()], 'highlighter.pdf', { type: 'application/pdf' })]);
      await ws.commit('Highlight text', () => {
        ws.pages[0].annots.push(makeInk([{ x: .1, y: .4 }, { x: .65, y: .4 }], a.viewer.inkStyle));
        ws.pages[0].annots.push(makeInk([{ x: .1, y: .5 }, { x: .35, y: .5 }, { x: .65, y: .5 }], a.viewer.inkStyle));
      }, { structural: false });
      const pixel = (canvas, x, y) => [...canvas.getContext('2d').getImageData(x, y, 1, 1).data];
      const verify = (canvas, label) => {
        const black = pixel(canvas, 100, 250), yellow = pixel(canvas, 60, 250), join = pixel(canvas, 140, 250);
        check(black.slice(0, 3).every(v => v < 12), `${label}: black content remains black beneath the highlighter`);
        check(yellow[0] > 245 && yellow[1] > 230 && yellow[2] > 165 && yellow[2] < 190, `${label}: transparent yellow mark is visible`);
        check(yellow.every((v, i) => Math.abs(v - join[i]) < 4), `${label}: marker joins have uniform opacity`);
      };
      verify((await renderPageCanvas(ws, ws.pages[0])).canvas, 'Canvas preview');
      for (const [label, bytes] of [
        ['Saved PDF', await buildPdf(ws, ws.pages)],
        ['Printed PDF', (await buildPrintPdf(ws, ws.pages)).bytes],
        ['Raster PDF', await buildPdf(ws, ws.pages, { forceRaster: true, rasterDpi: 72, rasterMime: 'image/png' })],
      ]) {
        const pdf = await openDocument(bytes.slice()), page = await pdf.getPage(1);
        const canvas = document.createElement('canvas'); canvas.width = 400; canvas.height = 500;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: page.getViewport({ scale: 1 }), intent: 'print' }).promise;
        verify(canvas, label); await pdf.destroy();
      }
      a.viewer.setZoom(1.5);
      await a.viewer.open(ws.pages[0]);
      return checks;
    }));
    await page.waitForFunction(() => {
      const a = window.pdfToolbox, frame = a.viewer.frames.get(a.ws.pages[0].id);
      return frame?.querySelector('.viewer__canvas canvas') && frame.querySelectorAll('.inkstroke').length === 4;
    });
    const markerScreenshot = await page.screenshot({ path: path.join(__dirname, 'output/highlighter.png') });
    const markerBox = await page.locator('.viewer__page:not(.is-offstage)').boundingBox();
    if (!await page.evaluate(async ({ png, box }) => {
      const img = new Image(); img.src = `data:image/png;base64,${png}`; await img.decode();
      const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height;
      const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
      const pixel = x => [...ctx.getImageData(Math.round(box.x + x / 400 * box.width), Math.round(box.y + .5 * box.height), 1, 1).data];
      const black = pixel(100), yellow = pixel(60);
      return black.slice(0, 3).every(v => v < 12) && yellow[0] > 245 && yellow[2] > 165 && yellow[2] < 190;
    }, { png: markerScreenshot.toString('base64'), box: markerBox })) throw new Error('Live viewer marker does not match exported blending');
    result.push('Actual viewer screenshot preserves black content under the transparent marker');
    await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const storage = await import('./core/storage.js');
      const a = window.pdfToolbox; a.ws.reset();
      const doc = await PDFDocument.create(); doc.addPage([500, 700]); doc.addPage([500, 700]);
      await a.importFiles([new File([await doc.save()], 'stamp-test.pdf', { type: 'application/pdf' })]);
      await storage.set('stamp-placement', true);
      a.currentPageId = a.ws.pages[0].id;
      await a.viewer.open(a.ws.pages[0]);
    });
    for (const [index, scenario] of [
      { zoom: .75, align: 'left', valign: 'top', rotate: 0, padding: 7 },
      { zoom: 1.5, align: 'center', valign: 'middle', rotate: 17, padding: 3, bold: true, italic: true },
      { zoom: 2, align: 'right', valign: 'bottom', rotate: -23, padding: 12 },
      { zoom: 1.25, align: 'left', valign: 'top', rotate: 0, padding: 4, text: 'Received <date>\nAPPROVED', marks: [{ start: 9, end: 15, color: '#ffff00' }] },
      { zoom: .8, align: 'center', valign: 'middle', rotate: 0, padding: 5, continuous: true },
    ].entries()) {
      await page.evaluate(async scenario => {
        const storage = await import('./core/storage.js');
        const { makeAnnot } = await import('./core/annots.js');
        const a = window.pdfToolbox;
        a.selectTool('viewer');
        await storage.set('stamps', [{ id: 'test-stamp', name: 'Placement test', annot: makeAnnot({
          text: 'APPROVED\nSecond line', w: .48, h: .18, size: 16, color: '#005599',
          bgColor: '#e0f3ff', border: { width: 2, color: '#225588' }, ...scenario,
        }) }]);
        a.viewer.setLayout(scenario.continuous ? 'continuous' : 'single');
        a.viewer.setZoom(scenario.zoom);
        a.selectTool('stamps');
      }, scenario);
      await page.getByLabel('Place where I click', { exact: true }).check();
      await page.locator('.stamprow__insert').click();
      if (scenario.continuous) await page.locator('.viewer__page').last().scrollIntoViewIfNeeded();
      const s = await page.locator('.viewer__scroll').boundingBox();
      const stampFrame = scenario.continuous ? page.locator('.viewer__page').last() : page.locator('.viewer__page:not(.is-offstage)');
      const f = await stampFrame.boundingBox();
      const point = { x: (Math.max(s.x, f.x) + Math.min(s.x + s.width, f.x + f.width)) / 2,
        y: (Math.max(s.y, f.y) + Math.min(s.y + s.height, f.y + f.height)) / 2 };
      await page.mouse.move(point.x, point.y);
      await page.waitForSelector('.ghost');
      if (index === 0) {
        for (const button of ['right', 'middle']) {
          await page.mouse.click(point.x, point.y, { button });
          if (!await page.evaluate(() => window.pdfToolbox.ws.pages.every(p => p.annots.length === 0) && !!window.pdfToolbox.viewer.placement)) throw new Error(`${button} click placed or disarmed stamp`);
          result.push(`${button} click cannot place a stamp and keeps placement armed`);
        }
      }
      await page.mouse.move(point.x + 1, point.y + 1);
      const beforeStamp = await page.locator('.ghost').evaluate(el => {
        const rect = node => { const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; };
        const frame = el.closest('.viewer__page');
        window.stampCanvasBefore = frame.querySelector('canvas');
        return { box: rect(el), text: rect(el.querySelector('.abox__text')), html: el.querySelector('.abox__text').innerHTML,
          pageId: frame.dataset.id, left: window.pdfToolbox.viewer.scroller.scrollLeft, top: window.pdfToolbox.viewer.scroller.scrollTop };
      });
      await page.mouse.click(point.x + 1, point.y + 1);
      await page.waitForFunction(() => !window.pdfToolbox.viewer.placement);
      const matches = await page.evaluate(before => {
        const a = window.pdfToolbox, p = a.ws.pageById(before.pageId), annot = p.annots.at(-1);
        const el = document.querySelector(`.abox[data-id="${annot.id}"]`);
        const sameRect = (node, expected) => {
          const r = node.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].every((n, i) => Math.abs(n - expected[i]) < .1);
        };
        return sameRect(el, before.box) && sameRect(el.querySelector('.abox__text'), before.text)
          && el.querySelector('.abox__text').innerHTML === before.html && window.stampCanvasBefore.isConnected
          && a.viewer.scroller.scrollLeft === before.left && a.viewer.scroller.scrollTop === before.top
          && a.viewer.currentPageId === before.pageId;
      }, beforeStamp);
      if (!matches) throw new Error(`Stamp preview moved on placement: scenario ${index}`);
      result.push(`Stamp ${index + 1}: primary click preserves preview box, text, rotation, date, target page, canvas and scroll position`);
    }
    await page.screenshot({ path: path.join(__dirname, 'output/stamp-placement.png') });

    if (!await page.evaluate(() => !('scrollDiagnostics' in window.pdfToolbox)
      && !document.querySelector('#scrollTestBtn, .scroll-diagnostics')
      && !('nativeWheelTest' in window.pdfToolbox.viewer))) throw new Error('Scroll test is still exposed');
    result.push('Release has no scroll-test button, recording object or A/B switch');
    for (const file of ['app/scroll-test.html', 'app/scroll-test.js', 'app/scroll-test.css', 'app/ui/scroll-diagnostics.js']) {
      if (fs.existsSync(path.join(root, file))) throw new Error('Diagnostic file remains: ' + file);
    }
    result.push('Standalone scroll-test and recorder files removed from extension');
    await page.evaluate(async () => {
      const a = window.pdfToolbox;
      a.selectTool('viewer'); a.viewer.setLayout('single'); a.viewer.setZoom(3);
      await a.viewer.open(a.ws.pages[0]);
      a.viewer.scroller.scrollLeft = 200;
    });
    const scrollingChecks = await page.evaluate(() => {
      const a = window.pdfToolbox, s = a.viewer.scroller, checks = [];
      const check = (ok, text) => { if (!ok) throw new Error(text); checks.push(text); };
      s.focus({ preventScroll: true });
            const send = (rawX, options = {}, target = s) => {
        const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...options });
        Object.defineProperties(event, { wheelDeltaX: { value: rawX }, wheelDeltaY: { value: 0 }, wheelDelta: { value: rawX } });
        target.dispatchEvent(event); return event;
      };
      s.scrollLeft = 200; a.viewer.wheelRemainderX = 0;
      send(-120);
      check(s.scrollLeft === 248, 'Zero standard distance with negative horizontal ticks scrolls right');
      send(120);
      check(s.scrollLeft === 200, 'Positive horizontal ticks scroll left with the correct sign');
      send(-240, {}, document.querySelector('#settingsBtn'));
      check(s.scrollLeft === 296, 'Legacy horizontal signals addressed to a toolbar button reach the PDF');
      send(120, { deltaX: 20 });
      check(s.scrollLeft === 316, 'Standard deltas take precedence over legacy ticks without double scrolling');
      send(-120, { deltaY: 100 });
      check(s.scrollLeft === 316, 'Ordinary vertical scrolling is not misclassified by legacy fields');
      send(0);
      check(s.scrollLeft === 316, 'Entirely zero events do not invent a direction or movement');
      s.scrollLeft = 200; a.viewer.wheelRemainderX = 0;
      for (let i = 0; i < 10; i++) send(-.5);
      check(s.scrollLeft === 202, 'Tiny recovered horizontal deltas accumulate into visible movement');

      return checks;
    });
    result.push(...scrollingChecks);
    const wheelBox = await page.locator('.viewer__scroll').boundingBox();
    await page.evaluate(() => { window.pdfToolbox.viewer.scroller.scrollLeft = 200; });
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(90, 0);
    await page.waitForFunction(() => window.pdfToolbox.viewer.scroller.scrollLeft >= 289);
    await page.mouse.click(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(-60, 0);
    await page.waitForFunction(() => window.pdfToolbox.viewer.scroller.scrollLeft <= 231);
    result.push('Release scrolls horizontally both ways before and after a click');
    result.push(...await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const { renderPageCanvas } = await import('./core/render.js');
      const { heldKeys, releaseAll } = await import('./core/parsecache.js');
      const a = window.pdfToolbox, ws = a.ws, checks = [];
      const check = (ok, text) => { if (!ok) throw new Error(text); checks.push(text); };
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));

      ws.reset();
      // A sheet larger than the sixteen-megapixel budget, so it cannot be drawn
      // finely enough as a whole and the piece on screen has to carry the detail.
      const doc = await PDFDocument.create();
      const sheet = doc.addPage([2384, 3370]);
      for (let i = 0; i < 40; i++) {
        sheet.drawText(`Detail line ${i} on a large sheet`, { x: 120, y: 3200 - i * 70, size: 12 });
      }
      await a.importFiles([new File([await doc.save()], 'plan.pdf', { type: 'application/pdf' })]);
      const sheetPage = ws.pages[0];

      /*
       * pdf.js keeps what it has worked out about a page and then throws it away
       * after every drawing, because we ask for 'print'. Holding one unfinished
       * drawing open keeps it, which is worth about twice the speed. That leans
       * on pdf.js internals, so it is checked rather than assumed: an upgrade
       * that changes it must fail here rather than quietly cost the speed.
       */
      const pdfPage = await ws.source(sheetPage).doc.getPage(sheetPage.srcIndex + 1);
      await renderPageCanvas(ws, sheetPage, { scale: 1 });
      check(pdfPage._intentStates && pdfPage._intentStates.size > 0,
        'Drawing a page keeps what pdf.js worked out about it, instead of working it out again');
      check(heldKeys().includes(`${sheetPage.srcId}:${sheetPage.srcIndex}`),
        'The page being drawn is the one being held');
      releaseAll();
      // When pdf.js then does its cleaning is pdf.js's business — it defers it,
      // sometimes by seconds — so what is checked here is our side of it.
      check(heldKeys().length === 0, 'Letting go lets every page go');
      await renderPageCanvas(ws, sheetPage, { scale: 1 });
      check(heldKeys().includes(`${sheetPage.srcId}:${sheetPage.srcIndex}`),
        'Drawing it again takes hold of it again');

      // Count real rasterisation rather than anything visible on the page, and
      // keep the last drawing so the one below can be looked at.
      const real = pdfPage.render.bind(pdfPage);
      let renders = 0;
      let lastTask = null;
      pdfPage.render = (o) => {
        const task = real(o);
        if (o?.viewport?.scale > 0.01) { renders += 1; lastTask = task; }
        return task;
      };
      const since = () => { const n = renders; renders = 0; return n; };

      /*
       * A long drawing has to give the window a turn between its slices. pdf.js
       * carries on through a microtask, which never lets the browser in, so the
       * window is dead for the whole drawing — measured, blocks of up to 900 ms
       * on one sheet. Handing the continuation to a message port fixes it at no
       * cost in time, and what is checked here is that the viewer still asks for
       * that: without it the page freezes again and nothing else would notice.
       */
      await renderPageCanvas(ws, sheetPage, { scale: 1, yielding: true });
      check(typeof lastTask?.onContinue === 'function',
        'A drawing made for the window gives the window a turn between its slices');
      await renderPageCanvas(ws, sheetPage, { scale: 1 });
      check(lastTask?.onContinue === null || lastTask?.onContinue === undefined,
        'A drawing made for export runs straight through, as a background tab needs');

      const v = a.viewer;
      await v.open(sheetPage);
      await wait(400);
      v.setZoom(4);
      await wait(1200);
      // Only the calls under test should do any work.
      const realAhead = v.lookAhead.bind(v);
      v.lookAhead = () => {};
      v.detailKept = [];
      const s = v.scroller;
      const lookAt = async (x, y) => {
        s.scrollLeft = x; s.scrollTop = y;
        await wait(150);
        clearTimeout(v.detailTimer);
        since();
        await v.detail();
        return since();
      };

      check(await lookAt(900, 700) === 1, 'Looking at a part of a large sheet draws it');
      check(await lookAt(912, 712) === 0, 'Nudging the sheet a little draws nothing again');
      check(await lookAt(2400, 1800) === 1, 'Moving to a part not seen before draws that part');
      check(await lookAt(900, 700) === 0, 'Coming back to a part already drawn draws nothing again');

      // A piece of a page that has since been turned must never be shown again.
      const piece = v.detailKept[0];
      const inside = { x: piece.x + piece.w / 4, y: piece.y + piece.h / 4, w: piece.w / 2, h: piece.h / 2 };
      check(v.keptDetail(sheetPage.id, inside, piece.scale) === piece,
        'A piece covering what is asked for is found while the page is unchanged');
      await ws.commit('Turn the sheet', () => { sheetPage.rotate = 90; });
      await wait(900);
      check(v.keptDetail(sheetPage.id, inside, piece.scale) !== piece,
        'A piece drawn before the page was turned is never shown over the turned page');
      await ws.commit('Turn it back', () => { sheetPage.rotate = 0; });
      await wait(900);

      // Working ahead: the step one zoom further in, drawn while nothing else is.
      v.lookAhead = realAhead;
      v.detailKept = [];
      v.setZoom(4);
      await wait(1500);
      s.scrollLeft = 900; s.scrollTop = 700;
      await wait(3000);
      check((v.detailKept ?? []).some((e) => e.scale > v.effectiveZoom() * 1.5),
        'While nothing else is happening, the next step of zoom is drawn in advance');
      v.setZoom(8);
      await wait(400);
      clearTimeout(v.detailTimer);
      since();
      await v.detail();
      check(since() === 0, 'Zooming in then has nothing left to draw');

      pdfPage.render = real;
      ws.reset();
      return checks;
    }));
    result.push(...await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const { buildPdf } = await import('./core/export.js');
      const a = window.pdfToolbox, ws = a.ws, checks = [];
      const check = (ok, text) => { if (!ok) throw new Error(text); checks.push(text); };

      const makeFile = async (name, count, label) => {
        const d = await PDFDocument.create();
        for (let i = 1; i <= count; i++) {
          d.addPage([300, 400]).drawText(`${label} ${i}`, { x: 40, y: 340, size: 20 });
        }
        return new File([await d.save()], name, { type: 'application/pdf' });
      };
      const grouping = () => ws.fileGroups().map((g) => `${g.name}:${g.pages.length}`).join(' | ');

      /*
       * Merging four letters into one PDF used to be the end of them as four
       * letters: the saved file knew only twelve pages, and reopening it gave
       * one document with nothing left to group by. The grouping now travels
       * inside the file, in a key of our own in the information dictionary —
       * which is not page content, so no other reader shows or prints it.
       */
      ws.reset();
      await a.importFiles([
        await makeFile('Rechnung Müller (2026).pdf', 2, 'R'),
        await makeFile('Brief.pdf', 3, 'B'),
        await makeFile('Anhang.pdf', 1, 'A'),
      ]);
      const wanted = 'Rechnung Müller (2026).pdf:2 | Brief.pdf:3 | Anhang.pdf:1';
      check(grouping() === wanted, 'Three files merged are three files to begin with');

      const merged = await buildPdf(ws, ws.pages, { title: 'Zusammen' });
      ws.reset();
      await a.importFiles([new File([merged], 'Zusammen.pdf', { type: 'application/pdf' })]);
      check(ws.pageCount === 6, 'The merged document opens with every page');
      check(grouping() === wanted,
        'A merged document opens again as the files it was made of, names and all');

      // The names must survive as text, not as whatever Latin-1 makes of them.
      check(ws.fileGroups()[0].name.includes('ü'),
        'A name with an umlaut in it comes back unharmed');

      // And the pieces must still be movable as pieces.
      const groups = ws.fileGroups();
      ws.moveFile(groups[2].id, groups[0].id, false);
      check(grouping() === 'Anhang.pdf:1 | Rechnung Müller (2026).pdf:2 | Brief.pdf:3',
        'A file read back from a merged document can still be moved as one block');

      const again = await buildPdf(ws, ws.pages, { title: 'Zusammen' });
      ws.reset();
      await a.importFiles([new File([again], 'Zusammen.pdf', { type: 'application/pdf' })]);
      check(grouping() === 'Anhang.pdf:1 | Rechnung Müller (2026).pdf:2 | Brief.pdf:3',
        'Saving a second time keeps the new order rather than the old one');

      // Switched off, nothing of the names may remain.
      const plain = await buildPdf(ws, ws.pages, { title: 'Ohne', rememberLayout: false });
      const bytes = new TextDecoder('latin1').decode(plain);
      check(!bytes.includes('Rechnung'), 'Without the note the original names are nowhere in the file');
      ws.reset();
      await a.importFiles([new File([plain], 'Ohne.pdf', { type: 'application/pdf' })]);
      check(grouping() === 'Ohne.pdf:6', 'Without the note it opens as the one document it is');

      // A note that no longer matches the pages is ignored rather than believed.
      ws.reset();
      await a.importFiles([new File([merged], 'Zusammen.pdf', { type: 'application/pdf' })]);
      await ws.commit('Remove a page', () => { ws.pages.splice(1, 1); });
      const shortened = await buildPdf(ws, ws.pages, { title: 'Kürzer', rememberLayout: false });
      const doc = await PDFDocument.load(shortened);
      // The old note, now one page too long for the document it sits in.
      const { PDFName, PDFString } = await import('../vendor/pdf-lib.esm.js');
      const { packLayout } = await import('./core/layout.js');
      const info = doc.context.lookup(doc.context.trailerInfo.Info);
      info.set(PDFName.of('PDFToolbox'), PDFString.of(packLayout({
        v: 1, groups: [{ name: 'A.pdf', count: 3 }, { name: 'B.pdf', count: 3 }],
      })));
      ws.reset();
      await a.importFiles([new File([await doc.save()], 'Krumm.pdf', { type: 'application/pdf' })]);
      check(grouping() === 'Krumm.pdf:5',
        'A note that no longer accounts for the pages is ignored, not believed');

      ws.reset();
      return checks;
    }));
    /*
     * Dragging is the browser's own drag-and-drop, which is what lets a page be
     * carried into another window — and the price is the wheel: for as long as
     * Chromium holds a card it delivers no wheel events at all. So the list has
     * to move itself when a card is held near an edge, or a long document could
     * not be crossed.
     *
     * Driven with real mouse input on purpose. The first version of this test
     * set the grid's state by hand and sent made-up drag events: it passed while
     * the thing it was meant to protect did not work, because a made-up event
     * cannot show whether the real one ever arrives.
     */
    await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const doc = await PDFDocument.create();
      for (let i = 1; i <= 40; i++) {
        doc.addPage([300, 400]).drawText(`Seite ${i}`, { x: 40, y: 340, size: 24 });
      }
      window.pdfToolbox.ws.reset();
      await window.pdfToolbox.importFiles([new File([await doc.save()], 'Lang.pdf', { type: 'application/pdf' })]);
      window.pdfToolbox.showGrid();
    });
    await page.waitForTimeout(1200);
    const gridTop = () => page.evaluate(() => document.getElementById('pageGrid').scrollTop);
    await page.evaluate(() => { document.getElementById('pageGrid').scrollTop = 0; });
    if (!await page.evaluate(() => {
      const g = document.getElementById('pageGrid');
      return g.scrollHeight > g.clientHeight + 200;
    })) throw new Error('This needs a list longer than the window');

    const firstCard = await page.locator('.pcard').first().boundingBox();
    const gridBox = await page.locator('#pageGrid').boundingBox();
    await page.mouse.move(firstCard.x + firstCard.width / 2, firstCard.y + firstCard.height / 2);
    await page.mouse.down();
    await page.mouse.move(firstCard.x + firstCard.width / 2 + 40, firstCard.y + firstCard.height / 2 + 30, { steps: 8 });
    await page.waitForTimeout(250);
    if (!await page.evaluate(() => window.pdfToolbox.grid.dragIds?.length > 0)) {
      throw new Error('Pressing and moving a card does not pick it up');
    }
    result.push('Pressing a page and moving picks it up');

    const beforeEdge = await gridTop();
    await page.mouse.move(gridBox.x + gridBox.width / 2, gridBox.y + gridBox.height - 12, { steps: 6 });
    await page.waitForTimeout(700);
    const movedBy = (await gridTop()) - beforeEdge;
    if (movedBy < 50) throw new Error(`Holding a page at the bottom edge moved the list by only ${movedBy}px`);
    result.push('Holding a page at the bottom edge moves the list');

    await page.mouse.up();
    await page.waitForTimeout(300);

    // And the drag still does what it is for: it reorders.
    await page.evaluate(() => { document.getElementById('pageGrid').scrollTop = 0; });
    await page.waitForTimeout(200);
    const firstBefore = await page.evaluate(() => window.pdfToolbox.ws.pages[0].id);
    const a1 = await page.locator('.pcard').nth(0).boundingBox();
    const a3 = await page.locator('.pcard').nth(2).boundingBox();
    await page.mouse.move(a1.x + a1.width / 2, a1.y + a1.height / 2);
    await page.mouse.down();
    await page.mouse.move(a3.x + a3.width * 0.8, a3.y + a3.height / 2, { steps: 10 });
    await page.waitForTimeout(150);
    await page.mouse.up();
    await page.waitForTimeout(500);
    if (await page.evaluate((id) => window.pdfToolbox.ws.pages[0].id === id, firstBefore)) {
      throw new Error('Dragging a page onto another one did not move it');
    }
    result.push('Dragging a page onto another one moves it there');

    /*
     * Removing one page used to throw the whole grid away and build it back —
     * for a document of forty, thirty-nine thumbnails redrawn for the one page
     * that went. The cards that are still there are now left alone.
     */
    await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const doc = await PDFDocument.create();
      for (let i = 1; i <= 40; i++) {
        doc.addPage([300, 400]).drawText(`Seite ${i}`, { x: 40, y: 340, size: 24 });
      }
      window.pdfToolbox.ws.reset();
      await window.pdfToolbox.importFiles([new File([await doc.save()], 'Lang.pdf', { type: 'application/pdf' })]);
      window.pdfToolbox.showGrid();
      const g = window.pdfToolbox.grid;
      const real = g.renderThumb.bind(g);
      window.__drawn = 0;
      g.renderThumb = (job) => { window.__drawn += 1; return real(job); };
    });
    await page.waitForTimeout(1500);
    await page.evaluate(() => { window.__drawn = 0; });
    await page.evaluate(() => window.pdfToolbox.removePages([window.pdfToolbox.ws.pages[20]]));
    await page.waitForTimeout(1200);
    const afterRemove = await page.evaluate(() => ({
      drawn: window.__drawn,
      pages: window.pdfToolbox.ws.pageCount,
      cards: document.querySelectorAll('.pcard').length,
      badge21: document.querySelectorAll('.pcard__badge')[20]?.textContent,
    }));
    if (afterRemove.drawn !== 0) throw new Error(`Removing one page redrew ${afterRemove.drawn} thumbnails`);
    if (afterRemove.pages !== 39 || afterRemove.cards !== 39) {
      throw new Error('Removing one page left the wrong number of cards');
    }
    if (afterRemove.badge21 !== '21') throw new Error('The pages were not renumbered after one was removed');
    result.push('Removing a page redraws none of the others');
    result.push('Removing a page still renumbers the ones after it');

    // But a page that actually changed must be redrawn.
    await page.evaluate(() => { window.__drawn = 0; });
    await page.evaluate(() => {
      const ws = window.pdfToolbox.ws;
      ws.commit('Turn', () => { ws.pages[3].rotate = (ws.pages[3].rotate + 90) % 360; });
    });
    await page.waitForTimeout(1200);
    const afterTurn = await page.evaluate(() => window.__drawn);
    if (afterTurn !== 1) throw new Error(`Turning one page drew ${afterTurn} thumbnails instead of one`);
    result.push('Turning one page redraws exactly that page');

    await page.evaluate(() => window.pdfToolbox.ws.reset());
    await page.waitForTimeout(200);
    /*
     * The Save button in the title bar opens a dialog, and the dialog has to be
     * usable. Asked to focus "the first thing", the browser answered with the
     * close cross in the header — so typing went nowhere and the first space
     * pressed the cross and shut the dialog, which looked as though typing
     * dismissed it. And since the dialog never showed the name, it and the Save
     * panel disagreed about what the file was called.
     */
    await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const d = await PDFDocument.create();
      for (let i = 1; i <= 9; i++) d.addPage([300, 400]).drawText(`S ${i}`, { x: 40, y: 340, size: 20 });
      window.pdfToolbox.ws.reset();
      await window.pdfToolbox.importFiles([new File([await d.save()], 'Neun.pdf', { type: 'application/pdf' })]);
    });
    await page.waitForTimeout(500);
    await page.locator('#exportBtn').click();
    await page.waitForTimeout(400);
    if (!await page.evaluate(() => document.activeElement?.tagName === 'INPUT'
      && document.activeElement.closest('.modal__body'))) {
      throw new Error('The save dialog opens with the caret somewhere other than its first field');
    }
    result.push('The save dialog opens with the caret in a field, not on the close cross');
    await page.keyboard.type('Mein Dokument', { delay: 20 });
    await page.keyboard.press('Space');
    await page.waitForTimeout(300);
    if (await page.locator('.backdrop').count() !== 1) throw new Error('A space closed the save dialog');
    result.push('Typing into the save dialog, spaces included, leaves it open');
    if (await page.evaluate(() => window.pdfToolbox.ws.name.trim()) !== 'Mein Dokument') {
      throw new Error('The name typed in the save dialog did not reach the document');
    }
    result.push('The name typed in the save dialog is the document name');
    await page.locator('.backdrop input').nth(1).click();
    await page.keyboard.press('Control+a');
    await page.keyboard.type('1-3', { delay: 20 });
    await page.waitForTimeout(300);
    if (!(await page.locator('.backdrop .modal__text--muted').textContent()).includes('3 of 9')) {
      throw new Error('The page range typed in the save dialog had no effect');
    }
    result.push('A page range typed in the save dialog is taken and counted back');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    await page.evaluate(() => window.pdfToolbox.selectTool('save'));
    await page.waitForTimeout(400);
    if (await page.locator('#panelBody input').first().inputValue() !== 'Mein Dokument') {
      throw new Error('The Save panel shows a different name than the dialog');
    }
    result.push('The Save panel and the title-bar dialog show the same name');
    await page.evaluate(() => window.pdfToolbox.ws.reset());
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(__dirname, 'output/release-0.9.61.png') });
    if (errors.length) throw new Error('Uncaught browser errors: ' + errors.join('; '));
    console.log(JSON.stringify({ passed: result.length, checks: result }, null, 2));
  } finally { await browser.close(); server.close(); }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });
