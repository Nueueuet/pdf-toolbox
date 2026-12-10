/**
 * Turning a page carries what was written on it.
 *
 * Annotations are stored as fractions of the page as it is shown, so a turn has
 * to move them with the paper: otherwise a note written before the turn lands
 * somewhere else — or upright — afterwards.
 *
 * Run: node rotation-annots.cjs   (NODE_PATH must point at a folder holding playwright-core)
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
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/app/index.html`);
    await page.waitForFunction(() => window.pdfToolbox);

    const checks = await page.evaluate(async () => {
      const { PDFDocument } = await import('../vendor/pdf-lib.esm.js');
      const { makeAnnot, makeInk, rotatePage } = await import('./core/annots.js');
      const { viewportFor } = await import('./core/render.js');
      const { makeMapper } = await import('./core/geometry.js');
      const app = window.pdfToolbox, ws = app.ws;
      const out = [];
      const check = (ok, label) => { if (!ok) throw new Error(label); out.push(label); };

      ws.reset();
      const doc = await PDFDocument.create();
      doc.addPage([400, 600]).drawText('Rotation test', { x: 30, y: 500 });
      await app.importFiles([new File([await doc.save()], 'rotation.pdf', { type: 'application/pdf' })]);
      const page = ws.pages[0];

      page.annots.push(
        makeAnnot({ text: 'Notiz', x: .1, y: .2, w: .3, h: .1, rotate: 12 }),
        makeInk([{ x: .2, y: .3 }, { x: .5, y: .45 }, { x: .7, y: .6 }], { width: 2 }),
        makeInk([{ x: .25, y: .7 }, { x: .75, y: .7 }], { width: 18, opacity: .4, blendMode: 'Multiply' }),
      );
      page.ocr = { words: [{ text: 'OCR', x: .4, y: .5, w: .12, h: .03 }] };
      page.crop = { left: .08, top: .1, right: .92, bottom: .9 };

      // Everything measured in PDF user space, the space the saved file uses.
      const measure = async (target) => {
        const { viewport } = await viewportFor(ws, target, 1);
        const mapper = makeMapper(viewport, target);
        const toUser = (x, y) => mapper.pageFractionToUser(x, y);
        const [note, pen, marker] = target.annots;
        const centre = (item) => toUser(item.x + item.w / 2, item.y + item.h / 2);
        const rect = (a, b) => ({
          x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
          w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y),
        });
        return {
          rotate: target.rotate,
          note: centre(note),
          noteAngle: (((mapper.drawRotation - (note.rotate ?? 0)) % 360) + 360) % 360,
          pen: pen.points.map((p) => toUser(p.x, p.y)),
          marker: marker.points.map((p) => toUser(p.x, p.y)),
          word: centre(target.ocr.words[0]),
          crop: rect(toUser(target.crop.left, target.crop.top), toUser(target.crop.right, target.crop.bottom)),
        };
      };

      const near = (a, b, tolerance = .05) => Math.hypot(a.x - b.x, a.y - b.y) < tolerance;
      const compare = (a, b, label) => {
        check(near(a.note, b.note), `${label}: the note stays on the same spot`);
        check(a.noteAngle === b.noteAngle, `${label}: the note turns with the page`);
        check(a.pen.every((p, i) => near(p, b.pen[i])), `${label}: the pen stroke stays on the same spot`);
        check(a.marker.every((p, i) => near(p, b.marker[i])), `${label}: the highlighter stays on the same spot`);
        check(near(a.word, b.word), `${label}: an OCR word stays on the same spot`);
        check(Math.abs(a.crop.x - b.crop.x) < .1 && Math.abs(a.crop.y - b.crop.y) < .1
          && Math.abs(a.crop.w - b.crop.w) < .1 && Math.abs(a.crop.h - b.crop.h) < .1,
        `${label}: the crop keeps its region`);
      };

      let before = await measure(page);
      for (const delta of [90, 180, 270, -90, 180]) {
        rotatePage(page, delta);
        const after = await measure(page);
        compare(before, after, `${delta}°`);
        before = after;
      }
      check(page.rotate === 270, 'Five quarters add up to 270 degrees');

      // The real toolbar button, then undo.
      app.currentPageId = page.id;
      app.viewer.currentPageId = page.id;
      const beforeTurn = await measure(ws.pages[0]);
      app.turnCurrentPage(90);
      const afterTurn = await measure(ws.pages[0]);
      compare(beforeTurn, afterTurn, 'Toolbar turn');
      check(afterTurn.rotate === 0, 'The toolbar turns the page a quarter');
      app.ws.undo();
      const restored = await measure(ws.pages[0]);
      compare(beforeTurn, restored, 'Undo');
      check(restored.rotate === 270, 'Undo restores the page angle');
      return out;
    });
    result.push(...checks);

    if (errors.length) throw new Error(`Page errors: ${errors.join(' | ')}`);
  } finally {
    await browser.close();
    server.close();
  }
  for (const line of result) console.log('PASS', line);
  console.log(`\n${result.length} checks passed`);
})().catch((err) => { console.error('FAIL', err.message); process.exit(1); });
