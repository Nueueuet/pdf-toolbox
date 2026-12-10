/**
 * The single document model every tool reads and writes.
 *
 * Design notes
 * ------------
 * - A *source* is an imported file (PDF or image). Sources are immutable and
 *   append-only, which is what lets undo be cheap: history snapshots only the
 *   page list, never the file bytes.
 * - A *page* is a lightweight reference into a source plus the edits stacked on
 *   top of it (rotation, crop, annotations, an optional raster override). Merge,
 *   split, remove and reorder are all just operations on this array — which is
 *   why they compose instead of each needing their own pipeline.
 * - Rasters (from compress/upscale/background) live in a side store keyed by id
 *   so that history snapshots stay small.
 */
import { openDocument, isPasswordError } from './pdfjs.js';
import { releaseAll } from './parsecache.js';
import { LAYOUT_KEY, unpackLayout } from './layout.js';
import { uid, baseName } from '../util/format.js';

export class Workspace extends EventTarget {
  constructor() {
    super();
    /** @type {Map<string, Source>} */
    this.sources = new Map();
    /**
     * Names for file groups that no longer have a source of their own: the
     * pieces a merged document was made of, read back from the saved file.
     * @type {Map<string, string>}
     */
    this.fileNames = new Map();
    /** @type {Page[]} */
    this.pages = [];
    /** @type {Page[]} pages removed by the Remove tool, recoverable */
    this.removed = [];
    /** @type {Set<string>} ids of selected pages */
    this.selection = new Set();
    /** @type {Map<string, RasterEntry>} */
    this.rasters = new Map();
    /**
     * Split points, as 1-based page numbers meaning "cut *after* this page".
     * They live here rather than inside the Split panel so the page grid can
     * draw them and let the user drag them straight on the pages.
     * @type {Set<number>}
     */
    this.cuts = new Set();
    this.name = 'document';
    /**
     * How text typed into a PDF's own form fields is written: colour, font
     * family, and size in points (0 lets the field choose, as PDFs do).
     * @type {{color: string, family: string, size: number}}
     */
    this.formStyle = { color: '#111827', family: 'Helvetica', size: 0 };

    this.history = [];
    this.future = [];
    this.busy = null;
    this.documentEpoch = 0;
    this.savedState = this.documentState();
  }

  /** Only document content counts; selection, zoom and automatic OCR analysis do not. */
  documentState() {
    return JSON.stringify({ name: this.name, cuts: this.cutList(), pages: this.pages.map(p => ({
      srcId: p.srcId, srcIndex: p.srcIndex, base: p.base, rotate: p.rotate,
      angle: p.angle, crop: p.crop, annots: p.annots, bg: p.bg,
      formValues: p.formValues ?? {},
      rasterId: p.rasterId, flipX: !!p.flipX, flipY: !!p.flipY,
      stripAnnots: !!p.meta?.stripAnnots, words: p.ocr?.words ?? [],
    })) });
  }

  get hasUnsavedChanges() { return this.documentState() !== this.savedState; }

  captureSaveState(pages, { includeAnnots = true, includeOcr = true } = {}) {
    if (pages.length !== this.pages.length || pages.some((p, i) => p.id !== this.pages[i].id)
      || (!includeAnnots && pages.some(p => p.annots.length))
      || (!includeOcr && pages.some(p => p.ocr?.words?.length))) return null;
    return { epoch: this.documentEpoch, state: this.documentState() };
  }

  markSaved(snapshot) {
    if (snapshot && snapshot.epoch === this.documentEpoch) this.savedState = snapshot.state;
  }

  // ---------------------------------------------------------------- importing

