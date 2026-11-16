const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
if (!fs.existsSync(path.join(root, "app/scroll-test.js"))) { console.log('SKIP: historical scroll-diagnostic test; diagnostics removed in release 0.9.61.'); process.exit(0); }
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
    const checks = [], errors = [], requests = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => requests.push(r.url()));
    await page.addInitScript(() => {
      window.wheelListeners = new Set();
      const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener;
      EventTarget.prototype.addEventListener = function(type, listener, opts) {
        if (type === 'wheel') window.wheelListeners.add(listener);
        return add.call(this, type, listener, opts);
      };
      EventTarget.prototype.removeEventListener = function(type, listener, opts) {
        if (type === 'wheel') window.wheelListeners.delete(listener);
        return remove.call(this, type, listener, opts);
      };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/app/scroll-test.html`);
    const assert = (ok, message) => { if (!ok) throw new Error(message); checks.push(message); };
    assert(await page.evaluate(() => !window.pdfToolbox && window.wheelListeners.size === 0), 'Standalone page loads without Toolbox or wheel listeners');
    assert(requests.filter(url => url.endsWith('.js')).length === 1, 'Only the standalone script is loaded');
    await page.locator('#start').click();
    assert(await page.evaluate(() => window.wheelListeners.size === 0), 'Recording with observation off registers no wheel listeners');
    const box = await page.locator('#scroller').boundingBox();
    await page.mouse.move(box.x + 400, box.y + 100);
    await page.mouse.wheel(200, 0);
    await page.waitForFunction(() => document.getElementById('scroller').scrollLeft >= 199);
    await page.locator('#worked').click();
    await page.mouse.click(box.x + 400, box.y + 100);
    await page.mouse.wheel(-80, 0);
    await page.waitForFunction(() => document.getElementById('scroller').scrollLeft <= 121);
    await page.locator('#worked').click();
    assert(true, 'Native scrolling works both directions before and after clicking with no wheel handler');
    await page.locator('#observe').check();
    assert(await page.evaluate(() => window.wheelListeners.size === 1), 'Opt-in observation adds exactly one wheel listener');
    await page.mouse.move(box.x + 400, box.y + 100);
    await page.mouse.wheel(120, 0);
    await page.waitForFunction(() => document.getElementById('scroller').scrollLeft >= 239);
    await page.mouse.click(box.x + 400, box.y + 100);
    await page.mouse.wheel(-50, 0);
    await page.waitForFunction(() => document.getElementById('scroller').scrollLeft <= 191);
    await page.keyboard.type('PRIVATE-TEXT-NOT-FOR-LOG');
    await page.locator('#worked').click();
    await page.locator('#failed').click();
    await page.locator('#stop').click();
    assert(await page.evaluate(() => window.wheelListeners.size === 0), 'Stopping removes the optional wheel listener');
    const downloaded = page.waitForEvent('download');
    await page.locator('#download').click();
    const file = await downloaded, output = path.join(__dirname, 'output/isolated-scroll-test.json');
    await file.saveAs(output);
    const raw = fs.readFileSync(output, 'utf8'), log = JSON.parse(raw);
    assert(log.test === 'isolated-html-scroller' && log.build === '0.9.60-scroll-test' && !!log.stoppedAt, 'Download identifies the isolated test and build');
    const mode = log.entries.find(e => e.type === 'observation-mode');
    assert(log.entries.filter(e => e.sequence < mode.sequence).every(e => !e.type.startsWith('wheel')), 'Baseline log has no wheel observations');
    assert(log.entries.some(e => e.sequence < mode.sequence && e.type === 'scroll' && e.state.scroll.left > 0), 'Baseline records actual native movement');
    assert(log.entries.filter(e => e.type === 'user-marker').length === 4, 'User results retain their observation mode and scroll position');
    assert(log.entries.some(e => e.type === 'wheel' && e.trusted && e.deltaX === -50), 'Passive observer records real horizontal input after a click');
    assert(log.entries.filter(e => e.type === 'wheel-frame').every(e => !e.prevented), 'Passive observation never cancels native scrolling');
    assert(!raw.includes('PRIVATE-TEXT') && !log.entries.some(e => e.type.startsWith('key')), 'No keyboard input is recorded');
    await page.locator('#start').click();
    assert(await page.evaluate(() => window.wheelListeners.size === 0 && !document.getElementById('observe').checked), 'Restart returns to the clean baseline');
    await page.locator('#observe').check(); await page.locator('#observe').uncheck();
    assert(await page.evaluate(() => window.wheelListeners.size === 0), 'Disabling observation removes the listener immediately');
    await page.screenshot({path: path.join(__dirname, 'output/isolated-scroll-test.png')});
    assert(errors.length === 0, 'No browser errors');
    console.log(JSON.stringify({ passed: checks.length, checks }, null, 2));
  } finally { await browser.close(); server.close(); }
})().catch(err => { console.error(err); server.close(); process.exitCode = 1; });