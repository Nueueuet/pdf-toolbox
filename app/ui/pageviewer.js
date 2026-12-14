/**
 * Reading surface.
 *
 * Separate from the page editor on purpose. Editing wants one page pinned to the
 * window with handles and overlays on it; reading wants to move around freely,
 * zoom in on small print, and carry on scrolling into the next page. Trying to
 * be both at once is what makes most in-browser PDF viewers unpleasant.
 *
 * Panning is deliberately plain scrolling: once the page is bigger than the
 * window, the wheel, shift-wheel, a tilt wheel, the scrollbars and the keyboard
 * work on the document. Page turns by wheel are optional in single-page mode.
 */
import { h, clear, icon } from '../util/dom.js';
import { renderPageCanvas, renderPageRegion, detailCeiling, viewportFor } from '../core/render.js';
import { makeMapper, totalQuarter } from '../core/geometry.js';
import { pageSize } from '../core/workspace.js';
import { appendOcrText, fitTextWidths, sortIntoReadingOrder, textLayerBox } from './ocrlayer.js';
import { AnnotationLayer } from './annotlayer.js';
import { fillFormFields, applyWritingStyle } from './formfields.js';
import { wireTextSelection } from './textselect.js';
import { TextLayer } from '../../vendor/pdf.mjs';

import { ZOOM_STEPS, nextZoom } from './zoom.js';
export { ZOOM_STEPS } from './zoom.js';
const MIN_ZOOM = ZOOM_STEPS[0];
const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];
/** Gap between pages in continuous layout, in CSS pixels. */
const PAGE_GAP = 18;

/** How far beyond the window a page is drawn, so scrolling meets a ready page. */
const PAINT_MARGIN = 400;

/** How many pages either side are drawn in advance when reading one at a time. */
const PREFETCH_REACH = 2;

/**
 * A page that took longer than this to draw is treated as a slow one: drawn in
 * advance no longer pays, and redrawing it for a small change in sharpness costs
 * more than the sharpness is worth.
 */
const SLOW_DRAW = 1200;

/**
 * How far beyond the window the detail piece reaches, in screen pixels, so that
 * nudging the page does not call for the work to be done again.
 */
const DETAIL_MARGIN = 220;

/**
 * How many pixels of already-drawn pieces are kept.
 *
 * A piece is as large as the window, so this is a handful of them: forty-eight
 * megapixels is around 190 MB of canvas, which is the most worth holding to
 * make panning and zooming back free.
 */
const DETAIL_KEPT_PIXELS = 48e6;

/** The zoom step that is drawn in advance: twice in is the usual next move. */
const ZOOM_AHEAD = 2;

/** How long the viewer must be idle before it works ahead. */
const AHEAD_DELAY = 700;

/**
 * Everything about a page that changes what it looks like.
 *
 * A piece drawn earlier is only worth showing again if the page still looks the
 * way it did when the piece was drawn — turning, cropping or mirroring it makes
 * every piece of it wrong, and showing a stale one would be worse than drawing
 * nothing.
 */
function pageLook(page) {
  if (!page) return '';
  const c = page.crop;
  return [
    page.rotate, page.angle ?? 0, page.flipX ? 1 : 0, page.flipY ? 1 : 0, page.rasterId ?? '',
    page.bg ? `${page.bg.mode}:${page.bg.color ?? ''}:${page.bg.threshold ?? ''}` : '',
    c ? `${c.left},${c.top},${c.right},${c.bottom}` : '',
  ].join('|');
}

/** Bigger than four A4s and it is a sheet — a plan, a drawing, a poster. */
const BIG_SHEET = 4 * 595 * 842;

/**
 * The most pixels any one page is drawn into.
 *
 * An A0 sheet at twice its own size is 43 megapixels and 170 megabytes of
 * canvas, which is not a picture of a page so much as a way of running out of
 * memory. Past this the page is drawn at the best size that fits and shown
 * larger, which is soft but immediate.
 */
const PIXEL_BUDGET = 16e6;

/**
 * A wheel's delta in pixels, whatever unit it arrived in.
 *
 * `deltaX` and `deltaY` are only pixels when `deltaMode` says so. A trackpad
 * reports pixels; a mouse wheel — and the thumb wheel on a Logitech MX Master —
 * often reports *lines*, one or three per detent. Adding that number straight to
 * `scrollLeft` moves the page by one pixel per push of the thumb wheel, which
 * reads as the sideways wheel doing nothing at all.
 *
 * @param {number} value the raw delta
 * @param {number} mode 0 pixels, 1 lines, 2 pages
 * @param {number} extent the window's size along that axis, for whole pages
 */
function wheelPixels(value, mode, extent) {
  if (mode === 1) return value * 16;
  if (mode === 2) return value * extent;
  return value;
}

export function horizontalWheelInput(event, extent) {
  if (event.deltaX) return { pixels: wheelPixels(event.deltaX, event.deltaMode, extent), source: 'deltaX' };
  // Chromium keeps wheel ticks separately from the calculated scroll distance.
  // Some Windows driver events arrive with zero distances but usable ticks.
  // Only recover an explicitly horizontal signal; never guess a direction from
  // a zero event or reinterpret a vertical/diagonal gesture that has distances.
  if (!event.deltaY && !event.deltaZ && Number.isFinite(event.wheelDeltaX) && event.wheelDeltaX !== 0) {
    return { pixels: -event.wheelDeltaX / 120 * 48, source: 'wheelDeltaX' };
  }
  if (event.shiftKey && event.deltaY) return { pixels: wheelPixels(event.deltaY, event.deltaMode, extent), source: 'shift+deltaY' };
  return { pixels: 0, source: 'none' };
}

/**
 * Lays a page's text over the picture of it, turned the same way.
 *
 * @param {HTMLElement} el the `.textlayer`
 * @param {object} page
 * @param {number} scale
 */
function layoutTextLayer(el, page, scale) {
  if (!el || !page) return;
  const box = textLayerBox(page);
  el.style.width = `${box.width}px`;
  el.style.height = `${box.height}px`;
  el.style.transform = `scale(${scale}) ${box.turn}`.trim();
}

/**
 * Lays the recognised words over the page as it is shown, not turned.
 *
 * @param {HTMLElement} el the `.ocrtextlayer`
 * @param {object} page
 * @param {number} scale
 */
function layoutOcrLayer(el, page, scale) {
  if (!el || !page) return;
  const { w, h } = pageSize(page);
  el.style.width = `${w}px`;
  el.style.height = `${h}px`;
  el.style.transform = `scale(${scale})`;
}

/** True for a page that is a sheet rather than a page: a plan, a poster. */
function isBigSheet(page) {
  if (!page) return false;
  const { w, h } = pageSize(page);
  return w * h > BIG_SHEET;
}

/**
 * How large to draw a page, which is not always how large it is shown.
 *
 * Drawing a large sheet is slow for a reason that has nothing to do with its
 * size on screen: measured on an A0 plan, a fifth of a megapixel took as long as
 * ten, and a 900 by 700 corner of it took as long as the whole thing — six and a
 * half seconds every time, spent working through the drawing rather than filling
 * pixels. Drawing only the visible part would therefore save nothing, and
 * drawing it again at every zoom costs everything.
 *
 * So a sheet is drawn once at its own full size, however small it is being shown
 * at the time, and zooming in up to that size then costs nothing at all. The
 * budget is what keeps that from turning into hundreds of megabytes.
 *
 * @param {object} page
 * @param {number} zoom the scale it is shown at
 */
function drawingScale(page, zoom) {
  const dpr = window.devicePixelRatio || 1;
  const { w, h } = pageSize(page);
  const wanted = (isBigSheet(page) ? Math.max(zoom, 1) : zoom) * dpr;
  const budget = Math.sqrt(PIXEL_BUDGET / Math.max(1, w * h));
  return Math.max(0.05, Math.min(wanted, budget, 4));
}

/** The same scissors the grid puts in its gutters, for the same job. */
const SCISSORS = [
  'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
  'M20 4 8.12 15.88',
  'M14.47 14.48 20 20',
  'M8.12 8.12 12 12',
];

/**
 * Places a mark over a run of the page's text — an inspection box or one of the
 * runs offered for picking.
 *
 * A run that is not written straight across the page gets its mark turned with
 * it. The upright box such a run fits inside is enormous — a watermark set
 * corner to corner fits inside most of the sheet — and drawn as it stands it
 * covers everything it is supposed to be pointing at, which reads as the page
 * having been marked at its edges.
 *
 * Sizes are worked out from the page's own points rather than given as
 * percentages, because a percentage of the width and a percentage of the height
 * are different lengths: once a box is turned, the two have to agree or it comes
 * out sheared. The layers these go on are laid out in points and scaled as a
 * whole, so a length in points is a length on screen at any zoom.
 */
function markStyle(box, frame) {
  const wide = Number(frame.dataset.w);
  const tall = Number(frame.dataset.h);
  const turned = box.turned;
  if (!turned || !box.angle) {
    return {
      left: `${box.x * 100}%`,
      top: `${box.y * 100}%`,
      width: `${box.w * 100}%`,
      height: `${box.h * 100}%`,
    };
  }
  return {
    left: `${turned.x * wide}px`,
    top: `${turned.y * tall}px`,
    width: `${turned.w * wide}px`,
    height: `${turned.h * tall}px`,
    transform: `rotate(${box.angle}deg)`,
    transformOrigin: '0 0',
  };
}

