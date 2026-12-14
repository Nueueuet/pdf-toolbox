/**
 * Viewer: the tool you land in, because reading a document comes before
 * changing it.
 *
 * It owns no document state — the surface does the work. This panel only
 * exposes what to look at and how, and remembers those choices between
 * sessions, since a reading layout is a habit rather than a per-document
 * decision.
 */
import { h } from '../util/dom.js';
import { section, field, hint, button, buttonRow, select, radioCards, checkbox } from '../ui/controls.js';
import { ZOOM_STEPS } from '../ui/pageviewer.js';
import { wireZoomInput, zoomLabel } from '../ui/zoom.js';
import * as storage from '../core/storage.js';

const SETTINGS_KEY = 'viewer';

/** Reading arrangement a fresh install starts in. */
export const DEFAULT_LAYOUT = 'continuous';

export async function loadViewerSettings() {
  const saved = await storage.get(SETTINGS_KEY, {});
  const layouts = ['single', 'continuous'];
  return {
    layout: layouts.includes(saved.layout) ? saved.layout : DEFAULT_LAYOUT,
    zoom: typeof saved.zoom === 'number' ? saved.zoom : null,
    scrollChangesPage: saved.scrollChangesPage === true,
    // Neither kind of text is marked out at first. The PDF's own text can be
    // selected from the start either way; switching it on lays pale bands behind
    // its words so it is plain where the text sits.
    textPdf: saved.textPdf === true,
    textOcr: saved.textOcr === true,
  };
}

export function saveViewerSettings(settings) {
  return storage.set(SETTINGS_KEY, settings);
}

const viewer = {
  id: 'viewer',
  label: 'Viewer',
  group: 'Read',
  mode: 'viewer',
  icon: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  blurb: 'Read the document. Zoom in, drag the page around, and choose how scrolling behaves.',
  panel(ctx) {
    const view = ctx.app.viewer;

    const layout = radioCards({
      value: view.layout,
      // The default comes first, so the list reads in the order it is met.
      options: [
        {
          value: 'continuous',
          label: 'Continuous',
          description: 'Pages stacked below one another; scrolling runs straight across the '
            + 'join, showing the foot of one page and the head of the next.',
        },
        {
          value: 'single',
          label: 'Single page',
          description: 'One page fills the window. Use the arrows to change pages. Scrolling stays on this page by default.',
        },
      ],
      onchange: (value) => {
        view.setLayout(value);
        scrollTurn.hidden = value !== 'single';
        ctx.app.persistViewerSettings();
      },
    });

    const scrollTurn = checkbox({
      label: 'Allow scrolling to change pages', checked: view.scrollChangesPage,
      onchange: (checked) => {
        view.scrollChangesPage = checked;
        ctx.app.persistViewerSettings();
      },
    });
    scrollTurn.hidden = view.layout !== 'single';

    // Which text can be selected over the page. The PDF's own text is there from
    // the moment a file is opened; the OCR layer only exists once OCR has run,
    // so its switch stays off and disabled until then.
    const sources = view.textSources ?? { pdf: false, ocr: false };
    const showPdfText = checkbox({
      label: 'Show the PDF’s own text',
      checked: sources.pdf === true,
      onchange: (on) => { view.setTextSources({ pdf: on }); ctx.app.persistViewerSettings(); },
    });
    const showOcrText = checkbox({
      label: 'Show recognised (OCR) text',
      checked: sources.ocr === true,
      onchange: (on) => { view.setTextSources({ ocr: on }); ctx.app.persistViewerSettings(); },
    });
    const textNote = hint('');
    const syncTextAvailability = () => {
      const hasOcr = ctx.ws.pages.some((page) => page.ocr?.words?.length);
      showPdfText.checked = view.textSources?.pdf === true;
      showOcrText.checked = hasOcr && view.textSources?.ocr === true;
      showOcrText.querySelector('input').disabled = !hasOcr;
      if (!hasOcr) {
        showOcrText.checked = false;
        textNote.textContent = 'No recognised text yet — run OCR first and its text appears here.';
      } else {
        textNote.textContent = 'Switching a kind on marks it over the page. Either kind can be selected and copied, marked or not.';
      }
    };
    syncTextAvailability();
    ctx.onClose(ctx.ws.on('ocr', syncTextAvailability));

    const zoomLevel = select({
      value: 'fit',
      options: [
        { value: 'fit', label: 'Fit the window' },
        ...ZOOM_STEPS.map((value) => ({ value: String(value), label: `${value * 100}%` })),
      ],
      onchange: (value) => {
        view.setZoom(value === 'fit' ? null : Number(value));
        ctx.app.persistViewerSettings();
      },
    });

    // Kept in step when the zoom is changed from the wheel or the keyboard.
    const syncZoom = (zoom, isFit) => {
      for (const option of zoomLevel.querySelectorAll('[data-current]')) option.remove();
      if (!isFit && ![...zoomLevel.options].some((option) => option.value === String(zoom))) {
        zoomLevel.appendChild(h('option', { value: String(zoom), dataset: { current: 'true' } }, zoomLabel(zoom)));
      }
      zoomLevel.value = isFit ? 'fit' : String(zoom);
      syncReadout(zoom);
    };
    const readout = h('input.viewer__zoomvalue', { 'aria-label': 'Viewer zoom (%)' });
    const syncReadout = wireZoomInput(readout, {
      getZoom: () => view.effectiveZoom(),
      setZoom: zoom => { view.setZoom(zoom); ctx.app.persistViewerSettings(); },
    });
    ctx.app.onViewerZoom = syncZoom;
    ctx.onClose(() => { ctx.app.onViewerZoom = null; });
    syncZoom(view.effectiveZoom(), view.zoom === null);

    return h('div',
      section('Zoom',
        h('div.inline',
          button('−', { onclick: () => view.zoomBy(-1), title: 'Zoom out (minus key)' }),
          readout,
          button('+', { onclick: () => view.zoomBy(1), title: 'Zoom in (plus key)' }),
        ),
        field(null, zoomLevel),
        buttonRow(button('Fit the window', { onclick: () => { view.setZoom(null); ctx.app.persistViewerSettings(); } })),
      ),
      section('Page layout', layout, scrollTurn,
        hint('Remembered for next time.'),
      ),
      section('Text',
        showPdfText, showOcrText, textNote,
        hint('Both kinds of text can be selected and copied on the page. Switching one on marks it, blue for the PDF’s own text and green for recognised words.'),
      ),
      section('Moving around',
        hint('Wheel scrolls · Shift and wheel moves sideways · hold the middle mouse button '
          + 'to drag the page · Ctrl and wheel zooms · arrow keys, Page Up and Page Down work '
          + 'too. Only the document moves — the toolbars stay put.'),
      ),
    );
  },
};

export default [viewer];
