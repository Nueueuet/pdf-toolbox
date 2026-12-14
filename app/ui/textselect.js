/**
 * Selecting text on a page, including the parts of a page that are not text.
 *
 * A PDF's words are a scattering of absolutely positioned pieces, and most of a
 * page is the space between them: margins, column gutters, the inside of a
 * table, the gap after a short line. Pressing there gives the browser no word to
 * anchor to, so it anchors in the layer itself â€” at a position *between* two of
 * its children â€” and drags the selection through the pieces in the order the
 * file happens to store them. On a form laid out in columns, a drag across two
 * lines came back with half the page, jumbled.
 *
 * So a press that lands on nothing is answered here instead: the nearest word is
 * found, then the nearest gap between two of its letters, and the selection is
 * made and extended by hand from there. A press that lands on a word is left to
 * the browser, which does that part exactly right â€” including double-click to
 * take a word and triple-click to take a line.
 *
 * The stylesheet does its half by making the layer itself unselectable while
 * leaving its words selectable, so there is no longer anything in the gaps for a
 * stray press to catch hold of.
 */

import { orderRows } from '../core/geometry.js';

/** How much more a line above or below counts than a column to the side. */
const LINE_WEIGHT = 4;

/**
 * True for a run written at an angle â€” a watermark, a label up a margin.
 *
 * Such a run is skipped when looking for the word nearest a press, because the
 * rectangle it reports is not the shape it occupies. "unverbindlicher
 * Einzelblattausdruck" set corner to corner across a form reports a box 516 by
 * 516 on a page 595 wide: nearest to every point on the page, and the answer to
 * every press in every margin. The browser knows better â€” it hit-tests the
 * turned shape itself â€” so a press that really is on the watermark still lands
 * there and is handled the ordinary way.
 */
function isTurned(span) {
  const angle = /rotate\((-?[\d.]+)deg\)/.exec(span.style.transform ?? '');
  return Boolean(angle) && Math.abs(Number(angle[1])) > 1;
}

/**
 * The word nearest a point.
 *
 * @param {HTMLElement} layer a `.textlayer`
 * @returns {HTMLElement|null}
 */
function nearestWord(layer, x, y) {
  let best = null;
  // Spans sit inside a source box (the PDF's own text, the recognised text),
  // not directly in the layer, so they are looked up as descendants.
  for (const span of layer.querySelectorAll('span')) {
    if (span.classList.contains('endOfContent')) continue;
    if (!span.firstChild || span.firstChild.nodeType !== Node.TEXT_NODE) continue;
    if (isTurned(span)) continue;
    const box = span.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;

    const dx = x < box.left ? box.left - x : Math.max(0, x - box.right);
    const dy = y < box.top ? box.top - y : Math.max(0, y - box.bottom);
    /*
     * Pressing in the gutter between two columns, the word meant is the one on
     * the same line as the pointer â€” not the nearer one a line above.
     */
    const distance = dy * LINE_WEIGHT + dx;
    if (!best || distance < best.distance) best = { span, distance };
  }
  return best?.span ?? null;
}

/**
 * The recognised word on the pointer's line, nearest to it sideways.
 *
 * Recognition boxes overlap — a tall one round a stamp or a figure can sit over
 * the words beside it — so plain hit-testing picks whichever happens to be on
 * top. Taking the line first and the sideways distance second keeps a drag on
 * the line it started on.
 *
 * @param {HTMLElement} layer a `.textlayer`
 */
function wordOnLine(layer, x, y) {
  let containing = null;
  let nearest = null;
  for (const span of layer.querySelectorAll('.ocrword')) {
    if (!span.firstChild) continue;
    const box = span.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    const dy = Math.abs(y - (box.top + box.height / 2));
    if (dy > Math.max(12, box.height * 0.6)) continue;

    if (x >= box.left && x <= box.right) {
      // Of two boxes under the pointer, the tighter one is the word: the other
      // is a tall block that happens to enclose it.
      const area = box.width * box.height;
      if (!containing || area < containing.area) containing = { span, area };
      continue;
    }
    const dx = x < box.left ? box.left - x : x - box.right;
    if (!nearest || dx < nearest.dx) nearest = { span, dx };
  }
  return containing?.span ?? nearest?.span ?? null;
}

/**
 * The measured widths of a recognised word's characters.
 *
 * @returns {{widths: number[], total: number}}
 */
