/** Prepare print-only layout without modifying the editing workspace. */
import { PDFDocument } from '../../vendor/pdf-lib.esm.js';
import { buildPdf } from './export.js';
import { openDocument } from './pdfjs.js';
import { PAPER_FORMATS } from './resize.js';
import { drawFittedPage, sheetLayout } from './sheets.js';

export async function buildPrintPdf(ws, pages, options = {}) {
  const { paper = 'document', orientation = 'auto', scaling = 'fit', percent = 100,
    pagesPerSheet = 1, margin = 0, grayscale = false, dpi = null, includeAnnots = true, includePdfAnnots = true } = options;
  if (!pages.length) throw new Error('No pages to print.');
  if (paper !== 'document' && !PAPER_FORMATS[paper]) throw new Error('Choose a paper format.');
  if (!['auto', 'portrait', 'landscape'].includes(orientation)) throw new Error('Choose an orientation.');
  if (!['fit', 'actual', 'percent'].includes(scaling)) throw new Error('Choose a scaling mode.');
  if (scaling === 'percent' && (!Number.isFinite(percent) || percent < 1 || percent > 1000)) {
    throw new Error('Enter a percentage from 1 to 1000.');
  }
  if (dpi !== null && ![150, 300, 600].includes(dpi)) throw new Error('Choose a print quality.');
  sheetLayout(pagesPerSheet); // Validate before preparing the document.
  const pad = margin * 72 / 25.4;
  const gap = pagesPerSheet > 1 ? 12 : 0;
  if (!Number.isFinite(pad) || pad < 0) throw new Error('The margins leave no space for the pages.');
  const input = await PDFDocument.load(await buildPdf(ws, pages, {
    ...options.exportOptions, includeAnnots,
    sourceAnnotations: includePdfAnnots ? 'flatten' : 'remove',
    // Nothing is kept from a print job, so it carries no note about which file
    // its pages came from.
    rememberLayout: false,
  }));
  const output = await PDFDocument.create();
  for (let from = 0; from < pages.length; from += pagesPerSheet) {
    // A workspace page may already be a complete landscape sheet. Preserve its
    // visible dimensions instead of fitting it onto another portrait A4 sheet.
    const sourcePage = input.getPage(from);
    const box = sourcePage.getCropBox();
    const rotated = sourcePage.getRotation().angle % 180 !== 0;
    const sourceWidth = rotated ? box.height : box.width;
    const sourceHeight = rotated ? box.width : box.height;
    const layout = orientation === 'auto'
      ? (pagesPerSheet > 1 || sourceWidth > sourceHeight ? 'landscape' : 'portrait') : orientation;
    let [width, height] = paper === 'document' ? [sourceWidth, sourceHeight] : PAPER_FORMATS[paper];
    if ((layout === 'landscape' && width < height) || (layout === 'portrait' && width > height)) [width, height] = [height, width];
    const { rows, columns } = sheetLayout(pagesPerSheet, layout);
    const cellWidth = (width - 2 * pad - (columns - 1) * gap) / columns;
    const cellHeight = (height - 2 * pad - (rows - 1) * gap) / rows;
    if (cellWidth <= 0 || cellHeight <= 0) throw new Error('The margins leave no space for the pages.');
    const sheet = output.addPage([width, height]);
    for (let slot = 0; slot < pagesPerSheet && from + slot < pages.length; slot++) {
      await drawFittedPage(output, sheet, input.getPage(from + slot), {
        x: pad + (slot % columns) * (cellWidth + gap),
        y: height - pad - cellHeight - Math.floor(slot / columns) * (cellHeight + gap),
        width: cellWidth, height: cellHeight,
        scale: pagesPerSheet > 1 || scaling === 'fit' ? null : scaling === 'actual' ? 1 : percent / 100,
      });
    }
  }
  output.setProducer('PDF Toolbox');
  // The document already contains the final sheet layout.
  output.catalog.getOrCreateViewerPreferences().setPrintScaling('None');
  let bytes = await output.save();
  if (grayscale || dpi !== null) {
    const resolution = dpi ?? 300;
    const scale = resolution / 72;
    if (output.getPages().some(page => Math.ceil(page.getWidth() * scale) * Math.ceil(page.getHeight() * scale) > 40e6)) {
      throw new Error('This paper size is too large for that image quality. Choose a lower DPI or original vector quality.');
    }
    const doc = await openDocument(bytes.slice());
    try {
      const raster = await PDFDocument.create();
      for (let n = 1; n <= doc.numPages; n++) {
        const page = await doc.getPage(n);
        const { width, height } = output.getPage(n - 1).getSize();
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d');
        await page.render({ canvasContext: ctx, viewport, intent: 'print' }).promise;
        if (grayscale) {
          const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
          for (let i = 0; i < image.data.length; i += 4) {
            const gray = Math.round(.2126 * image.data[i] + .7152 * image.data[i + 1] + .0722 * image.data[i + 2]);
            image.data[i] = image.data[i + 1] = image.data[i + 2] = gray;
          }
          ctx.putImageData(image, 0, 0);
        }
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const image = await raster.embedPng(new Uint8Array(await blob.arrayBuffer()));
        raster.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
        canvas.width = canvas.height = 0;
      }
      raster.setProducer('PDF Toolbox');
      raster.catalog.getOrCreateViewerPreferences().setPrintScaling('None');
      bytes = await raster.save();
    } finally { await doc.destroy(); }
  }
  return { bytes, pageCount: output.getPageCount(), ...output.getPage(0).getSize() };
}
