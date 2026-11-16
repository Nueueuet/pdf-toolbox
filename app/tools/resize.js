import { h } from '../util/dom.js';
import { section, field, hint, select, numberInput, primary, buttonRow } from '../ui/controls.js';
import { pageScope } from './organize.js';
import { resizedGeometry, resizePages, PAPER_FORMATS } from '../core/resize.js';
import { progressToast } from '../ui/toast.js';

export default [{
  id: 'resize', label: 'Format & scale', group: 'Organise', mode: 'any',
  icon: 'M4 10V4h6 M14 4h6v6 M20 14v6h-6 M10 20H4v-6 M4 4l6 6 M20 20l-6-6',
  blurb: 'Fit any page or plan onto a paper format, or enlarge and reduce it by a percentage.',
  panel(ctx) {
    const scope = pageScope(ctx);
    const mode = select({ value: 'format', options: [
      { value: 'format', label: 'Fit to paper format' }, { value: 'percent', label: 'Scale by percentage' },
    ] });
    const paper = select({ value: 'a4', options: Object.keys(PAPER_FORMATS).map((value) => ({
      value, label: value.startsWith('a') ? value.toUpperCase() : value[0].toUpperCase() + value.slice(1),
    })) });
    const orientation = select({ value: 'auto', options: [
      { value: 'auto', label: 'Automatic · follow each page' },
      { value: 'portrait', label: 'Portrait' }, { value: 'landscape', label: 'Landscape' },
    ] });
    const margin = numberInput({ value: 0, min: 0, max: 100, step: 1 });
    const percent = numberInput({ value: 100, min: 1, max: 1000, step: 1 });
    const formats = h('div', field('Paper format', paper), field('Orientation', orientation), field('Margin (mm)', margin));
    const percentages = field('Scale (%)', percent, '50% halves the width and height; 200% doubles them. The paper size changes with the content.');
    const preview = hint('');
    const settings = () => ({ mode: mode.value, paper: paper.value, orientation: orientation.value,
      margin: margin.valueAsNumber, percent: percent.valueAsNumber });
    let running = false;
    const apply = primary('Apply format & scale', { onclick: async () => {
      if (running) return;
      const pages = scope.resolve();
      if (!pages?.length) return;
      running = true;
      apply.disabled = true;
      const progress = progressToast('Resizing pages…');
      try {
        const count = await resizePages(ctx.ws, pages, { ...settings(), exportOptions: ctx.app.exportOptions() });
        progress.done(`Resized ${count} ${count === 1 ? 'page' : 'pages'} · Undo to restore the original size`);
      } catch (err) {
        console.error(err);
        progress.fail(`Resize failed: ${err.message}`);
      } finally { running = false; refresh(); }
    } });
    const refresh = () => {
      formats.hidden = mode.value !== 'format';
      percentages.hidden = mode.value !== 'percent';
      const pages = scope.resolve();
      apply.disabled = true;
      if (!pages?.length) { preview.textContent = 'Enter a valid page range.'; return; }
      try {
        const boxes = pages.map((page) => resizedGeometry(page, settings()));
        const first = boxes[0];
        const scales = boxes.map((box) => box.scale * 100);
        const min = Math.min(...scales).toFixed(1), max = Math.max(...scales).toFixed(1);
        preview.textContent = `${pages.length} ${pages.length === 1 ? 'page' : 'pages'} · first page: ${(first.w * 25.4 / 72).toFixed(1)} × ${(first.h * 25.4 / 72).toFixed(1)} mm · scale ${min === max ? min : `${min}–${max}`}%.`;
        apply.disabled = running;
      } catch (err) { preview.textContent = err.message; }
    };
    for (const control of [scope.el, mode, paper, orientation, margin, percent]) {
      control.addEventListener('input', refresh);
      control.addEventListener('change', refresh);
    }
    scope.el.addEventListener('click', refresh);
    ctx.onClose(ctx.ws.on('pages', refresh));
    refresh();
    return h('div', section('Apply to', scope.el),
      section('Size', field('Resize mode', mode), formats, percentages),
      section('Result', preview,
        hint('The whole visible page is fitted proportionally, enlarged or reduced as needed. Nothing is stretched or cropped.'),
        buttonRow(apply),
        hint('Save PDF and Print use the new size. For an exact percentage on paper, print at actual size (100%). Ctrl+Z restores the original.')),
    );
  },
}];
