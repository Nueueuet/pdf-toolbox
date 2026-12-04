/**
 * AI upscaling under the extension's own security policy.
 *
 * The policy forbids eval, and TensorFlow.js used to reach the global object
 * through `Function(…)` while loading. The browser refused, the script still
 * fired `load`, and the half-built global made the AI mode fail in the real
 * extension while working on a plain page. This test serves the app with the
 * same policy and runs a small model pass.
 *
 * Run: node upscale-ai.cjs   (NODE_PATH must point at a folder holding playwright-core)
 */
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const mime = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.png': 'image/png', '.ttf': 'font/ttf', '.bin': 'application/octet-stream', '.json': 'application/json' };
const POLICY = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'";
const server = http.createServer((req, res) => {
  const file = path.resolve(root, '.' + decodeURIComponent(req.url.split('?')[0]));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, bytes) => {
    if (err) { res.writeHead(404).end(); return; }
    if (file.endsWith('index.html')) {
      const html = bytes.toString('utf8').replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${POLICY}">`);
      res.setHeader('Content-Type', 'text/html');
      res.end(html);
      return;
    }
    res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
    res.end(bytes);
  });
});

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  const result = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/app/index.html`);
    await page.waitForFunction(() => window.pdfToolbox);

    const checks = await page.evaluate(async () => {
      const { upscaleCanvas, aiAvailable, aiScales } = await import('./core/upscale.js');
      const out = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); out.push(label); };

      check(await aiAvailable(), 'The AI models are found under the extension policy');
      check((await aiScales()).join() === '2,3,4', 'All three model factors are offered');

      const canvas = document.createElement('canvas');
      canvas.width = 160; canvas.height = 120;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#f6f3ec'; ctx.fillRect(0, 0, 160, 120);
      ctx.fillStyle = '#1a1a1a'; ctx.fillRect(20, 20, 60, 40);

      const started = performance.now();
      const upscaled = await upscaleCanvas(canvas, { mode: 'ai', factor: 2, sharpen: false });
      check(upscaled.width === 320 && upscaled.height === 240, 'The AI model doubles the page');
      check(typeof window.tf?.ready === 'function', 'TensorFlow.js started completely');
      check(window.tf.getBackend() === 'webgl' || window.tf.getBackend() === 'cpu', `A working backend is attached (${window.tf.getBackend()})`);

      const pixels = upscaled.getContext('2d').getImageData(0, 0, upscaled.width, upscaled.height).data;
      const at = (x, y) => { const i = (y * upscaled.width + x) * 4; return [pixels[i], pixels[i + 1], pixels[i + 2]]; };
      const paper = at(300, 20);
      const ink = at(100, 80);
      check(paper.every((v) => v > 200), 'The paper stays light');
      check(ink.every((v) => v < 90), 'The dark mark survives the model');
      check((performance.now() - started) / 1000 < 120, 'A small page is upscaled in reasonable time');
      return out;
    });
    result.push(...checks);

    // The tool panel must offer the AI mode inside the extension, not just the core.
    await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const doc = await PDFDocument.create();
      doc.addPage([300, 400]).drawText('Scanned page', { x: 30, y: 350 });
      await window.pdfToolbox.importFiles([new File([await doc.save()], 'scan.pdf', { type: 'application/pdf' })]);
      window.pdfToolbox.showGrid();
      window.pdfToolbox.selectTool('upscale');
    });
    const aiCard = page.locator('#panelBody .radiocard').filter({ hasText: 'AI super-resolution' });
    if (await aiCard.locator('input').isDisabled()) throw new Error('The AI mode is disabled in the panel');
    await aiCard.click();
    const factors = await page.locator('#panelBody select').first().locator('option').allInnerTexts();
    if (!factors.join(' ').includes('2×') || !factors.join(' ').includes('4×')) throw new Error(`AI factors missing: ${factors.join(', ')}`);
    result.push('The Upscale panel offers AI super-resolution with all model factors');

    if (errors.length) throw new Error(`Page errors: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  for (const line of result) console.log('PASS', line);
  console.log(`\n${result.length} checks passed`);
})().catch((err) => { console.error('FAIL', err.message); process.exit(1); });
