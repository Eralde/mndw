/**
 * The icons a menu group can have, in the order the picker lists them: the one place that says which icon names the
 * menu knows. The sidebar and the editor resolve group icons against this set, and the picker draws its choices from
 * the list.
 */
export const CURATED_MENU_ICONS = [
  'layout-dashboard',
  'activity',
  'gauge',
  'chart-line',
  'wifi',
  'network',
  'globe',
  'shield',
  'lock',
  'server',
  'hard-drive',
  'cpu',
  'terminal',
  'package',
  'puzzle',
  'app-window',
  'wrench',
  'settings',
  'folder',
  'download',
  'search',
  'info',
  'star',
  'users',
] as const;

export type CuratedMenuIcon = typeof CURATED_MENU_ICONS[number];

/** Full icon references the menu can draw. Uploaded icons (`upload:<id>`) join it with the icon library. */
export const KNOWN_MENU_ICONS: ReadonlySet<string> = new Set(CURATED_MENU_ICONS);
