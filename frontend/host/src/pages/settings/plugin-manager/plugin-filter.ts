export type PluginStateFilter = 'all' | 'enabled' | 'disabled' | 'attention';

export interface PluginFilterRow {
  id: string;
  label: string;
  description: string | undefined;
  enabled: boolean;
  attention: boolean;
  /** Sorts first; defaults to `attention`. */
  priority?: boolean;
}

export interface PluginFilterCounts {
  all: number;
  enabled: number;
  disabled: number;
  attention: number;
}

export function matchesQuery(row: PluginFilterRow, query: string): boolean {
  const needle = query.trim().toLowerCase();

  if (needle === '') {
    return true;
  }

  return [row.label, row.description ?? '', row.id].some((field) => field.toLowerCase().includes(needle));
}

export function matchesState(row: PluginFilterRow, state: PluginStateFilter): boolean {
  switch (state) {
    case 'all':
      return true;
    case 'enabled':
      return row.enabled;
    case 'disabled':
      return !row.enabled;
    case 'attention':
      return row.attention;
  }
}

/** Counts follow the search: each state shows how many rows it would list for the current query. */
export function countByState(rows: readonly PluginFilterRow[], query: string): PluginFilterCounts {
  const searched = rows.filter((row) => matchesQuery(row, query));

  return {
    all: searched.length,
    enabled: searched.filter((row) => row.enabled).length,
    disabled: searched.filter((row) => !row.enabled).length,
    attention: searched.filter((row) => row.attention).length,
  };
}

/** Priority rows first, then by label (locale aware), then by id so the order is stable. */
export function compareRows(left: PluginFilterRow, right: PluginFilterRow, locale: string): number {
  const leftFirst = left.priority ?? left.attention;
  const rightFirst = right.priority ?? right.attention;

  if (leftFirst !== rightFirst) {
    return leftFirst ? -1 : 1;
  }

  return left.label.localeCompare(right.label, locale) || left.id.localeCompare(right.id);
}