  /**
   * Imports PDFs and images. Returns per-file results so the caller can report
   * partial failures (a locked or corrupt file must not abort the whole batch).
   *
   * @param {File[]|FileList} files
   * @param {(file: File) => Promise<string|null>} askPassword
   */
  async addFiles(files, askPassword = async () => null) {
    const results = [];
    const before = this.pages.length;
    const firstImport = this.sources.size === 0;

    for (const file of [...files]) {
      try {
        if (/^image\//.test(file.type)) {
          results.push(await this.#addImage(file));
        } else {
          results.push(await this.#addPdf(file, askPassword));
        }
      } catch (err) {
        results.push({ file: file.name, ok: false, error: String(err?.message ?? err) });
      }
    }

    if (this.pages.length !== before) {
      if (this.pages.length && (this.name === 'document' || !this.name)) {
        const first = this.sources.get(this.pages[0].srcId);
        this.name = baseName(first?.name);
      }
      this.#snapshotBaseline();
      // Opening one existing PDF is not an edit. Combining files or importing
      // an image creates a new PDF which still needs saving.
      if (firstImport && this.sources.size === 1 && [...this.sources.values()][0].kind === 'pdf') {
        this.savedState = this.documentState();
      }
      this.emit('pages');
    }
    return results;
  }

  async #addPdf(file, askPassword) {
    const bytes = new Uint8Array(await file.arrayBuffer());

    let doc;
    let password;
    try {
      // pdf.js detaches the buffer it receives, so it always gets a copy.
      doc = await openDocument(bytes.slice(), {});
    } catch (err) {
      if (!isPasswordError(err)) throw err;
      password = await askPassword(file);
      if (password == null) return { file: file.name, ok: false, error: 'Skipped — needs a password' };
      doc = await openDocument(bytes.slice(), { password });
    }

    const source = {
      id: uid('src'),
      kind: 'pdf',
      name: file.name,
      size: file.size,
      bytes,
      password: password ?? null,
      doc,
      pageCount: doc.numPages,
    };
    this.sources.set(source.id, source);

    const made = [];
    for (let i = 0; i < doc.numPages; i++) {
      const pdfPage = await doc.getPage(i + 1);
      const [x0, y0, x1, y1] = pdfPage.view;
      const page = makePage(source.id, i, {
        w: Math.abs(x1 - x0),
        h: Math.abs(y1 - y0),
        rotate: normalizeQuarter(pdfPage.rotate),
      });
      made.push(page);
      this.pages.push(page);
    }

    await this.#restoreLayout(doc, made);

    return { file: file.name, ok: true, pages: doc.numPages, encrypted: Boolean(password) };
  }

  /**
   * Puts back the file boundaries a merged document was saved with.
   *
   * A document made here of four letters carries, invisibly, the note that its
   * twelve pages were four files. Opening it again would otherwise show one
   * document of twelve pages and no way to move a letter as a letter.
   *
   * Nothing here is trusted: the note may have been written by an older version,
   * edited by another tool, or belong to a file whose pages have since been
   * added to or removed. It is used only when it still accounts for exactly the
   * pages that are there; otherwise the document opens as the plain one it also
   * is.
   */
  async #restoreLayout(doc, pages) {
    let packed;
    try {
      const meta = await doc.getMetadata();
      packed = meta?.info?.Custom?.[LAYOUT_KEY];
    } catch {
      return;
    }

    const groups = unpackLayout(packed);
    if (!groups) return;
    if (groups.reduce((n, g) => n + g.count, 0) !== pages.length) return;

    let at = 0;
    for (const group of groups) {
      // An id of its own per group, so that two parts of the same original file
      // stay apart and the Files view keeps them in the order they were saved.
      const id = uid('file');
      this.fileNames.set(id, group.name);
      for (let i = 0; i < group.count; i++) {
        pages[at].fileId = id;
        at += 1;
      }
    }
  }

