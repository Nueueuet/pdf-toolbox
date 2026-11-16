/** Multiple pages per sheet, with unselected pages kept in their original positions. */
import { PDFDocument, degrees } from '../../vendor/pdf-lib.esm.js';
import { buildPdf } from './export.js';
import { openDocument } from './pdfjs.js';
import { makePage } from './workspace.js';
import { uid } from '../util/format.js';
import { PAPER_FORMATS } from './paper.js';

export const PAGES_PER_SHEET = [1, 2, 3, 4, 6, 8, 10];

/** Fill rows from left to right, starting at the top of the sheet. */
export function sheetLayout(pagesPerSheet = 2, orientation = 'landscape') {
  if (!PAGES_PER_SHEET.includes(pagesPerSheet)) throw new Error('Choose 1, 2, 3, 4, 6, 8 or 10 pages per sheet.');
  const rows = pagesPerSheet <= 3 ? 1 : 2;
  const columns = pagesPerSheet / rows;
  return orientation === 'portrait' ? { columns: rows, rows: columns } : { columns, rows };
}

/** Fit the visible page rectangle into a cell, preserving vector content. */
export async function drawFittedPage(output, sheet, page, { x = 0, y = 0, width, height, scale: requestedScale = null }) {
  if (!page.node.Contents()) return;
  const box = page.getCropBox();
  const q = ((page.getRotation().angle % 360) + 360) % 360;
  const w = q % 180 ? box.height : box.width;
  const h = q % 180 ? box.width : box.height;
  const scale = requestedScale ?? Math.min(width / w, height / h);
  const embedded = await output.embedPage(page, {
    left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height,
  });
  const offsetX = q === 180 ? box.width : q === 270 ? box.height : 0;
  const offsetY = q === 90 ? box.width : q === 180 ? box.height : 0;
  sheet.drawPage(embedded, {
    x: x + (width - w * scale) / 2 + offsetX * scale,
    y: y + (height - h * scale) / 2 + offsetY * scale,
    xScale: scale, yScale: scale, rotate: degrees(-q),
  });
}

export function planSheets(ws, selected, pagesPerSheet = 2) {
  sheetLayout(pagesPerSheet); // Validate before grouping any pages.
  const ids = new Set(selected.map((p) => p.id));
  // Reapplying a layout always starts with the original individual pages.
  // Selection and cut boundaries are expanded together with the stored pages.
  const originals = (page) => page.sheetPages ? page.sheetPages.flatMap(originals) : [page];
  const input = [];
  const cuts = new Set();
  ws.pages.forEach((page, index) => {
    const chosen = ids.has(page.id);
    const restored = chosen && Boolean(page.sheetPages);
    for (const original of restored ? originals(page) : [page]) {
      input.push({ page: original, chosen, restored });
    }
    if (ws.cuts.has(index + 1)) cuts.add(input.length);
  });
  const plan = [];
  for (let i = 0; i < input.length; i++) {
    const { page, chosen: arranged, restored } = input[i];
    const fileId = page.fileId ?? page.srcId;
    const pages = [page];
    const from = i + 1;
    while (arranged && pages.length < pagesPerSheet) {
      const next = input[i + 1];
      // Imported files share the same document once arranged here. Only an
      // explicit cut or a gap in the chosen range starts another sheet.
      if (!next || !next.chosen || cuts.has(i + 1)) break;
      pages.push(next.page);
      i++;
    }
    plan.push({ pages, arranged, restored, fileId, from, to: i + 1, cutAfter: cuts.has(i + 1) });
  }
  return plan;
}