function ocrMetrics(span) {
  const style = getComputedStyle(span);
  const ctx = (ocrMetrics.canvas ??= document.createElement('canvas')).getContext('2d');
  ctx.font = `${parseFloat(style.fontSize)}px ${style.fontFamily}`;
  const widths = [];
  let total = 0;
  for (const ch of span.textContent) {
    const width = ctx.measureText(ch).width;
    widths.push(width);
    total += width;
  }
  return { widths, total: total || 1 };
}

/**
 * Where a caret belongs in a recognised word for a given x.
 *
 * Measured, not asked of the browser: a recognised word's box is stretched over
 * its ink, and the browser's caret arithmetic inside such a box comes back with
 * the same position wherever it is asked. Character widths at the word's own
 * font size give a position that follows the letters.
 *
 * @returns {number} offset in the word's text
 */
function ocrCaret(span, clientX) {
  const text = span.textContent;
  const box = span.getBoundingClientRect();
  if (!text) return 0;
  const { widths, total } = ocrMetrics(span);

  const want = Math.min(Math.max(clientX - box.left, 0), box.width);
  let run = 0;
  for (let index = 0; index < widths.length; index++) {
    if (want < ((run + widths[index] / 2) / total) * box.width) return index;
    run += widths[index];
  }
  return widths.length;
}

/**
 * The box that the characters between two offsets of a recognised word occupy.
 *
 * The selection bar is drawn from this rather than from the browser's rectangle
 * for the range: inside a stretched word that rectangle is the whole word at
 * best and nonsense at worst, so a bar ended somewhere other than the letters
 * that were marked.
 */
function ocrPiece(span, start, end) {
  const box = span.getBoundingClientRect();
  const { widths, total } = ocrMetrics(span);
  const before = widths.slice(0, start).reduce((sum, width) => sum + width, 0);
  const inside = widths.slice(start, end).reduce((sum, width) => sum + width, 0);
  return {
    left: box.left + (before / total) * box.width,
    right: box.left + ((before + inside) / total) * box.width,
    top: box.top,
    bottom: box.bottom,
  };
}

/**
 * Where in a word a caret belongs for a given x.
 *
 * Measured letter by letter rather than asked of the browser: asked, it answers
 * for the point given, and the point given is in the empty space this is here to
 * get out of â€” it comes back with a position between two children of the layer,
 * which is the very thing that makes a selection run away.
 *
 * @returns {{node: Text, offset: number}}
 */
function offsetInWord(span, x) {
  const node = span.firstChild;
  const text = node.nodeValue ?? '';
  const range = document.createRange();
  let best = { offset: 0, distance: Infinity };

  for (let offset = 0; offset <= text.length; offset++) {
    range.setStart(node, offset);
    range.setEnd(node, offset);
    const rect = range.getBoundingClientRect();
    // A collapsed range at the very end of a text node can report nothing; the
    // end of the word is then as good a place as the measurement would give.
    const at = rect.width === 0 && rect.height === 0 && offset > 0
      ? span.getBoundingClientRect().right
      : rect.left;
    const distance = Math.abs(at - x);
    if (distance < best.distance) best = { offset, distance };
  }
  return { node, offset: best.offset };
}

/**
 * A text position for a point, whether or not the point is over a word.
 *
 * @param {HTMLElement} layer
 * @returns {{node: Text, offset: number}|null}
 */
export function textPositionAt(layer, x, y) {
  const span = nearestWord(layer, x, y);
  if (!span) return null;
  return offsetInWord(span, x);
}

/** Widest gap, in line heights, still filled in as the space between two words. */
const WORD_GAP = 0.7;

/**
 * The bars to draw for a selection: one per stretch of selected text on a line.
 *
 * The browser's own highlight is a box per piece, as tall as the piece's font
 * and drawn translucent â€” so on a page of pieces, lines overlap into darker
 * bands and a tall handwritten figure covers its neighbours. Here the pieces of
 * a line are joined across word spaces (not across a column gutter), and where
 * two lines meet or overlap, both end at the middle between them.
 *
 * @param {{left: number, right: number, top: number, bottom: number}[]} pieces
 * @returns {{left: number, right: number, top: number, bottom: number}[]}
 */
