export interface PluginFilterRow {
  id: string;
  label: string;
  description: string | undefined;
}

export function matchesQuery(row: PluginFilterRow, query: string): boolean {
  const needle = query.trim().toLowerCase();

  if (needle === '') {
    return true;
  }

  return [row.label, row.description ?? '', row.id].some((field) => field.toLowerCase().includes(needle));
}

/** The displayed (localized) label, then the id so the order is stable. */
export function compareRows(left: PluginFilterRow, right: PluginFilterRow, locale: string): number {
  return left.label.localeCompare(right.label, locale) || left.id.localeCompare(right.id);
}
