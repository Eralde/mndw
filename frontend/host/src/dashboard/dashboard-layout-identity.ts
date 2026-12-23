export const GRID_LAYOUT_KEY = 'mndw:dashboard:grid-layout';

const WIDGET_TILE_ID = /^widget-(.+):([1-9]\d*)$/;

export interface WidgetTileIdentity {
  pluginName: string;
  counter: number;
}

export type StoredDashboardLayout = {tiles: unknown[]; mobileOrder?: unknown} & Record<string, unknown>;

export function isDashboardLayout(value: unknown): value is StoredDashboardLayout {
  return typeof value === 'object' && value !== null
    && !('version' in value)
    && Array.isArray((value as {tiles?: unknown}).tiles);
}

export function parseWidgetTileId(tileId: string): WidgetTileIdentity | null {
  const match = WIDGET_TILE_ID.exec(tileId);

  if (match === null) {
    return null;
  }

  const counter = Number(match[2]);

  if (!Number.isSafeInteger(counter) || counter < 1) {
    return null;
  }

  return {pluginName: match[1], counter};
}