  async #addImage(file) {
    const bitmap = await createImageBitmap(file);
    const source = {
      id: uid('src'),
      kind: 'image',
      name: file.name,
      size: file.size,
      bytes: new Uint8Array(await file.arrayBuffer()),
      mime: file.type,
      bitmap,
      pageCount: 1,
    };
    this.sources.set(source.id, source);
    // Images become a page at their natural pixel size mapped 1px -> 1pt.
    this.pages.push(makePage(source.id, 0, { w: bitmap.width, h: bitmap.height, rotate: 0 }));
    return { file: file.name, ok: true, pages: 1 };
  }

  /** Imports raw PDF bytes we produced ourselves (URL -> PDF, unlock, ...). */
  async addBytes(bytes, name) {
    const file = new File([bytes], name, { type: 'application/pdf' });
    return this.addFiles([file]);
  }

  // ------------------------------------------------------------------ history

  #cloneState() {
    return {
      pages: this.pages.map(clonePage),
      removed: this.removed.map(clonePage),
      cuts: [...this.cuts],
      name: this.name,
    };
  }

  #applyState(state) {
    this.pages = state.pages.map(clonePage);
    this.removed = state.removed.map(clonePage);
    this.cuts = new Set(state.cuts ?? []);
    this.name = state.name;
    // Selection may reference pages that no longer exist.
    const live = new Set(this.pages.map((p) => p.id));
    for (const id of [...this.selection]) if (!live.has(id)) this.selection.delete(id);
  }

  /** Records the current state so it is reachable by undo, without an entry of its own. */
  #snapshotBaseline() {
    if (this.history.length === 0) this.history.push({ label: 'Import', state: this.#cloneState() });
  }

  /**
   * Runs a mutation as one undoable step.
   *
   * @param {string} label shown in the undo tooltip
   * @param {() => void|Promise<void>} mutate
   * @param {{structural?: boolean}} [opts] structural false for a change that
   *   leaves the pages themselves alone — a text box, a stamp, a stroke of the
   *   pen. What is drawn *on* a page does not move the page, and rebuilding the
   *   document for it costs a visible flicker and, worse, throws the view back
   *   to the middle of the page just as somebody was working at its edge.
   */
  async commit(label, mutate, { structural = true, remapCuts = true } = {}) {
    const before = this.#cloneState();
    await mutate();
    // Cuts belong to the parts on either side, not to an obsolete page number.
    // A mutation that explicitly updates cuts (e.g. sheet layout) owns its mapping.
    if (structural && remapCuts && JSON.stringify([...this.cuts]) === JSON.stringify(before.cuts)) {
      const parts = new Map();
      let part = 0;
      before.pages.forEach((page, i) => {
        parts.set(page.id, part);
        if (before.cuts.includes(i + 1)) part++;
      });
      const nextCuts = [];
      let previous;
      for (const [i, page] of this.pages.entries()) {
        const current = parts.get(page.id) ?? previous;
        if (i && current != null && previous != null && current !== previous) nextCuts.push(i);
        previous = current;
      }
      this.cuts = new Set(nextCuts);
    }
    this.history.push({ label, state: before, structural });
    if (this.history.length > 60) this.history.shift();
    this.future.length = 0;
    this.emit('pages', { structural });
    this.emit('history');
  }

  get canUndo() {
    return this.history.length > 0;
  }

  get canRedo() {
    return this.future.length > 0;
  }

  undo() {
    const entry = this.history.pop();
    if (!entry) return;
    this.future.push({ label: entry.label, state: this.#cloneState(), structural: entry.structural });
    this.#applyState(entry.state);
    this.emit('pages', { structural: entry.structural !== false });
    this.emit('history');
  }

  redo() {
    const entry = this.future.pop();
    if (!entry) return;
    this.history.push({ label: entry.label, state: this.#cloneState(), structural: entry.structural });
    this.#applyState(entry.state);
    this.emit('pages', { structural: entry.structural !== false });
    this.emit('history');
  }

  // -------------------------------------------------------------- page access

  get pageCount() {
    return this.pages.length;
  }

  pageById(id) {
    return this.pages.find((p) => p.id === id) ?? null;
  }

  indexOf(id) {
    return this.pages.findIndex((p) => p.id === id);
  }

  source(page) {
    return this.sources.get(page.srcId) ?? null;
  }

  /** Pages the tools should act on: the selection if there is one, else everything. */
  targetPages() {
    if (this.selection.size === 0) return [...this.pages];
    return this.pages.filter((p) => this.selection.has(p.id));
  }

  /** Resolves 1-based page numbers to page objects, skipping out-of-range values. */
  pagesByNumbers(numbers) {
    return numbers.map((n) => this.pages[n - 1]).filter(Boolean);
  }

  // ----------------------------------------------------------------- ordering

  /** Moves `ids` so the first of them lands at 1-based position `target`. */
  moveTo(ids, target) {
    const set = new Set(ids);
    const moving = this.pages.filter((p) => set.has(p.id));
    if (moving.length === 0) return;
    const rest = this.pages.filter((p) => !set.has(p.id));
    const index = Math.max(0, Math.min(rest.length, target - 1));
    this.pages = [...rest.slice(0, index), ...moving, ...rest.slice(index)];
  }

  /** Drag-and-drop reorder: drop `ids` before the page currently at `beforeId`. */
  moveBefore(ids, beforeId) {
    const set = new Set(ids);
    const moving = this.pages.filter((p) => set.has(p.id));
    if (moving.length === 0) return;
    const rest = this.pages.filter((p) => !set.has(p.id));
    const index = beforeId == null ? rest.length : Math.max(0, rest.findIndex((p) => p.id === beforeId));
    const at = beforeId == null || index < 0 ? rest.length : index;
    this.pages = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
  }

  // --------------------------------------------------------------- split cuts

  /** Cut points that still fall inside the document, in order. */
  cutList() {
    return [...this.cuts].filter((n) => n >= 1 && n < this.pageCount).sort((a, b) => a - b);
  }

  setCuts(numbers) {
    this.cuts = new Set(numbers.filter((n) => n >= 1 && n < this.pageCount));
    this.emit('cuts');
  }

  toggleCut(afterPage) {
    if (afterPage < 1 || afterPage >= this.pageCount) return;
    if (this.cuts.has(afterPage)) this.cuts.delete(afterPage);
    else this.cuts.add(afterPage);
    this.emit('cuts');
  }

  moveCut(from, to) {
    if (from === to || !this.cuts.has(from)) return;
    if (to < 1 || to >= this.pageCount) return;
    this.cuts.delete(from);
    this.cuts.add(to);
    this.emit('cuts');
  }

  /** The page ranges the cuts describe, as [from, to] pairs (1-based, inclusive). */
  splitRanges() {
    const ranges = [];
    let start = 1;
    for (const cut of this.cutList()) {
      ranges.push([start, cut]);
      start = cut + 1;
    }
    if (start <= this.pageCount) ranges.push([start, this.pageCount]);
    return ranges;
  }

  // ---------------------------------------------------------------- files

  /**
   * Pages grouped by the file they came from, ordered by where each file first
   * appears. Backs the Files view, which shows one cover per file.
   */
  fileGroups() {
    const groups = new Map();
    let part = 0;
    for (const [index, page] of this.pages.entries()) {
      const fileId = page.fileId ?? page.srcId;
      const key = `${fileId}:${part}`;
      if (!groups.has(key)) {
        groups.set(key, { id: key, srcId: fileId, part,
          source: this.sources.get(fileId), pages: [] });
      }
      groups.get(key).pages.push(page);
      if (this.cuts.has(index + 1)) part++;
    }
    const result = [...groups.values()];
    const counts = new Map();
    const seen = new Map();
    for (const group of result) counts.set(group.srcId, (counts.get(group.srcId) ?? 0) + 1);
    for (const group of result) {
      const number = (seen.get(group.srcId) ?? 0) + 1;
      seen.set(group.srcId, number);
      // A group read back from a merged file has no source of its own, only the
      // name it was saved under.
      const name = group.source?.name ?? this.fileNames.get(group.srcId) ?? 'document.pdf';
      group.name = counts.get(group.srcId) > 1 ? `${baseName(name)} - part ${number}.pdf` : name;
    }
    return result;
  }

  /**
   * Moves every page of one file, as a block, to sit before or after another
   * file. Pages of a file need not be contiguous after page-level edits, so the
   * block is gathered first and re-inserted in one piece.
   */
  moveFile(groupId, targetGroupId, after = false) {
    if (groupId === targetGroupId) return;
    const groups = this.fileGroups();
    const moving = groups.find((g) => g.id === groupId);
    const target = groups.find((g) => g.id === targetGroupId);
    if (!moving || !target) return;
    const ids = new Set(moving.pages.map((p) => p.id));
    const targetIds = new Set(target.pages.map((p) => p.id));
    const rest = this.pages.filter((p) => !ids.has(p.id));
    const positions = rest.map((p, i) => targetIds.has(p.id) ? i : -1).filter((i) => i >= 0);
    const at = after ? positions.at(-1) + 1 : positions[0];
    this.pages = [...rest.slice(0, at), ...moving.pages, ...rest.slice(at)];
  }

  // ------------------------------------------------------------------ rasters

  putRaster(entry) {
    const id = uid('ras');
    this.rasters.set(id, entry);
    return id;
  }

  raster(id) {
    return id ? this.rasters.get(id) ?? null : null;
  }

  releaseRaster(id) {
    const entry = this.rasters.get(id);
    if (entry?.url) URL.revokeObjectURL(entry.url);
    this.rasters.delete(id);
  }

  // ------------------------------------------------------------------- events

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  on(type, handler) {
    this.addEventListener(type, handler);
    return () => this.removeEventListener(type, handler);
  }

  reset() {
    for (const id of [...this.rasters.keys()]) this.releaseRaster(id);
    // Let go of the held page instructions before their documents go, so that
    // nothing is left holding on to a document that is being closed.
    releaseAll();
    for (const source of this.sources.values()) source.doc?.destroy?.();
    this.sources.clear();
    this.fileNames.clear();
    this.pages = [];
    this.removed = [];
    this.cuts.clear();
    this.selection.clear();
    this.history = [];
    this.future = [];
    this.name = 'document';
    this.formStyle = { color: '#111827', family: 'Helvetica', size: 0 };
    this.documentEpoch++;
    this.savedState = this.documentState();
    this.emit('pages');
    this.emit('history');
  }
}

// ---------------------------------------------------------------------- pages

export function makePage(srcId, srcIndex, base) {
  return {
    id: uid('pg'),
    srcId,
    srcIndex,
    base, // { w, h, rotate } — the untouched source geometry, in points
    rotate: 0, // extra quarter turns applied on top of base.rotate
    angle: 0, // extra free rotation in degrees; forces the embed-and-draw path
    crop: null, // { left, bottom, right, top } as fractions of the base box
    annots: [], // text boxes, stamps and watermarks, see annots.js
    formValues: {}, // field name -> value typed into a prepared PDF form
    bg: null, // { mode: 'color'|'remove', color }
    rasterId: null, // when set, the page is exported from this bitmap instead
    meta: {}, // free-form per-tool bookkeeping (e.g. compression level used)
  };
}

function clonePage(page) {
  return {
    ...page,
    ...(page.sheetPages ? { sheetPages: page.sheetPages.map(clonePage) } : {}),
    ...(page.manualSheet ? { manualSheet: structuredClone(page.manualSheet) } : {}),
    base: { ...page.base },
    crop: page.crop ? { ...page.crop } : null,
    bg: page.bg ? { ...page.bg } : null,
    // `marks` has to be copied too, or undo snapshots share the array with the
    // live annotation and highlighting becomes un-undoable.
    annots: page.annots.map((a) => ({ ...a, marks: (a.marks ?? []).map((m) => ({ ...m })) })),
    formValues: { ...(page.formValues ?? {}) },
    // OCR boxes are moved when a page is turned, so a snapshot must own its own
    // copies — a shared array would silently move the undo state as well.
    ...(page.ocr
      ? {
        ocr: {
          ...page.ocr,
          words: (page.ocr.words ?? []).map((word) => ({ ...word })),
          regions: (page.ocr.regions ?? []).map((region) => ({ ...region })),
        },
      }
      : {}),
    meta: { ...page.meta },
  };
}

export function normalizeQuarter(deg) {
  return ((Math.round((deg ?? 0) / 90) * 90) % 360 + 360) % 360;
}

/** Effective on-screen size of a page in points, after rotation and cropping. */
export function pageSize(page) {
  const crop = page.crop;
  const quarter = normalizeQuarter(page.base.rotate + page.rotate);

  // Turned first, cropped second. A crop is drawn on the page as it is shown,
  // so its sides are fractions of the turned page: cropping the unturned one and
  // swapping afterwards puts the width fraction on the height.
  let w = page.base.w;
  let h = page.base.h;
  if (quarter % 180 === 90) [w, h] = [h, w];

  if (crop) {
    // Stored the way it is drawn, down the page from the top, so the height is
    // bottom minus top. The other way round gives a negative height, which a
    // frame cannot be given: it falls back to standing as tall as the picture
    // inside it, which looks right while every layout sum works from the wrong
    // number.
    w *= crop.right - crop.left;
    h *= crop.bottom - crop.top;
  }
  return { w, h, quarter };
}

/**
 * @typedef {object} Source
 * @property {string} id
 * @property {'pdf'|'image'} kind
 * @property {string} name
 * @property {number} size
 * @property {Uint8Array} bytes pristine bytes, safe to hand to pdf-lib
 * @property {import('../../vendor/pdf.mjs').PDFDocumentProxy} [doc]
 *
 * @typedef {object} RasterEntry
 * @property {string} url object URL of the rendered bitmap
 * @property {Blob} blob
 * @property {number} width
 * @property {number} height
 * @property {'image/png'|'image/jpeg'} mime
 */
