/**
 * The editing layer: text boxes and the crop rectangle, drawn over a page.
 *
 * Deliberately knows nothing about how the page beneath it got there. It is
 * handed an element to fill and two questions it may ask — how big the page is
 * at the moment, and where on screen it sits — which is all the editing gestures
 * need. That is what lets the same layer sit on the single-page editor and on a
 * page in the viewer, rather than editing being a place you have to go to.
 *
 * Everything inside is positioned in percentages of the whole page, so the layer
 * is correct at any scale without being told about zoom at all.
 */
import { eraseInkGesture } from '../core/ink-erase.js';
import { h, icon } from '../util/dom.js';
import { fillDateWithMarks, hasDate, rawOffset } from '../core/counter.js';
import { cssFamilyFor } from '../core/fonts.js';
import { normalizeMarks, inkPathData } from '../core/annots.js';
import { pageSize } from '../core/workspace.js';
import { normalizeCrop } from '../core/geometry.js';
import { clamp } from '../util/format.js';

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export class AnnotationLayer {
  /**
   * @param {object} options
   * @param {HTMLElement} options.el element to draw into; the layer fills it
   * @param {{
   *   onChange: (opts?: {structural?: boolean}) => void,
   *   onSelectAnnot?: (annot: object|null) => void,
   *   onDeleteAnnot?: (annot: object) => void,
   *   onCommitText?: (annot: object, after: object) => void,
   * }} options.handlers
   * @param {() => {width: number, height: number}} options.pageBox the page's
   *   size on screen, used to turn a drag in pixels into a fraction of the page
   */
  constructor({ el, handlers, pageBox, inkBackdrop }) {
    this.el = el;
    this.inkBackdrop = inkBackdrop;
    this.handlers = handlers;
    this.pageBox = pageBox;
    this.page = null;
    this.mode = 'select';
    this.selectedId = null;
    this.pendingCrop = null;
    this.inkStyle = { color: '#111827', width: 2, opacity: 1, erase: false };
  }

  get annots() {
    return this.page?.annots ?? [];
  }

  setPage(page) {
    if (this.page?.id !== page?.id) this.selectedId = null;
    this.page = page;
  }

  setMode(mode) {
    this.mode = mode;
    this.draw();
  }

  /** Colour, nib and whether the pen is rubbing out rather than writing. */
  setInkStyle(style) {
    this.inkStyle = { ...this.inkStyle, ...style };
    if (this.mode === 'ink') this.draw();
  }

  selectedAnnot() {
    return this.annots.find((a) => a.id === this.selectedId) ?? null;
  }

  select(id) {
    this.selectedId = id;
    for (const box of this.el.querySelectorAll('.abox')) {
      box.classList.toggle('is-selected', box.dataset.id === id);
    }
    this.handlers.onSelectAnnot?.(this.selectedAnnot());
  }

  draw() {
    this.cancelGesture?.();
    this.el.replaceChildren();
    this.inkBackdrop?.replaceChildren();
    if (!this.page) return;

    if (this.mode === 'crop') {
      this.el.appendChild(this.cropUi());
      return;
    }

    const strokes = this.annots.filter(a => a.role === 'ink');
    if (this.inkBackdrop) this.inkBackdrop.replaceChildren(this.inkSurface(strokes.filter(a => a.blendMode === 'Multiply'), false));
    // Preserve annotation order, matching canvas/PDF export, including opaque covers.
    this.annots.forEach((annot, i) => {
      const item = annot.role === 'ink' ? this.inkSurface([annot], false) : this.annotBox(annot);
      item.style.zIndex = String(i + 1);
      if (annot.role === 'ink' && annot.blendMode === 'Multiply' && this.inkBackdrop) item.style.opacity = '0';
      this.el.appendChild(item);
    });
    if (this.mode === 'ink') this.el.appendChild(this.inkSurface([]));
  }

  // -------------------------------------------------------------------- ink

  /**
   * The page's strokes, and — while the pen is out — the means of adding more.
   *
   * Drawn in SVG in the page's own points, so a stroke is a real curve at
   * any zoom rather than a picture of one, and a 2-point nib stays 2 points on
   * the page whatever the screen is doing.
   */
  inkSurface(strokes, interactive = true) {
    const { w, h } = pageSize(this.page);
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'inklayer');
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('preserveAspectRatio', 'none');

    for (const annot of strokes) {
      const path = inkPath(annot, w, h);
      // Keep an invisible hit target for the eraser in the interactive layer.
      if (interactive && this.inkBackdrop && annot.blendMode === 'Multiply') path.style.opacity = '0';
      svg.appendChild(path);
    }

    if (interactive && this.mode === 'ink') {
      svg.classList.add('is-drawing');
      this.wireInk(svg, w, h);
    }
    return svg;
  }

  /**
   * Making a stroke, and rubbing one out.
   *
   * The pointer is captured for the length of the stroke, so a hand that runs
   * off the edge of the page mid-signature comes back to the same stroke rather
   * than starting a second one. What is drawn is committed when the pen lifts,
   * which makes one stroke one step to undo.
   */
  wireInk(svg, w, h) {
    const at = (event) => {
      const box = this.pageBox();
      const rect = svg.getBoundingClientRect();
      return {
        x: clamp((event.clientX - rect.left) / (box.width || 1), 0, 1),
        y: clamp((event.clientY - rect.top) / (box.height || 1), 0, 1),
      };
    };

    let points = null, live = null, pointer = null, style, holdTimer, straight = false, holdAt;
    const preview = () => {
      if (!points || !style.erase) return;
      const result = eraseInkGesture(this.page, points, style) ?? this.annots;
      svg.replaceChildren();
      for (const node of this.el.querySelectorAll('.inkstroke')) if (!svg.contains(node)) node.style.visibility = 'hidden';
      for (const node of this.inkBackdrop?.querySelectorAll('.inkstroke') ?? []) node.style.visibility = 'hidden';
      for (const annot of result) if (annot.role === 'ink') svg.appendChild(inkPath(annot,w,h));
    };
    const armHold = () => {
      clearTimeout(holdTimer);
      holdAt = points.at(-1);
      if (style.erase || straight || points.length < 2) return;
      holdTimer = setTimeout(() => {
        if (!points || !svg.isConnected || this.mode !== 'ink') return;
        const first=points[0], last=points.at(-1);
        if (Math.hypot((last.x-first.x)*w,(last.y-first.y)*h)<8) return;
        straight=true; points=[first,last];
        live.setAttribute('d',inkPathData(points,w,h));
      },650);
    };
    const cleanup = () => {
      clearTimeout(holdTimer);
      if(pointer!=null && svg.hasPointerCapture?.(pointer)) svg.releasePointerCapture(pointer);
      pointer=null; points=null; live?.remove(); live=null;
      for(const node of this.el.querySelectorAll('.inkstroke')) node.style.visibility='';
      for(const node of this.inkBackdrop?.querySelectorAll('.inkstroke') ?? []) node.style.visibility='';
      if(style?.erase) svg.replaceChildren();
    };
    this.cancelGesture = cleanup;
    svg.addEventListener('pointerdown', event => {
      if(event.button!==0 || points) return;
      event.preventDefault(); event.stopPropagation();
      pointer=event.pointerId; style={...this.inkStyle}; points=[at(event)]; straight=false;
      svg.setPointerCapture(pointer);
      if(style.erase) { preview(); return; }
      live=document.createElementNS(SVG_NS,'path'); live.setAttribute('class','inkstroke is-live'); styleInk(live,style);
      const host=style.blendMode==='Multiply' && this.inkBackdrop ? this.inkBackdrop.querySelector('svg') : svg;
      host.appendChild(live); live.setAttribute('d',inkPathData(points,w,h));
      armHold();
    });
    svg.addEventListener('pointermove', event => {
      if(!points || event.pointerId!==pointer) return;
      event.preventDefault();
      const point=at(event);
      if(straight) points=[points[0],point]; else points.push(point);
      if(style.erase) {preview();return;}
      live.setAttribute('d',inkPathData(points,w,h));
      if(!holdAt || Math.hypot((point.x-holdAt.x)*w,(point.y-holdAt.y)*h)>1.5 || !holdTimer) armHold();
    });
    svg.addEventListener('pointerup',event=>{
      if(!points || event.pointerId!==pointer) return;
      const point=at(event);
      if(straight) points=[points[0],point]; else points.push(point);
      const made=points, used=style; cleanup();
      if(used.erase) this.handlers.onEraseGesture?.(made,used); else this.handlers.onInk?.(made,used);
    });
    svg.addEventListener('pointercancel',cleanup);
    svg.addEventListener('lostpointercapture',()=>{if(points) cleanup();});
  }

  // ------------------------------------------------------------- text boxes

  annotBox(annot) {
    // Always editable: clicking into the middle of a box should put a caret
    // there, the way it does in any word processor. Moving the box happens from
    // its edge instead — see onBoxPointerDown.
    const text = h('span.abox__text', { contenteditable: 'true', spellcheck: 'false' });
    renderMarkedText(text, annot);

    /*
     * Deleting happens on pointerdown, not on click.
     *
     * Pressing the button blurs the text first, which commits the edit, which
     * redraws the overlay — so by the time a click would fire, this button no
     * longer exists and nothing happens. Acting on the press avoids that race
     * entirely. The click handler stays for keyboard use, where there is no
     * pointerdown at all.
     */
    let deleted = false;
    const doDelete = (event) => {
      event.stopPropagation();
      if (deleted) return;
      deleted = true;
      this.handlers.onDeleteAnnot?.(annot);
    };

    const remove = h('button.abox__delete', {
      type: 'button',
      title: 'Delete this text box',
      'aria-label': 'Delete this text box',
      onpointerdown: doDelete,
      onclick: doDelete,
    }, icon([
      'M3 6h18',
      'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2',
      'M19 6l-1 13a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
    ], { size: 13, stroke: 1.9 }));

    const box = h('div.abox', {
      dataset: { id: annot.id },
      class: annot.id === this.selectedId ? 'is-selected' : '',
    }, h('div.abox__inner', text), remove, ...HANDLES.map((dir) => h('span.abox__handle', { dataset: { dir } })));

    this.styleBox(box, annot);

    box.addEventListener('pointerdown', (event) => this.onBoxPointerDown(event, annot, box));
    box.addEventListener('pointermove', (event) => box.classList.toggle('is-edge', isNearEdge(event, box)));
    box.addEventListener('pointerleave', () => box.classList.remove('is-edge'));

    // Typing is not committed keystroke by keystroke — that would bury every
    // other action under hundreds of undo steps. The state at focus is kept so
    // that one edit session becomes one entry when the caret leaves.
    let editedFrom = null;

    text.addEventListener('focus', () => {
      editedFrom = { text: annot.text, marks: annot.marks.map((m) => ({ ...m })), w: annot.w, h: annot.h };
      this.showMarkFor(annot, text);
    });

    text.addEventListener('input', () => {
      const read = readMarkedText(text);
      annot.text = read.text;
      annot.marks = read.marks;
      if (annot.autoSize) this.fitTextBox(annot, box);
      this.handlers.onChange({ structural: false });
    });

    text.addEventListener('blur', () => {
      // A blur of our own making, from swapping the date for the mark.
      if (this.swapping) return;
      const before = editedFrom;
      editedFrom = null;
      // Back to the page's own reading of it.
      if (hasDate(annot.text)) renderMarkedText(text, annot);
      if (!before || before.text === annot.text) {
        this.handlers.onChange();
        return;
      }
      // Rewind, then commit forward, so the history entry has a proper "before".
      const after = { text: annot.text, marks: annot.marks, w: annot.w, h: annot.h };
      annot.text = before.text;
      annot.marks = before.marks;
      annot.w = before.w; annot.h = before.h;
      this.handlers.onCommitText?.(annot, after);
    });

    return box;
  }

  fitTextBox(annot, box) {
    const {w,h}=pageSize(this.page);
    const context=document.createElement('canvas').getContext('2d');
    context.font=(annot.italic?'italic ':'')+(annot.bold?'bold ':'')+annot.size+'px '+cssFamilyFor(annot.family);
    const longest=Math.max(2,...String(annot.text).split('\n').map(line=>context.measureText(line).width));
    annot.w=Math.min(Math.max(.02,(longest+2)/w),Math.max(.02,1-annot.x));
    this.styleBox(box,annot);
    annot.h=Math.max(annot.size*(annot.lineSpacing??1.25),box.querySelector('.abox__text').scrollHeight)/h;
    this.styleBox(box,annot);
  }

  /**
   * Puts the caret in a box's text.
   * @param {object} annot
   * @param {{at?: 'end'|'all'}} opts
   */
  focusText(annot, { at = 'end' } = {}) {
    const text = this.textOf(annot.id);
    if (!text) return;

    this.select(annot.id);
    text.focus({ preventScroll: true });
    const length = readMarkedText(text).text.length;
    restoreSelection(text, at === 'all' ? { start: 0, end: length } : { start: length, end: length });
  }

  /**
   * Puts the mark back in a box that is showing a date, ready to be edited.
   *
   * Replacing the words of an element that has the caret in it takes the caret
   * out, and the box then reports that it has been left — which would put the
   * date straight back and undo this. So the caret is noted, the swap is flagged
   * as ours, and the caret is put back where it was: click into the middle of
   * "Received 27.08.2026" and the caret is in the middle of "Received <date>".
   */
  showMarkFor(annot, text) {
    // Putting the caret back sends the box a second focus, which would arrive
    // here again — and so on, without this.
    if (this.swapping || !hasDate(annot.text)) return;
    const at = selectionOffsets(text);
    this.swapping = true;
    try {
      renderMarkedText(text, annot, { raw: true });
      text.focus({ preventScroll: true });
      if (at) {
        restoreSelection(text, {
          start: rawOffset(annot.text, at.start),
          end: rawOffset(annot.text, at.end),
        });
      }
    } finally {
      this.swapping = false;
    }
  }

  textOf(id) {
    return this.el.querySelector(`.abox[data-id="${id}"] .abox__text`) ?? null;
  }

  /** True when the caret is inside this layer's text. */
  isEditingText() {
    const active = document.activeElement;
    return Boolean(active?.classList?.contains('abox__text') && this.el.contains(active));
  }

  /** Character range currently selected inside the focused text box, if any. */
  selectionRange() {
    const text = this.textOf(this.selectedId);
    return text ? selectionOffsets(text) : null;
  }

  /** Redraws a box's text after its highlights changed from the panel. */
  refreshText(annot) {
    const text = this.textOf(annot.id);
    if (!text) return;
    const selection = selectionOffsets(text);
    // Highlighting from the panel happens with the caret still in the box, and
    // what is being highlighted there is what was typed.
    renderMarkedText(text, annot, { raw: document.activeElement === text });
    if (selection) restoreSelection(text, selection);
  }

  previewBox(annot) {
    const text = h('span.abox__text');
    renderMarkedText(text, annot);
    const box = h('div.abox.ghost', { 'aria-hidden': 'true' }, h('div.abox__inner', text));
    this.styleBox(box, annot);
    box.style.opacity = String((annot.opacity ?? 1) * .65);
    return box;
  }

  styleBox(box, annot) {
    // Sizes are in page points, not screen pixels: the whole layer is scaled by
    // a CSS transform, so multiplying here as well would scale everything twice.
    Object.assign(box.style, {
      left: `${annot.x * 100}%`,
      top: `${annot.y * 100}%`,
      width: `${annot.w * 100}%`,
      height: `${annot.h * 100}%`,
      transform: annot.rotate ? `rotate(${annot.rotate}deg)` : '',
      opacity: String(annot.opacity ?? 1),
      background: annot.bgColor ?? 'transparent',
      border: annot.border?.width > 0 ? `${annot.border.width}px solid ${annot.border.color}` : '',
      padding: `${annot.padding ?? 0}px`,
    });

    const inner = box.querySelector('.abox__inner');
    Object.assign(inner.style, {
      textAlign: annot.align,
      justifyContent: annot.valign === 'middle' ? 'center' : annot.valign === 'bottom' ? 'flex-end' : 'flex-start',
    });

    const text = box.querySelector('.abox__text');
    Object.assign(text.style, {
      fontFamily: cssFamilyFor(annot.family),
      fontSize: `${annot.size}px`,
      lineHeight: String(annot.lineSpacing ?? 1.25),
      color: annot.color,
      fontWeight: annot.bold ? '700' : '400',
      fontStyle: annot.italic ? 'italic' : 'normal',
    });
  }

  /** Applies style changes from the tool panel without rebuilding the overlay. */
  syncAnnot(annot) {
    const box = this.el.querySelector(`.abox[data-id="${annot.id}"]`);
    if (!box) return this.draw();
    this.styleBox(box, annot);
    const text = box.querySelector('.abox__text');
    // Never rewrite the text while the caret is in it — that would collapse the
    // selection mid-edit.
    if (document.activeElement !== text) renderMarkedText(text, annot);
    if (annot.autoSize) this.fitTextBox(annot, box);
  }

  onBoxPointerDown(event, annot, box) {
    this.select(annot.id);

    const dir = event.target.dataset?.dir;
    if (dir) annot.autoSize = false;
    // The middle of a box belongs to the text: a press there places the caret or
    // starts a selection. Only the band around the border, and the handles, move
    // or resize the box.
    if (!dir && !isNearEdge(event, box)) {
      // Landing on a glyph lets the browser put the caret exactly there. Landing
      // on the empty part of the box would otherwise do nothing at all, so the
      // caret goes after the last character and typing can simply continue.
      if (!event.target.closest('.abox__text')) {
        event.preventDefault();
        this.focusText(annot, { at: 'end' });
      }
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    // Grabbing the edge means "I am handling the box, not its text". Dropping
    // focus makes that unambiguous, and is what lets Delete remove the box.
    box.querySelector('.abox__text')?.blur();

    // Positions are fractions of the whole page, so the drag is measured against
    // the page, not against the (possibly cropped) part on show.
    const rect = this.pageBox();
    const start = { x: event.clientX, y: event.clientY };
    const origin = { x: annot.x, y: annot.y, w: annot.w, h: annot.h };

    const onMove = (move) => {
      const dx = (move.clientX - start.x) / rect.width;
      const dy = (move.clientY - start.y) / rect.height;

      if (!dir) {
        annot.x = clamp(origin.x + dx, -0.5, 1.5);
        annot.y = clamp(origin.y + dy, -0.5, 1.5);
      } else {
        if (dir.includes('w')) {
          const right = origin.x + origin.w;
          annot.x = Math.min(origin.x + dx, right - 0.02);
          annot.w = right - annot.x;
        }
        if (dir.includes('e')) annot.w = Math.max(0.02, origin.w + dx);
        if (dir.includes('n')) {
          const bottom = origin.y + origin.h;
          annot.y = Math.min(origin.y + dy, bottom - 0.02);
          annot.h = bottom - annot.y;
        }
        if (dir.includes('s')) annot.h = Math.max(0.02, origin.h + dy);
      }
      this.styleBox(box, annot);
      this.handlers.onChange({ structural: false });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      this.handlers.onChange();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // ------------------------------------------------------------------ crop

  cropUi() {
    const crop = this.pendingCrop ?? this.page.crop ?? { left: 0.06, top: 0.06, right: 0.94, bottom: 0.94 };
    const rect = h('div.crop', ...HANDLES.map((dir) => h('span.crop__handle', { dataset: { dir } })));
    const shade = h('div.crop__shade');
    const apply = () => {
      Object.assign(rect.style, {
        left: `${crop.left * 100}%`,
        top: `${crop.top * 100}%`,
        width: `${(crop.right - crop.left) * 100}%`,
        height: `${(crop.bottom - crop.top) * 100}%`,
      });
      // Four-sided mask, drawn as one inset shadow region.
      shade.style.clipPath = `polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%,
        ${crop.left * 100}% ${crop.top * 100}%,
        ${crop.left * 100}% ${crop.bottom * 100}%,
        ${crop.right * 100}% ${crop.bottom * 100}%,
        ${crop.right * 100}% ${crop.top * 100}%,
        ${crop.left * 100}% ${crop.top * 100}%)`;
    };
    apply();

    rect.addEventListener('pointerdown', (event) => {
      event.stopPropagation();
      const dir = event.target.dataset?.dir;
      const bounds = this.pageBox();
      const start = { x: event.clientX, y: event.clientY };
      const origin = { ...crop };

      const onMove = (move) => {
        const dx = (move.clientX - start.x) / bounds.width;
        const dy = (move.clientY - start.y) / bounds.height;
        if (!dir) {
          const w = origin.right - origin.left;
          const hgt = origin.bottom - origin.top;
          crop.left = clamp(origin.left + dx, 0, 1 - w);
          crop.top = clamp(origin.top + dy, 0, 1 - hgt);
          crop.right = crop.left + w;
          crop.bottom = crop.top + hgt;
        } else {
          if (dir.includes('w')) crop.left = clamp(origin.left + dx, 0, origin.right - 0.02);
          if (dir.includes('e')) crop.right = clamp(origin.right + dx, origin.left + 0.02, 1);
          if (dir.includes('n')) crop.top = clamp(origin.top + dy, 0, origin.bottom - 0.02);
          if (dir.includes('s')) crop.bottom = clamp(origin.bottom + dy, origin.top + 0.02, 1);
        }
        apply();
        this.pendingCrop = { ...crop };
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        this.pendingCrop = { ...crop };
        this.handlers.onChange({ structural: false });
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    this.pendingCrop = { ...crop };
    return h('div.crop__layer', shade, rect);
  }

  /** The crop rectangle currently drawn, normalized; null when it covers everything. */
  currentCrop() {
    return normalizeCrop(this.pendingCrop);
  }

  /** Where the crop rectangle sits in the window, for holding the view on it. */
  cropBox() {
    return this.el.querySelector('.crop')?.getBoundingClientRect() ?? null;
  }

  setCrop(crop) {
    this.pendingCrop = crop ? { ...crop } : null;
    this.draw();
  }
}

// --------------------------------------------------------- marked-up text

/** Width of the band around a box's border that grabs it instead of the text. */
const EDGE_BAND = 9;

function isNearEdge(event, box) {
  const rect = box.getBoundingClientRect();
  // On a small box the band would swallow the whole thing, so it never takes
  // more than a third of either side.
  const bandX = Math.min(EDGE_BAND, rect.width / 3);
  const bandY = Math.min(EDGE_BAND, rect.height / 3);
  return event.clientX - rect.left < bandX
    || rect.right - event.clientX < bandX
    || event.clientY - rect.top < bandY
    || rect.bottom - event.clientY < bandY;
}

/**
 * Splits the text at every highlight boundary. Each piece is uniform, so it can
 * be one text node or one span.
 */
function segmentsOf(text, marks) {
  const bounds = new Set([0, text.length]);
  for (const mark of marks ?? []) {
    bounds.add(mark.start);
    bounds.add(mark.end);
  }
  const ordered = [...bounds].filter((n) => n >= 0 && n <= text.length).sort((a, b) => a - b);

  const segments = [];
  for (let i = 0; i < ordered.length - 1; i++) {
    const start = ordered[i];
    const end = ordered[i + 1];
    if (end <= start) continue;
    const mark = (marks ?? []).find((m) => m.start <= start && m.end >= end);
    segments.push({ text: text.slice(start, end), color: mark?.color ?? null });
  }
  return segments;
}

/**
 * Paints `annot.text` into a contenteditable element, highlights and all.
 *
 * A box carrying `<date>` shows the date, not the mark — it is a page, and a
 * page says what it says. Put the caret in it and the mark comes back, because
 * that is the thing that can be edited; leave it and the date returns. Which is
 * why this takes an explicit choice rather than guessing: the caller knows
 * whether it is about to be typed into.
 *
 * @param {HTMLElement} el
 * @param {object} annot
 * @param {{raw?: boolean}} [opts] raw for the box being edited
 */
export function renderMarkedText(el, annot, { raw = false } = {}) {
  const shown = raw
    ? { text: String(annot.text ?? ''), marks: annot.marks }
    : fillDateWithMarks(annot.text, annot.marks);
  const text = shown.text;
  el.replaceChildren(...segmentsOf(text, shown.marks).map((segment) => {
    if (!segment.color) return document.createTextNode(segment.text);
    const span = document.createElement('span');
    span.dataset.hl = segment.color;
    span.style.background = segment.color;
    span.textContent = segment.text;
    return span;
  }));
  if (el.childNodes.length === 0) el.appendChild(document.createTextNode(''));
}

/**
 * Reads text and highlight ranges back out after the user has typed. The browser
 * is free to reshape contenteditable's DOM however it likes, so the ranges are
 * recovered from the surviving spans rather than tracked as edits happen.
 */
export function readMarkedText(root) {
  let text = '';
  const marks = [];

  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const color = child.parentElement?.dataset?.hl || null;
        const start = text.length;
        text += child.nodeValue;
        if (color) marks.push({ start, end: text.length, color });
      } else if (child.nodeName === 'BR') {
        text += '\n';
      } else {
        // contenteditable wraps new paragraphs in divs; each starts a new line.
        const block = /^(DIV|P)$/.test(child.nodeName);
        if (block && text !== '' && !text.endsWith('\n')) text += '\n';
        walk(child);
      }
    }
  };
  walk(root);

  return { text, marks: normalizeMarks(marks, text) };
}

/** Character offset of a DOM position, counting the same way readMarkedText does. */
function offsetOf(root, node, offset) {
  let count = 0;
  let done = false;

  const walk = (current) => {
    if (done) return;
    if (current.nodeType === Node.TEXT_NODE) {
      if (current === node) {
        count += offset;
        done = true;
      } else {
        count += current.nodeValue.length;
      }
      return;
    }
    if (current.nodeName === 'BR') {
      count += 1;
      return;
    }
    for (let i = 0; i < current.childNodes.length; i++) {
      if (current === node && i === offset) {
        done = true;
        return;
      }
      walk(current.childNodes[i]);
      if (done) return;
    }
    if (current === node) done = true;
  };

  walk(root);
  return count;
}

/** The selection inside `root` as character offsets, or null if there is none. */
export function selectionOffsets(root) {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;

  const a = offsetOf(root, range.startContainer, range.startOffset);
  const b = offsetOf(root, range.endContainer, range.endOffset);
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/** Puts the caret back after the text was re-rendered from scratch. */
function restoreSelection(root, { start, end }) {
  const locate = (target) => {
    let seen = 0;
    const stack = [root];
    while (stack.length) {
      const node = stack.shift();
      if (node.nodeType === Node.TEXT_NODE) {
        if (seen + node.nodeValue.length >= target) return { node, offset: target - seen };
        seen += node.nodeValue.length;
      } else {
        stack.unshift(...node.childNodes);
      }
    }
    return null;
  };

  const from = locate(start);
  const to = locate(end);
  if (!from || !to) {
    const range = document.createRange(); range.selectNodeContents(root); range.collapse(false);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    return;
  }

  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  const selection = window.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** One stroke, as it appears on the page. */
function inkPath(annot, w, h) {
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('class', 'inkstroke');
  path.dataset.id = annot.id;
  path.setAttribute('d', inkPathData(annot.points, w, h));
  styleInk(path, annot);
  return path;
}

function styleInk(path, style) {
  path.style.mixBlendMode = style.blendMode === 'Multiply' ? 'multiply' : 'normal';
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', style.color ?? '#111827');
  path.setAttribute('stroke-width', String(style.width ?? 2));
  path.setAttribute('stroke-opacity', String(style.opacity ?? 1));
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
}
