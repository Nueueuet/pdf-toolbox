import { renderPageCanvas } from './render.js';
import { pageSize } from './workspace.js';

/**
 * What counts as blank.
 *
 * `colour` – a page carrying nothing but one even colour, whatever that colour
 * is: white, black, grey or a solid blue cover. This is the default, because a
 * blank page that comes back from a scanner or a merge is not always white.
 *
 * `white` – the same, but only when the page colour is white or almost white.
 * A coloured page stays even when it is perfectly even, which is what someone
 * sorting a document with coloured dividers wants.
 */
export const BLANK_MODES = [
  { value: 'colour', label: 'Any single colour' },
  { value: 'white', label: 'White or almost white' },
];

/** Scan and JPEG noise stays within this many levels of the page's own colour. */
const NOISE = 8;

/** The lightest a colour may be called "almost white". */
export const WHITE_FLOOR = 220;

/**
 * What separates a mark from a speck of dust: an island of deviating pixels is
 * content once it is this big, or once it is this long in either direction — a
 * hairline, a rule, a letter stroke. Smaller islands are dismissed, otherwise a
 * single fleck on a scanned sheet would keep the page.
 */
const MARK_AREA = 16;
const MARK_SPAN = 10;

/** The value halfway through a colour-channel histogram. */
function median(histogram, count) {
  let seen = 0;
  for (let value = 0; value < 256; value++) {
    seen += histogram[value];
    if (seen * 2 >= count) return value;
  }
  return 255;
}

/**
 * Decides from the pixels alone whether a rendered page is blank.
 *
 * Kept apart from rendering so that it can be checked without a browser.
 *
 * @param {Uint8ClampedArray} data RGBA bytes of the page, as `getImageData` gives them
 * @param {number} width
 * @param {number} height
 * @returns {{blank: boolean, colour: number[], inkShare: number}}
 */
export function classifyPixels(data, width, height) {
  const total = width * height;
  const channels = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];

  // The page's colour is the median of each channel: the paper, not the print.
  // Text or a picture never covers more than half a page, so it cannot shift it.
  for (let pos = 0, i = 0; pos < total; pos++, i += 4) {
    const alpha = data[i + 3] / 255;
    if (alpha === 1) {
      channels[0][data[i]]++; channels[1][data[i + 1]]++; channels[2][data[i + 2]]++;
    } else {
      // Composited over white, the way the viewer shows a transparent page.
      channels[0][Math.round(255 - (255 - data[i]) * alpha)]++;
      channels[1][Math.round(255 - (255 - data[i + 1]) * alpha)]++;
      channels[2][Math.round(255 - (255 - data[i + 2]) * alpha)]++;
    }
  }
  const colour = channels.map((histogram) => median(histogram, total));

  // Pixels that are not the page colour. Noise is expected; dust and specks are
  // sifted out below, so a page is only content when the deviating pixels form a
  // shape.
  const ink = new Uint8Array(total);
  let inkCount = 0;
  for (let pos = 0, i = 0; pos < total; pos++, i += 4) {
    const alpha = data[i + 3] / 255;
    const r = alpha === 1 ? data[i] : 255 - (255 - data[i]) * alpha;
    const g = alpha === 1 ? data[i + 1] : 255 - (255 - data[i + 1]) * alpha;
    const b = alpha === 1 ? data[i + 2] : 255 - (255 - data[i + 2]) * alpha;
    const far = Math.max(Math.abs(r - colour[0]), Math.abs(g - colour[1]), Math.abs(b - colour[2]));
    if (far > NOISE) {
      ink[pos] = 1;
      inkCount++;
    }
  }
  if (inkCount === 0) return { blank: true, colour, inkShare: 0 };

  // Islands of deviating pixels. Speck-sized ones are noise on the paper; a mark
  // is a real shape, so it must be either large enough or long enough.
  const seen = new Uint8Array(total);
  const stack = new Uint32Array(1024);
  for (let start = 0; start < total; start++) {
    if (!ink[start] || seen[start]) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    let area = 0;
    let minX = width, maxX = -1, minY = height, maxY = -1;
    while (top > 0) {
      const pos = stack[--top];
      const x = pos % width;
      const y = (pos - x) / width;
      area++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (area >= MARK_AREA || maxX - minX + 1 >= MARK_SPAN || maxY - minY + 1 >= MARK_SPAN) {
        return { blank: false, colour, inkShare: inkCount / total };
      }
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const next = ny * width + nx;
          if (!ink[next] || seen[next]) continue;
          seen[next] = 1;
          stack[top++] = next;
        }
      }
    }
  }
  return { blank: true, colour, inkShare: inkCount / total };
}

/** True when the page's own colour is white or close enough to pass for it. */
export function isWhiteColour(colour) {
  return colour[0] >= WHITE_FLOOR && colour[1] >= WHITE_FLOOR && colour[2] >= WHITE_FLOOR;
}

/**
 * Conservative detection: keep any page carrying text, entries, or visible marks.
 *
 * @param {object} ws
 * @param {object} page
 * @param {{mode?: 'colour'|'white'}} opts
 */
export async function isBlankPage(ws, page, { mode = 'colour' } = {}) {
  if (page.annots.length || page.ocr?.words?.length) return false;
  // A background colour was put there on purpose; that is not an empty page.
  if (page.bg && page.bg.mode !== 'none') return false;
  const source = ws.source(page);
  if (source?.kind === 'pdf') {
    const pdfPage = await source.doc.getPage(page.srcIndex + 1);
    const text = await pdfPage.getTextContent();
    if (text.items.some(item => item.str?.trim())) return false;
    const annotations = await pdfPage.getAnnotations({ intent: 'display' });
    if (annotations.some(a => String(a.fieldValue ?? '').trim()
      || a.contentsObj?.str?.trim() || a.contents?.trim())) return false;
  }
  const size = pageSize(page);
  const scale = Math.min(1.5, 1800 / Math.max(size.w, size.h));
  const { canvas } = await renderPageCanvas(ws, page, { scale, intent: 'display' });
  try {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const verdict = classifyPixels(data, canvas.width, canvas.height);
    return verdict.blank && (mode !== 'white' || isWhiteColour(verdict.colour));
  } finally { canvas.width = canvas.height = 0; }
}

/** Scan only the chosen range and never return a stale deletion plan. */
export async function findBlankPages(ws, pages, { mode = 'colour', onProgress } = {}) {
  const original = JSON.stringify(ws.pages);
  const history = ws.history.at(-1);
  const blank = [];
  for (const [i, page] of pages.entries()) {
    onProgress?.(i / pages.length, `Checking page ${ws.indexOf(page.id) + 1}…`);
    if (await isBlankPage(ws, page, { mode })) blank.push(page);
  }
  if (JSON.stringify(ws.pages) !== original || ws.history.at(-1) !== history) {
    throw new Error('The document changed while checking. Please try again.');
  }
  onProgress?.(1);
  return blank;
}
