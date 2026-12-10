/**
 * The tool for filling a PDF's own form fields.
 *
 * The fields are edited on the page itself; clicking one brings this panel up
 * and puts the caret in it. What is left here is how the typed values are
 * written — colour, font and size — both on screen and in the saved file.
 */
import { h } from '../util/dom.js';
import { section, field, hint, colorInput, select } from '../ui/controls.js';
import { FONT_FAMILIES } from '../core/fonts.js';

const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24];

const form = {
  id: 'form',
  label: 'Form',
  group: 'Content',
  // Filling happens on the page, so the page has to stay in front of you.
  mode: 'viewer',
  icon: 'M5 3h14a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1 M8 8h8 M8 12h8 M8 16h5',
  blurb: 'Fill the fields a PDF brought with it: click a field on the page and type.',
  panel(ctx) {
    const style = ctx.ws.formStyle ?? { color: '#111827', family: 'Helvetica', size: 0 };
    const update = (patch) => {
      ctx.ws.formStyle = { ...ctx.ws.formStyle, ...patch };
      ctx.app.viewer.applyFormStyle();
    };
    const color = colorInput({ value: style.color, onchange: (value) => update({ color: value }) });
    const family = select({
      value: style.family,
      options: FONT_FAMILIES.map((font) => ({ value: font.id, label: font.label })),
      onchange: (value) => update({ family: value }),
    });
    const size = select({
      value: String(style.size ?? 0),
      options: [
        { value: '0', label: 'Automatic · as large as the field allows' },
        ...SIZES.map((n) => ({ value: String(n), label: `${n} pt` })),
      ],
      onchange: (value) => update({ size: Number(value) }),
    });

    return h('div',
      section('Fill', hint('Click a prepared field on the page and type — the field is the input, there is no dialog. Tab moves to the next field.')),
      section('Writing',
        field('Colour', color),
        field('Font', family),
        field('Size', size),
        hint('This is how the values you type are written, on the page and in the saved file. Fields you leave untouched keep the look they came with.')),
    );
  },
};

export default [form];
