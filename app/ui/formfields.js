/**
 * Filling the form fields a PDF brought with it.
 *
 * The page's own widgets are painted into the bitmap, so each one is covered by
 * a real input sitting exactly over it, in the page's own point space: the layer
 * is scaled with the page, so a field stays where it was at any zoom. Values live
 * on the page (`formValues`), survive a re-render and are written back into the
 * PDF's own fields when the document is saved.
 */
import { viewportFor } from '../core/render.js';
import { makeMapper } from '../core/geometry.js';
import { cssFamilyFor } from '../core/fonts.js';

const TEXT = 'Tx';
const BUTTON = 'Btn';

/**
 * Adds the inputs for one page's widgets to `layer`.
 *
 * @param {object} ws
 * @param {object} page
 * @param {HTMLElement} layer the `.viewer__form` div of that page
 * @param {{style?: object, onFocus?: () => void}} opts style is `ws.formStyle`
 * @returns {Promise<number>} how many fields were placed
 */
export async function fillFormFields(ws, page, layer, { style = null, onFocus = null } = {}) {
  const source = ws.source(page);
  if (source?.kind !== 'pdf' || !layer) return 0;

  const { viewport, pdfPage } = await viewportFor(ws, page, 1);
  const annotations = await pdfPage.getAnnotations({ intent: 'display' });
  const widgets = annotations.filter((a) => a.subtype === 'Widget'
    && a.fieldName && !a.hidden && !a.readOnly
    && (a.fieldType === TEXT || (a.fieldType === BUTTON && a.checkBox)));
  if (widgets.length === 0) return 0;

  const mapper = makeMapper(viewport, page);
  const win = mapper.window;
  if (!(win.w > 0 && win.h > 0)) return 0;

  let placed = 0;
  for (const widget of widgets) {
    const [x0, y0, x1, y1] = viewport.convertToViewportRectangle(widget.rect);
    const left = (Math.min(x0, x1) - win.x) / win.w;
    const top = (Math.min(y0, y1) - win.y) / win.h;
    const width = Math.abs(x1 - x0) / win.w;
    const height = Math.abs(y1 - y0) / win.h;
    // A field that is wholly outside the crop is not worth an input.
    if (!(width > 0.001 && height > 0.001)) continue;
    if (left + width < 0 || top + height < 0 || left > 1 || top > 1) continue;

    const typed = page.formValues?.[widget.fieldName];
    const value = typed ?? widget.fieldValue ?? '';
    const control = widget.fieldType === BUTTON ? checkField(value) : textField(widget, value);
    // The holder covers the painted widget (its old value included) and gives
    // the field the same quiet frame at any size.
    const holder = document.createElement('div');
    holder.className = widget.fieldType === BUTTON ? 'formfield-holder is-check' : 'formfield-holder';
    holder.appendChild(control);
    Object.assign(holder.style, {
      left: `${left * 100}%`,
      top: `${top * 100}%`,
      width: `${width * 100}%`,
      height: `${height * 100}%`,
    });
    if (widget.fieldType === TEXT) {
      // The layer is laid out in page points, so this is a point size too.
      const points = height * win.h;
      applyWritingStyle(control, style, points);
      if (widget.textAlignment === 1) control.style.textAlign = 'center';
      else if (widget.textAlignment === 2) control.style.textAlign = 'right';
      if (widget.maxLen > 0) control.maxLength = widget.maxLen;
    }
    wire(control, page, widget.fieldName);
    if (onFocus) control.addEventListener('focus', () => onFocus());
    layer.appendChild(holder);
    placed += 1;
  }
  return placed;
}

/**
 * Puts the chosen colour, font and size on one text input.
 *
 * `points` is the field's height in page points, used when the size is left to
 * the field: the text then fills it the way a PDF's own auto-size does.
 */
export function applyWritingStyle(control, style, points) {
  control.style.color = style?.color ?? '#111827';
  control.style.fontFamily = cssFamilyFor(style?.family ?? 'Helvetica');
  control.dataset.points = String(points || 0);
  const chosen = Number(style?.size);
  const size = chosen > 0 ? chosen : Math.max(6, Math.min(18, (points || 0) * 0.55));
  control.style.fontSize = `${size}px`;
}

function textField(widget, value) {  const field = document.createElement(widget.multiLine ? 'textarea' : 'input');
  field.className = 'formfield';
  if (!widget.multiLine) field.type = 'text';
  field.value = String(value ?? '');
  field.spellcheck = false;
  field.autocomplete = 'off';
  field.wrap = 'soft';
  return field;
}

function checkField(value) {
  const field = document.createElement('input');
  field.type = 'checkbox';
  field.className = 'formfield formfield--check';
  field.checked = value === true || (value != null && value !== '' && String(value) !== 'Off');
  return field;
}

/** Keeps the page's value in step and stops viewer shortcuts while typing. */
function wire(field, page, name) {
  const save = () => {
    page.formValues = page.formValues ?? {};
    page.formValues[name] = field.type === 'checkbox' ? field.checked : field.value;
  };
  field.addEventListener('input', save);
  field.addEventListener('change', save);
  field.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') field.blur();
    if (!event.ctrlKey && !event.metaKey && !event.altKey) event.stopPropagation();
  });
}
