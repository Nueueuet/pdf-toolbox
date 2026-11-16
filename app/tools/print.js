/**
 * Printing what is in the workspace, edits and all.
 *
 * The browser's own Ctrl+P prints the page it is on, which here is the
 * application: three columns of tool rail, thumbnails and panel. What anyone
 * pressing it wants is the document — so the document is what is built, handed
 * to the browser as a PDF, and printed.
 */
import { h } from '../util/dom.js';
import { section, field, hint, primary, button, buttonRow, checkbox, select, numberInput } from '../ui/controls.js';
import { buildPrintPdf } from '../core/printing.js';
import { PAPER_FORMATS } from '../core/resize.js';
import { PAGES_PER_SHEET } from '../core/sheets.js';
import { saveFile } from '../core/download.js';
import { pageScope } from './organize.js';
import { progressToast, toast } from '../ui/toast.js';

/**
 * Hands a built PDF to the browser's print dialog.
 *
 * Through a frame the page cannot see: a PDF put in an <iframe> is opened by the
 * browser's own PDF viewer, and asking that frame to print gives the ordinary
 * print dialog with a proper preview of the document — page sizes, margins and
 * all — rather than a screenshot of the workspace.
 *
 * The frame is kept until the dialog is done with it. Removing it straight away
 * takes the document out from under the dialog, which then has nothing to print.
 *
 * @param {Uint8Array} bytes the document to print
 * @param {(frame: HTMLIFrameElement) => void} [send] how the frame is printed,
 *   so a test can watch without a dialog opening
 */
export function printBytes(bytes, send = (frame) => frame.contentWindow.print()) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const frame = h('iframe.printframe', { src: url, 'aria-hidden': 'true' });

  return new Promise((resolve, reject) => {
    frame.addEventListener('load', () => {
      try {
        send(frame);
        resolve(frame);
      } catch (err) {
        reject(err);
      }
    });
    frame.addEventListener('error', () => reject(new Error('the document could not be opened for printing')));
    document.body.appendChild(frame);

    // Long enough for any dialog to have been answered, and harmless if it has
    // not: the dialog holds its own copy of what it is printing.
    setTimeout(() => {
      frame.remove();
      URL.revokeObjectURL(url);
    }, 120_000);
  });
}

