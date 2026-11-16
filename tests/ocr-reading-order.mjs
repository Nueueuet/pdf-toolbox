/*
 * Selection order of a text layer: lines top to bottom, each left to right —
 * also where handwriting is boxed taller than the print on its line.
 *
 *   node ocr-reading-order.mjs [ocr-real-scan.json page]   prints that page's lines
 */
import assert from 'node:assert';
import fs from 'node:fs';
import { orderRows } from '../app/core/geometry.js';

const box = (text, left, top, height, index) => ({ text, left, mid: top + height / 2, height, index });
const read = (items) => orderRows(items).map((row) => row.map((i) => i.text).join(' | '));

// Two print lines 14 apart; the handwritten "inkl." is 26 tall and starts above the first.
assert.deepStrictEqual(read([
  box('inkl.', 300, 92, 26, 0),
  box('Zu Pos. 111.101.', 50, 114, 10, 1),
  box('per Mt', 200, 100, 10, 2),
  box('W', 150, 101, 10, 3),
  box('Gesamte Einrichtung.', 50, 100, 10, 4),
]), ['Gesamte Einrichtung. | W | per Mt | inkl.', 'Zu Pos. 111.101.']);
console.log('PASS reading order');

const [file, page] = process.argv.slice(2);
if (file) {
  const words = JSON.parse(fs.readFileSync(file, 'utf8')).find((p) => p.page === Number(page)).words;
  // 842 pt: an A4 page, so heights are in the units the viewer measures in.
  console.log(read(words.map((w, index) => box(w.text, w.x * 595, w.y * 842, w.h * 842, index))).join('\n'));
}

// Selection bars: words of a line join, a column gutter stays open, and a tall
// handwritten box is cut where the next line begins instead of covering it.
globalThis.document = { addEventListener() {} };
const { selectionBars } = await import('../app/ui/textselect.js');
const bars = selectionBars([
  { left: 50, right: 90, top: 100, bottom: 110 }, { left: 93, right: 150, top: 100, bottom: 110 },
  { left: 300, right: 340, top: 92, bottom: 122 },
  { left: 50, right: 140, top: 113, bottom: 123 }, { left: 310, right: 330, top: 114, bottom: 124 },
]);
assert.deepStrictEqual(bars, [
  { left: 50, right: 150, top: 100, bottom: 111.5 }, { left: 300, right: 340, top: 92, bottom: 118 },
  { left: 50, right: 140, top: 111.5, bottom: 123 }, { left: 310, right: 330, top: 118, bottom: 124 },
]);
console.log('PASS selection bars');
