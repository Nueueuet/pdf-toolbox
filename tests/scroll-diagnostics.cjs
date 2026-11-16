const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
if (!fs.existsSync(path.join(root, "app/ui/scroll-diagnostics.js"))) { console.log('SKIP: historical scroll-diagnostic test; diagnostics removed in release 0.9.61.'); process.exit(0); }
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
    const result = [];
    await page.evaluate(async () => { const { PDFDocument } = await import('../vendor/pdf-lib.esm.js'); const doc = await PDFDocument.create(); doc.addPage([500,700]); await window.pdfToolbox.importFiles([new File([await doc.save()], 'test.pdf', {type:'application/pdf'})]); });
    if (!await page.evaluate(() => !window.pdfToolbox.scrollDiagnostics.active && window.pdfToolbox.scrollDiagnostics.total === 0)) throw new Error('Diagnostics recorded before opt-in');
    result.push('Scroll diagnostics are off until explicitly started');
    await page.locator('#scrollTestBtn').click();
    await page.getByRole('button', { name: 'Start recording', exact: true }).click();
    await page.locator('.backdrop').waitFor({ state: 'detached' });
    await page.waitForFunction(() => window.pdfToolbox.scrollDiagnostics.active);
    if (!await page.evaluate(() => window.pdfToolbox.viewer.nativeWheelTest)) throw new Error('Native comparison mode was not enabled at recording start');
    await page.getByLabel('Native wheel', { exact: true }).uncheck();
    result.push('A new diagnostic recording starts in browser mode and can switch to Toolbox mode');
    await page.evaluate(async () => {
      const a = window.pdfToolbox;
      a.selectTool('viewer'); a.viewer.setLayout('single'); a.viewer.setZoom(3);
      await a.viewer.open(a.ws.pages[0]);
      a.viewer.scroller.scrollLeft = 120;
    });
    await page.locator('#docTitle').fill('PRIVATE-TEXT-NOT-FOR-LOG');
    await page.locator('#docTitle').pressSequentially('secretxyz');
    await page.keyboard.press('Shift');
    const diagnosticsChecks = await page.evaluate(async () => {
      const a = window.pdfToolbox, d = a.scrollDiagnostics, s = a.viewer.scroller, checks = [];
      const check = (ok, text) => { if (!ok) throw new Error(text); checks.push(text); };
      s.focus({ preventScroll: true });
      const before = s.scrollLeft;
      s.dispatchEvent(new WheelEvent('wheel', { deltaX: 45, deltaY: 0, deltaMode: 0, bubbles: true, cancelable: true }));
      await new Promise(resolve => requestAnimationFrame(resolve));
      await new Promise(resolve => setTimeout(resolve, 10));
      let rows = d.report().entries;
      const wheel = rows.findLast(e => e.type === 'wheel');
      const handled = rows.find(e => e.type === 'handled' && e.eventSequence === wheel.sequence);
      check(wheel.deltaX === 45 && wheel.deltaMode === 0 && wheel.before.scroll.left === before, 'Diagnostics capture horizontal wheel values before the viewer handles them');
      check(handled.prevented && handled.after.scroll.left === before + 45, 'Diagnostics capture event cancellation and the resulting scroll movement');
      check(rows.some(e => e.type === 'wheel-frame' && e.eventSequence === wheel.sequence), 'Diagnostics also record the next rendered frame');
      s.scrollLeft = s.scrollWidth;
      const saturatedLeft = s.scrollLeft;
      s.dispatchEvent(new WheelEvent('wheel', { deltaX: 2, deltaMode: 1, bubbles: true, cancelable: true }));
      await new Promise(resolve => requestAnimationFrame(resolve));
      await new Promise(resolve => setTimeout(resolve, 10));
      document.querySelector('#settingsBtn').dispatchEvent(new WheelEvent('wheel', { deltaX: -1, deltaMode: 2, bubbles: true, cancelable: true }));
      await new Promise(resolve => requestAnimationFrame(resolve));
      await new Promise(resolve => setTimeout(resolve, 10));
      rows = d.report().entries;
      const edge = rows.findLast(e => e.type === 'wheel' && e.deltaMode === 1);
      const edgeResult = rows.find(e => e.type === 'handled' && e.eventSequence === edge.sequence);
      check(edge.before.scroll.left === saturatedLeft && edgeResult.after.scroll.left === saturatedLeft, 'Diagnostics record a received wheel event with no movement at the page edge');
      check(rows.some(e => e.type === 'wheel' && e.target.id === 'settingsBtn' && e.deltaMode === 2), 'Diagnostics retain wheel signals addressed to a toolbar control');
      const json = JSON.stringify(d.report());
      check(!json.includes('PRIVATE-TEXT-NOT-FOR-LOG') && !json.includes('secretxyz') && !json.includes('stamp-test.pdf'), 'Diagnostics exclude typed text and PDF filenames');
      check(rows.some(e => e.type === 'keydown' && e.key === 'Shift') && !rows.some(e => e.key && e.key.length === 1), 'Only relevant control keys are recorded, not typed characters');
      check(rows.some(e => e.type === 'focusin' && e.target.id === 'docTitle'), 'Focus changes are recorded without input values');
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
      check(d.report().entries.some(e => e.type === 'wheel' && e.deltaX === 0 && e.wheelDeltaX === -120
        && e.horizontalInput.source === 'wheelDeltaX' && e.horizontalInput.pixels === 48), 'Diagnostic schema records raw wheel ticks and the selected fallback');
      return checks;
    });
    result.push(...diagnosticsChecks);
    const wheelBox = await page.locator('.viewer__scroll').boundingBox();
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(40, 0);
    await page.waitForFunction(() => {
      const rows = window.pdfToolbox.scrollDiagnostics.report().entries;
      const w = rows.findLast(e => e.type === 'wheel' && e.trusted && e.deltaX === 40);
      const result = w && rows.find(e => e.type === 'handled' && e.eventSequence === w.sequence);
      return result?.prevented && result.after.scroll.left > w.before.scroll.left;
    });
    result.push('Real browser wheel input is measured after all handlers rather than between native event listeners');
    await page.getByLabel('Native wheel', { exact: true }).check();
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.evaluate(() => { window.pdfToolbox.viewer.scroller.scrollLeft = 200; });
    await page.mouse.wheel(90, 0);
    await page.waitForFunction(() => window.pdfToolbox.viewer.scroller.scrollLeft >= 289);
    await page.mouse.click(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(-60, 0);
    await page.waitForFunction(() => window.pdfToolbox.viewer.scroller.scrollLeft <= 231);
    if (!await page.evaluate(() => {
      const rows = window.pdfToolbox.scrollDiagnostics.report().entries;
      const wheel = rows.findLast(e => e.type === 'wheel' && e.trusted && e.deltaX === -60);
      const after = rows.find(e => e.type === 'handled' && e.eventSequence === wheel?.sequence);
      return wheel?.before.wheelMode === 'browser' && after?.prevented === false;
    })) throw new Error('Browser mode still cancelled horizontal wheel events');
    result.push('Native wheel mode scrolls both directions after a click without cancelling browser events');
    await page.getByLabel('Native wheel', { exact: true }).uncheck();
    await page.mouse.move(wheelBox.x + wheelBox.width / 2, wheelBox.y + wheelBox.height / 2);
    await page.mouse.wheel(30, 0);
    await page.waitForFunction(() => {
      const rows = window.pdfToolbox.scrollDiagnostics.report().entries;
      const wheel = rows.findLast(e => e.type === 'wheel' && e.trusted && e.deltaX === 30);
      const after = rows.find(e => e.type === 'handled' && e.eventSequence === wheel?.sequence);
      return wheel?.before.wheelMode === 'toolbox' && after?.prevented === true;
    });
    result.push('Switching modes restores Toolbox scrolling and marks the comparison in the same log');
    await page.getByLabel('Native wheel', { exact: true }).check();
    await page.getByRole('button', { name: 'Did not work', exact: true }).click();
    await page.getByRole('button', { name: 'Worked', exact: true }).click();
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    if (!await page.evaluate(() => {
      const d = window.pdfToolbox.scrollDiagnostics, before = d.total;
      window.dispatchEvent(new WheelEvent('wheel', { deltaX: 10 }));
      return !d.active && !window.pdfToolbox.viewer.nativeWheelTest && d.total === before && d.report().entries.filter(e => e.type === 'user-marker').length === 2;
    })) throw new Error('Diagnostic stop or markers failed');
    result.push('Worked / Did not work markers are preserved and Stop immediately ends recording');
    const logDownload = page.waitForEvent('download');
    logDownload.catch(() => {});
    await page.locator('.scroll-diagnostics').getByRole('button', { name: 'Download log', exact: true }).click();
    const logFile = await logDownload;
    const logPath = path.join(__dirname, 'output/scroll-diagnostic-test.json');
    await logFile.saveAs(logPath);
    const diagnosticReport = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    if (!logFile.suggestedFilename().startsWith('pdf-toolbox-scroll-log-') || diagnosticReport.build !== '0.9.60-scroll-test'
      || !diagnosticReport.stoppedAt || !diagnosticReport.entries.some(e => e.type === 'wheel')) throw new Error('Diagnostic JSON download is incomplete');
    result.push('Download log produces a valid JSON file with events and recording metadata');
    await page.evaluate(() => { document.querySelector('#docTitle').value = 'Scroll test'; });
    await page.screenshot({ path: path.join(__dirname, 'output/scroll-diagnostics.png') });
    if (!await page.evaluate(() => {
      const d = window.pdfToolbox.scrollDiagnostics; d.start();
      for (let i = 0; i < 12005; i++) d.add('capacity-test');
      d.stop(); const r = d.report();
      return r.entries.length === r.capacity && r.dropped === 7 && r.entries[0].sequence === 8
        && r.entries.at(-1).type === 'stop' && r.entries.every((e, i) => !i || e.sequence === r.entries[i - 1].sequence + 1);
    })) throw new Error('Diagnostic memory bound or event order failed');
    result.push('Restart clears the previous recording and the bounded log keeps the newest events in order');
    if (errors.length) throw new Error('Uncaught browser errors: ' + errors.join('; '));
    console.log(JSON.stringify({ passed: result.length, checks: result }, null, 2));
  } finally { await browser.close(); server.close(); }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });
