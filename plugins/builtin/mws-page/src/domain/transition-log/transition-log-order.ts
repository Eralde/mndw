import type {TransitionLogEntry} from './transition-log.types';

export interface TransitionLogSort {
  columnId: string;
  direction: 'asc' | 'desc';
}

const TEXT_COLUMNS = ['client', 'from', 'to'] as const;

type TextColumn = typeof TEXT_COLUMNS[number];

function isTextColumn(columnId: string): columnId is TextColumn {
  return (TEXT_COLUMNS as readonly string[]).includes(columnId);
}

function newestFirst(left: TransitionLogEntry, right: TransitionLogEntry): number {
  return right.timestamp - left.timestamp || left.id.localeCompare(right.id);
}

/** The log's own order: the newest event first. The stream may deliver an older frame after a newer one. */
export function newestTransitionLogFirst(entries: readonly TransitionLogEntry[]): TransitionLogEntry[] {
  return [...entries].sort(newestFirst);
}

/**
 * Orders entries by a column the person chose. Ties and empty cells keep the incoming order, and an empty cell is last
 * in both directions, as the table does for its own sorting. No sort, or a column the log cannot sort by, keeps the
 * incoming order.
 */
export function sortTransitionLog(
  entries: readonly TransitionLogEntry[],
  sort: TransitionLogSort | null,
): TransitionLogEntry[] {
  const columnId = sort?.columnId ?? '';

  if (sort === null || (columnId !== 'timestamp' && !isTextColumn(columnId))) {
    return [...entries];
  }

  const direction = sort.direction === 'desc' ? -1 : 1;
  const indexed = entries.map((entry, index) => ({
    entry,
    index,
    value: isTextColumn(columnId) ? entry[columnId] : entry.timestamp,
  }));

  indexed.sort((left, right) => {
    if (left.value === null || right.value === null) {
      return left.value === right.value ? left.index - right.index : left.value === null ? 1 : -1;
    }

    const compared = typeof left.value === 'number' && typeof right.value === 'number'
      ? left.value - right.value
      : String(left.value).localeCompare(String(right.value), undefined, {sensitivity: 'base'});

    return compared === 0 ? left.index - right.index : compared * direction;
  });

  return indexed.map((item) => item.entry);
}
