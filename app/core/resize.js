import { PDFDocument } from '../../vendor/pdf-lib.esm.js';
import { buildPdf } from './export.js';
import { openDocument } from './pdfjs.js';
import { makePage, pageSize } from './workspace.js';
import { drawFittedPage } from './sheets.js';
import { uid } from '../util/format.js';
import { PAPER_FORMATS } from './paper.js';
export { PAPER_FORMATS } from './paper.js';

const MM = 72 / 25.4;

export function resizedGeometry(page, { mode = 'format', percent = 100, paper = 'a4', orientation = 'auto', margin = 0 } = {}) {
  const size = pageSize(page);
  if (mode === 'percent') {
    if (!Number.isFinite(percent) || percent < 1 || percent > 1000) throw new Error('Enter a percentage from 1 to 1000.');
    const w = size.w * percent / 100;
    const h = size.h * percent / 100;
    if (Math.max(w, h) > 14400) throw new Error('The resulting page is too large. Choose a smaller percentage.');
    return { w, h, margin: 0, scale: percent / 100 };
  }
  if (!PAPER_FORMATS[paper]) throw new Error('Choose a paper format.');
  let [w, h] = PAPER_FORMATS[paper];
  if (orientation === 'landscape' || (orientation === 'auto' && size.w > size.h)) [w, h] = [h, w];
  if (!Number.isFinite(margin) || margin < 0 || margin * MM * 2 >= Math.min(w, h)) {
    throw new Error('The margins must leave room for the page.');
  }
  return { w, h, margin: margin * MM, scale: Math.min((w - margin * MM * 2) / size.w, (h - margin * MM * 2) / size.h) };
}

export async function resizePages(ws, selected, options = {}) {
  const ids = new Set(selected.map((p) => p.id));
  const pages = ws.pages.filter((p) => ids.has(p.id));
  if (!pages.length) return 0;
  const geometry = pages.map((p) => resizedGeometry(p, options));
  const original = [...ws.pages];
  const history = ws.history.at(-1);
  // Flatten source appearances before copying loses the PDF's form tree.
  const input = await PDFDocument.load(await buildPdf(ws, pages, {
    ...options.exportOptions, includeAnnots: true, sourceAnnotations: 'flatten',
    // A step on the way, not a saved file: the pages keep their own grouping.
    rememberLayout: false,
  }));
  const output = await PDFDocument.create();
  for (const [i, box] of geometry.entries()) {
    const sheet = output.addPage([box.w, box.h]);
    await drawFittedPage(output, sheet, input.getPage(i), {
      x: box.margin, y: box.margin, width: box.w - box.margin * 2, height: box.h - box.margin * 2,
    });
  }
  output.setProducer('PDF Toolbox');
  const bytes = await output.save();
  const doc = await openDocument(bytes.slice());
  if (ws.pages.length !== original.length || original.some((p, i) => ws.pages[i] !== p) || ws.history.at(-1) !== history) {
    await doc.destroy();
    throw new Error('The document changed. Please apply the size again.');
  }
  const source = { id: uid('src'), kind: 'pdf', name: `${ws.name} - resized.pdf`,
    size: bytes.length, bytes, doc, pageCount: pages.length, password: null };
  const replacements = new Map(pages.map((page, i) => {
    const box = geometry[i];
    const replacement = makePage(source.id, i, { w: box.w, h: box.h, rotate: 0 });
    // Preserve page identity, position, selection and logical file membership.
    replacement.id = page.id;
    replacement.fileId = page.fileId ?? page.srcId;
    if (page.sheetPages) replacement.sheetPages = structuredClone(page.sheetPages);
    replacement.meta.note = options.mode === 'percent' ? `${options.percent}%` : `${options.paper.toUpperCase()} · ${(box.scale * 100).toFixed(1)}%`;
    return [page.id, replacement];
  }));
  await ws.commit('Resize pages', () => {
    ws.sources.set(source.id, source);
    ws.pages = ws.pages.map((p) => replacements.get(p.id) ?? p);
  });
  return pages.length;
}
