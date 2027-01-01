/**
 * Where the lines and marks of a node block stand. The sizes are pixels at a root font size of 16 px; the text of
 * the block is in rem, so a larger text size multiplies every size here by `scale` and the lines keep their room.
 * Nothing here depends on the data of a node: one height for every block, given by how many load lines the map
 * settings ask for.
 */

/** Room above the name and under the last line. */
const PADDING = 6;
/** The name line (`--mndw-type-heading-3`: 20 px) and every other line (`--mndw-type-caption`: 16 px). */
const NAME_LINE = 20;
const LINE = 16;
/** Baseline of the name from the top of the block, and of a small line from the top of its line. */
const NAME_BASELINE = 20;
const LINE_BASELINE = 12;
const ICON_SIZE = 14;
const ICON_TOP = 8;
const ICON_ROW_STEP = 16;
const ICON_COLUMN_STEP = 20;
/** Room kept between a name (or a line) and the marks at its right. */
const ICON_TEXT_GAP = 8;
/** The marks stand two to a column, the first column at the right edge; more marks start another column. */
const NODE_ICONS_PER_COLUMN = 2;

/** Side padding of the text inside a block. */
export const NODE_TEXT_INSET = 12;

export interface NodeIconBox {
  /** From the center of the block. */
  x: number;
  /** From the top of the block. */
  y: number;
  size: number;
}

/** Height of every block: the name, the clients line and one line for each load slot the settings reserve. */
export function nodeBodyHeight(loadSlots: number, scale = 1): number {
  return scale * (PADDING * 2 + NAME_LINE + LINE * (1 + loadSlots));
}

/** Baseline of the name, from the top of the block. */
export function nodeNameY(scale = 1): number {
  return scale * NAME_BASELINE;
}

/** Baseline of a line under the name, from the top of the block: 0 is the clients line, 1 and up are load lines. */
export function nodeLineY(line: number, scale = 1): number {
  return scale * (PADDING + NAME_LINE + LINE * line + LINE_BASELINE);
}

/** Where the mark with this index stands in a block that is `nodeWidth` wide. */
export function nodeIconBox(index: number, nodeWidth: number, scale = 1): NodeIconBox {
  const column = Math.floor(index / NODE_ICONS_PER_COLUMN);
  const row = index % NODE_ICONS_PER_COLUMN;

  return {
    x: nodeWidth / 2 - NODE_TEXT_INSET - scale * (ICON_SIZE + column * ICON_COLUMN_STEP),
    y: scale * (ICON_TOP + row * ICON_ROW_STEP),
    size: scale * ICON_SIZE,
  };
}

/**
 * How much of the name line (row 0) or the clients line (row 1) the marks take at the right, with the gap before
 * them. The marks fill a column top to bottom, so row 1 has fewer columns than row 0.
 */
export function nodeIconsWidth(count: number, row: 0 | 1, scale = 1): number {
  const columns = row === 0
    ? Math.ceil(count / NODE_ICONS_PER_COLUMN)
    : Math.floor(count / NODE_ICONS_PER_COLUMN);

  return columns === 0 ? 0 : scale * (ICON_SIZE + (columns - 1) * ICON_COLUMN_STEP + ICON_TEXT_GAP);
}
