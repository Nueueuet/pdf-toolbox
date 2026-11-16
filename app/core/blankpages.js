import { renderPageCanvas } from './render.js';
import { pageSize } from './workspace.js';

/** Conservative detection: keep any page carrying text, entries, or visible ink. */
export async function isBlankPage(ws, page) {
  if (page.annots.length || page.ocr?.words?.length) return false;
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
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < pixels.length; i += 4) {
      // Composite transparency over white, like the viewer. Even small or faint
      // marks keep the page; do not discard a fixed percentage of its pixels.
      const alpha = pixels[i + 3] / 255;
      if (255 - (255 - Math.min(pixels[i], pixels[i + 1], pixels[i + 2])) * alpha < 250) return false;
    }
    return true;
  } finally { canvas.width = canvas.height = 0; }
}

/** Scan only the chosen range and never return a stale deletion plan. */
export async function findBlankPages(ws, pages, { onProgress } = {}) {
  const original = JSON.stringify(ws.pages);
  const history = ws.history.at(-1);
  const blank = [];
  for (const [i, page] of pages.entries()) {
    onProgress?.(i / pages.length, `Checking page ${ws.indexOf(page.id) + 1}…`);
    if (await isBlankPage(ws, page)) blank.push(page);
  }
  if (JSON.stringify(ws.pages) !== original || ws.history.at(-1) !== history) {
    throw new Error('The document changed while checking. Please try again.');
  }
  onProgress?.(1);
  return blank;
}