export class PageViewer {
  /**
   * @param {HTMLElement} root
   * @param {import('../core/workspace.js').Workspace} ws
   * @param {{onPageChange: (page) => void, onZoomChange: (zoom, fit) => void}} handlers
   */
  constructor(root, ws, handlers) {
    this.root = root;
    this.ws = ws;
    this.handlers = handlers;

    /**
     * single      one page at a time, stepped through with the arrows at the
     *             sides — the default, and how the page grid presents a document
     * continuous  pages stacked, scrolling runs straight across the join
     */
    this.layout = 'single';
    this.scrollChangesPage = false;
    this.zoom = null; // null means "fit the window"
    this.currentPageId = null;
    this.renderToken = 0;
    this.frames = new Map(); // page id -> frame element
    this.layers = new Map(); // page id -> its editing layer
    this.drawCost = new Map(); // page id -> how long its last drawing took, in ms
    this.detailToken = 0; // bumped so a detail that arrives late is dropped
    this.drawing = new Set(); // page ids being drawn right now
    this.editMode = 'select';
    /**
     * Which kinds of text are marked out over the page: the PDF's own (blue)
     * and what OCR read (green). Both can always be selected; the switches only
     * make them visible, because a transparent layer that changes nothing on
     * screen looks like a switch that does nothing.
     */
    this.textSources = { pdf: false, ocr: false };
    /** Which kind takes the pointer when both are marked: the one switched on last. */
    this.textActive = 'pdf';

    this.scroller = h('div.viewer__scroll', { tabindex: '0', 'aria-label': 'PDF document' });
    this.pages = h('div.viewer__pages');
    this.scroller.appendChild(this.pages);

    // Turning the page from the sides of the view, where the pointer already is
    // while reading. Siblings of the scroller, not children, so they stay put
    // rather than scrolling away with the page.
    this.prevNav = this.navButton('prev', 'M15 18 9 12l6-6', -1);
    this.nextNav = this.navButton('next', 'M9 18l6-6-6-6', 1);
    clear(root).append(this.scroller, this.prevNav, this.nextNav);

    this.wireWheel();
    // Dragging across a page selects the words dragged across, including from
    // the empty space between them — see textselect.js.
    this.unwireSelection = wireTextSelection(this.scroller);
    this.wireMiddleDrag();
    this.wireVisibility();
    this.wireScroll();

    this.onResize = () => this.relayout();
    window.addEventListener('resize', this.onResize);

    // The cuts belong to the document, not to either surface: the grid draws
    // them, this draws them, and both are looking at the same list.
    this.offCuts = ws.on('cuts', () => this.syncCutMarks());
  }

  navButton(side, path, delta) {
    return h(`button.editor__nav.editor__nav--${side}`, {
      type: 'button',
      title: side === 'prev' ? 'Previous page (left arrow)' : 'Next page (right arrow)',
      'aria-label': side === 'prev' ? 'Previous page' : 'Next page',
      onclick: () => this.step(delta),
    }, icon(path, { size: 22, stroke: 2 }));
  }

  /**
   * Hides the arrow that leads nowhere. In continuous layout they go entirely:
   * scrolling already carries you between pages there, so a page-turn button
   * would only be a second, worse way of doing the same thing.
   */
  syncNav() {
    const index = this.ws.indexOf(this.currentPageId);
    const paged = this.layout === 'single' && this.ws.pageCount > 1;
    this.prevNav.disabled = !paged || index <= 0;
    this.nextNav.disabled = !paged || index < 0 || index >= this.ws.pageCount - 1;
  }

  destroy() {
    window.removeEventListener('resize', this.onResize);
    this.visibility?.disconnect();
    this.offCuts?.();
    clearTimeout(this.sharpenTimer);
    clearTimeout(this.detailTimer);
    clearTimeout(this.aheadTimer);
    clearTimeout(this.busyTimer);
    this.detailKept = [];
    this.unwireSelection?.();
  }

  // -------------------------------------------------------------- split cuts

  /**
   * Shows where a cut could go while the Split tool is open.
   *
   * Splitting used to send you to the grid, which meant naming the parts from a
   * wall of thumbnails — you could see twenty pages and read none of them. The
   * gap between two pages is where a cut goes here just as it is there, so the
   * gap becomes the target and the page you are reading stays in front of you.
   */
  setSplitHint(on) {
    this.splitHint = Boolean(on);
    this.root.classList.toggle('is-splithint', this.splitHint);
    this.syncCutMarks();
  }

  /**
   * One mark per join. In single-page layout there are no joins on screen — the
   * pages either side are not there to be between — so the panel offers a button
   * for the page you are on instead.
   */
  syncCutMarks() {
    for (const mark of this.pages.querySelectorAll('.viewercut')) mark.remove();
    if (!this.splitHint || this.layout !== 'continuous') return;

    const active = new Set(this.ws.cutList());
    for (const [id, frame] of this.frames) {
      const afterPage = this.ws.indexOf(id) + 1;
      if (afterPage < 1 || afterPage >= this.ws.pageCount) continue;
      frame.appendChild(this.cutMark(afterPage, active.has(afterPage)));
    }
  }

