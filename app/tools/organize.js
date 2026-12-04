/** Merge, Split, Remove, Rotate and Crop — everything that rearranges pages. */
import { h, clear } from '../util/dom.js';
import {
  section, field, hint, button, primary, buttonRow, rangeField, numberInput,
  slider, checkbox, select, textInput,
} from '../ui/controls.js';
import { parseRange, formatRange } from '../util/ranges.js';
import { buildPdf } from '../core/export.js';
import { saveMany } from '../core/download.js';
import { renderPageCanvas } from '../core/render.js';
import { findBlankPages, BLANK_MODES } from '../core/blankpages.js';
import { normalizeQuarter } from '../core/workspace.js';
import { normalizeCrop, composeCrop } from '../core/geometry.js';
import { baseName } from '../util/format.js';
import { fillCounter, hasCounter, COUNTER_KINDS, markKind, setMarkKind } from '../core/counter.js';
import { progressToast, toast } from '../ui/toast.js';

/**
 * Shared "which pages?" control.
 *
 * Tools follow the page selection until the user enters a range. Save opts out
 * and starts at all. With no selected pages, the default covers the document.
 */
function pageScope(ctx, { label = 'Pages', defaultScope = 'selection' } = {}) {
  let followSelection = defaultScope === 'selection';
  const control = rangeField({ value: followSelection ? selectionRange(ctx) : 'all' });

  const resolve = () => {
    if (followSelection) control.value = selectionRange(ctx);
    const { pages, error } = parseRange(control.value, ctx.ws.pageCount);
    control.setError(error);
    return error ? null : ctx.ws.pagesByNumbers(pages);
  };
  control.addEventListener('input', () => { followSelection = false; resolve(); });

  const useSelection = button('', {
    onclick: () => {
      followSelection = true;
      control.value = selectionRange(ctx);
      control.setError(null);
      resolve();
    },
  });

  // Offered while pages are picked out, and named so the offer is not a riddle.
  const syncOffer = () => {
    const count = ctx.ws.selection.size;
    useSelection.hidden = count === 0;
    useSelection.textContent = `Use the ${count} ${count === 1 ? 'page' : 'pages'} selected`;
  };
  const el = h('div',
      field(label, control, 'Type “all” for the whole document, or a range: 1-10 · 1,4,10 · odd · last'),
      useSelection,
    );
  syncOffer();
  ctx.onClose(ctx.ws.on('selection', () => {
    syncOffer();
    if (followSelection) {
      resolve();
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }));
  return { el, resolve };
}

export function selectionRange(ctx) {
  const numbers = [...ctx.ws.selection].map((id) => ctx.ws.indexOf(id) + 1).filter((n) => n > 0);
  return numbers.length ? formatRange(numbers) : 'all';
}

// ------------------------------------------------------------------- merge

/**
 * Puts the unremovable `.pdf` beside a name box.
 *
 * Told in words — "saved as this, with .pdf added" — it is something to read and
 * believe. Shown beside the box, it is simply part of the name that happens not
 * to be yours to change, which is what it is.
 *
 * The box stays inside its own label, so clicking the label still lands in it.
 *
 * @param {HTMLElement} labelled the field, label and all
 * @param {HTMLInputElement} input the box inside it
 */
function withExtension(labelled, input) {
  const row = h('div.namerow');
  input.replaceWith(row);
  row.append(input, h('span.partrow__ext', '.pdf'));
  return labelled;
}

/**
 * Which of the names appear more than once.
 *
 * Compared without regard to case or surrounding spaces: Windows holds
 * "Bild 1.pdf" and "bild 1.pdf" to be the same file, so the second would quietly
 * replace the first.
 *
 * @param {string[]} names
 * @returns {Set<number>} the positions of the ones that clash
 */
function duplicateNames(names) {
  const seen = new Map();
  const clash = new Set();
  names.forEach((name, index) => {
    const key = String(name ?? '').trim().toLowerCase();
    if (!key) return;
    if (seen.has(key)) {
      clash.add(seen.get(key));
      clash.add(index);
    } else {
      seen.set(key, index);
    }
  });
  return clash;
}

const merge = {
  id: 'merge',
  label: 'Merge',
  group: 'Organise',
  // Stays where you are: the file list and the output name are panel work, and
  // being thrown back to the grid to type a name is how you lose your place.
  mode: 'any',
  icon: 'M8 3H5a2 2 0 0 0-2 2v3 M16 3h3a2 2 0 0 1 2 2v3 M3 16v3a2 2 0 0 0 2 2h3 M21 16v3a2 2 0 0 1-2 2h-3 M12 8v8 M8 12h8',
  blurb: 'Combine files into one PDF. Drag pages to reorder, or right-click a page to type an exact position.',
  panel(ctx) {
    const list = h('div.filelist');
    const scope = pageScope(ctx, { label: 'Pages to merge' });

    const outputName = textInput({
      value: baseName(ctx.ws.name),
      placeholder: 'document',
      // Only the caption follows a rename: redrawing the document for a change
      // of name made it flicker under every keystroke.
      oninput: (value) => ctx.app.renameDocument(value),
    });
    // The title bar and the save panel edit the same name, so it is followed
    // back — unless the caret is in this box, which would fight the typing.
    const followName = () => {
      if (document.activeElement !== outputName) outputName.value = baseName(ctx.ws.name);
    };
    ctx.onClose(ctx.ws.on('name', followName));
    ctx.onClose(ctx.ws.on('pages', followName));

    const renderList = () => {
      clear(list);
      const counts = new Map();
      for (const page of ctx.ws.pages) counts.set(page.srcId, (counts.get(page.srcId) ?? 0) + 1);

      if (counts.size === 0) {
        list.appendChild(hint('No files yet.'));
        return;
      }
      for (const [srcId, count] of counts) {
        const source = ctx.ws.sources.get(srcId);
        /*
         * The file's name is typed here rather than read.
         *
         * Renaming is not a change to the document, so it is not committed:
         * undo works on the list of pages, and a step that puts a name back
         * would be an undo that appears to do nothing.
         */
        const rename = h('input.partrow__name', {
          type: 'text',
          value: baseName(source?.name ?? 'Unknown'),
          spellcheck: 'false',
          'aria-label': `Name of ${source?.name ?? 'this file'}`,
          title: 'Click to rename this file',
          oninput: () => {
            const typed = rename.value.trim();
            if (!source || !typed) return;
            source.name = `${typed}.pdf`;
            // One file in the workspace is the document: what comes out of
            // saving *is* that file, so the two names are the same name.
            if (counts.size === 1) ctx.app.renameDocument(typed);
          },
        });

        const row = h('div.filerow',
          rename,
          h('span.partrow__ext', '.pdf'),
          h('span.filerow__meta', `${count} ${count === 1 ? 'page' : 'pages'}`),
          h('button.linkbtn', {
            type: 'button',
            onclick: () => ctx.commit(`Remove ${source?.name ?? 'file'}`, () => {
              const removed = ctx.ws.pages.filter((p) => p.srcId === srcId);
              ctx.ws.removed.push(...removed);
              ctx.ws.pages = ctx.ws.pages.filter((p) => p.srcId !== srcId);
            }),
          }, 'Remove'),
        );

        // The whole row is the name field, not just the text in it: a row is a
        // thin strip and the text rarely fills it, so clicking the space beside
        // a name has to land in the same place clicking the name does. Remove
        // is a button and stays one.
        row.addEventListener('pointerdown', (event) => {
          if (event.target.closest('button') || event.target === rename) return;
          event.preventDefault();
          rename.focus();
          rename.setSelectionRange(rename.value.length, rename.value.length);
        });

        list.appendChild(row);
      }
    };
    renderList();
    ctx.onClose(ctx.ws.on('pages', renderList));

    return h('div',
      section('Files', list,
        buttonRow(
          primary('Add files', { onclick: () => ctx.app.pickFiles() }),
          button('Add blank page', { onclick: () => ctx.app.addBlankPage() }),
        ),
      ),
      section('Order',
        hint('Drag any page in the grid to move it. Right-click → “Move to position…” to type a page number instead. Select several pages first to move them as a block.'),
      ),
      section('Output',
        scope.el,
        // The same name the title bar carries, offered where the saving happens
        // so it does not have to be hunted for at the top of the window.
        withExtension(field('File name', outputName), outputName),
        buttonRow(primary('Merge & save', { onclick: () => {
          const pages = scope.resolve();
          if (pages?.length) ctx.app.exportCurrent(pages);
        } })),
      ),
    );
  },
};

// ------------------------------------------------------------------- split

const split = {
  id: 'split',
  label: 'Split',
  group: 'Organise',
  // Cuts can be placed in the join between two pages in the viewer as well as
  // in the grid, so the tool no longer insists on the grid.
  mode: 'any',
  icon: 'M8 3v6a2 2 0 0 1-2 2H3 M16 3v6a2 2 0 0 0 2 2h3 M8 21v-6a2 2 0 0 0-2-2H3 M16 21v-6a2 2 0 0 1 2-2h3 M12 2v20',
  blurb: 'Cut the document into several files. Add as many cut points as you like — they are all applied at once.',
  panel(ctx) {
    const cutsInput = rangeField({ value: '' });
    const scope = pageScope(ctx, { label: 'Pages to split & save' });
    const cutsField = field('Cut after page', cutsInput, 'One or more page numbers. “3, 7” makes three files.');
    const preview = h('div.partlist');
    const everyN = numberInput({ value: 1, min: 1, max: 999 });
    const zipToggle = checkbox({ label: 'Bundle the parts into a .zip', checked: true });

    // The cuts live on the workspace so the grid can draw them and the user can
    // drag them there. This field is a second view onto the same state, so it
    // has to push changes out and pull them back in.
    let syncing = false;

    const pushToWorkspace = () => {
      const { pages, error } = cutsInput.value.trim()
        ? parseRange(cutsInput.value, Math.max(1, ctx.ws.pageCount - 1))
        : { pages: [], error: null };
      cutsInput.setError(error);
      if (error) return;
      syncing = true;
      ctx.ws.setCuts(pages);
      syncing = false;
      renderPreview();
    };

    const pullFromWorkspace = () => {
      if (syncing) return;
      cutsInput.value = formatRange(ctx.ws.cutList());
      cutsInput.setError(null);
      renderPreview();
    };

    /*
     * Names the user typed, kept by part number.
     *
     * The list is rebuilt whenever a cut moves, so anything typed into it has to
     * live outside the DOM or it would be lost on the next keystroke elsewhere.
     * A part that stops existing keeps its name in here, which is what you want
     * when a cut is dragged one page and back.
     */
    const chosenNames = new Map();

    /*
     * Naming the parts in sequence.
     *
     * The whole point of cutting every so many pages is to get a run of files —
     * "bild 1, bild 2, bild 3" — and typing each of those by hand undoes the
     * saving. With the switch on, one pattern names them all and the boxes below
     * show what will come out; with it off, each is typed separately.
     */
    const numbering = checkbox({ label: 'Number the parts', checked: false });
    const pattern = textInput({ value: `${baseName(ctx.ws.name)} {n}`, placeholder: 'bild {n}' });
    const counterKind = select({
      value: 'n',
      options: COUNTER_KINDS.map(({ key, label }) => ({ value: key, label })),
    });
    const numberFrom = textInput({ value: '1', placeholder: '1 or a' });
    const numberStep = numberInput({ value: 1, min: 1, max: 999 });

    const defaultName = (index) => `${baseName(ctx.ws.name)} cut ${index + 1}.pdf`;

    const nameFor = (index) => {
      if (numbering.checked) {
        const text = pattern.value.trim() || `${baseName(ctx.ws.name)} {n}`;
        const filled = fillCounter(hasCounter(text) ? text : setMarkKind(text, counterKind.value), index, {
          start: numberFrom.value.trim() || '1',
          step: Math.max(1, numberStep.valueAsNumber || 1),
        });
        return /\.pdf$/i.test(filled) ? filled : `${filled}.pdf`;
      }
      return chosenNames.get(index) || defaultName(index);
    };

    /**
     * Which parts are not to be saved, by part number.
     *
     * Outside the DOM like the names, because the list is rebuilt whenever a cut
     * moves. What is stored is the parts left *out*, so that a freshly built
     * list — with nothing in here at all — means "save everything", which is
     * what anyone opening the tool expects.
     */
    const skipped = new Set();

    const warning = h('p.partlist__warning', 'Two parts have the same name — the second would overwrite the first.');

    /**
     * Marks the names that appear twice.
     *
     * Kept apart from building the list, and deliberately so: this runs on every
     * keystroke, and rebuilding the rows would take away the very box being
     * typed into. Only classes and one line of text change here.
     */
    const markClashes = () => {
      const fields = [...preview.querySelectorAll('input.partrow__name')];
      const clash = duplicateNames(fields.map((el) => el.value));
      fields.forEach((el, index) => el.classList.toggle('is-clashing', clash.has(index)));
      warning.hidden = clash.size === 0;
    };

    const renderPreview = () => {
      clear(preview);
      const selected = scope.resolve();
      if (!selected) return;
      const ids = new Set(selected.map((p) => p.id));
      const ranges = ctx.ws.splitRanges();
      if (ranges.length < 2) {
        preview.appendChild(hint('Add at least one cut point to split the document.'));
        return;
      }
      ranges.forEach(([from, to], index) => {
        const numbers = ctx.ws.pages.slice(from - 1, to)
          .filter((p) => ids.has(p.id)).map((p) => ctx.ws.indexOf(p.id) + 1);
        if (!numbers.length) return;
        const keep = h('input.partrow__keep', {
          type: 'checkbox',
          checked: !skipped.has(index),
          title: 'Save this part',
          'aria-label': `Save part ${index + 1}`,
          onchange: () => {
            if (keep.checked) skipped.delete(index);
            else skipped.add(index);
            row.classList.toggle('is-skipped', !keep.checked);
          },
        });
        const name = h('input.input.partrow__name', {
          // Without the extension: it is shown beside the box instead, where it
          // cannot be deleted. A PDF is a PDF.
          value: baseName(nameFor(index)),
          spellcheck: 'false',
          // While a pattern is naming them, these show what will come out rather
          // than offering an edit that the next keystroke elsewhere would undo.
          readOnly: numbering.checked,
          'aria-label': `Name of part ${index + 1}`,
          title: numbering.checked ? 'Named by the pattern above' : 'Click to rename this part',
          oninput: () => {
            const typed = name.value.trim();
            // Compared without the extension, because that is what the box now
            // holds — against the name with one, every part counted as renamed
            // the moment it was touched.
            if (typed && typed !== baseName(defaultName(index))) chosenNames.set(index, typed);
            else chosenNames.delete(index);
            markClashes();
          },
        });
        const row = h(`div.partrow${skipped.has(index) ? '.is-skipped' : ''}`,
          keep,
          name,
          h('span.partrow__ext', '.pdf'),
          h('span.partrow__meta', `pages ${formatRange(numbers)}`),
        );
        preview.appendChild(row);
      });
      preview.appendChild(warning);
      markClashes();
    };

    const numberingFields = h('div.numbering',
      field('Pattern', pattern, 'The braces are where the count goes. Left out entirely, it is added at the end.'),
      field('Count in', counterKind),
      h('div.grid2', field('Start at', numberFrom), field('Count up by', numberStep)),
      hint('Counting in letters runs a, b, c … z, then aa, ab, ac. Start at a letter — “c” starts at c — and counting up by 2 gives a, c, e.'),
    );
    numberingFields.hidden = true;

    numbering.addEventListener('change', () => {
      numberingFields.hidden = !numbering.checked;
      /*
       * Switching numbering back on always brings the mark back with it.
       *
       * Without this, deleting the braces once left the pattern with nothing to
       * count in — and since a pattern with no mark gets one added at the end,
       * turning the switch off and on again silently kept naming every part the
       * same. Coming back to a switch that has just been turned on, what is
       * wanted is a pattern that counts.
       */
      if (numbering.checked && !hasCounter(pattern.value)) {
        pattern.value = setMarkKind(pattern.value.trim() || baseName(ctx.ws.name), counterKind.value);
      }
      renderPreview();
    });
    // The choice and the pattern are two views of the same thing: picking
    // letters rewrites the mark, and typing one by hand moves the choice.
    counterKind.addEventListener('change', () => {
      pattern.value = setMarkKind(pattern.value, counterKind.value);
      renderPreview();
    });
    pattern.addEventListener('input', () => {
      const kind = markKind(pattern.value);
      if (kind) counterKind.value = kind;
    });
    for (const control of [pattern, numberFrom, numberStep]) {
      control.addEventListener('input', renderPreview);
    }

    cutsInput.addEventListener('input', pushToWorkspace);
    scope.el.addEventListener('input', renderPreview);
    scope.el.addEventListener('click', renderPreview);
    ctx.onClose(ctx.ws.on('cuts', pullFromWorkspace));
    ctx.onClose(ctx.ws.on('pages', pullFromWorkspace));
    pullFromWorkspace();

    const applyEveryN = () => {
      const n = Math.max(1, everyN.valueAsNumber || 1);
      const cuts = [];
      for (let i = n; i < ctx.ws.pageCount; i += n) cuts.push(i);
      ctx.ws.setCuts(cuts);
    };

    const run = async () => {
      const ranges = ctx.ws.splitRanges();
      const selected = scope.resolve();
      if (!selected?.length) return;
      const ids = new Set(selected.map((p) => p.id));
      if (ranges.length < 2) {
        return toast('Add at least one cut point first', { tone: 'error' });
      }
      /*
       * The parts left out are skipped, not renumbered.
       *
       * A part's name comes from its position in the whole list — part three is
       * "bild 3" whether or not parts one and two are being saved. Filtering the
       * list first and counting again would quietly rename everything.
       */
      const wanted = ranges.filter(([from, to], index) => !skipped.has(index)
        && ctx.ws.pages.slice(from - 1, to).some((p) => ids.has(p.id)));
      if (wanted.length === 0) {
        return toast('No parts ticked — nothing to save', { tone: 'error' });
      }
      const result = { ranges };

      const base = baseName(ctx.ws.name);
      const progress = progressToast('Splitting…');
      try {
        const entries = [];
        let done = 0;
        for (const [index, [from, to]] of result.ranges.entries()) {
          if (skipped.has(index)) continue;
          const pages = ctx.ws.pages.slice(from - 1, to).filter((p) => ids.has(p.id));
          if (!pages.length) continue;
          progress.update(done++ / wanted.length, `Part ${entries.length + 1} of ${wanted.length}`);
          const bytes = await buildPdf(ctx.ws, pages, ctx.app.exportOptions());
          // Whatever the list shows is what gets saved, typed or not.
          const chosen = nameFor(index);
          entries.push({ name: /\.pdf$/i.test(chosen) ? chosen : `${chosen}.pdf`, data: bytes });
        }
        const outcome = await saveMany(entries, {
          zipName: `${base} split.zip`,
          zipThreshold: zipToggle.checked ? 2 : Infinity,
        });
        progress.done(`Saved ${outcome.count} files${outcome.zipped ? ' as a zip' : ''}`);
      } catch (err) {
        console.error(err);
        progress.fail(`Split failed: ${err.message}`);
      }
    };

    /*
     * A cut at the page you are on, for when there is no gap to click.
     *
     * In the grid and in the continuous viewer a cut is placed in the join
     * between two pages. Reading one page at a time there is no join on screen —
     * the pages either side are not there — so the same act needs a button.
     */
    const cutHere = () => {
      const page = ctx.currentPage();
      const after = page ? ctx.ws.indexOf(page.id) + 1 : 0;
      if (after < 1 || after >= ctx.ws.pageCount) {
        return toast('The last page has nothing after it to cut', { tone: 'error' });
      }
      ctx.ws.toggleCut(after);
      toast(ctx.ws.cutList().includes(after) ? `Splitting after page ${after}` : `Split after page ${after} removed`);
    };

    return h('div',
      section('Cut points',
        scope.el,
        cutsField,
        h('div.inline',
          hint('Or cut every'), everyN, hint('pages'),
          button('Apply', { onclick: applyEveryN }),
        ),
        buttonRow(
          button('Cut after this page', { onclick: cutHere }),
          button('Clear all cuts', { onclick: () => ctx.ws.setCuts([]) }),
        ),
        hint('Click the gap between two pages to cut there, in the viewer or in the overview; click the scissors again to remove that cut. While this tool is open, every possible cut position is marked.'),
      ),
      section('Result',
        numbering,
        numberingFields,
        preview,
        zipToggle,
      ),
      section(null, buttonRow(primary('Split & save', { onclick: run }))),
    );
  },
};

// ------------------------------------------------------------------ remove

const remove = {
  id: 'remove',
  label: 'Remove',
  group: 'Organise',
  mode: 'any',
  icon: 'M3 6h18 M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2 M19 6l-1 13a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6 M10 11v6 M14 11v6',
  blurb: 'Take pages out of the document. Removed pages are kept here so you can put them back.',
  panel(ctx) {
    const scope = pageScope(ctx, { label: 'Pages to remove' });
    const blankScope = pageScope(ctx, { label: 'Check for blank pages', defaultScope: 'all' });
    const blankMode = select({ options: BLANK_MODES, value: 'colour' });
    let checking = false;
    const removeBlank = primary('Remove blank pages', { onclick: async () => {
      if (checking) return;
      const pages = blankScope.resolve();
      if (!pages?.length) return;
      checking = true;
      removeBlank.disabled = true;
      const progress = progressToast('Checking for blank pages…');
      try {
        const blank = await findBlankPages(ctx.ws, pages, {
          mode: blankMode.value,
          onProgress: (fraction, message) => progress.update(fraction, message),
        });
        if (blank.length) ctx.app.removePages(blank, 'Remove blank pages');
        progress.done(blank.length ? null : 'No blank pages found in this range');
      } catch (err) {
        progress.fail(`Could not remove blank pages: ${err.message}`);
      } finally { checking = false; removeBlank.disabled = false; }
    } });
    const bin = h('div.bin');

    /**
     * Mirrors whichever view the workspace is showing: removing a file in the
     * Files view should give back a file, not a heap of loose pages.
     */
    const renderBin = () => {
      clear(bin);
      if (ctx.ws.removed.length === 0) {
        bin.appendChild(hint('Nothing removed yet.'));
        return;
      }

      const byFile = ctx.grid.view === 'files';
      const groups = byFile ? groupRemovedByFile(ctx.ws) : ctx.ws.removed.map((page) => ({
        key: page.id,
        pages: [page],
        title: ctx.ws.source(page)?.name ?? 'page',
        subtitle: `was page ${(page.meta.removedFrom ?? 0) + 1}`,
      }));

      const noun = byFile
        ? `${groups.length} ${groups.length === 1 ? 'file' : 'files'}`
        : `${ctx.ws.removed.length} ${ctx.ws.removed.length === 1 ? 'page' : 'pages'}`;

      bin.appendChild(h('div.bin__head',
        h('span', `${noun} removed`),
        h('button.linkbtn', { type: 'button', onclick: restoreAll }, 'Restore all'),
        h('button.linkbtn.is-danger', {
          type: 'button',
          onclick: () => ctx.commit('Empty removed pages', () => { ctx.ws.removed = []; }),
        }, 'Discard'),
      ));

      for (const group of groups) {
        const thumb = h('div.bin__thumb');
        bin.appendChild(h('div.bin__row', thumb,
          h('div.bin__meta',
            h('span.bin__name', group.title),
            h('span.bin__sub', group.subtitle),
          ),
          h('button.linkbtn', { type: 'button', onclick: () => restoreMany(group.pages) }, 'Put back'),
        ));

        renderPageCanvas(ctx.ws, group.pages[0], { scale: 0.16 })
          .then(({ canvas }) => { if (thumb.isConnected) thumb.replaceChildren(canvas); })
          .catch(() => {});
      }
    };

    const restoreMany = (pages) => ctx.commit(
      pages.length === 1 ? 'Restore page' : `Restore ${pages.length} pages`,
      () => {
        const ids = new Set(pages.map((p) => p.id));
        ctx.ws.removed = ctx.ws.removed.filter((p) => !ids.has(p.id));
        // Reinstated in their original order, so each index still means
        // something by the time the next page is put back.
        const ordered = [...pages].sort((a, b) => (a.meta.removedFrom ?? 0) - (b.meta.removedFrom ?? 0));
        for (const page of ordered) {
          const at = Math.min(page.meta.removedFrom ?? ctx.ws.pages.length, ctx.ws.pages.length);
          ctx.ws.pages.splice(at, 0, page);
        }
      },
    );

    const restoreAll = () => ctx.commit('Restore all pages', () => {
      // Reinstate in original order so indices stay meaningful as we go.
      const back = [...ctx.ws.removed].sort((a, b) => (a.meta.removedFrom ?? 0) - (b.meta.removedFrom ?? 0));
      ctx.ws.removed = [];
      for (const page of back) {
        const at = Math.min(page.meta.removedFrom ?? ctx.ws.pages.length, ctx.ws.pages.length);
        ctx.ws.pages.splice(at, 0, page);
      }
    });

    renderBin();
    ctx.onClose(ctx.ws.on('pages', renderBin));
    ctx.onClose(ctx.ws.on('view', renderBin));

    const run = () => {
      const pages = scope.resolve();
      if (!pages) return;
      if (pages.length === 0) return toast('No pages matched', { tone: 'error' });
      if (pages.length === ctx.ws.pageCount) return toast('That would remove every page', { tone: 'error' });
      ctx.app.removePages(pages);
    };

    return h('div',
      section('Remove', scope.el, buttonRow(primary('Remove pages', { onclick: run }))),
      section('Blank pages',
        blankScope.el,
        field('Count as blank', blankMode, 'A page showing one even colour — white, black, grey or a solid colour — counts as blank and goes. Choose “white” to keep coloured pages and remove only white or nearly white ones.'),
        buttonRow(removeBlank),
        hint('Checks all pages by default. Enter a range to keep blank pages elsewhere. Pages with text, form entries, pictures or marks are kept; loose specks and scan noise on an otherwise even page are not content. Removed pages can be restored here or with Ctrl+Z.')),
      section('Removed pages', bin),
    );
  },
};

// ------------------------------------------------------------------ mirror

/*
 * Its own entry in the rail rather than a corner of Rotate.
 *
 * Turning and reflecting are different things — one is a property a PDF carries
 * and the other has to be redrawn — and looking for "mirror" inside a tool
 * called "rotate" is not where anyone looks first.
 */
const mirror = {
  id: 'mirror',
  label: 'Mirror',
  group: 'Organise',
  mode: 'any',
  icon: 'M12 3v18 M6 8 3 12l3 4Z M18 8l3 4-3 4Z',
  blurb: 'Flip pages left to right, or top to bottom.',
  panel(ctx) {
    const scope = pageScope(ctx);

    const flip = (axis) => {
      const pages = scope.resolve();
      if (!pages) return;
      const key = axis === 'x' ? 'flipX' : 'flipY';
      ctx.commit(axis === 'x' ? 'Mirror across' : 'Mirror down', () => {
        for (const page of pages) page[key] = !page[key];
      });
    };

    const reset = () => {
      const pages = scope.resolve();
      if (!pages) return;
      ctx.commit('Undo mirroring', () => {
        for (const page of pages) {
          page.flipX = false;
          page.flipY = false;
        }
      });
    };

    return h('div',
      section('Pages', scope.el),
      section('Flip',
        buttonRow(
          primary('⇄ Left to right', { onclick: () => flip('x') }),
          primary('⇅ Top to bottom', { onclick: () => flip('y') }),
        ),
        buttonRow(button('Back to normal', { onclick: reset })),
        hint('Pressing the same one again turns it back. A mirrored page is redrawn as an image, so its text stops being selectable — a quarter turn does not do that.'),
      ),
    );
  },
};

// ------------------------------------------------------------------ rotate

const rotate = {
  id: 'rotate',
  label: 'Rotate',
  group: 'Organise',
  // Works wherever you are: turning a page you are reading is as natural a thing
  // to want as turning one you picked out of the grid.
  mode: 'any',
  icon: 'M21 12a9 9 0 1 1-3-6.7 M21 3v6h-6',
  blurb: 'Turn pages a quarter at a time, or to any angle.',
  panel(ctx) {
    const scope = pageScope(ctx);
    const angle = slider({ value: 0, min: -180, max: 180, step: 1, format: (v) => `${v}°` });
    const angleNote = hint('Free angles are rendered as an image, so text on those pages stops being selectable. Quarter turns keep it intact.');

    const quarter = (delta) => {
      const pages = scope.resolve();
      if (!pages) return;
      ctx.commit(`Rotate ${delta > 0 ? 'right' : 'left'}`, () => {
        for (const page of pages) page.rotate = normalizeQuarter(page.rotate + delta);
      });
    };

    const applyFree = () => {
      const pages = scope.resolve();
      if (!pages) return;
      const value = angle.value;
      ctx.commit('Set angle', () => {
        for (const page of pages) page.angle = value;
      });
    };

    return h('div',
      section('Pages', scope.el),
      section('Quarter turns',
        buttonRow(
          button('↺ 90° left', { onclick: () => quarter(-90) }),
          button('↻ 90° right', { onclick: () => quarter(90) }),
          button('180°', { onclick: () => quarter(180) }),
        ),
      ),
      section('Any angle',
        field('Angle', angle),
        buttonRow(
          primary('Apply angle', { onclick: applyFree }),
          button('Reset to 0°', {
            onclick: () => {
              const pages = scope.resolve();
              if (pages) ctx.commit('Reset angle', () => { for (const p of pages) p.angle = 0; });
            },
          }),
        ),
        angleNote,
      ),
    );
  },
};

// -------------------------------------------------------------------- crop

const crop = {
  id: 'crop',
  label: 'Crop',
  group: 'Organise',
  mode: 'viewer',
  editorMode: 'crop',
  icon: 'M6 2v14a2 2 0 0 0 2 2h14 M2 6h14a2 2 0 0 1 2 2v14',
  blurb: 'Drag the frame to choose the visible area, then apply it to this page or to a range.',
  panel(ctx) {
    const scope = pageScope(ctx);
    const targets = scope.resolve;

    const apply = () => {
      const box = normalizeCrop(ctx.editor.currentCrop());
      const pages = targets();
      if (!pages) return;
      if (!box) return toast('The frame covers the whole page — nothing to crop', { tone: 'error' });
      // What the rectangle covers is what will be left, so the view is held on
      // the rectangle: the crop lands where you were already looking.
      ctx.editor.anchorOnCrop?.();
      ctx.commit('Crop', () => {
        // Measured inside whatever the page already shows, so trimming a little
        // more off an already trimmed page takes it off where you drew it.
        for (const page of pages) page.crop = composeCrop(page.crop, box);
      });
      // The rectangle belonged to the page as it was; the page is now the part
      // it covered, so it goes back to the whole of what is left.
      ctx.editor.setCrop(null);
      toast(`Cropped ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`, { tone: 'success' });
    };

    const reset = () => {
      const pages = targets();
      if (!pages) return;
      ctx.commit('Reset crop', () => {
        for (const page of pages) page.crop = null;
      });
      ctx.editor.setCrop(null);
    };

    return h('div',
      section('Apply to', scope.el),
      section(null,
        buttonRow(primary('Apply crop', { onclick: apply }), button('Reset', { onclick: reset })),
        hint('Cropping keeps the text selectable — it changes the visible box rather than redrawing the page.'),
      ),
    );
  },
};

/** Removed pages bundled back into the files they came from. */
function groupRemovedByFile(ws) {
  const groups = new Map();
  for (const page of ws.removed) {
    if (!groups.has(page.srcId)) groups.set(page.srcId, []);
    groups.get(page.srcId).push(page);
  }
  return [...groups.entries()].map(([srcId, pages]) => {
    const source = ws.sources.get(srcId);
    const whole = source && pages.length === source.pageCount;
    return {
      key: srcId,
      pages,
      title: source?.name ?? 'file',
      subtitle: whole
        ? `whole file · ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`
        : `${pages.length} of ${source?.pageCount ?? '?'} pages`,
    };
  });
}

export default [merge, split, remove, rotate, mirror, crop];
export { pageScope, withExtension };
