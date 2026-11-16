/**
 * The OCR engine, running inside a sandboxed page.
 *
 * It talks to the workspace over postMessage and nothing else: pixels arrive,
 * recognised words go back. There is no access to chrome.* here, and none is
 * needed — which is exactly why this is a safe place to run a library that
 * evaluates strings as JavaScript.
 *
 * Model weights are handed in by the parent rather than fetched here. A
 * sandboxed page has an opaque origin, so its own requests back to the
 * extension are not reliably allowed; the parent already has the files and can
 * simply transfer them.
 */

let engine = null;

const post = (message, transfer) => parent.postMessage(message, '*', transfer);

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(script);
  });
}

/** Whether this browser offers a graphics card to compute on. */
async function hasGpu() {
  return Boolean(await navigator.gpu?.requestAdapter().catch(() => null));
}

/**
 * @param {{gpu: boolean}} payload  gpu: run on the graphics card or fail — the
 *        caller then comes back with the small model for the processor, which
 *        the large one is far too slow on.
 */
async function initEngine({ detection, recognition, dictionary, wasmPath, gpu }, onProgress) {
  if (engine) return engine;

  onProgress(0.1, 'Loading image library');
  if (!globalThis.cv) await loadScript('../vendor/ocr/opencv/opencv.js');
  // OpenCV 5 resolves to the module through a promise rather than being it.
  if (globalThis.cv && typeof globalThis.cv.then === 'function') {
    globalThis.cv = await globalThis.cv;
  }

  onProgress(0.35, 'Loading runtime');
  const ort = await import('../vendor/ocr/ort/ort.webgpu.mjs');
  ort.env.wasm.wasmPaths = wasmPath;
  // No SharedArrayBuffer without cross-origin isolation, so no threads.
  ort.env.wasm.numThreads = 1;

  onProgress(0.6, 'Starting engine');
  const paddle = await import('../vendor/ocr/paddle/web/index.js');
  // The engine opens its two models at once, and the graphics backend refuses
  // a second session while the first is still being built. One after the other.
  class OcrService extends paddle.PaddleOcrService {
    opening = Promise.resolve();
    _createSession(model) {
      const next = this.opening.then(() => super._createSession(model));
      this.opening = next.catch(() => {});
      return next;
    }
  }
  const service = new OcrService({
    model: { detection, recognition, charactersDictionary: dictionary },
    // Asked for by name: the engine's own default is the processor.
    session: { executionProviders: gpu ? ['webgpu', 'wasm'] : ['wasm'], graphOptimizationLevel: 'all' },
  });
  await service.initialize();

  if (gpu) {
    // Read back rather than assumed: the engine quietly drops to the processor
    // when a model will not open on the graphics card. And tried out, because
    // it swallows inference errors and answers "no text" — a driver that cannot
    // run the model would show up as silently empty pages.
    const onGpu = service.options.session?.executionProviders?.[0] === 'webgpu';
    if (!onGpu || !(await readsTestCard(service))) {
      await service.destroy();
      throw new Error('The graphics card could not run the OCR model');
    }
  }

  onProgress(1, 'Ready');
  engine = service;
  return engine;
}

/** Whether the engine can read a line it was just shown. */
async function readsTestCard(service) {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 120;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 480, 120);
    ctx.fillStyle = '#000';
    ctx.font = '48px sans-serif';
    ctx.fillText('Test 12345', 40, 78);
    const result = await service.recognize(canvas, { noCache: true });
    return /12345/.test(result?.text ?? '');
  } catch {
    return false;
  }
}

/** Rebuilds the image the parent sent and hands it to the engine. */
async function recognize({ width, height, pixels }) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);

  // per-box: each detected run is read on its own. The engine's default glues
  // the runs of a line into one strip, stretching them to a common height —
  // which garbles a printed label that shares its line with handwriting.
  // noCache: the engine's cache keys an image by its first 256 pixels and its
  // size. On a scan those pixels are blank margin, so two same-sized crops are
  // "the same image" and the second is given the first one's text.
  const result = await engine.recognize(canvas, { noCache: true, strategy: 'per-box' });
  const words = [];
  for (const line of result?.lines ?? []) {
    for (const item of line) {
      if (!item?.text?.trim() || !item.box) continue;
      words.push({ text: item.text, box: item.box, confidence: item.confidence ?? 0 });
    }
  }
  return words;
}

window.addEventListener('message', async (event) => {
  const { id, type, payload } = event.data ?? {};
  if (!id || !type) return;

  try {
    if (type === 'init') {
      await initEngine(payload, (fraction, label) => post({ type: 'progress', id, fraction, label }));
      post({ type: 'result', id, ok: true, result: true });
      return;
    }
    if (type === 'gpu') {
      post({ type: 'result', id, ok: true, result: await hasGpu() });
      return;
    }
    if (type === 'recognize') {
      const words = await recognize(payload);
      post({ type: 'result', id, ok: true, result: words });
      return;
    }
    post({ type: 'result', id, ok: false, error: `Unknown request "${type}"` });
  } catch (err) {
    post({ type: 'result', id, ok: false, error: String(err?.message ?? err) });
  }
});

// Tells the parent the page is listening; it waits for this before sending work.
post({ type: 'ready' });
