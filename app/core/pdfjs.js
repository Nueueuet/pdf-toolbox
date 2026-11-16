/** Single place where pdf.js is configured, so the worker path is set exactly once. */
import * as pdfjsLib from '../../vendor/pdf.mjs';
import { assetUrl } from './paths.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = assetUrl('vendor/pdf.worker.mjs');

const COMMON_OPTIONS = {
  cMapUrl: assetUrl('vendor/cmaps/'),
  cMapPacked: true,
  standardFontDataUrl: assetUrl('vendor/standard_fonts/'),
  /*
   * An extension may not run code it has built at runtime, so pdf.js must not
   * compile any. It costs nothing here: measured on a plan of 18,695 drawing
   * instructions, reading it took 7.73 s with this allowed and 7.78 s without.
   */
  isEvalSupported: false,
  /*
   * Pictures are decoded into plain arrays rather than each into a canvas of
   * its own, which is markedly quicker on the kind of file that is slow here.
   *
   * A drawing made of many small pictures is the bad case: a 1.9 by 3.0 metre
   * sewer plan holds 830 of them, and giving each its own canvas cost 5.69 s of
   * reading against 4.48 s without — a fifth of the wait, for nothing. On a
   * scan, the case canvases of their own are meant to help, it makes no
   * difference at all: measured on a page of four large photographs, 343 ms
   * either way. The pictures come out the same — of 5.6 million pixels
   * compared, 145 differed at all, and none by more than a twelfth of a shade.
   */
  isOffscreenCanvasSupported: false,
};

/**
 * Opens a PDF for rendering and text extraction.
 *
 * pdf.js neuters the ArrayBuffer it is handed, so callers must pass a copy they
 * are willing to lose — `Workspace.addFile` keeps the pristine bytes separately
 * for pdf-lib.
 *
 * @throws {PasswordException} when the file needs a password and none was given.
 */
export async function openDocument(bytes, { password } = {}) {
  const task = pdfjsLib.getDocument({ data: bytes, password, ...COMMON_OPTIONS });
  return task.promise;
}

export function isPasswordError(err) {
  return err?.name === 'PasswordException' || /password/i.test(err?.message ?? '');
}

export { pdfjsLib };
