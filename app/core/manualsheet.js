import { PDFDocument, degrees, rgb } from '../../vendor/pdf-lib.esm.js';
import { buildPdf } from './export.js';
import { drawFittedPage } from './sheets.js';
import { openDocument } from './pdfjs.js';
import { makePage } from './workspace.js';
import { uid } from '../util/format.js';

/** Normalize crop, rotation and form appearances once for both preview and output. */
export async function prepareManualSheet(ws, selected, width, height, exportOptions = {}) {
  const saved = selected.length === 1 ? selected[0].manualSheet : null;
  if (saved && selected.some(p => p.annots.length || p.crop || p.rotate || p.angle || p.flipX || p.flipY || p.rasterId || p.bg || p.ocr?.words?.length)) {
    throw new Error('This joined sheet has additional edits. Undo those edits before rearranging its original parts.');
  }
  const pages = structuredClone(saved?.pages ?? selected);
  const input = await PDFDocument.load(await buildPdf(ws, pages, {
    ...exportOptions, includeAnnots: true, sourceAnnotations: 'flatten',
    // A step on the way, not a saved file.
    rememberLayout: false,
  }));
  const normalized = await PDFDocument.create();
  const sizes = [];
  for (const page of input.getPages()) {
    const box = page.getCropBox(), swap = page.getRotation().angle % 180 !== 0;
    const w = swap ? box.height : box.width, h = swap ? box.width : box.height;
    const target = normalized.addPage([w, h]);
    target.drawRectangle({ x: 0, y: 0, width: w, height: h, color: rgb(1, 1, 1) });
    await drawFittedPage(normalized, target, page, { width: w, height: h });
    sizes.push({ w, h });
  }
  const scale = Math.min(width / sizes.reduce((n, s) => n + s.w, 0), height / Math.max(...sizes.map(s => s.h)));
  let left = 0;
  const items = sizes.map((size, index) => {
    const item = { index, x: left + size.w * scale / 2, y: height / 2, scale, angle: 0 };
    left += size.w * scale;
    return item;
  });
  return { pages, sizes, bytes: await normalized.save(),
    width: saved?.width ?? width, height: saved?.height ?? height,
    items: structuredClone(saved?.items ?? items) };
}

export function partBounds(item, size) {
  const r = item.angle * Math.PI / 180;
  const w = (Math.abs(Math.cos(r)) * size.w + Math.abs(Math.sin(r)) * size.h) * item.scale;
  const h = (Math.abs(Math.sin(r)) * size.w + Math.abs(Math.cos(r)) * size.h) * item.scale;
  return { left: item.x - w / 2, top: item.y - h / 2, right: item.x + w / 2, bottom: item.y + h / 2 };
}

export function fitManualSheet(draft) {
  const boxes = draft.items.map(item => partBounds(item, draft.sizes[item.index]));
  const left = Math.min(...boxes.map(b => b.left)), top = Math.min(...boxes.map(b => b.top));
  draft.width = Math.max(...boxes.map(b => b.right)) - left;
  draft.height = Math.max(...boxes.map(b => b.bottom)) - top;
  for (const item of draft.items) { item.x -= left; item.y -= top; }
}

export async function composeManualSheet(draft) {
  if (![draft.width, draft.height].every(n => Number.isFinite(n) && n > 0 && n <= 14400)
    || draft.items.length !== draft.sizes.length || new Set(draft.items.map(i => i.index)).size !== draft.sizes.length
    || draft.items.some(i => !draft.sizes[i.index] || ![i.x, i.y, i.scale, i.angle].every(Number.isFinite) || i.scale <= 0)) {
    throw new Error('Enter valid sheet dimensions, positions and scales (maximum sheet size: 5080 mm).');
  }
  const input = await PDFDocument.load(draft.bytes);
  const out = await PDFDocument.create(), sheet = out.addPage([draft.width, draft.height]);
  for (const item of draft.items) {
    const embedded = await out.embedPage(input.getPage(item.index));
    const w = embedded.width * item.scale, h = embedded.height * item.scale;
    const angle = item.angle * Math.PI / 180;
    sheet.drawPage(embedded, {
      x: item.x - Math.cos(angle) * w / 2 - Math.sin(angle) * h / 2,
      y: draft.height - item.y + Math.sin(angle) * w / 2 - Math.cos(angle) * h / 2,
      xScale: item.scale, yScale: item.scale, rotate: degrees(-item.angle),
    });
  }
  out.setProducer('PDF Toolbox');
  return out.save();
}

export async function applyManualSheet(ws, selected, draft, expectedState) {
  const bytes = await composeManualSheet(draft);
  const doc = await openDocument(bytes.slice());
  if (ws.documentState() !== expectedState || selected.some(p => !ws.pages.includes(p))) {
    await doc.destroy(); throw new Error('The document changed. Please reopen the manual editor.');
  }
  const source = { id: uid('src'), kind: 'pdf', name: `${ws.name} - joined scans.pdf`,
    bytes, size: bytes.length, doc, pageCount: 1, password: null };
  const page = makePage(source.id, 0, { w: draft.width, h: draft.height, rotate: 0 });
  page.id = selected[0].id;
  page.fileId = selected[0].fileId ?? selected[0].srcId;
  page.sheetPages = structuredClone(draft.pages);
  page.manualSheet = structuredClone({ pages: draft.pages, items: draft.items, width: draft.width, height: draft.height });
  page.meta.note = `${draft.pages.length} parts · manual layout`;
  const ids = new Set(selected.map(p => p.id));
  await ws.commit('Join scans manually', () => {
    ws.sources.set(source.id, source);
    ws.pages = ws.pages.flatMap(p => p === selected[0] ? [page] : ids.has(p.id) ? [] : [p]);
    ws.selection.clear();
  });
  ws.emit('selection');
}
