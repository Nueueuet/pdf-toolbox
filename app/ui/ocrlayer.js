import { pageSize } from '../core/workspace.js';
import { totalQuarter, orderRows } from '../core/geometry.js';

/**
 * Turning about the top-left corner leaves the layer beside the page, so each
 * turn is followed by the shift that brings it back over it.
 */
const TURNS = {
  90: 'rotate(90deg) translateY(-100%)',
  180: 'rotate(180deg) translate(-100%, -100%)',
  270: 'rotate(270deg) translateX(-100%)',
};

/**
 * How a page's text layer is laid out.
 *
 * pdf.js writes its text spans in the page's own, unturned coordinates whatever
 * viewport it is handed. On a page carrying `/Rotate 270` — which is how a
 * landscape sheet is usually made to read upright — the words therefore sit at
 * right angles to the page as shown, and selecting does nothing over one part of
 * it and something wild over another, the words not being where they look to be.
 *
 * So the layer is sized in the page's own terms and turned as a whole, which is
 * what pdf.js's own viewer does with it.
 *
 * @param {object} page
 * @returns {{width: number, height: number, turn: string}} size in points, and
 *   the CSS that turns it
 */
export function textLayerBox(page) {
  const { w, h } = pageSize(page);
  const quarter = totalQuarter(page);
  const turned = quarter % 180 === 90;
  return { width: turned ? h : w, height: turned ? w : h, turn: TURNS[quarter] ?? '' };
}

/**
 * Makes each of pdf.js's text pieces as wide as the text it stands for.
 *
 * pdf.js stretches a piece to its width in the file by measuring the text at
 * the screen's resolution — font size times devicePixelRatio. The browser lays
 * the piece out at the plain font size, where a small font's letters are set
 * on whole pixels and come out narrower. On a display scaled to 150 % a line
 * ended two letters short of its ink, and so did its selection.
 *
 * Call before the layer is given recognised words: those are fitted by
 * measurement already.
 *
 * @param {HTMLElement} container a `.textlayer` element
 */
export function fitTextWidths(container) {
  const ratio = globalThis.devicePixelRatio || 1;
  if (ratio === 1) return;
  const ctx = (fitTextWidths.canvas ??= document.createElement('canvas')).getContext('2d');
  const widthAt = (text, px, family) => {
    ctx.font = `${px}px ${family}`;
    return ctx.measureText(text).width;
  };
  for (const span of container.querySelectorAll('span')) {
    const stretch = /scaleX\(([\d.]+)\)/.exec(span.style.transform);
    if (!stretch || !span.textContent) continue;
    const style = getComputedStyle(span);
    const px = parseFloat(style.fontSize);
    const laidOut = widthAt(span.textContent, px, style.fontFamily);
    const measured = widthAt(span.textContent, px * ratio, style.fontFamily) / ratio;
    if (laidOut > 0 && measured > 0) {
      span.style.transform = span.style.transform.replace(stretch[0], `scaleX(${(Number(stretch[1]) * measured) / laidOut})`);
    }
  }
}

/**
 * Puts recognised words into the same transparent text layer that carries a
 * page's real text.
 *
 * Without this, OCR results exist only in the exported file: the workspace would
 * show a scan you cannot select a word from, having just told you it recognised
 * every word on it. Once the spans are here, selecting and copying work the same
 * for recognised text as for text the PDF always had.
 */

/**
 * Puts the layer's spans into reading order: down the page, then across.
 *
 * A selection is a range over the DOM, so what you get when you drag across a
 * page is decided by the order the spans are in — not by where they sit. A PDF
 * stores its text in whatever order it was drawn, which for anything laid out in
 * columns or boxes is often nowhere near the order it is read in: on a tax form
 * here, the second run on the page sits at the very bottom of it, and a heading
 * is stored after the line beneath it.
 *
 * Left alone, that means dragging from the top of the page catches everything
 * while starting a few lines down quietly skips whatever the file happened to
 * store earlier. Sorting the spans fixes the selection without moving anything:
 * every one of them is absolutely positioned, so the page looks identical.
 *
 * @param {HTMLElement} container a `.textlayer` element
 */
export function sortIntoReadingOrder(container) {
  const spans = [...container.children].filter((el) => el.tagName === 'SPAN' && !el.classList.contains('endOfContent'));
  if (spans.length < 2) return;

  /*
   * Measured rather than read off the style.
   *
   * pdf.js writes `top` and `left` as percentages of the layer, not pixels, so
   * parsing them gives numbers in a unit that has nothing to do with the
   * tolerance below: a "4" meant for points became four per cent of the page,
   * about three lines' worth, and whole paragraphs were treated as one line and
   * ordered left to right. Every read happens before any write here, so the
   * browser settles the layout once for all of them.
   */
  const origin = container.getBoundingClientRect();
  const measured = spans.map((el, index) => {
    const box = el.getBoundingClientRect();
    return { el, index, mid: box.top + box.height / 2 - origin.top, left: box.left - origin.left, height: box.height };
  });

  // Lines are told apart by their middles, not their tops: a handwritten figure
  // is boxed twice as tall as the print beside it, so its top sits a line
  // higher while its middle is where the line is.
  const rows = orderRows(measured);

  /*
   * The line breaks are rebuilt rather than carried along.
   *
   * pdf.js marks the ends of lines with its own <br> elements, and those are
   * what put newlines into copied text. Moving the spans without them left every
   * break stranded at the top of the layer, so a page copied as one unbroken
   * paragraph. They are dropped and re-inserted wherever the sorted order steps
   * down to a new line.
   */
  for (const br of container.querySelectorAll('br')) br.remove();

  const tail = container.querySelector('.endOfContent');
  for (const [number, row] of rows.entries()) {
    if (number > 0) container.appendChild(document.createElement('br'));
    for (const { el } of row) container.appendChild(el);
  }
  // The marker pdf.js uses to extend a selection past the last span belongs at
  // the end, wherever it started.
  if (tail) container.appendChild(tail);
}

