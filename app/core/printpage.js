/**
 * Printing at the sheet's own size.
 *
 * The browser's print dialog takes its paper sizes from the printer, not from
 * the file being printed, so a sheet in an unusual size is fitted onto whatever
 * paper the printer happens to offer — and a custom size is not even in the
 * list. A page of HTML can say how big its paper is (CSS `@page`), and the
 * dialog then opens with exactly that size chosen. No browser does the same for
 * a PDF, so the arranged sheets are drawn once, as sharp images, and printed
 * from such a page instead of being handed over as a PDF.
 */
import { h } from '../util/dom.js';
import { openDocument } from './pdfjs.js';
import { PAPER_FORMATS } from './paper.js';

/** The sharpest a sheet is ever drawn, however small it is. */
const MAX_DPI = 600;

/** Enough for one page, low enough that a browser can still hold the canvas. */
const MAX_PAGE_PIXELS = 24e6;

/** Shared between all pages of one job, so a thick document cannot fill memory. */
const TOTAL_PIXELS = 300e6;

const MM_PER_POINT = 25.4 / 72;
const toMillimetres = (points) => points * MM_PER_POINT;
const round = (value) => Math.round(value * 100) / 100;

/** The standard formats in millimetres, so a nearly-A4 sheet can be called A4. */
const STANDARD_SIZES = Object.values(PAPER_FORMATS).map(([width, height]) => [width * MM_PER_POINT, height * MM_PER_POINT]);

/**
 * A sheet within a millimetre of a standard format is that format.
 *
 * Printing a 209.99 by 297.00 mm page would otherwise ask the printer for a
 * custom size it has never heard of, when the sheet is simply A4.
 */
export function snapToStandard(width, height) {
  for (const [standardWidth, standardHeight] of STANDARD_SIZES) {
    const upright = Math.abs(width - standardWidth) < 1 && Math.abs(height - standardHeight) < 1;
    const turned = Math.abs(width - standardHeight) < 1 && Math.abs(height - standardWidth) < 1;
    if (upright || turned) {
      return width > height ? [standardHeight, standardWidth] : [standardWidth, standardHeight];
    }
  }
  return [width, height];
}

/**
 * An HTML page that prints each sheet at its own size.
 *
 * @param {{url: string, width: number, height: number}[]} sheets sizes in millimetres
 */
export function printPageHtml(sheets) {
  const names = new Map();
  const rules = [];
  const sizes = [];
  for (const sheet of sheets) {
    const width = round(sheet.width);
    const height = round(sheet.height);
    const key = `${width}x${height}`;
    if (!names.has(key)) {
      const name = `size${names.size}`;
      names.set(key, name);
      rules.push(`@page ${name} { size: ${width}mm ${height}mm; margin: 0; }`,
        `.${name} { page: ${name}; width: ${width}mm; height: ${height}mm; }`);
    }
    sizes.push(key);
  }
  const body = sheets.map((sheet, index) =>
    `<div class="sheet ${names.get(sizes[index])}"><img src="${sheet.url}" alt=""></div>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Print</title><style>
html, body { margin: 0; padding: 0; background: #fff; }
${rules.join('\n')}
.sheet { display: block; overflow: hidden; break-after: page; page-break-after: always; }
.sheet:last-child { break-after: auto; page-break-after: auto; }
.sheet img { display: block; width: 100%; height: 100%; }
</style></head><body>${body}</body></html>`;
}

/**
 * Draws every page of an arranged print PDF and writes the page that prints it.
 *
 * @param {Uint8Array} bytes the print PDF, sheets already arranged
 * @param {{dpi?: number|null, grayscale?: boolean}} opts
 */
export async function buildPrintDocument(bytes, { dpi = null, grayscale = false, onProgress } = {}) {
  const doc = await openDocument(bytes.slice());
  const sheets = [];
  try {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const view = page.getViewport({ scale: 1 });
      pages.push({ page, width: view.width, height: view.height });
    }
    // One resolution for the whole job: it has to suit the largest sheet and
    // still leave room for the others.
    const totalArea = pages.reduce((sum, p) => sum + (p.width / 72) * (p.height / 72), 0);
    for (const [index, entry] of pages.entries()) {
      onProgress?.(index / pages.length, `Drawing page ${index + 1} of ${pages.length}…`);
      const area = (entry.width / 72) * (entry.height / 72);
      const suited = Math.min(MAX_DPI, dpi ?? MAX_DPI,
        Math.sqrt(MAX_PAGE_PIXELS / area), Math.sqrt(TOTAL_PIXELS / totalArea));
      const scale = Math.max(24, suited) / 72;
      const viewport = entry.page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      const ctx = canvas.getContext('2d');
      await entry.page.render({ canvasContext: ctx, viewport, intent: 'print' }).promise;
      if (grayscale) {
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < image.data.length; i += 4) {
          const gray = Math.round(.2126 * image.data[i] + .7152 * image.data[i + 1] + .0722 * image.data[i + 2]);
          image.data[i] = image.data[i + 1] = image.data[i + 2] = gray;
        }
        ctx.putImageData(image, 0, 0);
      }
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      canvas.width = canvas.height = 0;
      if (!blob) throw new Error('Could not draw this page for printing.');
      const [width, height] = snapToStandard(toMillimetres(entry.width), toMillimetres(entry.height));
      sheets.push({
        url: URL.createObjectURL(blob),
        width,
        height,
      });
    }
    onProgress?.(1);
    return { html: printPageHtml(sheets), sheets };
  } catch (err) {
    for (const sheet of sheets) URL.revokeObjectURL(sheet.url);
    throw err;
  } finally { await doc.destroy(); }
}

/**
 * Hands the drawn sheets to the browser's print dialog.
 *
 * The frame must stay alive while the dialog holds the document; taking it away
 * straight after `print()` leaves the dialog printing from nothing.
 *
 * @param {Uint8Array} bytes the arranged print PDF
 * @param {{dpi?: number|null, grayscale?: boolean, send?: (frame: HTMLIFrameElement) => void}} opts
 */
export async function printAtPageSize(bytes, { dpi = null, grayscale = false, onProgress, send = (frame) => frame.contentWindow.print() } = {}) {
  const { html, sheets } = await buildPrintDocument(bytes, { dpi, grayscale, onProgress });
  const frame = h('iframe.printframe', { 'aria-hidden': 'true', srcdoc: html });
  const loaded = new Promise((resolve, reject) => {
    frame.addEventListener('load', resolve, { once: true });
    frame.addEventListener('error', () => reject(new Error('The print page could not be built.')), { once: true });
  });
  document.body.appendChild(frame);
  const dispose = () => {
    frame.remove();
    for (const sheet of sheets) URL.revokeObjectURL(sheet.url);
  };
  try {
    await loaded;
    const images = [...frame.contentDocument.images];
    await Promise.all(images.map((image) => image.decode?.().catch(() => {})));
    if (images.some((image) => !image.naturalWidth)) throw new Error('A page could not be drawn for printing.');
    send(frame);
    return { frame, sheets };
  } catch (err) {
    dispose();
    throw err;
  } finally {
    // Long enough for any dialog to have been answered, and harmless if it has
    // not: the dialog holds its own copy of what it is printing.
    setTimeout(dispose, 120_000);
  }
}