const print = {
  id: 'print',
  label: 'Print',
  group: 'Read',
  mode: 'any',
  icon: 'M6 9V3h12v6 M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2 M6 14h12v7H6z',
  blurb: 'Print the document as it stands, with every edit on it.',
  panel(ctx) {
    const scope = pageScope(ctx, { label: 'Pages' });
    const withAnnots = checkbox({ label: 'Include text boxes, stamps and watermarks', checked: true });
    const withPdfAnnots = checkbox({ label: 'Include PDF form entries and comments', checked: true });
    const paper = select({ value: 'document', options: [
      { value: 'document', label: 'Same as document' },
      ...Object.keys(PAPER_FORMATS).map((value) => ({ value, label: value.toUpperCase() })),
    ] });
    const orientation = select({ value: 'auto', options: [
      { value: 'auto', label: 'Automatic · match document' },
      { value: 'portrait', label: 'Portrait' }, { value: 'landscape', label: 'Landscape' },
    ] });
    const scaling = select({ value: 'fit', options: [
      { value: 'fit', label: 'Fit to printable area' }, { value: 'actual', label: 'Actual size (100%)' },
      { value: 'percent', label: 'Custom percentage' },
    ] });
    const percent = numberInput({ value: 100, min: 1, max: 1000 });
    const percentageField = field('Scale (%)', percent);
    const margin = numberInput({ value: 0, min: 0, max: 100 });
    const perSheet = select({ value: '1', options: PAGES_PER_SHEET.map((n) => ({ value: String(n), label: String(n) })) });
    const color = select({ value: 'color', options: [{ value: 'color', label: 'Color' }, { value: 'gray', label: 'Grayscale' }] });
    const quality = select({ value: 'original', options: [
      { value: 'original', label: 'Original vector quality' },
      ...[150, 300, 600].map((n) => ({ value: String(n), label: `${n} dpi image quality` })),
    ] });
    const summary = hint('');
    const scalingNote = hint('');
    let running = false;
    const refresh = () => {
      const pages = scope.resolve();
      const n = Number(perSheet.value);
      percentageField.hidden = scaling.value !== 'percent' || n > 1;
      scaling.disabled = n > 1;
      const count = pages ? Math.ceil(pages.length / n) : 0;
      summary.textContent = `${count} printed ${count === 1 ? 'side' : 'sides'} · ${pages?.length ?? 0} document pages`;
      scalingNote.textContent = n > 1 ? 'Each page is fitted into its space on the sheet.'
        : scaling.value === 'fit' ? 'The complete page is fitted within the margins.'
          : 'Actual size and custom percentages can crop content that is larger than the paper.';
    };
    for (const control of [scope.el, perSheet, scaling]) {
      control.addEventListener('input', refresh);
      control.addEventListener('change', refresh);
      control.addEventListener('click', refresh);
    }
    ctx.onClose(ctx.ws.on('pages', refresh));
    refresh();

    const run = async (savePreview = false) => {
      if (running) return;
      const pages = scope.resolve();
      if (!pages) return;
      if (pages.length === 0) return toast('No pages to print', { tone: 'error' });

      const progress = progressToast('Preparing to print…');
      running = true;
      try {
        const result = await buildPrintPdf(ctx.ws, pages, {
          exportOptions: ctx.app.exportOptions(),
          includeAnnots: withAnnots.checked,
          includePdfAnnots: withPdfAnnots.checked,
          paper: paper.value, orientation: orientation.value, scaling: scaling.value,
          percent: percent.valueAsNumber, margin: margin.valueAsNumber,
          pagesPerSheet: Number(perSheet.value), grayscale: color.value === 'gray',
          dpi: quality.value === 'original' ? null : Number(quality.value),
        });
        if (savePreview) await saveFile(result.bytes, `${ctx.ws.name} print.pdf`);
        else await printBytes(result.bytes);
        progress.done(savePreview ? 'Saved the print preview PDF' : `Opened print dialog · ${result.pageCount} printed sides`);
      } catch (err) {
        console.error(err);
        progress.fail(`Printing failed: ${err.message}`);
      } finally { running = false; }
    };

    // Reached from Ctrl+P as well, which goes straight to the dialog.
    ctx.app.printNow = () => run();
    ctx.onClose(() => { ctx.app.printNow = null; });

    return h('div',
      section('What to print', scope.el, withPdfAnnots, withAnnots,
        hint('Form entries and comments already contained in the PDF are included by default. Turn them off to print without those additions.')),
      section('Paper & layout', field('Paper size', paper), field('Orientation', orientation),
        field('Pages per sheet', perSheet),
        hint('By default, each page prints exactly as arranged in the document, including landscape sheets. Pages already combined stay combined; leave pages per sheet at 1. Automatic orientation uses landscape when combining more pages here.')),
      section('Scale', field('Scaling', scaling), percentageField, field('Margins (mm)', margin), scalingNote),
      section('Color & quality', field('Color', color), field('Quality', quality),
        hint('Grayscale is rendered at the chosen DPI (300 dpi with original quality). Image quality converts this print copy to images.')),
      section('Printer settings', hint('Choose the printer, copies and one-sided or two-sided printing (long or short edge) in the browser print dialog.')),
      section(null,
        summary,
        buttonRow(primary('Print', { onclick: () => run() }), button('Save print preview', { onclick: () => run(true) })),
        hint('In the browser dialog use all pages and 1 page per sheet. Keep the document’s orientation and match its paper size. Ctrl+P uses this panel’s settings.'),
      ),
    );
  },
};

export default [print];
