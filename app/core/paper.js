/** Shared paper sizes in PDF points for layout, resizing and printing. */
const MM = 72 / 25.4;
export const PAPER_FORMATS = {
  a0: [841 * MM, 1189 * MM], a1: [594 * MM, 841 * MM],
  a2: [420 * MM, 594 * MM], a3: [297 * MM, 420 * MM],
  a4: [210 * MM, 297 * MM], a5: [148 * MM, 210 * MM], a6: [105 * MM, 148 * MM],
  letter: [612, 792], legal: [612, 1008],
};