/** Compose already exported pages, retaining vector text and visible crop/rotation. */
export async function composeSheets(bytes, counts, { paper = 'a4', orientation = 'landscape', pagesPerSheet = 2 } = {}) {
  if (!PAPER_FORMATS[paper]) throw new Error('Choose a paper format.');
  if (!['portrait', 'landscape'].includes(orientation)) throw new Error('Choose an orientation.');
  const { columns, rows } = sheetLayout(pagesPerSheet, orientation);
  const input = await PDFDocument.load(bytes);
  if (counts.some((n) => !Number.isInteger(n) || n < 1 || n > pagesPerSheet)
    || counts.reduce((sum, n) => sum + n, 0) !== input.getPageCount()) {
    throw new Error('The sheet layout does not match the selected pages.');
  }
  // Form field appearances must become page content before embedding a page.
  const form = input.getForm();
  if (form.getFields().length) form.flatten();
  const output = await PDFDocument.create();
  let [width, height] = PAPER_FORMATS[paper];
  if (orientation === 'landscape') [width, height] = [height, width];
  const margin = 18;
  const gap = 12;
  const cellWidth = (width - 2 * margin - (columns - 1) * gap) / columns;
  const cellHeight = (height - 2 * margin - (rows - 1) * gap) / rows;
  let index = 0;
  for (const count of counts) {
    const sheet = output.addPage([width, height]);
    for (let slot = 0; slot < count; slot++) {
      const page = input.getPage(index++);
      await drawFittedPage(output, sheet, page, {
        x: margin + (slot % columns) * (cellWidth + gap),
        y: height - margin - cellHeight - Math.floor(slot / columns) * (cellHeight + gap),
        width: cellWidth, height: cellHeight,
      });
    }
  }
  output.setProducer('PDF Toolbox');
  return { bytes: await output.save(), width, height };
}

export async function applyPagesPerSheet(ws, selected, options = {}) {
  const pagesPerSheet = options.pagesPerSheet ?? 2;
  const original = [...ws.pages];
  const history = ws.history.at(-1);
  const originalCuts = ws.cutList().join(',');
  const plan = planSheets(ws, selected, pagesPerSheet);
  if (pagesPerSheet === 1) {
    const restored = plan.filter((entry) => entry.restored).length;
    if (!restored) return 0;
    await ws.commit('1 page per sheet', () => {
      ws.pages = plan.map((entry) => entry.restored
        ? { ...structuredClone(entry.pages[0]), id: uid('pg') } : entry.pages[0]);
      ws.cuts = new Set(plan.flatMap((entry, i) => entry.cutAfter ? [i + 1] : []));
      ws.selection.clear();
    }, { remapCuts: false });
    ws.emit('selection');
    return restored;
  }
  const changed = plan.filter((s) => s.arranged);
  if (!changed.length) return 0;
  const exported = await buildPdf(ws, changed.flatMap((s) => s.pages), {
    ...options.exportOptions, includeAnnots: true, sourceAnnotations: 'flatten',
    // A step on the way, not a saved file: the sheets below keep the grouping.
    rememberLayout: false,
  });
  const result = await composeSheets(exported, changed.map((s) => s.pages.length), options);
  const doc = await openDocument(result.bytes.slice());
  // Export can take time. Never overwrite a document that changed in the meantime.
  if (ws.pages.length !== original.length || original.some((p, i) => ws.pages[i] !== p)
    || ws.cutList().join(',') !== originalCuts || ws.history.at(-1) !== history) {
    await doc.destroy();
    throw new Error('The document changed. Please apply the layout again.');
  }
  const source = { id: uid('src'), kind: 'pdf', name: `${ws.name} - ${pagesPerSheet} per sheet.pdf`,
    size: result.bytes.length, bytes: result.bytes, doc, pageCount: changed.length, password: null };
  const nextCuts = [];
  let sheetIndex = 0;
  const pages = plan.map((entry, i) => {
    if (entry.cutAfter) nextCuts.push(i + 1);
    if (!entry.arranged) return entry.pages[0];
    const page = makePage(source.id, sheetIndex++, { w: result.width, h: result.height, rotate: 0 });
    page.fileId = entry.fileId;
    page.sheetPages = structuredClone(entry.pages);
    page.meta.note = `Pages ${entry.from}${entry.to === entry.from ? '' : `–${entry.to}`} · ${pagesPerSheet} per sheet`;
    return page;
  });
  await ws.commit(`${pagesPerSheet} pages per sheet`, () => {
    ws.sources.set(source.id, source);
    ws.pages = pages;
    ws.cuts = new Set(nextCuts);
    ws.selection.clear();
  }, { remapCuts: false });
  ws.emit('selection');
  return changed.length;
}
