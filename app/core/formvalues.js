/**
 * Values typed into a PDF's own form fields.
 *
 * The toolbox does not create the form: the widgets come with the file, and
 * their values are ordinary PDF field dictionaries. Copying a page brings the
 * widgets and their field dictionaries along, but the catalogue entry that
 * lists the fields is not part of a page — so a copied page keeps the look of
 * its fields and loses the form. `rebuildForm` puts that entry back, and
 * `applyFormValues` writes what was typed into the fields themselves.
 */
import { PDFName, PDFDict } from '../../vendor/pdf-lib.esm.js';

/** All typed values for the pages being written, by field name. */
export function collectFormValues(pages) {
  const values = new Map();
  for (const page of pages) {
    for (const [name, value] of Object.entries(page.formValues ?? {})) values.set(name, value);
  }
  return values;
}

/** Refreshes appearances, one field at a time if the whole form refuses. */
function refreshAppearances(form) {
  // The whole-form call knows how to find (or embed) the default font that the
  // per-field call requires; the per-field call is only the fallback for a form
  // where one odd field makes the whole pass throw.
  try { form.updateFieldAppearances(); return; } catch { /* fall through */ }
  let font = null;
  try { font = form.getDefaultFont(); } catch { font = null; }
  for (const field of form.getFields()) {
    try { field.defaultUpdateAppearances?.(font ?? undefined); } catch { /* keep what the file came with */ }
  }
}

/**
 * Writes values into the fields of a document that has a form.
 *
 * Unknown names and fields that cannot take the value are left alone: a form
 * from another producer is not worth failing a save over.
 */
export function applyFormValues(doc, values) {
  if (!values?.size) return;
  let form;
  try { form = doc.getForm(); } catch { return; }
  let changed = false;
  for (const [name, value] of values) {
    let field;
    try { field = form.getField(name); } catch { continue; }
    if (!field) continue;
    try {
      if (typeof field.setText === 'function') field.setText(String(value ?? ''));
      else if (typeof field.check === 'function') { if (value) field.check(); else field.uncheck(); }
      else if (typeof field.select === 'function') field.select(value);
      else continue;
      changed = true;
    } catch { /* a field that cannot take this value stays as it was */ }
  }
  if (changed) refreshAppearances(form);
}

/**
 * Puts the form back together after pages have been copied into a new document.
 *
 * Walks the widget annotations of every page up through their field parents and
 * lists the topmost fields in a fresh /AcroForm. Returns the form, or null when
 * the document carries no widgets.
 */
export function rebuildForm(doc) {
  if (doc.catalog.get(PDFName.of('AcroForm'))) {
    try { return doc.getForm(); } catch { return null; }
  }

  const roots = [];
  for (const page of doc.getPages()) {
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const widget = doc.context.lookup(ref);
      if (!(widget instanceof PDFDict)) continue;
      if (widget.get(PDFName.of('Subtype'))?.toString() !== '/Widget') continue;
      let root = ref;
      let field = widget;
      let parent = field.get(PDFName.of('Parent'));
      while (parent) {
        root = parent;
        field = doc.context.lookup(parent);
        parent = field instanceof PDFDict ? field.get(PDFName.of('Parent')) : undefined;
      }
      if (!roots.includes(root)) roots.push(root);
    }
  }
  if (roots.length === 0) return null;

  doc.catalog.set(
    PDFName.of('AcroForm'),
    doc.context.register(doc.context.obj({ Fields: roots, NeedAppearances: false })),
  );
  try { return doc.getForm(); } catch { return null; }
}