/**
 * A recognised word's place in the page's own, unturned coordinates.
 *
 * Recognition reads the page as it is shown, so its boxes are fractions of that.
 * The text layer they join is laid out the way the page is written and turned as
 * a whole — which is the only way pdf.js's own words can be put on a page that
 * carries a rotation. So a word has to be turned back before it is placed.
 *
 * @param {{x: number, y: number, w: number, h: number}} word as shown
 * @param {number} quarter 0, 90, 180 or 270
 */
export function unturnWord(word, quarter) {
  if (quarter === 90) return { x: word.y, y: 1 - word.x - word.w, w: word.h, h: word.w };
  if (quarter === 180) return { x: 1 - word.x - word.w, y: 1 - word.y - word.h, w: word.w, h: word.h };
  if (quarter === 270) return { x: 1 - word.y - word.h, y: word.x, w: word.h, h: word.w };
  return { x: word.x, y: word.y, w: word.w, h: word.h };
}

/**
 * One recognised line as the words it holds.
 *
 * Recognition reports a line as a single box with its text, so marking a word
 * inside it would mean marking the whole line. Each word gets its share of the
 * box in proportion to its letters, and carries the space that follows it, so a
 * selection copied out reads as words rather than run together.
 */
function splitWords(line) {
  const text = String(line.text ?? '').trim();
  if (!text) return [];
  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return [{ text, x: line.x, y: line.y, w: line.w, h: line.h }];

  /*
   * Each word's share of the line by how wide it actually sets, not by how many
   * letters it has: "Baumanagement" is twice the box "und" needs, and an equal
   * share per letter put every word after it too far to the left — which is
   * exactly where a selection then ended.
   */
  const ctx = (splitWords.canvas ??= document.createElement('canvas')).getContext('2d');
  ctx.font = '100px sans-serif';
  const widths = parts.map((part) => ctx.measureText(part).width || part.length);
  const total = widths.reduce((sum, width) => sum + width, 0) || 1;

  let used = 0;
  return parts.map((part, index) => {
    const share = widths[index] / total;
    const token = {
      text: part + (index < parts.length - 1 ? ' ' : ''),
      x: line.x + line.w * used,
      y: line.y,
      w: line.w * share,
      h: line.h,
    };
    used += share;
    return token;
  });
}

/**
 * @param {HTMLElement} container a `.textlayer` element, laid out in page points
 * @param {object} page
 * @param {number} displayWidth page width in points, as shown
 * @param {number} displayHeight page height in points, as shown
 * @param {number} [quarter] how far the page is turned to be shown
 */
export function appendOcrText(container, page, displayWidth, displayHeight, quarter = 0, fontFamily = '') {
  const words = page.ocr?.words ?? [];
  if (words.length === 0) return 0;

  // The layer's own space: the page as written, which is the other way round
  // from how it is shown when it is turned a quarter.
  const turned = quarter % 180 === 90;
  const layerWidth = turned ? displayHeight : displayWidth;
  const layerHeight = turned ? displayWidth : displayHeight;

  // One box per word, in reading order, so that a selection copied out runs the
  // way the page reads rather than the way the recogniser stored it.
  const tokens = [];
  for (const line of words) {
    if (!line.text?.trim()) continue;
    for (const token of splitWords(line)) tokens.push(token);
  }
  if (tokens.length === 0) return 0;

  const rows = orderRows(tokens.map((token) => ({
    token, left: token.x, mid: token.y + token.h / 2, height: token.h,
  })));

  /*
   * Widths are measured with a canvas, not by laying the words out: the layer
   * can then be built away from the page and swapped in whole. Built into the
   * page instead, it was empty for as long as the build took, and on a slow
   * document that is long enough to lose the selection somebody is making.
   */
  const ctx = (appendOcrText.canvas ??= document.createElement('canvas')).getContext('2d');
  const family = fontFamily || 'sans-serif';
  let placed = 0;

  for (const [row, words2] of rows.entries()) {
    if (row > 0) container.appendChild(document.createElement('br'));
    for (const { token } of words2) {
      const at = unturnWord(token, quarter);

      const span = document.createElement('span');
      span.className = 'ocrword';
      span.textContent = token.text;
      span.style.left = `${at.x * layerWidth}px`;
      span.style.top = `${at.y * layerHeight}px`;
      // Font size follows the recognised box height, so a selection highlight
      // covers the ink rather than floating above or below it.
      const size = Math.max(1, at.h * layerHeight);
      span.style.fontSize = `${size}px`;

      ctx.font = `${size}px ${family}`;
      const natural = ctx.measureText(token.text).width;
      const want = at.w * layerWidth;
      if (natural > 0) span.style.transform = `scaleX(${want / natural})`;

      container.appendChild(span);
      placed += 1;
    }
  }

  return placed;
}

/** Recognised words as readable lines, for copying whole pages at once. */
export function ocrLines(page) {
  const words = (page.ocr?.words ?? []).filter((w) => w.text?.trim());
  return orderRows(words.map((w, index) => ({ text: w.text, index, left: w.x, mid: w.y + w.h / 2, height: w.h })))
    .map((row) => row.map((w) => w.text).join(' '));
}
