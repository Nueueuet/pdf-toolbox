import { h } from '../util/dom.js';
import { section, field, hint, select, primary, buttonRow, button } from '../ui/controls.js';
import { pageScope } from './organize.js';
import { planSheets, applyPagesPerSheet, PAGES_PER_SHEET, sheetLayout } from '../core/sheets.js';
import { progressToast } from '../ui/toast.js';
import { PAPER_FORMATS } from '../core/paper.js';
import { prepareManualSheet, applyManualSheet } from '../core/manualsheet.js';
import { editManualSheet } from '../ui/manualsheet.js';

export default [{
  id: 'sheets',
  label: 'Pages per sheet',
  group: 'Organise',
  mode: 'any',
  icon: 'M3 5h18v14H3z M12 5v14 M6 9h3 M6 12h3 M15 9h3 M15 12h3',
  blurb: 'Place multiple pages on one sheet. Choose how many and exactly which pages to combine.',
  panel(ctx) {
    const scope = pageScope(ctx, { label: 'Pages to combine' });
    const perSheet = select({ value: '2', options: PAGES_PER_SHEET.map((count) => ({
      value: String(count), label: count === 1 ? '1 page per sheet · restore originals' : `${count} pages per sheet`,
    })) });
    const layout = hint('');
    const paper = select({ value: 'a4', options: Object.keys(PAPER_FORMATS).map(value => ({
      value, label: value.startsWith('a') ? value.toUpperCase() : value[0].toUpperCase() + value.slice(1),
    })) });
    const orientation = select({ value: 'landscape', options: [
      { value: 'landscape', label: 'Landscape' }, { value: 'portrait', label: 'Portrait' },
    ] });
    const preview = hint('');
    let running = false;
    const manual = button('Arrange scans manually', { onclick: async () => {
      if (running) return;
      const pages = scope.resolve();
      if (!pages?.length) return;
      running = true; manual.disabled = true; apply.disabled = true;
      const progress = progressToast('Preparing scan parts…');
      try {
        const expected = ctx.ws.documentState();
        const size = [...PAPER_FORMATS[paper.value]];
        if (orientation.value === 'landscape') size.reverse();
        const draft = await prepareManualSheet(ctx.ws, pages, ...size, ctx.app.exportOptions());
        progress.done();
        const edited = await editManualSheet(draft);
        if (edited) {
          await applyManualSheet(ctx.ws, pages, edited, expected);
          ctx.app.showGrid(); ctx.grid.setView('pages');
          scope.el.querySelector('input').value = String(ctx.ws.indexOf(pages[0].id) + 1);
        }
      } catch (err) { progress.fail(`Manual layout failed: ${err.message}`); }
      finally { running = false; refresh(); }
    } });
    const apply = primary('Apply 2 pages per sheet', { onclick: async () => {
      if (running) return;
      const pages = scope.resolve();
      if (!pages?.length) return;
      running = true;
      apply.disabled = true;
      const progress = progressToast('Arranging pages…');
      try {
        const pagesPerSheet = Number(perSheet.value);
        const count = await applyPagesPerSheet(ctx.ws, pages, {
          pagesPerSheet,
          paper: paper.value, orientation: orientation.value,
          exportOptions: ctx.app.exportOptions(),
        });
        ctx.app.showGrid();
        ctx.grid.setView('pages');
        // Page numbers now refer to the resulting sheets; start the next range afresh.
        scope.el.querySelector('input').value = 'all';
        progress.done(pagesPerSheet === 1
          ? count ? `Restored ${count} individual pages` : 'These pages are already individual pages'
          : `Created ${count} ${count === 1 ? 'sheet' : 'sheets'} · Undo to restore the original pages`);
      } catch (err) {
        console.error(err);
        progress.fail(`Layout failed: ${err.message}`);
      } finally {
        running = false;
        refresh();
      }
    } });
    const refresh = () => {
      const count = Number(perSheet.value);
      const { columns, rows } = sheetLayout(count, orientation.value);
      layout.textContent = `${columns} ${columns === 1 ? 'column' : 'columns'} × ${rows} ${rows === 1 ? 'row' : 'rows'}`;
      apply.textContent = count === 1 ? 'Restore 1 page per sheet' : `Apply ${count} pages per sheet`;
      paper.disabled = count === 1;
      orientation.disabled = count === 1;
      layout.textContent = count === 1 ? 'Restore the individual pages and their original sizes.' : layout.textContent;
      const pages = scope.resolve();
      apply.disabled = running || !pages?.length;
      manual.disabled = running || !pages?.length;
      if (!pages?.length) { preview.textContent = 'Enter a valid page range.'; return; }
      const plan = planSheets(ctx.ws, pages, count);
      const sheets = plan.filter((s) => s.arranged).length;
      const sourceCount = plan.filter((s) => s.arranged).reduce((sum, s) => sum + s.pages.length, 0);
      const [w, h] = PAPER_FORMATS[paper.value];
      const size = orientation.value === 'landscape' ? [h, w] : [w, h];
      preview.textContent = `${sourceCount} source pages → ${sheets} ${count === 1 ? 'individual pages' : 'sheets'}. ${plan.length} pages in the document afterwards.`
        + (count === 1 ? '' : ` ${paper.value.toUpperCase()} · ${size.map(n => (n * 25.4 / 72).toFixed(1)).join(' × ')} mm.`);
    };
    scope.el.addEventListener('input', refresh);
    scope.el.addEventListener('click', refresh);
    perSheet.addEventListener('change', refresh);
    orientation.addEventListener('change', refresh);
    paper.addEventListener('change', refresh);
    ctx.onClose(ctx.ws.on('pages', refresh));
    refresh();
    return h('div',
      section('Apply to', scope.el,
        hint('For example, 3-20 combines only pages 3 through 20. Pages before and after that range stay as they are.')),
      section('Sheet layout', field('Pages per sheet', perSheet), layout,
        field('Paper size', paper), field('Orientation', orientation)),
      section('Join scanned parts',
        hint('Place the chosen pages together on one sheet, including pages from different files. Move, rotate and overlap parts, and choose which part is on top.'),
        buttonRow(manual), hint('Select a manually joined sheet and open this editor again to adjust its parts.')),
      section('Result', preview,
        hint('Pages are scaled proportionally to fit the chosen sheet, keeping all visible content. They run left to right, then top to bottom, including across imported files. Unused spaces on the last sheet stay blank. Explicit cut points and gaps in your range start a new sheet.'),
        buttonRow(apply),
        hint('Choose 1 page per sheet to restore pages combined here during this session. You can also undo with Ctrl+Z. Save PDF and Print use the current layout; keep the printer at 1 page per sheet.')),
    );
  },
}];
