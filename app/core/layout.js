/**
 * Remembers, inside the saved PDF, which pages came from which file.
 *
 * Merging four letters into one PDF and saving it used to be the end of them as
 * four letters: reopening the result showed one document of twelve pages, and
 * the Files view had nothing left to group by. Everything the viewer knew about
 * where one letter ended and the next began lived only in the workspace.
 *
 * A PDF has a place for this. The document information dictionary takes keys
 * nobody has standardised, and a reader that does not know a key ignores it —
 * it is not page content, so it is never shown and never printed. Adobe's own
 * specification says a viewer may present the dictionary's standard fields and
 * says nothing about the rest. So the grouping travels with the file, invisibly,
 * and any other PDF reader opens it as the ordinary document it also is.
 *
 * What is written is the file names and how many pages each contributed, in
 * page order — enough to rebuild the grouping, and nothing about the content.
 * It is base64 so that a name with an umlaut, a bracket or a backslash in it
 * cannot disturb the surrounding file.
 */

/** The key in the information dictionary. Ours, and no standard's. */
export const LAYOUT_KEY = 'PDFToolbox';

/** Bumped only if the shape below changes in a way an older reader would misread. */
const VERSION = 1;

/**
 * Which file each page came from, in the order the pages are being written.
 *
 * @param {Workspace} ws
 * @param {object[]} pages the pages about to be written, in order
 * @returns {{v: number, groups: {name: string, count: number}[]}|null} null when
 *   there is nothing worth remembering — a document that came from one file is
 *   already grouped correctly when it is opened again
 */
export function describeLayout(ws, pages) {
  const groups = ws.fileGroups();
  const nameOf = new Map();
  for (const group of groups) {
    for (const page of group.pages) nameOf.set(page.id, group.name);
  }

  // Run lengths rather than one entry per page: a hundred-page file is two
  // numbers, not a hundred.
  const runs = [];
  for (const page of pages) {
    const name = nameOf.get(page.id) ?? 'document.pdf';
    const last = runs[runs.length - 1];
    if (last && last.name === name) last.count += 1;
    else runs.push({ name, count: 1 });
  }

  if (runs.length < 2) return null;
  return { v: VERSION, groups: runs };
}

/** @returns {string} the description as text safe to put in a PDF string */
export function packLayout(layout) {
  const json = JSON.stringify(layout);
  // TextEncoder first, so that names outside Latin-1 survive btoa.
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Reads back what `packLayout` wrote.
 *
 * Anything unexpected gives nothing rather than throwing: this is an extra that
 * some other tool may well have rewritten or truncated, and a file that opens
 * as a plain document is always better than one that does not open.
 *
 * @returns {{name: string, count: number}[]|null}
 */
export function unpackLayout(packed) {
  if (typeof packed !== 'string' || !packed) return null;
  try {
    const binary = atob(packed);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const layout = JSON.parse(new TextDecoder().decode(bytes));
    if (!layout || layout.v !== VERSION || !Array.isArray(layout.groups)) return null;

    const groups = layout.groups
      .filter((g) => g && typeof g.name === 'string' && Number.isInteger(g.count) && g.count > 0)
      .map((g) => ({ name: g.name.slice(0, 200), count: g.count }));
    return groups.length > 1 ? groups : null;
  } catch {
    return null;
  }
}
