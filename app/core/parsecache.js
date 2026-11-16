/**
 * Keeps the work pdf.js has already done on a page, so that drawing the same
 * page again does not take it apart again.
 *
 * Drawing a page happens in two halves: the worker reads the page and turns it
 * into a list of drawing instructions, and the main thread works through that
 * list onto a canvas. Measured on an A1 plan of 60,542 instructions, the two
 * halves cost roughly the same, and on a small piece of a page the reading is
 * about two thirds of the whole.
 *
 * pdf.js caches that instruction list on the page — and then throws it away
 * again after every single drawing, because we ask for `intent: 'print'`. That
 * is not an incidental choice: the one bit that marks a drawing as 'print' is
 * the same bit that keeps pdf.js from driving the drawing with
 * requestAnimationFrame, which stops firing in a background tab and leaves an
 * export frozen part-way. So the alternative to throwing the list away is a
 * viewer that cannot export from a background tab, which is worse.
 *
 * What pdf.js does *not* throw away is a list that something is still drawing
 * from: the cleanup gives up as soon as it finds a drawing in progress. So one
 * drawing is started per page and never finished — a single pixel, told to
 * carry on and never told to — and the list stays.
 *
 * Measured through the app's own renderer, on that plan:
 *
 *     whole page, 16 megapixels   52-59 ms  ->  27-34 ms
 *     one piece for zooming       43-47 ms  ->  15-19 ms
 *
 * The cost is about five megabytes of instructions per sheet, which is why only
 * a few pages are held at a time.
 */

/** How many pages are held at once. Roughly five megabytes each on a big sheet. */
const LIMIT = 4;

/** page key -> the unfinished drawing that keeps that page's instructions alive */
const held = new Map();

/**
 * Holds on to what pdf.js has worked out about this page.
 *
 * Safe to call on every drawing: holding a page that is already held only moves
 * it to the front of the queue. Any failure is silent on purpose — this buys
 * speed and nothing else, so a pdf.js that no longer behaves this way must mean
 * a slower viewer, never a broken one.
 *
 * @param {string} key identifies the page across redraws
 * @param {object} pdfPage a pdf.js page proxy
 */
export function holdParsed(key, pdfPage) {
  if (!key || !pdfPage) return;
  if (held.has(key)) {
    // Most recently used goes to the back, so the oldest falls out first.
    const entry = held.get(key);
    held.delete(key);
    held.set(key, entry);
    return;
  }

  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const task = pdfPage.render({
      canvasContext: canvas.getContext('2d'),
      viewport: pdfPage.getViewport({ scale: 0.001 }),
      intent: 'print',
    });
    // Told to carry on, and never told to: this is what leaves the drawing
    // unfinished, and the unfinished drawing is what protects the instructions.
    task.onContinue = () => {};
    // Closing the document cancels it, and a cancelled drawing rejects. Nobody
    // is waiting for this one, so the rejection has to be swallowed here or it
    // surfaces as an unhandled error.
    task.promise.catch(() => {});
    held.set(key, { task, pdfPage });
  } catch {
    return;
  }

  while (held.size > LIMIT) {
    const oldest = held.keys().next().value;
    release(oldest);
  }
}

/** Lets a page go, which lets pdf.js clean it up at its own pace. */
export function release(key) {
  const entry = held.get(key);
  if (!entry) return;
  held.delete(key);
  try {
    entry.task.cancel();
  } catch {
    // Already gone with its document; nothing left to do.
  }
}

/** Lets every page go — for closing a document or tearing the workspace down. */
export function releaseAll() {
  for (const key of [...held.keys()]) release(key);
}

/** Which pages are being held, for the tests that guard this against upgrades. */
export function heldKeys() {
  return [...held.keys()];
}