export function selectionBars(pieces) {
  const rows = orderRows(pieces.map((p, index) => ({ ...p, index, mid: (p.top + p.bottom) / 2, height: p.bottom - p.top })))
    .map((row) => {
      const bars = [];
      for (const { left, right, top, bottom } of row) {
        const last = bars.at(-1);
        if (last && left - last.right <= WORD_GAP * Math.min(bottom - top, last.bottom - last.top)) {
          last.right = Math.max(last.right, right);
          last.top = Math.min(last.top, top);
          last.bottom = Math.max(last.bottom, bottom);
        } else bars.push({ left, right, top, bottom });
      }
      return bars;
    });

  rows.forEach((row, number) => {
    for (const above of row) {
      for (const below of rows[number + 1] ?? []) {
        if (above.left >= below.right || below.left >= above.right) continue;
        const height = Math.min(above.bottom - above.top, below.bottom - below.top);
        if (below.top - above.bottom < WORD_GAP * height) above.bottom = below.top = (above.bottom + below.top) / 2;
      }
    }
  });
  return rows.flat();
}

/** Redraws the selection as bars over the pages it runs through. */
function paintSelection() {
  for (const old of document.querySelectorAll('.selmark')) old.remove();
  const selection = window.getSelection();
  if (!selection.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const part = document.createRange();

  for (const layer of document.querySelectorAll('.textlayer')) {
    if (!range.intersectsNode(layer)) continue;
    const host = layer.parentElement.getBoundingClientRect();
    if (!host.width || !host.height) continue;

    const pieces = [];
    for (const span of layer.querySelectorAll('span')) {
      /*
       * Turned runs are drawn too: on a page carrying /Rotate 270 pdf.js turns
       * every word by a quarter, and skipping those left a page whose text could
       * be selected and copied but never showed a selection. The bar comes from
       * the range's own rectangle, which is upright however the word is set;
       * only looking for the nearest word has to leave turned runs aside.
       */
      if (!span.firstChild || !range.intersectsNode(span)) continue;
      part.selectNodeContents(span);
      const fromStart = range.compareBoundaryPoints(Range.START_TO_START, part) <= 0;
      const toEnd = range.compareBoundaryPoints(Range.END_TO_END, part) >= 0;
      if (!fromStart) part.setStart(range.startContainer, range.startOffset);
      if (!toEnd) part.setEnd(range.endContainer, range.endOffset);
      if (!part.toString().trim()) continue;
      let piece;
      if (span.classList.contains('ocrword') && span.firstChild) {
        // Measured from the letters, not from the browser's rectangle for the
        // range: see ocrPiece.
        const start = fromStart ? 0 : part.startOffset;
        const end = toEnd ? (span.firstChild.nodeValue?.length ?? 0) : part.endOffset;
        piece = ocrPiece(span, start, end);
      } else {
        const { left, right, top, bottom } = part.getBoundingClientRect();
        piece = { left, right, top, bottom };
      }
      if (piece.right - piece.left > 0.5) pieces.push(piece);
    }

    // In fractions of the page, so the bars stay put through zoom and scroll.
    for (const bar of selectionBars(pieces)) {
      const mark = document.createElement('div');
      mark.className = 'selmark';
      mark.style.left = `${((bar.left - host.left) / host.width) * 100}%`;
      mark.style.top = `${((bar.top - host.top) / host.height) * 100}%`;
      mark.style.width = `${((bar.right - bar.left) / host.width) * 100}%`;
      mark.style.height = `${((bar.bottom - bar.top) / host.height) * 100}%`;
      layer.parentElement.appendChild(mark);
    }
  }
}

let paintQueued = false;
document.addEventListener('selectionchange', () => {
  if (paintQueued) return;
  paintQueued = true;
  requestAnimationFrame(() => { paintQueued = false; paintSelection(); });
});

/**
 * Makes dragging across a page select the words dragged across.
 *
 * @param {HTMLElement} root the element the pages live in
 * @returns {() => void} stops listening
 */
export function wireTextSelection(root) {
  let dragging = null;

  const layerAt = (x, y) => {
    const under = document.elementFromPoint(x, y);
    return under?.closest?.('.textlayer') ?? null;
  };

  const onPointerDown = (event) => {
    if (event.button !== 0) return;
    const layer = event.target.closest?.('.textlayer');
    if (!layer) return;

    layer.classList.add('is-selecting');

    /*
     * Recognised words are laid over their ink with a stretched box, and the
     * browser's own caret arithmetic does not survive that stretch: a drag over
     * one selects nothing. Whole words are taken here instead — which is what
     * marking recognised text means in practice — while double- and triple-click
     * stay with the browser, which takes a word or a line correctly.
     */
    const word = event.target.closest?.('span');
    if (word?.classList?.contains('ocrword') && event.detail < 2) {
      const layerOfWord = word.closest('.textlayer');
      const start = wordOnLine(layerOfWord, event.clientX, event.clientY) ?? word;
      const node = start.firstChild;
      if (!node) return;
      const offset = ocrCaret(start, event.clientX);
      window.getSelection().setBaseAndExtent(node, offset, node, offset);
      dragging = { layer, ocr: { span: start, offset } };
      return;
    }

    // On a word, the browser's own handling is better than anything here.
    if (event.target !== layer) return;

    const from = textPositionAt(layer, event.clientX, event.clientY);
    if (!from) return;

    // Stops the browser putting its own anchor between two children of the
    // layer, which is where a run-away selection comes from.
    event.preventDefault();
    window.getSelection().setBaseAndExtent(from.node, from.offset, from.node, from.offset);
    dragging = { layer, from };
  };

  const onPointerMove = (event) => {
    if (!dragging) return;
    // A release outside the browser can be missed. Never keep dragging a
    // selection (and triggering browser auto-scroll) after the button is up.
    if (!(event.buttons & 1)) { onPointerUp(); return; }
    // Dragging off the page keeps the last page dragged on, so the selection
    // grows to the edge rather than stopping dead at it.
    const layer = layerAt(event.clientX, event.clientY) ?? dragging.layer;

    if (dragging.ocr) {
      const base = dragging.ocr.span.closest('.textlayer');
      const target = wordOnLine(base, event.clientX, event.clientY) ?? dragging.ocr.span;
      const words = [...(target.closest('.textlayer') ?? layer).querySelectorAll('.ocrword')];
      const from = words.indexOf(dragging.ocr.span);
      const to = words.indexOf(target);
      if (from < 0 || to < 0) return;
      const offset = ocrCaret(target, event.clientX);
      const forward = to >= from;
      const start = (forward ? dragging.ocr.span : target).firstChild;
      const end = (forward ? target : dragging.ocr.span).firstChild;
      if (!start || !end) return;
      event.preventDefault();
      window.getSelection().setBaseAndExtent(
        start, forward ? dragging.ocr.offset : offset,
        end, forward ? offset : dragging.ocr.offset,
      );
      return;
    }

    const to = textPositionAt(layer, event.clientX, event.clientY);
    if (!to) return;
    event.preventDefault();
    const { from } = dragging;
    window.getSelection().setBaseAndExtent(from.node, from.offset, to.node, to.offset);
  };

  const onPointerUp = () => {
    dragging = null;
    for (const layer of root.querySelectorAll('.textlayer.is-selecting')) {
      layer.classList.remove('is-selecting');
    }
  };

  /*
   * A recognised word takes its selection from the handlers below, and the
   * browser's own would overwrite it — its caret lands at the start of the
   * stretched box wherever the press was. Cancelling mousedown keeps the
   * browser out of it while leaving double-click (detail 2) alone, which is
   * still the best way to take a whole word.
   */
  const onMouseDown = (event) => {
    if (event.button !== 0 || event.detail >= 2) return;
    if (event.target.closest?.('.ocrword')) event.preventDefault();
  };

  /*
   * Double-click takes the whole recognised word. Done here rather than left to
   * the browser because the press that starts it is cancelled above, and the
   * browser's word selection would otherwise never run over these boxes.
   */
  const onDoubleClick = (event) => {
    const word = event.target.closest?.('.ocrword');
    if (!word) return;
    const node = word.firstChild;
    if (!node) return;
    event.preventDefault();
    window.getSelection().setBaseAndExtent(node, 0, node, node.nodeValue?.length ?? 0);
  };

  root.addEventListener('pointerdown', onPointerDown);
  root.addEventListener('mousedown', onMouseDown);
  root.addEventListener('dblclick', onDoubleClick);
  document.addEventListener('pointermove', onPointerMove);
  document.addEventListener('pointerup', onPointerUp);
  document.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('blur', onPointerUp);

  return () => {
    root.removeEventListener('pointerdown', onPointerDown);
    root.removeEventListener('mousedown', onMouseDown);
    root.removeEventListener('dblclick', onDoubleClick);
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerup', onPointerUp);
    document.removeEventListener('pointercancel', onPointerUp);
    window.removeEventListener('blur', onPointerUp);
  };
}

