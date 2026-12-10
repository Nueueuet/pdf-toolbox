/**
 * Values typed into a PDF's own form fields.
 *
 * The toolbox does not create the form: the widgets come with the file, and
 * their values are ordinary PDF field dictionaries. Copying a page brings the
 * widgets and their field dictionaries along, but the catalogue entry that
 * lists the fields is not part of a page — so a copied page keeps the look of
 * its fields and loses the form. `rebuildForm` puts that entry back, and
 * `applyFormValues` writes what was typed into the fields themselves, in the
 * colour, font and size chosen in the Form tool.
 */
import { PDFName, PDFDict, StandardFonts } from '../../vendor/pdf-lib.esm.js';

/** The standard fonts a filled value can be written in. */
const STANDARD_FONT = {
  Helvetica: StandardFonts.Helvetica,
  Times: StandardFonts.TimesRoman,
  Courier: StandardFonts.Courier,
};

/**
 * Gives the form a font resource for the name its defaults point at.
 *
 * The appearance we draw carries its own copy of the font, so the page looks
 * right either way; this is for readers that rebuild a field's appearance from
 * its `/DA` and need the name to resolve. pdf-lib writes the font's own name
 * (`/Times-Roman` and so on) into the default appearance, so that is the name
 * to register.
 */
function registerFont(form, font) {
  const acro = form.acroForm.dict;
  let resources = acro.lookupMaybe(PDFName.of('DR'), PDFDict);
  if (!resources) {
    resources = form.doc.context.obj({});
    acro.set(PDFName.of('DR'), resources);
  }
  let fonts = resources.lookupMaybe(PDFName.of('Font'), PDFDict);
  if (!fonts) {
    fonts = form.doc.context.obj({});
    resources.set(PDFName.of('Font'), fonts);
  }
  fonts.set(PDFName.of(font.name), font.ref);
}
/** All typed values for the pages being written, by field name. */
export function collectFormValues(pages) {
  const values = new Map();
  for (const page of pages) {
    for (const [name, value] of Object.entries(page.formValues ?? {})) values.set(name, value);
  }
  return values;
}

function colourFractions(hex) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? ''));
  if (!match) return [0, 0, 0];
  const value = parseInt(match[1], 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

/**
 * Writes values into the fields of a document that has a form.
 *
 * Unknown names and fields that cannot take the value are left alone: a form
 * from another producer is not worth failing a save over.
 *
 * @param {object} doc pdf-lib document
 * @param {Map<string, string|boolean>} values
 * @param {{color?: string, family?: string, size?: number}|null} style
 */
export function applyFormValues(doc, values, style = null) {
  if (!values?.size) return;
  let form;
  try { form = doc.getForm(); } catch { return; }

  let font = null;
  if (style?.family) {
    try { font = doc.embedStandardFont(STANDARD_FONT[style.family] ?? STANDARD_FONT.Helvetica); } catch { font = null; }
  }
  const [red, green, blue] = colourFractions(style?.color);
  const size = Number(style?.size) > 0 ? Number(style.size) : 0;

  const touched = [];
  for (const [name, value] of values) {
    let field;
    try { field = form.getField(name); } catch { continue; }
    if (!field) continue;
    try {
      if (typeof field.setText === 'function') {
        field.setText(String(value ?? ''));
        if (style && font) {
          // Size 0 lets the field choose, the way a PDF's own default does.
          // pdf-lib later rewrites this line with the font's resolved name.
          field.acroField.setDefaultAppearance(`/${font.name} ${size} Tf ${red} ${green} ${blue} rg`);
        }
        touched.push(field);
      } else if (typeof field.check === 'function') {
        if (value) field.check();
        else field.uncheck();
        touched.push(field);
      } else if (typeof field.select === 'function') {
        field.select(value);
        touched.push(field);
      }
    } catch { /* a field that cannot take this value stays as it was */ }
  }
  if (touched.length === 0) return;

  if (font) {
    try { registerFont(form, font); } catch { /* the drawn appearance still carries it */ }
  }
  let appearanceFont = font;
  if (!appearanceFont) {
    try { appearanceFont = form.getDefaultFont(); } catch { appearanceFont = null; }
  }
  // Only the fields that changed: an untouched field keeps the look it came with.
  for (const field of touched) {
    try { field.updateAppearances?.(appearanceFont ?? undefined); } catch { /* leave it as it was */ }
  }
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
