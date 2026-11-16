/** Paint source annotation appearances before copyPages discards the form tree. */
import { PDFName, PDFDict, PDFStream, PDFRef, pushGraphicsState,
  popGraphicsState, concatTransformationMatrix, drawObject } from '../../vendor/pdf-lib.esm.js';

const name = PDFName.of;
const numbers = (array) => array?.asArray?.().map((n) => n.asNumber());

function appearance(doc, annot) {
  const ap = annot.lookupMaybe(name('AP'), PDFDict);
  let stream = ap?.get(name('N'));
  let resolved = doc.context.lookup(stream);
  if (resolved instanceof PDFDict) {
    let state = annot.get(name('AS'));
    let field = annot;
    const visited = new Set();
    while (!state && field && !visited.has(field)) {
      visited.add(field);
      const value = field.get(name('V'));
      if (value instanceof PDFName) state = value;
      field = field.lookupMaybe(name('Parent'), PDFDict);
    }
    stream = resolved.get(state instanceof PDFName ? state : name('Off')) ?? resolved.get(name('Off'));
    resolved = doc.context.lookup(stream);
  }
  return resolved instanceof PDFStream ? { stream: resolved, ref: stream instanceof PDFRef ? stream : doc.context.register(resolved) } : null;
}

/** Return pages requiring the renderer to synthesize missing appearances. */
export function flattenPdfAnnotations(doc) {
  // Existing appearances retain their fonts and layout. Generate only missing
  // appearances, or regenerate when a producer explicitly requests it.
  try {
    const form = doc.getForm();
    const regenerate = form.acroForm.dict.lookup(name('NeedAppearances'))?.asBoolean?.() === true;
    if (regenerate) for (const field of form.getFields()) form.markFieldAsDirty(field.ref);
    form.updateFieldAppearances();
  } catch { /* Orphan widgets can still carry fully usable appearance streams. */ }
  const fallback = new Set();
  for (const [index, page] of doc.getPages().entries()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (const ref of annots.asArray()) {
      const annot = doc.context.lookup(ref);
      if (!(annot instanceof PDFDict)) continue;
      const flags = annot.lookup(name('F'))?.asNumber?.() ?? 0;
      if (flags & (1 | 2 | 32)) continue; // Invisible, hidden, or not visible on screen.
      const subtype = annot.get(name('Subtype'))?.toString();
      try {
        const ap = appearance(doc, annot);
        if (!ap) {
          if (subtype !== '/Link' && subtype !== '/Popup') fallback.add(index);
          continue;
        }
        const rect = numbers(annot.lookup(name('Rect')));
        const box = numbers(ap.stream.dict.lookup(name('BBox')));
        const matrix = numbers(ap.stream.dict.lookup(name('Matrix'))) ?? [1, 0, 0, 1, 0, 0];
        if (rect?.length !== 4 || box?.length !== 4 || matrix.length !== 6) { fallback.add(index); continue; }
        const [a, b, c, d, e, f] = matrix;
        const corners = [[box[0], box[1]], [box[0], box[3]], [box[2], box[1]], [box[2], box[3]]]
          .map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
        const left = Math.min(...corners.map(p => p[0])), bottom = Math.min(...corners.map(p => p[1]));
        const w = Math.max(...corners.map(p => p[0])) - left, h = Math.max(...corners.map(p => p[1])) - bottom;
        if (w <= 0 || h <= 0) { fallback.add(index); continue; }
        const sx = Math.abs(rect[2] - rect[0]) / w, sy = Math.abs(rect[3] - rect[1]) / h;
        const key = page.node.newXObject('PrintedAnnotation', ap.ref);
        page.pushOperators(pushGraphicsState(),
          concatTransformationMatrix(sx, 0, 0, sy, Math.min(rect[0], rect[2]) - sx * left, Math.min(rect[1], rect[3]) - sy * bottom),
          drawObject(key), popGraphicsState());
      } catch { fallback.add(index); }
    }
    page.node.delete(name('Annots'));
  }
  return fallback;
}
