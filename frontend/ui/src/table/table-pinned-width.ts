const CSS_PER_UNIT: Readonly<Record<string, number>> = {px: 1, rem: 16, em: 16};
const LENGTH_PATTERN = /^\s*(\d*\.?\d+)\s*(px|rem|em)\s*$/;

export interface PinnedWidthColumn {
  id: string;
  width: string;
}

export interface PinnedWidthOverflow {
  /** Same for every viewport width, so one table warns once per set of pinned columns and widths. */
  signature: string;
  message: string;
}

/**
 * Converts a column width to CSS pixels. Only `px`, `rem` and `em` are known without layout; anything else
 * (`%`, `calc()`, `vw`) is `undefined`, and the check stays silent instead of guessing.
 */
export function pinnedWidthToPx(width: string): number | undefined {
  const match = LENGTH_PATTERN.exec(width);

  if (match === null) {
    return undefined;
  }

  return Number(match[1]) * CSS_PER_UNIT[match[2]];
}

/**
 * Returns the warning for a pinned run that takes more than half of the visible table width, or `null` when the
 * run fits, the table has no width yet, or a width cannot be converted.
 */
export function describePinnedOverflow(
  columns: readonly PinnedWidthColumn[],
  utilityPx: number,
  viewportWidth: number,
): PinnedWidthOverflow | null {
  if (columns.length === 0 || !Number.isFinite(viewportWidth) || viewportWidth <= 0) {
    return null;
  }

  let total = utilityPx;

  for (const column of columns) {
    const px = pinnedWidthToPx(column.width);

    if (px === undefined) {
      return null;
    }

    total += px;
  }

  if (total * 2 <= viewportWidth) {
    return null;
  }

  const list = columns.map((column) => `"${column.id}" ${column.width}`).join(', ');
  const utility = utilityPx > 0 ? ` plus ${utilityPx} px of selection, drag and expand columns` : '';

  return {
    signature: columns.map((column) => `${column.id}:${column.width}`).join(','),
    message:
      `pinned columns take more than half of the table: ${list}${utility}, ${total} px of ${viewportWidth} px visible. `
      + 'On a narrow screen the rest of the table has little room; unpin them or use a compact layout.',
  };
}
