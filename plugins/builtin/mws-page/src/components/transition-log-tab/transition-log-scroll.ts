/** A row of the list and where it stood in the scroll area: enough to put it back there. */
export interface EntryAnchor {
  readonly key: string;
  readonly offset: number;
}

const ROW = 'tr[part="row"][data-row-key]';

/** The entry rows of the table, which draws them in its own shadow root. */
function rowsOf(table: Element): HTMLElement[] {
  return [...(table.shadowRoot?.querySelectorAll<HTMLElement>(ROW) ?? [])];
}

/**
 * Remembers the first entry the reader sees. Lines that arrive above it (the log is newest first) push everything down;
 * the browser's own scroll anchoring is off in the table, and in Safari it does not exist, so the list would jump
 * under the reader's eyes. `null` at the very top: there the new line is what the reader wants to see.
 */
export function captureEntryAnchor(scroller: HTMLElement, table: Element): EntryAnchor | null {
  if (scroller.scrollTop <= 1) {
    return null;
  }

  const top = scroller.getBoundingClientRect().top;
  const header = table.shadowRoot?.querySelector('thead')?.getBoundingClientRect().height ?? 0;

  for (const row of rowsOf(table)) {
    const rect = row.getBoundingClientRect();

    if (rect.bottom > top + header) {
      return {key: row.dataset.rowKey ?? '', offset: rect.top - top};
    }
  }

  return null;
}

/** Scrolls so the remembered entry stands where it stood; leaves the scroll alone when the entry is gone. */
export function restoreEntryAnchor(scroller: HTMLElement, table: Element, anchor: EntryAnchor): void {
  const row = rowsOf(table).find((candidate) => candidate.dataset.rowKey === anchor.key);

  if (row === undefined) {
    return;
  }

  const shift = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;

  if (Math.abs(shift) >= 0.5) {
    scroller.scrollTop += shift;
  }
}