  cutMark(afterPage, isActive) {
    const mark = h(`div.viewercut${isActive ? '.is-active' : ''}`, {
      dataset: { after: String(afterPage) },
      title: isActive
        ? `Splitting after page ${afterPage} — click to remove this split`
        : `Click to split after page ${afterPage}`,
    }, h('span.viewercut__line'), h('span.viewercut__grip', icon(SCISSORS, { size: 13, stroke: 1.9 })));

    mark.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      // The page underneath answers to pointerdown as well, and would take the
      // click as "work on this page and drop the selection".
      event.preventDefault();
      event.stopPropagation();
      this.ws.toggleCut(afterPage);
    });

    return mark;
  }

  // ------------------------------------------------------------------ state

  setLayout(layout) {
    if (this.layout === layout) return;
    this.layout = layout;
    this.render();
  }

  /** @param {number|null} zoom null fits the window */
  setZoom(zoom) {
    const centre = this.centreFraction();
    this.zoom = zoom === null ? null : Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
    const before = this.effectiveZoom();
    this.relayout();

    /*
     * Fitting is measured against the window, and laying out changes the window.
     *
     * Coming from a zoomed-in page there are scrollbars, and the room they take
     * is not room the page can have — so the size worked out for "fit" is a size
     * for a smaller window than the one the page ends up in. Once it fits, the
     * scrollbars go, and the page sits a few per cent short of the window it was
     * meant to fill. Measured again now that they have gone, it fills it.
     */
    if (this.zoom === null && Math.abs(this.effectiveZoom() - before) > 0.005) this.relayout();
    // Zooming keeps whatever was in the middle in the middle. Without this the
    // view would snap back to a corner every time the margins change size.
    this.restoreCentre(centre);
    this.handlers.onZoomChange?.(this.effectiveZoom(), this.zoom === null);
  }

  /** Where the middle of the window sits within the page area, as 0..1. */
  centreFraction() {
    const s = this.scroller;
    const { top, left, right, bottom } = this.padding();
    const width = s.scrollWidth - left - right;
    const height = s.scrollHeight - top - bottom;
    return {
      x: width > 0 ? (s.scrollLeft + s.clientWidth / 2 - left) / width : 0.5,
      y: height > 0 ? (s.scrollTop + s.clientHeight / 2 - top) / height : 0.5,
    };
  }

  restoreCentre({ x, y }) {
    const s = this.scroller;
    const { top, left, right, bottom } = this.padding();
    s.scrollLeft = left + x * (s.scrollWidth - left - right) - s.clientWidth / 2;
    s.scrollTop = top + y * (s.scrollHeight - top - bottom) - s.clientHeight / 2;
  }

  /** The empty room around the pages, as set by applyPanRoom. */
  padding() {
    const style = getComputedStyle(this.pages);
    return {
      top: parseFloat(style.paddingTop) || 0,
      right: parseFloat(style.paddingRight) || 0,
      bottom: parseFloat(style.paddingBottom) || 0,
      left: parseFloat(style.paddingLeft) || 0,
    };
  }

  zoomBy(direction) {
    this.setZoom(nextZoom(this.effectiveZoom(), direction));
  }

  /** Fixed increments; fit-to-window remains an explicit action. */
  zoomStops() {
    return [...ZOOM_STEPS];
  }

  /** Scales at which the page fills the window across, and down. */
  fitScales() {
    const page = this.currentPage() ?? this.ws.pages[0];
    if (!page) return { width: 1, height: 1 };
    const { w, h: ph } = pageSize(page);
    // clientWidth, not the outer box: the gutter kept for the scrollbar is not
    // room the page can use, and on a very wide sheet that difference is what
    // stops "fit" from actually fitting.
    const padding = 48;
    return {
      width: (this.scroller.clientWidth - padding) / w || 1,
      height: (this.scroller.clientHeight - padding) / ph || 1,
    };
  }

  /** The scale actually in use, resolving "fit" against the current window. */
  effectiveZoom() {
    if (this.zoom !== null) return this.zoom;
    return this.fitScale();
  }

  /** Scale at which the current page fits entirely inside the window. */
  fitScale() {
    const { width, height } = this.fitScales();
    return Math.max(MIN_ZOOM, Math.min(width, height) || 1);
  }

  currentPage() {
    return this.ws.pageById(this.currentPageId) ?? this.ws.pages[0] ?? null;
  }

  // ----------------------------------------------------------------- render

  async open(page) {
    this.currentPageId = page?.id ?? this.ws.pages[0]?.id ?? null;
    await this.render();
  }

  /** Points at the live page object after undo replaced the old one. */
  /**
   * Points at the current object for a page and redraws, without moving.
   *
   * The view is anchored on the page being worked on: where its top sat in the
   * window before is where it sits afterwards. Cropping is what this is for —
   * the page genuinely becomes smaller, and without an anchor the whole document
   * jumps to the top and appears to have zoomed out, when all that was asked for
   * was to trim one page.
   */
  async rebind(page) {
    if (!page) return;
    this.currentPageId = page.id;

    const asked = this.pendingAnchor?.pageId === page.id ? this.pendingAnchor.top : null;
    this.pendingAnchor = null;

    const anchor = this.frames.get(page.id);
    const offset = asked ?? (anchor
      ? anchor.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top
      : null);

    // Told not to scroll to the page on its way through: render() otherwise puts
    // it at the top of the window first, and anchoring on top of that is one
    // movement correcting another rather than simply not moving.
    await this.render({ keepScroll: offset !== null });

    /*
     * Text is rebuilt here rather than left to the paint: a page already drawn
     * is not drawn again when only its text changed, which is exactly what
     * recognition does — 91 pages of scan, none of them needing a new picture.
     * Without this the recognised words existed but never reached the page.
     */
    for (const [id, frame] of this.frames) {
      const shown = this.ws.pageById(id);
      if (!shown) continue;
      await this.buildTextLayer(frame, shown, this.renderToken);
      await this.buildOcrLayer(frame, shown);
    }

    const settled = this.frames.get(page.id);
    if (offset === null || !settled) return;
    const now = settled.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
    this.scroller.scrollTop += now - offset;
    // Sideways it is centred, which for a page that just changed width is the
    // only place that reads as "the same page, trimmed".
    this.scroller.scrollLeft = (this.scroller.scrollWidth - this.scroller.clientWidth) / 2;

    /*
     * A last check that the page is still somewhere you can see it.
     *
     * Holding a page where it was assumes it stayed roughly the size it was. A
     * crop down to one corner does not: keeping its top where it sat left the
     * whole of what remained above the window, so the document read as having
     * scrolled itself down past the page just worked on.
     */
    const box = settled.getBoundingClientRect();
    const view = this.scroller.getBoundingClientRect();
    if (box.bottom < view.top + 24 || box.top > view.bottom - 24) this.scrollToPage(page.id, 'auto');
  }

  /**
   * Holds the crop rectangle still while the crop is applied.
   *
   * What is left of the page afterwards is exactly what the rectangle covers,
   * so the rectangle's own place in the window is where the trimmed page
   * belongs — anywhere else and the crop appears to jump the moment it lands.
   */
  anchorOnCrop() {
    const box = this.layer?.cropBox();
    if (!box) return;
    this.pendingAnchor = {
      pageId: this.currentPageId,
      top: box.top - this.scroller.getBoundingClientRect().top,
    };
  }

  async render({ keepScroll = false } = {}) {
    const token = ++this.renderToken;
    clear(this.pages);
    this.frames.clear();
    this.layers.clear();
    if (this.ws.pageCount === 0) return;

    this.root.dataset.layout = this.layout;
    const list = this.layout === 'single' ? this.neighbourhood() : this.ws.pages;

    for (const page of list) {
      const frame = this.frame(page);
      // In single layout the neighbours are built and drawn but not shown, so
      // that turning the page finds a page already there.
      if (this.layout === 'single' && page.id !== this.currentPageId) {
        frame.classList.add('is-offstage');
      }
      this.frames.set(page.id, frame);
      this.pages.appendChild(frame);
      this.visibility.observe(frame);
    }

    this.relayout();
    this.prefetch();
    this.applyEditMode();
    for (const [id, frame] of this.frames) this.drawInspection(frame, this.ws.pageById(id));
    this.syncCutMarks();
    this.syncNav();
    if (this.layout === 'continuous' && !keepScroll) this.scrollToPage(this.currentPageId, 'auto');
    if (token === this.renderToken) this.handlers.onZoomChange?.(this.effectiveZoom(), this.zoom === null);
  }

  /**
   * The page being read and the two either side of it.
   *
   * Reading one page at a time, each turn used to start from nothing: build a
   * frame, ask pdf.js for the page, wait for it to rasterise. Two pages in each
   * direction is enough that a turn — in either direction, and twice in a row —
   * lands on a page that is already drawn, while never holding more than five
   * bitmaps for a document of any length.
   */
  neighbourhood(reach = PREFETCH_REACH) {
    const index = this.ws.indexOf(this.currentPageId);
    if (index < 0) return [this.currentPage()].filter(Boolean);
    const from = Math.max(0, index - reach);
    const to = Math.min(this.ws.pageCount, index + reach + 1);
    return this.ws.pages.slice(from, to);
  }

  /**
   * Draws the pages waiting in the wings.
   *
   * They are not on screen, so nothing else will ever ask for them: the observer
   * that paints pages as they come into view cannot see a page that is hidden.
   * The page being read is left to the ordinary path so that it is never held up
   * behind its neighbours.
   */
  prefetch() {
    if (this.layout !== 'single') return;
    /*
     * Not for slow pages. Drawing the four neighbours of a page that takes six
     * seconds apiece is half a minute of work for pages nobody has asked for,
     * and it holds up the one in front of the reader.
     */
    if (this.isSlow(this.currentPageId)) return;
    for (const [id, frame] of this.frames) {
      if (id !== this.currentPageId) this.paint(frame, id);
    }
  }

  frame(page) {
    const { w, h: ph } = pageSize(page);
    /*
     * Every page carries its own editing layer, so a text box is edited on the
     * page it belongs to rather than on whichever page a separate editor decided
     * to show. The layer is laid out in page points and scaled with the rest, so
     * a box stays where it was put at any zoom.
     */
    const overlay = h('div.editor__overlay.viewer__overlay');
    const inkBackdrop = h('div', { style: { position: 'absolute', inset: '0', pointerEvents: 'none', mixBlendMode: 'multiply' } });
    const formLayer = h('div.viewer__form');
    const frame = h('div.viewer__page', { dataset: { id: page.id, w: String(w), h: String(ph) } },
      h('div.viewer__canvas'),
      h('div.textlayer'),
      // The recognised words, upright over the page rather than inside the
      // turned text layer.
      h('div.textlayer.ocrtextlayer'),
      // Above the page and below the annotations: it is a check on what OCR
      // read, so it has to be visible over the ink it claims to describe.
      h('div.inspectlayer'),
      inkBackdrop,
      overlay,
      // The page's own form fields: real inputs over the painted widgets.
      formLayer,
      h('div.searchlayer', { 'aria-hidden': 'true' }),
      h('span.viewer__number', String(this.ws.indexOf(page.id) + 1)),
    );

    const layer = new AnnotationLayer({
      el: overlay,
      inkBackdrop,
      handlers: { ...this.handlers,
        onInk: (points, style) => { this.setCurrentPage(page.id); this.handlers.onInk?.(points, style); },
        onEraseGesture: (points, style) => { this.setCurrentPage(page.id); this.handlers.onEraseGesture?.(points, style); },
      },
      pageBox: () => {
        const box = frame.getBoundingClientRect();
        return { width: box.width, height: box.height };
      },
    });
    layer.setPage(page);
    layer.setInkStyle(this.inkStyle ?? {});
    this.layers.set(page.id, layer);

    // The overlay lets clicks through so the text underneath stays selectable,
    // so "click the page to deselect" has to be caught on the frame instead.
    frame.addEventListener('pointerdown', (event) => {
      if (event.target.closest('.abox') || event.target.closest('.crop')) return;
      this.setCurrentPage(page.id);
      layer.select(null);
      if (this.editMode === 'write' && !this.placement && event.button === 0) event.preventDefault();
    });
    frame.addEventListener('click', (event) => {
      if (event.target.closest('.abox, .crop')) return;
      if (this.editMode === 'write' && !this.placement && event.button === 0) {
        event.preventDefault();
        const rect = overlay.getBoundingClientRect();
        this.onWritePoint?.(this.ws.pageById(page.id), { x: Math.max(0, Math.min(.98, (event.clientX - rect.left) / rect.width)),
          y: Math.max(0, Math.min(.98, (event.clientY - rect.top) / rect.height)) });
      }
    });

    this.drawSearchMarks(frame);
    return frame;
  }


  setSearchHits(hits, active = -1) {
    this.searchMarks = new Map();
    hits.forEach((hit,index)=>{
      const list=this.searchMarks.get(hit.pageId)??[];
      list.push(...hit.boxes.map(box=>({box,current:index===active})));
      this.searchMarks.set(hit.pageId,list);
    });
    for(const frame of this.frames.values())this.drawSearchMarks(frame);
  }

  drawSearchMarks(frame) {
    const layer=frame.querySelector('.searchlayer');
    if(!layer)return;
    layer.replaceChildren();
    for(const {box,current} of this.searchMarks?.get(frame.dataset.id)??[]) {
      layer.append(h('span.search-hit',{class:current?'is-current':'',style:{
        left:box.x*100+'%',top:box.y*100+'%',width:box.w*100+'%',height:box.h*100+'%'
      }}));
    }
  }

  /** The editing layer for the page being worked on. */
  get layer() {
    return this.layers.get(this.currentPageId) ?? null;
  }

  /**
   * Which page the tools act on. In a stack this follows what you click, so
   * using a tool means using it where you are.
   */
  setCurrentPage(id) {
    if (id === this.currentPageId || !this.ws.pageById(id)) return;
    this.currentPageId = id;
    this.applyEditMode();
    this.syncNav();
    this.handlers.onPageChange?.(this.ws.pageById(id));
  }

  /**
   * @param {string} mode 'select' or 'crop'
   *
   * Cropping is about one page, so only the page being worked on gets the
   * rectangle; annotations belong to every page and are drawn on all of them.
   */
  setEditMode(mode) {
    this.editMode = mode;
    this.root.dataset.mode = mode;
    this.applyEditMode();
  }

  applyEditMode() {
    const canFill = this.editMode === 'select';
    for (const [id, layer] of this.layers) {
      // Writing and drawing work directly on any visible page. Only crop
      // is restricted to the currently selected page.
      const own = ['ink', 'write'].includes(this.editMode) || (this.editMode !== 'select' && id === this.currentPageId);
      layer.setMode(own ? this.editMode : 'select');
    }
    // A field takes clicks only while nothing else is being done on the page;
    // with the pen or the writer in hand a click there would be a stroke.
    for (const frame of this.frames.values()) {
      frame.querySelector('.viewer__form')?.classList.toggle('is-locked', !canFill);
    }
  }

  /**
   * Colours what OCR added against what the PDF already carried.
   *
   * On every page on show, not just one: in a continuous stack the whole point
   * is to run an eye down the document and see where the recognition reached.
   * This lived in the single-page editor and was lost when that went, leaving a
   * switch that quietly did nothing.
   */
  setInspect(on) {
    this.inspect = Boolean(on);
    this.root.classList.toggle('is-inspecting', this.inspect);
    for (const [id, frame] of this.frames) this.drawInspection(frame, this.ws.pageById(id));
  }

  drawInspection(frame, page) {
    const host = frame.querySelector('.inspectlayer');
    if (!host) return;
    clear(host);
    if (!this.inspect || !page) return;

    // Only what OCR read. Before a run there is nothing to show, and the text
    // the PDF already carried has its own switch (Viewer → Text) where it can
    // also be selected.
    const words = page.ocr?.words ?? [];
    if (words.length === 0) return;

    for (const word of words) {
      if (word.w <= 0 || word.h <= 0) continue;
      host.appendChild(h('div.inspectbox.inspectbox--ocr', {
        style: markStyle(word, frame),
        title: `Recognised: ${word.text}`,
      }));
    }
  }

  /**
   * Turns the pointer into the thing about to be placed.
   *
   * A stamp knows its own size, so the shape following the cursor is that size
   * on that page at that zoom — you can see whether it will fit before letting
   * go of it, rather than dropping it and dragging it about afterwards.
   *
   * @param {object} annot the annotation to place, used for its size and looks
   * @param {(page: object, at: {x: number, y: number}) => void} onPlace given
   *   the page landed on and the top-left corner as fractions of it
   */
  armPlacement(annot, onPlace) {
    this.disarmPlacement();
    this.root.classList.add('is-placing');

    const ghost = this.layer.previewBox(annot);

    // Where the corner goes if the cursor is the middle of the stamp, which is
    // how it reads when it is stuck to the pointer.
    const corner = (event, frame) => {
      const box = frame.querySelector('.viewer__overlay').getBoundingClientRect();
      return {
        x: (event.clientX - box.left) / box.width - annot.w / 2,
        y: (event.clientY - box.top) / box.height - annot.h / 2,
      };
    };

    const onMove = (event) => {
      const frame = event.target.closest?.('.viewer__page');
      if (!frame) return ghost.remove();
      const overlay = frame.querySelector('.viewer__overlay');
      if (ghost.parentElement !== overlay) overlay.appendChild(ghost);
      const at = corner(event, frame);
      ghost.style.left = `${at.x * 100}%`;
      ghost.style.top = `${at.y * 100}%`;
    };

    const onClick = (event) => {
      if (event.button !== 0 || event.isPrimary === false) return;
      const frame = event.target.closest?.('.viewer__page');
      if (!frame) return;
      const page = this.ws.pageById(frame.dataset.id);
      if (!page) return;
      event.preventDefault();
      event.stopPropagation();
      this.setCurrentPage(page.id);
      onPlace(page, corner(event, frame));
    };

    this.scroller.addEventListener('pointermove', onMove);
    this.scroller.addEventListener('pointerdown', onClick, { capture: true });
    this.placement = () => {
      ghost.remove();
      this.root.classList.remove('is-placing');
      this.scroller.removeEventListener('pointermove', onMove);
      this.scroller.removeEventListener('pointerdown', onClick, { capture: true });
    };
  }

  disarmPlacement() {
    this.placement?.();
    this.placement = null;
  }

  /**
   * Offers the page's own runs of text for the pointer to choose between.
   *
   * Drawn as outlines rather than left to the invisible text layer: the point of
   * this mode is seeing what a click would take, and a run of text is not
   * necessarily the line or the word the eye would group it into.
   *
   * @param {{x: number, y: number, w: number, h: number}[]} runs page fractions
   * @param {(run: object) => void} onPick
   */
  armPick(runs, onPick) {
    this.disarmPlacement();
    this.root.classList.add('is-picking');

    const frame = this.frames.get(this.currentPageId);
    const overlay = frame?.querySelector('.viewer__overlay');
    if (!overlay) return;

    const marks = runs.map((run) => {
      const mark = h('button.pickrun', { type: 'button', title: run.text.slice(0, 60) });
      Object.assign(mark.style, markStyle(run, frame));
      mark.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onPick(run);
      });
      overlay.appendChild(mark);
      return mark;
    });

    this.placement = () => {
      for (const mark of marks) mark.remove();
      this.root.classList.remove('is-picking');
    };
  }

  /*
   * The same calls the single-page editor answers, so a tool panel does not care
   * which surface it is driving. Each goes to the layer of the page being worked
   * on; annotations elsewhere in a stack look after themselves.
   */
  setMode(mode) { this.setEditMode(mode); }
  drawOverlay() {
    // Undo replaces page objects. Rebind the overlays without replacing the
    // existing PDF canvases, text layers, frames or scroll position.
    for (const [id, layer] of this.layers) layer.setPage(this.ws.pageById(id));
    this.applyEditMode();
  }
  selectedAnnot() { return this.layer?.selectedAnnot() ?? null; }
  select(id) { this.layer?.select(id); }
  focusText(annot, opts) { this.layer?.focusText(annot, opts); }
  isEditingText() { return [...this.layers.values()].some((l) => l.isEditingText()); }
  selectionRange() { return this.layer?.selectionRange() ?? null; }
  refreshText(annot) { this.layer?.refreshText(annot); }
  syncAnnot(annot) { this.layer?.syncAnnot(annot); }
  currentCrop() { return this.layer?.currentCrop() ?? null; }
  /* The pen writes on the page in front of the reader, like everything else. */
  setInkStyle(style) {
    this.inkStyle = { ...this.inkStyle, ...style };
    for (const layer of this.layers.values()) layer.setInkStyle(this.inkStyle);
  }
  cropBox() { return this.layer?.cropBox() ?? null; }
  setCrop(crop) { this.layer?.setCrop(crop); }

  /**
   * Room to push the page past the edge of the window, so a detail sitting in a
   * corner can be brought to the middle to look at. A quarter of the window on
   * each side, and only on an axis that can actually be panned — adding it while
   * the whole sheet fits would invent scrollbars and rob the wheel of its
   * page-turning job.
   */
  applyPanRoom(contentWidth, contentHeight) {
    const view = { width: this.scroller.clientWidth, height: this.scroller.clientHeight };
    const base = 24;
    // A pixel of slack, so a page rounded to exactly the fitting size is not
    // mistaken for one that overflows.
    const fitsX = contentWidth <= view.width - base * 2 + 1;
    const fitsY = contentHeight <= view.height - base * 2 + 1;
    const padX = fitsX ? base : Math.round(view.width * 0.25);
    const padY = fitsY ? base : Math.round(view.height * 0.25);
    this.pages.style.padding = `${padY}px ${padX}px`;
  }

  /**
   * Applies the current scale to every frame, without re-rendering bitmaps.
   *
   * Deliberately in two passes. Sizing a frame and then asking where it landed
   * makes the browser settle the layout again before it can answer, and doing
   * that once per page turns a long document into hundreds of forced
   * recalculations — on a 148-page file it was the difference between the
   * document appearing and a visible wait. So every size is written first, and
   * only then is anything measured. Where each page sits is worked out from the
   * heights just set rather than asked of the DOM at all.
   */
  relayout() {
    const scale = this.effectiveZoom();
    this.pages.style.gap = `${PAGE_GAP}px`;
    let contentWidth = 0;
    let contentHeight = 0;
    const placed = [];

    for (const [id, frame] of this.frames) {
      const w = Number(frame.dataset.w);
      const ph = Number(frame.dataset.h);
      const pageWidth = Math.round(w * scale);
      const pageHeight = Math.round(ph * scale);
      frame.style.width = `${pageWidth}px`;
      frame.style.height = `${pageHeight}px`;
      // A page waiting in the wings takes up no room: it is sized so it can be
      // drawn at the right scale, but it is not on the page and must not be
      // counted into how far there is to scroll.
      const offstage = frame.classList.contains('is-offstage');
      if (!offstage) {
        contentWidth = Math.max(contentWidth, pageWidth);
        // The gap sits between pages, never after the last one.
        contentHeight += contentHeight ? pageHeight + PAGE_GAP : pageHeight;
      }

      // Text, inspection and editing are all laid out in page points and scaled
      // as one, so a text box and the word under it never drift apart.
      for (const selector of ['.inspectlayer', '.viewer__overlay', '.viewer__form']) {
        const el = frame.querySelector(selector);
        el.style.width = `${w}px`;
        el.style.height = `${ph}px`;
        el.style.transform = `scale(${scale})`;
      }
      layoutTextLayer(frame.querySelector('.textlayer'), this.ws.pageById(id), scale);
      layoutOcrLayer(frame.querySelector('.ocrtextlayer'), this.ws.pageById(id), scale);

      // A page whose bitmap was drawn for a very different scale is redrawn at
      // once, so a big jump in zoom does not show a blown-up picture even for a
      // moment. Smaller differences are left to the sharpening pass below.
      const drawn = Number(frame.dataset.drawnScale || 0);
      const shown = this.ws.pageById(id);
      const sheet = this.isSlow(id) || isBigSheet(shown);
      // Never redrawn merely for being finer than it is shown — a sheet is
      // drawn that way on purpose.
      const [up, down] = sheet ? [3, Infinity] : [1.5, 2.5];
      /*
       * And a sheet already drawn as large as memory allows cannot come out any
       * better, however far it is zoomed: redrawing it spends the seconds and
       * hands back the same picture. Past that point the piece drawn for what is
       * on screen is what carries the detail.
       */
      const worthIt = !shown || drawingScale(shown, scale) > drawn * 1.05;
      if (drawn && worthIt && (scale / drawn > up || drawn / scale > down)) frame.dataset.needsRedraw = '1';

      if (!offstage) placed.push({ id, frame, height: pageHeight });
    }

    this.applyPanRoom(contentWidth, contentHeight);

    // The only measurements taken, and taken once.
    const top = this.padding().top;
    const from = this.scroller.scrollTop - PAINT_MARGIN;
    const to = this.scroller.scrollTop + this.scroller.clientHeight + PAINT_MARGIN;

    let y = top;
    for (const { id, frame, height } of placed) {
      if (y + height > from && y < to) this.paint(frame, id);
      y += height + PAGE_GAP;
    }
    this.root.classList.toggle('is-fit', !this.canScroll());
    this.sharpenSoon();
    // And the part being looked at, which is the only way a sheet too large to
    // draw finely can be read at all.
    this.detailSoon();
  }

  /**
   * @param {number} [delay] longer after a drawing than after a scroll: the page
   *   underneath has just changed, and the piece has to be measured against the
   *   page as it ended up rather than as it was.
   */
  detailSoon(delay = 240) {
    clearTimeout(this.detailTimer);
    this.detailTimer = setTimeout(() => this.detail(), delay);
  }

  /**
   * Redraws the part of a large sheet that is being looked at, at the size it is
   * being shown.
   *
   * There is a ceiling on how finely a whole page can be drawn — sixteen
   * megapixels, or a browser runs out of memory — and a plan hits it long before
   * anyone has finished zooming in. Past that the page kept being redrawn at the
   * same resolution it already had: the sign said it was drawing, it drew, and
   * nothing came out sharper. Measured on a plan at four hundred per cent, half
   * a pixel of picture per pixel of screen.
   *
   * So what is on screen is drawn again on its own. The piece is small, so it
   * can be as fine as the screen deserves; it sits over the stretched picture of
   * the whole page, which carries on showing everything around it.
   */
  async detail() {
    const id = this.currentPageId;
    const frame = this.frames.get(id);
    const page = this.ws.pageById(id);
    if (!frame || !page || frame.dataset.painting === '1') return;

    const scale = this.effectiveZoom();
    const drawn = Number(frame.dataset.drawnScale || 0);
    // Nothing to add while the page itself is drawn finely enough.
    if (!drawn || drawn >= scale * 0.95) return this.clearDetail(frame);

    const box = frame.getBoundingClientRect();
    const view = this.scroller.getBoundingClientRect();
    const left = Math.max(0, view.left - box.left);
    const top = Math.max(0, view.top - box.top);
    const right = Math.min(box.width, view.right - box.left);
    const bottom = Math.min(box.height, view.bottom - box.top);
    if (right <= left || bottom <= top) return this.clearDetail(frame);

    // What has to be covered: exactly what is on screen.
    const need = {
      x: left / scale,
      y: top / scale,
      w: (right - left) / scale,
      h: (bottom - top) / scale,
    };
    /*
     * What is drawn: that and a margin all round. The two differ on purpose. A
     * piece drawn to the edge of the window stops covering the window the moment
     * the page moves a single pixel, so the margin is what buys the nudging — and
     * it only buys it if the piece drawn is larger than the piece demanded, which
     * is the same trick the native viewers use when they pad their buffer.
     */
    const margin = DETAIL_MARGIN;
    const region = {
      x: Math.max(0, left - margin) / scale,
      y: Math.max(0, top - margin) / scale,
      w: Math.min(box.width, right + margin) / scale - Math.max(0, left - margin) / scale,
      h: Math.min(box.height, bottom + margin) / scale - Math.max(0, top - margin) / scale,
    };
    const dpr = window.devicePixelRatio || 1;
    /*
     * As fine as the screen deserves, within the same budget the page obeys —
     * and never finer than the page has to give: a scan or an upscaled page is
     * a picture, and asking for more of it than it holds spends the time to
     * produce a blur with more pixels in it.
     */
    const fine = Math.min(
      scale * dpr,
      Math.sqrt(PIXEL_BUDGET / Math.max(1, region.w * region.h)),
      detailCeiling(this.ws, page),
      8,
    );
    if (fine <= drawn * 1.05) return this.clearDetail(frame);

    // Something drawn earlier may already cover what is on screen, in which case
    // showing it again costs nothing at all.
    const ready = this.keptDetail(id, need, fine);
    if (ready) {
      this.showDetail(frame, ready, box, scale);
      this.lookAhead(id, region, fine);
      return;
    }

    const token = ++this.detailToken;
    this.drawing.add(id);
    this.syncBusy();
    try {
      const made = await renderPageRegion(this.ws, page, region, { scale: fine, yielding: true });
      if (!made || token !== this.detailToken || !frame.isConnected) return;
      const kept = this.keepDetail(id, region, fine, made.canvas);
      this.showDetail(frame, kept, box, scale);
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') console.error('viewer detail failed', err);
    } finally {
      this.drawing.delete(id);
      this.syncBusy();
      this.lookAhead(id, region, fine);
    }
  }

  /**
   * Puts a piece on the page, taking the previous one away in the same breath.
   *
   * In that order on purpose: a page that is blanked first and filled in after
   * flickers, and the native viewers do not. Measured on Brave, zooming a plan
   * from 28% to 300% leaves the old picture up untouched for 78 ms and then
   * swaps it in one go — no blank, no coarse stand-in.
   */
  showDetail(frame, kept, box, scale) {
    const canvas = kept.canvas;
    canvas.className = 'viewer__detail';
    Object.assign(canvas.style, {
      left: `${(kept.x / box.width) * 100 * scale}%`,
      top: `${(kept.y / box.height) * 100 * scale}%`,
      width: `${(kept.w / box.width) * 100 * scale}%`,
      height: `${(kept.h / box.height) * 100 * scale}%`,
    });
    const holder = frame.querySelector('.viewer__canvas');
    if (canvas.parentNode !== holder) {
      this.clearDetail(frame);
      holder.appendChild(canvas);
    }
    frame.dataset.detailScale = String(kept.scale / (window.devicePixelRatio || 1));
  }

  /**
   * Keeps pieces that have been drawn, so that coming back to one is free.
   *
   * This is where most of the waiting went. Every nudge of the scrollbar threw
   * the finished piece away and paid for it again, and panning across a plan and
   * back cost the full drawing twice. The native viewers never redraw a pixel
   * they already have: scrolling there copies the picture across and draws only
   * the strip that came into view.
   *
   * Held by pixels rather than by count, because a piece is as large as the
   * window and a few of them are a hundred megabytes.
   */
  keepDetail(id, region, scale, canvas) {
    const kept = { id, sig: pageLook(this.ws.pageById(id)), x: region.x, y: region.y, w: region.w, h: region.h, scale, canvas };
    this.detailKept = (this.detailKept ?? []).filter((e) => e.canvas !== canvas);
    this.detailKept.unshift(kept);

    let pixels = 0;
    this.detailKept = this.detailKept.filter((e) => {
      pixels += e.canvas.width * e.canvas.height;
      // The one on screen is never dropped, whatever the budget says.
      return pixels <= DETAIL_KEPT_PIXELS || e === kept;
    });
    return kept;
  }

  /**
   * A piece already drawn that covers this one and is no coarser.
   *
   * The "no coarser" is the rule the native viewer uses for its cached image
   * decodes too: a picture bigger than you need can be shown smaller, a picture
   * smaller than you need cannot be shown bigger without going soft.
   */
  keptDetail(id, region, scale) {
    const sig = pageLook(this.ws.pageById(id));
    return (this.detailKept ?? []).find((e) => e.id === id
      && e.sig === sig
      && e.scale >= scale * 0.95
      && e.x <= region.x + 0.5 && e.y <= region.y + 0.5
      && e.x + e.w >= region.x + region.w - 0.5
      && e.y + e.h >= region.y + region.h - 0.5);
  }

  /**
   * Draws the next step in while nothing else is happening.
   *
   * Zooming in is the one move whose destination can be guessed: the step after
   * this one, around the middle of what is being looked at. Drawn in advance it
   * is already waiting when the zoom arrives, which is the difference between
   * "drawing…" and nothing to wait for.
   *
   * Unlike everything else here this is work nobody asked for, so it only ever
   * runs when the viewer is otherwise idle, never for a page still being drawn,
   * and never when it would not fit in what is kept.
   */
  lookAhead(id, region, scale) {
    clearTimeout(this.aheadTimer);
    this.aheadTimer = setTimeout(async () => {
      if (this.drawing.size || id !== this.currentPageId) return;
      const page = this.ws.pageById(id);
      if (!page) return;

      // The step after this one, over the middle half of what is on screen.
      const next = scale * ZOOM_AHEAD;
      const wanted = {
        x: region.x + region.w / 4,
        y: region.y + region.h / 4,
        w: region.w / 2,
        h: region.h / 2,
      };
      const ceiling = Math.min(
        Math.sqrt(PIXEL_BUDGET / Math.max(1, wanted.w * wanted.h)),
        detailCeiling(this.ws, page),
        8,
      );
      if (next > ceiling) return;
      if (this.keptDetail(id, wanted, next)) return;

      try {
        const made = await renderPageRegion(this.ws, page, wanted, { scale: next, yielding: true });
        // Only worth keeping if nothing has moved on in the meantime.
        if (made && id === this.currentPageId) this.keepDetail(id, wanted, next, made.canvas);
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') console.error('viewer look-ahead failed', err);
      }
    }, AHEAD_DELAY);
  }

  /** Takes the detail away, for when the page beneath it is good enough again. */
  clearDetail(frame) {
    frame?.querySelector('.viewer__detail')?.remove();
    if (frame) delete frame.dataset.detailScale;
  }

  /**
   * Redraws pages at the size they are actually being shown at.
   *
   * A bitmap drawn for one scale and shown at another is soft, and the rule that
   * decides when to redraw during the zoom itself has to be generous or every
   * notch of the wheel would rasterise the document again. So 100% to 150% left
   * the 100% picture stretched over half again its size — and going on to 300%
   * and back drew it properly, which is why it looked like zooming had to be
   * done twice to come out sharp.
   *
   * Waiting for the zooming to stop is what makes it affordable: a gesture of
   * ten notches redraws once, at the end, at the size that was settled on.
   */
  sharpenSoon() {
    clearTimeout(this.sharpenTimer);
    this.sharpenTimer = setTimeout(() => this.sharpen(), 180);
  }

  sharpen() {
    const scale = this.effectiveZoom();
    for (const [id, frame] of this.frames) {
      const drawn = Number(frame.dataset.drawnScale || 0);
      const page = this.ws.pageById(id);
      if (!drawn || !page) continue;
      /*
       * Only ever redrawn for being too coarse, never for being too fine. A
       * sheet is deliberately drawn larger than it is shown, and a bitmap shown
       * smaller than it was drawn is not a problem — it is the whole trick.
       */
      if (drawn >= scale * 0.98) continue;
      /*
       * A slow page is left as it is until it is properly wrong. Six seconds of
       * drawing to sharpen a plan that was already legible is a bad bargain, and
       * paid on every notch of the wheel it is an unusable one.
       */
      if ((this.isSlow(id) || isBigSheet(page)) && scale / drawn < 2) continue;
      /*
       * And never asked for at all when it cannot come out any better. A sheet
       * drawn at the largest size that fits in memory is already at its ceiling:
       * asking again spends the seconds, puts "drawing" in the bar, and hands
       * back exactly the same picture. What that page needs is the part being
       * looked at drawn on its own, which is the pass above.
       */
      if (drawingScale(page, scale) <= drawn * 1.05) continue;
      // Pages out of view are left alone — they are redrawn when they come into
      // view — but the ones standing by in single layout are the next page and
      // are wanted sharp before they are turned to.
      if (!frame.classList.contains('is-offstage') && !this.isVisible(frame)) continue;
      frame.dataset.needsRedraw = '1';
      this.paint(frame, id);
    }
  }

  /** True when the content is larger than the window, i.e. panning does something. */
  canScroll() {
    return this.scroller.scrollHeight > this.scroller.clientHeight + 2
      || this.scroller.scrollWidth > this.scroller.clientWidth + 2;
  }

  isVisible(frame) {
    const box = frame.getBoundingClientRect();
    const view = this.scroller.getBoundingClientRect();
    return box.bottom > view.top - PAINT_MARGIN && box.top < view.bottom + PAINT_MARGIN;
  }

  wireVisibility() {
    // Pages are drawn as they come into view, so a long document does not
    // rasterise itself in one go the moment it opens.
    this.visibility = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const id = entry.target.dataset.id;
        this.paint(entry.target, id);
        if (this.layout === 'continuous') this.setCurrentFromScroll();
      }
    }, { root: this.scroller, rootMargin: `${PAINT_MARGIN}px 0px` });
  }

  /** Builds the page's own form fields once, when the page is first shown. */
  fillForms(frame, page) {
    if (frame.dataset.forms === '1') return;
    const layer = frame.querySelector('.viewer__form');
    if (!layer) return;
    frame.dataset.forms = '1';
    fillFormFields(this.ws, page, layer, {
      style: this.ws.formStyle,
      onFocus: () => this.handlers.onFormFieldFocus?.(page),
    })
      .then(() => layer.classList.toggle('is-locked', this.editMode !== 'select'))
      .catch(() => { delete frame.dataset.forms; });
  }

  /** Applies the Form tool's colour, font and size to the fields already on screen. */
  applyFormStyle() {
    for (const frame of this.frames.values()) {
      for (const control of frame.querySelectorAll('.viewer__form .formfield')) {
        if (control.type === 'checkbox') continue;
        applyWritingStyle(control, this.ws.formStyle, Number(control.dataset.points || 0));
      }
    }
  }

  async paint(frame, id) {
    const page = this.ws.pageById(id);
    if (!page) return;
    this.fillForms(frame, page);

    // Asked for again mid-draw, it is drawn again afterwards rather than
    // dropped. Entering crop asks for a redraw of a page that is very often
    // still being drawn, and losing that request left the trimmed picture
    // stretched over the full-size frame.
    if (frame.dataset.painting === '1') {
      frame.dataset.needsRedraw = '1';
      return;
    }
    if (frame.dataset.drawnScale && frame.dataset.needsRedraw !== '1') return;

    frame.dataset.painting = '1';
    delete frame.dataset.needsRedraw;
    // A page that takes seconds should look like work, not like a hung window.
    this.drawing.add(id);
    this.syncBusy();

    const token = this.renderToken;
    const started = performance.now();
    try {
      const scale = this.effectiveZoom();
      const pixelScale = drawingScale(page, scale);
      /*
       * Without annotations: every one of them is a live box in the editing
       * layer above, and drawing them here as well put a second, frozen copy of
       * each on the page. Moving the real one then left the painted one behind
       * until the next repaint caught up — one text box, two apparent copies,
       * only one of which answered to the pointer.
       */
      const { canvas } = await renderPageCanvas(this.ws, page, {
        scale: pixelScale,
        withAnnots: false,
        // Someone is sitting in front of this one, so it gives the window a turn
        // between slices rather than holding it for the whole drawing.
        yielding: true,
      });
      if (token !== this.renderToken || !frame.isConnected) return;

      canvas.className = 'viewer__bitmap';
      // Clearing the canvas takes the detail with it, which is right: the page
      // underneath has just been drawn afresh.
      this.detailToken += 1;
      clear(frame.querySelector('.viewer__canvas')).appendChild(canvas);
      // What the bitmap is good for, rather than what was asked for: a sheet is
      // drawn larger than it is shown so that zooming in needs no second one.
      frame.dataset.drawnScale = String(pixelScale / (window.devicePixelRatio || 1));
      /*
       * How long this page takes to draw, remembered.
       *
       * A large plan is slow for a reason that has nothing to do with how big it
       * is shown: measured on an A0 sheet of drawings, a fifth of a megapixel
       * took as long as ten — six seconds either way, spent working through tens
       * of thousands of drawing instructions rather than filling pixels. So the
       * only thing that helps such a page is to draw it less often, and knowing
       * which pages those are is what makes that possible.
       */
      this.drawCost.set(id, performance.now() - started);

      await this.buildTextLayer(frame, page, token);
      await this.buildOcrLayer(frame, page);
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') console.error('viewer paint failed', err);
    } finally {
      delete frame.dataset.painting;
      this.drawing.delete(id);
      this.syncBusy();
      if (frame.dataset.needsRedraw === '1' && frame.isConnected) this.paint(frame, id);
      // A page too large to draw finely has just been drawn as finely as it
      // can be; whether that is enough is what the detail pass decides.
      else if (id === this.currentPageId) this.detailSoon();
    }
  }

  /**
   * Says whether anything is being drawn, for the sign in the bar.
   *
   * Only worth saying for a page that takes long enough to notice: an ordinary
   * page is drawn in a few hundredths of a second, and a sign that flickers on
   * and off at every turn is worse than none.
   */
  syncBusy() {
    const slow = [...this.drawing].some((id) => this.isSlow(id) || this.drawCost.get(id) === undefined);
    clearTimeout(this.busyTimer);
    if (!this.drawing.size || !slow) {
      this.handlers.onBusy?.(false);
      return;
    }
    // Held back a moment, so a page that turns out to be quick says nothing.
    this.busyTimer = setTimeout(() => this.handlers.onBusy?.(this.drawing.size > 0), 400);
  }

  /** True for a page that takes long enough to draw that drawing it shows. */
  isSlow(id) {
    return (this.drawCost.get(id) ?? 0) > SLOW_DRAW;
  }

  /** Selectable text over the page — a viewer that cannot copy is half a viewer. */
  async buildTextLayer(frame, page, token) {
    const layer = frame.querySelector('.textlayer:not(.ocrtextlayer)');
    const source = this.ws.source(page);
    const hasPdfText = source?.kind === 'pdf' && !page.rasterId;

    /*
     * Rebuilt only when what it stands for changed. Painting happens for many
     * reasons that have nothing to do with text, and clearing the layer on each
     * of them would throw away a selection somebody is in the middle of making.
     */
    const sig = `${page.srcIndex}|${page.rasterId ?? ''}|${totalQuarter(page)}|${JSON.stringify(page.crop ?? null)}`;
    if (layer.dataset.textsig === sig) {
      layer.hidden = false;
      layer.classList.toggle('is-shown', this.textSources?.pdf === true);
      return;
    }
    clear(layer);
    layer.dataset.textsig = sig;
    if (!hasPdfText) return;

    const { viewport } = await viewportFor(this.ws, page, 1);
    layer.style.setProperty('--scale-factor', '1');
    layer.hidden = false;

    const pdfPage = await source.doc.getPage(page.srcIndex + 1);
    if (token !== this.renderToken) return;
    await new TextLayer({
      textContentSource: pdfPage.streamTextContent(),
      container: layer,
      viewport: pdfPage.getViewport({ scale: 1, rotation: totalQuarter(page) }),
    }).render();
    fitTextWidths(layer);
    sortIntoReadingOrder(layer);
    layer.hidden = false;
    layer.classList.toggle('is-shown', this.textSources?.pdf === true);
  }

  /**
   * The recognised words, laid over the page as it is shown.
   *
   * A layer of their own, not part of the turned text layer: recognition reads
   * the page upright, and placing its words inside a layer that is then turned
   * as a whole put every one of them at right angles to the ink. Here they keep
   * the orientation they were read in, which is also what makes them selectable
   * word by word.
   */
  async buildOcrLayer(frame, page) {
    const layer = frame.querySelector('.ocrtextlayer');
    if (!layer) return;
    const words = page.ocr?.words ?? [];
    // Same reason as the text layer: only rebuilt when the recognition changed.
    const sig = `${page.ocr?.at ?? 0}|${words.length}|${totalQuarter(page)}|${JSON.stringify(page.crop ?? null)}`;
    if (layer.dataset.ocrsig === sig) {
      layer.hidden = this.textSources?.ocr !== true;
      layer.classList.toggle('is-shown', this.textSources?.ocr === true);
      return;
    }
    // The signature is set before the build, not after: another paint arriving
    // while the viewport is being worked out then leaves the build alone.
    layer.dataset.ocrsig = sig;
    layer.style.setProperty('--scale-factor', '1');
    if (words.length === 0) { clear(layer); layer.hidden = true; return; }

    const { viewport } = await viewportFor(this.ws, page, 1);
    const mapper = makeMapper(viewport, page);
    // Built away from the page and swapped in whole: the layer is never seen
    // half-filled, and a selection over it is never thrown away mid-build.
    const host = document.createElement('div');
    appendOcrText(host, page, mapper.displayWidth, mapper.displayHeight, 0, getComputedStyle(layer).fontFamily);
    clear(layer);
    while (host.firstChild) layer.appendChild(host.firstChild);
    layer.hidden = this.textSources?.ocr !== true;
    layer.classList.toggle('is-shown', this.textSources?.ocr === true);
  }

  /** Shows the chosen kinds of text over every page (or just one frame). */
  showTextSources(frame = null) {
    const showPdf = this.textSources?.pdf === true;
    const showOcr = this.textSources?.ocr === true;
    // With both marked, one of them has to take the drag, or a selection would
    // start in whichever layer happened to be on top rather than in the text
    // being looked at. The one switched on last is the one that is marked.
    const active = showOcr && this.textActive === 'ocr' ? 'ocr' : 'pdf';
    const frames = frame ? [frame] : this.frames.values();
    for (const target of frames) {
      const pdfLayer = target.querySelector('.textlayer:not(.ocrtextlayer)');
      const ocrLayer = target.querySelector('.ocrtextlayer');
      // The PDF's own text can always be selected; switching it on marks it.
      if (pdfLayer) {
        pdfLayer.hidden = false;
        pdfLayer.classList.toggle('is-shown', showPdf);
        pdfLayer.style.pointerEvents = active === 'pdf' ? '' : 'none';
      }
      // Recognised words are only there once OCR has run, so they are hidden
      // until they are asked for.
      if (ocrLayer) {
        ocrLayer.hidden = !showOcr;
        ocrLayer.classList.toggle('is-shown', showOcr);
        ocrLayer.style.pointerEvents = active === 'ocr' ? '' : 'none';
      }
    }
  }

  /** @param {{pdf?: boolean, ocr?: boolean}} next */
  setTextSources(next = {}) {
    const before = this.textSources ?? { pdf: false, ocr: false };
    this.textSources = { ...before, ...next };
    // Whatever was switched on last is the text being looked at, so that is
    // the one a drag marks.
    if (next.pdf === true && before.pdf !== true) this.textActive = 'pdf';
    if (next.ocr === true && before.ocr !== true) this.textActive = 'ocr';
    this.showTextSources();
    this.handlers.onTextSources?.(this.textSources);
  }

  // -------------------------------------------------------------- navigation

  /**
   * Puts a freshly turned-to page under the eye rather than in the empty room
   * around it: its own top or bottom edge, horizontally centred.
   */
  restAtEdge(edge) {
    const pad = this.padding();
    const padY = edge === 'top' ? pad.top : pad.bottom;
    this.scroller.scrollTop = edge === 'top'
      ? padY
      : this.scroller.scrollHeight - this.scroller.clientHeight - padY;
    this.scroller.scrollLeft = (this.scroller.scrollWidth - this.scroller.clientWidth) / 2;
  }

  /**
   * Jumps to a page by id. In a stack that means scrolling to it, keeping the
   * pages already drawn; one page at a time means swapping the page over.
   */
  goTo(id) {
    const page = this.ws.pageById(id);
    if (!page) return false;
    this.currentPageId = id;
    if (this.layout === 'continuous') {
      this.scrollToPage(id, 'jump');
      /*
       * And drawn on arrival, rather than waiting to be noticed.
       *
       * Pages are drawn as they come into view, which the old smooth scroll saw
       * to by dragging the window over every page on the way — the reason a jump
       * to page 30 drew the twenty-nine before it. Arriving directly, nothing
       * comes into view at all: the window is simply already there, and the page
       * asked for would sit blank until something else disturbed it.
       */
      this.relayout();
      this.syncNav();
    } else {
      // Jumping by number lands somewhere else entirely as often as not, so the
      // neighbourhood is rebuilt around wherever that turns out to be.
      this.showFromNeighbourhood();
      this.restAtEdge('top');
      this.syncNav();
    }
    this.handlers.onPageChange?.(page);
    return true;
  }

  /**
   * @param {'smooth'|'auto'|'jump'} behavior 'jump' for a page asked for by
   *   number, which is not a journey but an arrival.
   *
   * Smooth scrolling to page 30 drags the window across the twenty-nine pages in
   * between, and every one of them comes into view on the way — so every one of
   * them is drawn, and the page actually asked for arrives last, after all the
   * work nobody wanted. Named rather than measured by distance: asking for a
   * page by number means going there, however far it is.
   */
  scrollToPage(id, behavior = 'smooth') {
    const frame = this.frames.get(id);
    if (!frame) return;
    this.scroller.scrollTo({
      top: frame.offsetTop - PAGE_GAP,
      behavior: behavior === 'jump' ? 'auto' : behavior,
    });
  }

  /**
   * Keeps the page number honest while scrolling through a stack. Watching for
   * pages coming into view is not enough on its own: once they are all drawn,
   * nothing fires again and the number would sit still while the pages move.
   */
  wireScroll() {
    let pending = false;
    this.scroller.addEventListener('scroll', () => {
      /*
       * Moving about a sheet that is too large to draw finely moves the part
       * worth drawing finely, so the detail follows the window — once the
       * scrolling has stopped, since drawing it is the expensive part.
       */
      this.detailSoon(220);

      if (this.layout !== 'continuous' || pending) return;
      pending = true;
      setTimeout(() => {
        pending = false;
        this.setCurrentFromScroll();
      }, 80);
    }, { passive: true });
  }

  /** Whichever page covers the middle of the window is the one being read. */
  setCurrentFromScroll() {
    const middle = this.scroller.scrollTop + this.scroller.clientHeight / 2;
    let best = null;
    for (const [id, frame] of this.frames) {
      if (frame.offsetTop <= middle && frame.offsetTop + frame.offsetHeight >= middle) best = id;
    }
    if (best && best !== this.currentPageId) {
      this.currentPageId = best;
      this.syncNav();
      this.handlers.onPageChange?.(this.ws.pageById(best));
    }
  }

  step(delta) {
    const index = this.ws.indexOf(this.currentPageId);
    const next = this.ws.pages[index + delta];
    if (!next) return false;

    this.currentPageId = next.id;
    if (this.layout === 'single') {
      this.showFromNeighbourhood();
      this.restAtEdge(delta > 0 ? 'top' : 'bottom');
    } else {
      this.scrollToPage(next.id);
    }
    this.syncNav();
    this.handlers.onPageChange?.(next);
    return true;
  }

  /**
   * Turns to a page that is already standing by, rather than building it.
   *
   * A full render throws every frame away, which for the page next door means
   * throwing away the very bitmap that was drawn in advance so this would be
   * quick. Here the neighbours that are still neighbours are kept exactly as
   * they are, the ones that have fallen out of reach go, and the new ones are
   * built and drawn in the background.
   */
  showFromNeighbourhood() {
    const wanted = this.neighbourhood();
    const keep = new Set(wanted.map((page) => page.id));

    for (const [id, frame] of [...this.frames]) {
      if (keep.has(id)) continue;
      this.visibility.unobserve(frame);
      frame.remove();
      this.frames.delete(id);
      this.layers.delete(id);
    }

    for (const page of wanted) {
      let frame = this.frames.get(page.id);
      if (!frame) {
        frame = this.frame(page);
        this.frames.set(page.id, frame);
        this.visibility.observe(frame);
      }
      frame.classList.toggle('is-offstage', page.id !== this.currentPageId);
      // Re-appended in order, so the page on stage is where the layout expects
      // it and the hidden ones sit either side of it rather than wherever they
      // happened to be built.
      this.pages.appendChild(frame);
    }

    this.relayout();
    this.applyEditMode();
    for (const [id, frame] of this.frames) this.drawInspection(frame, this.ws.pageById(id));
    this.prefetch();
    this.handlers.onZoomChange?.(this.effectiveZoom(), this.zoom === null);
  }

  // ------------------------------------------------------------------ input

  wireWheel() {
    // Some mouse drivers address horizontal scrolling to the focused control.
    // A click on selectable page text must keep that focus on the scroll area.
    this.scroller.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || event.target.closest('input, textarea, select, button, a, [contenteditable="true"]')) return;
      this.scroller.focus({ preventScroll: true });
    }, { capture: true });
    this.scroller.addEventListener('pointerenter', () => {
      // Windows mouse drivers may send horizontal scrolling to the focused
      // control after a toolbar click. Restore the scroll target on return.
      if (!document.querySelector('.backdrop.is-in')
        && !document.activeElement?.matches('input, textarea, select, [contenteditable="true"]')) {
        this.scroller.focus({ preventScroll: true });
      }
    });
    window.addEventListener('wheel', (event) => {
      if (this.root.hidden || !this.root.getClientRects().length || document.querySelector('.backdrop.is-in')) return;
      const path = event.composedPath();
      const windowTarget = [window, document, document.body, document.documentElement].includes(event.target);
      const focusedDocument = this.scroller.contains(document.activeElement);
      const horizontalInput = horizontalWheelInput(event, this.scroller.clientWidth);
      const horizontal = horizontalInput.source !== 'none' || event.shiftKey;
      // The thumb wheel can target the last clicked toolbar control or body,
      // not the page under the pointer. Do not discard those horizontal events.
      if (!path.includes(this.root) && !(windowTarget && focusedDocument) && !horizontal) return;
      if (horizontal && !path.includes(this.root)) {
        const ownScroller = path.find(node => node instanceof HTMLElement
          && node !== document.body && node !== document.documentElement
          && node.scrollWidth > node.clientWidth + 2
          && /auto|scroll/.test(getComputedStyle(node).overflowX));
        if (ownScroller) return;
      }
      // Ctrl or the pinch gesture zooms, as everywhere else.
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        if (event.deltaY !== 0) this.zoomBy(event.deltaY < 0 ? 1 : -1);
        return;
      }

      // Handle every horizontal signal, including mixed-axis events and Shift.
      // Do not let a side wheel turn pages at a vertical edge.
      if (horizontal) {
        event.preventDefault();
        const dx = horizontalInput.pixels;
        this.wheelRemainderX = (this.wheelRemainderX ?? 0) + dx;
        const movement = Math.trunc(this.wheelRemainderX);
        this.wheelRemainderX -= movement;
        this.scroller.scrollLeft += movement;
        if (!event.shiftKey && event.deltaY) {
          this.scroller.scrollTop += wheelPixels(event.deltaY, event.deltaMode, this.scroller.clientHeight);
        }
        return;
      }

      /*
       * The whole sheet is visible and there is nothing to scroll, so the wheel
       * would otherwise do nothing at all. Turning the page is what the gesture
       * means at that point.
       */
      if (this.layout === 'single' && this.scrollChangesPage && !this.canScroll() && Math.abs(event.deltaY) > 0) {
        event.preventDefault();
        const now = performance.now();
        // Trackpads emit a stream of small deltas; one page per gesture.
        if (now - (this.lastPageTurn ?? 0) < 220) return;
        if (this.step(event.deltaY > 0 ? 1 : -1)) this.lastPageTurn = now;
        return;
      }

      // In single layout, scrolling past the end moves on to the next page.
      if (this.layout === 'single' && this.scrollChangesPage) {
        const atBottom = this.scroller.scrollTop + this.scroller.clientHeight >= this.scroller.scrollHeight - 2;
        const atTop = this.scroller.scrollTop <= 2;
        const now = performance.now();
        if ((event.deltaY > 0 && atBottom) || (event.deltaY < 0 && atTop)) {
          if (now - (this.lastPageTurn ?? 0) < 320) return;
          if (this.step(event.deltaY > 0 ? 1 : -1)) {
            event.preventDefault();
            this.lastPageTurn = now;
          }
        }
      }
    }, { passive: false, capture: true });
  }

  /** Middle button held down drags the page around, like a hand tool. */
  wireMiddleDrag() {
    this.scroller.addEventListener('pointerdown', (event) => {
      if (event.button !== 1) return;
      event.preventDefault();

      const startX = event.clientX;
      const startY = event.clientY;
      const fromLeft = this.scroller.scrollLeft;
      const fromTop = this.scroller.scrollTop;
      this.scroller.setPointerCapture(event.pointerId);
      this.root.classList.add('is-panning');

      const onMove = (move) => {
        this.scroller.scrollLeft = fromLeft - (move.clientX - startX);
        this.scroller.scrollTop = fromTop - (move.clientY - startY);
      };
      const onUp = () => {
        this.scroller.releasePointerCapture(event.pointerId);
        this.scroller.removeEventListener('pointermove', onMove);
        this.scroller.removeEventListener('pointerup', onUp);
        this.root.classList.remove('is-panning');
      };
      this.scroller.addEventListener('pointermove', onMove);
      this.scroller.addEventListener('pointerup', onUp);
    });

    // Middle click otherwise opens the browser's own auto-scroll.
    this.scroller.addEventListener('auxclick', (event) => {
      if (event.button === 1) event.preventDefault();
    });
  }

  /**
   * @returns {boolean} whether the key was used
   *
   * Left and right turn the page, up and down move within it. They used to
   * share the job — sideways turned the page only while the whole sheet was
   * visible, and scrolled it downwards otherwise — which meant that zooming in
   * silently changed what the arrow keys did.
   */
  handleKey(event) {
    const step = 120;
    switch (event.key) {
      /*
       * Sideways moves along the page while there is page to move along, and
       * turns to the next one only once there is not.
       *
       * Zoomed in, the obvious meaning of "right" is the part of the sheet just
       * out of view, not the next sheet — and turning the page there also reset
       * the scroll, which read as the document lurching diagonally away.
       */
      case 'ArrowRight': return this.scrollSideways(1, step);
      case 'ArrowLeft': return this.scrollSideways(-1, step);
      case 'PageDown': return this.pageDown(1);
      case 'PageUp': return this.pageDown(-1);
      case 'ArrowDown': this.scroller.scrollTop += step; return true;
      case 'ArrowUp': this.scroller.scrollTop -= step; return true;
      case 'Home': this.scroller.scrollTop = 0; return true;
      case 'End': this.scroller.scrollTop = this.scroller.scrollHeight; return true;
      case '+': case '=': this.zoomBy(1); return true;
      case '-': this.zoomBy(-1); return true;
      case '0': this.setZoom(null); return true;
      default: return false;
    }
  }

  /**
   * Moves across the page, and turns to the next one at its edge.
   *
   * @param {number} direction -1 for left, 1 for right
   * @param {number} step how far to move, in pixels
   */
  scrollSideways(direction, step) {
    const s = this.scroller;
    const room = s.scrollWidth - s.clientWidth;
    const atEdge = direction > 0 ? s.scrollLeft >= room - 2 : s.scrollLeft <= 2;

    if (room > 2 && !atEdge) {
      s.scrollLeft += direction * step;
      return true;
    }
    return this.layout === 'single' ? this.step(direction) : this.pageDown(direction);
  }

  /**
   * A windowful at a time, carrying on to the next page at the end of this one.
   * What Page Down means in every other reader.
   */
  pageDown(direction) {
    const s = this.scroller;
    const atEnd = direction > 0
      ? s.scrollTop + s.clientHeight >= s.scrollHeight - 2
      : s.scrollTop <= 2;
    if (atEnd) {
      if (this.layout !== 'single') return false;
      return this.step(direction);
    }
    s.scrollTop += direction * s.clientHeight * 0.9;
    return true;
  }
}
