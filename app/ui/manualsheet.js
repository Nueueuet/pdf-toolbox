import { h } from '../util/dom.js';
import { modal } from './modal.js';
import { field, hint, button, primary, buttonRow, numberInput, select, checkbox } from './controls.js';
import { openDocument } from '../core/pdfjs.js';
import { fitManualSheet } from '../core/manualsheet.js';

const MM = 72 / 25.4;

/** Edits a private draft. Cancel never touches the workspace. */
export async function editManualSheet(draft) {
  const layoutState = () => JSON.stringify({ items: draft.items, width: draft.width, height: draft.height });
  const initialState = layoutState();
  const guard = event => {
    if (layoutState() === initialState) return;
    event.preventDefault(); event.returnValue = 'The scan arrangement has not been applied.';
  };
  const pdf = await openDocument(draft.bytes.slice());
  const canvases = [];
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n), size = draft.sizes[n - 1];
      const viewport = page.getViewport({ scale: Math.min(2, 1200 / Math.max(size.w, size.h)) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport, intent: 'print' }).promise;
      canvases.push(canvas);
    }
  } finally { await pdf.destroy(); }
  window.addEventListener('beforeunload', guard);
  try {
    return await modal({ title: 'Arrange scan parts', width: 1200, dismissable: false, render: close => {
      let selected = draft.items[0].index, zoom = 1, factor = 1;
      const history = [], future = [];
      const snapshot = () => JSON.stringify({ items: draft.items, width: draft.width, height: draft.height });
      const record = () => { history.push(snapshot()); if (history.length > 100) history.shift(); future.length = 0; };
      const selectedItem = () => draft.items.find(i => i.index === selected);
      const part = select({ options: draft.items.map(i => ({ value: String(i.index), label: `Part ${i.index + 1}` })),
        value: String(selected), onchange: value => { selected = Number(value); refresh(); } });
      part.setAttribute('aria-label', 'Selected scan part');
      const x = numberInput({ step: .1 }), y = numberInput({ step: .1 });
      const angle = numberInput({ step: .1 }), scale = numberInput({ min: .1, max: 10000, step: .1 });
      const width = numberInput({ min: 1, max: 5080, step: .1 }), height = numberInput({ min: 1, max: 5080, step: .1 });
      for (const [input, label] of [[x,'Part X (mm)'],[y,'Part Y (mm)'],[angle,'Part rotation (degrees)'],[scale,'Part scale (%)'],[width,'Sheet width (mm)'],[height,'Sheet height (mm)']]) input.setAttribute('aria-label', label);
      const transparent = checkbox({ label: 'See through selected part for alignment', checked: false, onchange: () => refresh() });
      const status = hint('');
      const paper = h('div.manual-sheet__paper', { 'aria-label': 'Manual sheet', tabindex: '0' });
      const scroll = h('div.manual-sheet__scroll', paper);
      const nodes = canvases.map((canvas, index) => h('div.manual-sheet__part', {
        tabindex: '0', role: 'button', 'aria-label': `Scan part ${index + 1}`, dataset: { part: String(index) },
      }, canvas));
      nodes.forEach(node => paper.append(node));
      const undo = button('Undo', { onclick: () => restore(history, future) });
      const redo = button('Redo', { onclick: () => restore(future, history) });
      function restore(from, to) {
        if (!from.length) return;
        to.push(snapshot()); Object.assign(draft, JSON.parse(from.pop())); refresh();
      }
      function refresh() {
        factor = Math.min(720 / draft.width, 490 / draft.height) * zoom;
        paper.style.width = `${draft.width * factor}px`; paper.style.height = `${draft.height * factor}px`;
        draft.items.forEach((item, z) => {
          const node = nodes[item.index], size = draft.sizes[item.index];
          Object.assign(node.style, { left: `${item.x * factor}px`, top: `${item.y * factor}px`,
            width: `${size.w * item.scale * factor}px`, height: `${size.h * item.scale * factor}px`,
            transform: `translate(-50%, -50%) rotate(${item.angle}deg)`, zIndex: String(z),
            opacity: transparent.checked && item.index === selected ? '.5' : '1' });
          node.classList.toggle('is-selected', item.index === selected);
          node.setAttribute('aria-pressed', String(item.index === selected));
        });
        const item = selectedItem();
        part.value = String(selected);
        x.value = (item.x / MM).toFixed(3); y.value = (item.y / MM).toFixed(3);
        angle.value = Number(item.angle.toFixed(3)); scale.value = Number((item.scale * 100).toFixed(3));
        width.value = (draft.width / MM).toFixed(3); height.value = (draft.height / MM).toFixed(3);
        status.textContent = `Part ${selected + 1} · layer ${draft.items.indexOf(item) + 1} of ${draft.items.length} (last = top) · view ${Math.round(zoom * 100)}%`;
        undo.disabled = !history.length; redo.disabled = !future.length;
      }
      for (const [input, key, multiplier] of [[x,'x',MM],[y,'y',MM],[angle,'angle',1],[scale,'scale',.01]]) {
        input.addEventListener('change', () => {
          if (!input.checkValidity() || !Number.isFinite(input.valueAsNumber)) { refresh(); return; }
          record(); selectedItem()[key] = input.valueAsNumber * multiplier; refresh();
        });
      }
      for (const [input, key] of [[width,'width'],[height,'height']]) input.addEventListener('change', () => {
        if (!input.checkValidity() || !Number.isFinite(input.valueAsNumber)) { refresh(); return; }
        record(); draft[key] = input.valueAsNumber * MM; refresh();
      });
      const reorder = front => {
        record(); const item = selectedItem(); draft.items.splice(draft.items.indexOf(item), 1);
        front ? draft.items.push(item) : draft.items.unshift(item); refresh();
      };
      let drag = null;
      paper.addEventListener('pointerdown', event => {
        const node = event.target.closest('.manual-sheet__part');
        if (!node || event.button !== 0) return;
        event.preventDefault(); selected = Number(node.dataset.part); node.focus({ preventScroll: true });
        const item = selectedItem();
        drag = { x: event.clientX, y: event.clientY, fromX: item.x, fromY: item.y, factor, recorded: false };
        paper.setPointerCapture(event.pointerId); refresh();
      });
      paper.addEventListener('pointermove', event => {
        if (!drag) return;
        if (!(event.buttons & 1)) { drag = null; return; }
        const dx = (event.clientX - drag.x) / drag.factor, dy = (event.clientY - drag.y) / drag.factor;
        if (!dx && !dy) return;
        if (!drag.recorded) { record(); drag.recorded = true; }
        Object.assign(selectedItem(), { x: drag.fromX + dx, y: drag.fromY + dy }); refresh();
      });
      for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) paper.addEventListener(type, () => { drag = null; });
      const root = h('div.manual-sheet',
        h('div.manual-sheet__main', buttonRow(
          button('Zoom −', { onclick: () => { zoom = Math.max(.25, zoom / 1.5); refresh(); } }),
          button('Zoom +', { onclick: () => { zoom = Math.min(8, zoom * 1.5); refresh(); } }), undo, redo), scroll,
          hint('Drag a part, or use arrow keys: 0.1 mm per press · Shift: 1 mm. Select covered parts in the list.')),
        h('div.manual-sheet__settings', field('Selected part', part),
          h('div.grid2', field('Centre X (mm)', x), field('Centre Y (mm)', y)),
          h('div.grid2', field('Rotation (°)', angle), field('Scale (%)', scale)),
          buttonRow(button('Send to back', { onclick: () => reorder(false) }), button('Bring to front', { onclick: () => reorder(true) })),
          transparent, status,
          h('div.grid2', field('Sheet width (mm)', width), field('Sheet height (mm)', height)),
          button('Fit sheet to parts', { onclick: () => { record(); fitManualSheet(draft); refresh(); } }),
          hint('Overlap is allowed. White areas of the top part cover the parts below. Transparency is only an alignment aid. Anything outside the sheet is cropped.'),
          buttonRow(button('Cancel', { onclick: () => close(null) }), primary('Apply arrangement', { onclick: () => close(draft) }))),
      );
      root.addEventListener('keydown', event => {
        event.stopPropagation(); // Editing keys must not change the underlying document.
        if (/^(INPUT|SELECT|TEXTAREA)$/.test(event.target.tagName)) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
          event.preventDefault(); event.shiftKey ? restore(future, history) : restore(history, future); return;
        }
        const delta = { ArrowLeft: [-1,0], ArrowRight: [1,0], ArrowUp: [0,-1], ArrowDown: [0,1] }[event.key];
        if (!delta) return;
        event.preventDefault(); record(); const step = MM * (event.shiftKey ? 1 : .1);
        selectedItem().x += delta[0] * step; selectedItem().y += delta[1] * step; refresh();
      });
      refresh(); return root;
    } });
  } finally {
    window.removeEventListener('beforeunload', guard);
    for (const canvas of canvases) canvas.width = canvas.height = 0;
  }
}
