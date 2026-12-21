/** What the owner chose to show for one connection of this widget instance. */
export interface ConnectionView {
  readonly chart: boolean;
  readonly details: boolean;
}

export type ConnectionViews = Readonly<Record<string, ConnectionView>>;

export type DetailsColumns = 'one' | 'two';

export interface WidgetSettings {
  readonly detailsColumns: DetailsColumns;
}

export const CONNECTIONS_KEY = 'connections';
export const SETTINGS_KEY = 'settings';
export const MAX_CONNECTION_ENTRIES = 32;

export const DEFAULT_SETTINGS: WidgetSettings = {detailsColumns: 'one'};

export function parseSettings(value: unknown): WidgetSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return DEFAULT_SETTINGS;
  }

  const detailsColumns = (value as Record<string, unknown>).detailsColumns;

  return detailsColumns === 'two' ? {detailsColumns} : DEFAULT_SETTINGS;
}

export function parseStoredSettings(text: string | null): WidgetSettings {
  if (text === null) {
    return DEFAULT_SETTINGS;
  }

  try {
    return parseSettings(JSON.parse(text) as unknown);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** A connection without an entry: chart shown, details hidden. */
export const DEFAULT_VIEW: ConnectionView = {chart: true, details: false};

export const NO_VIEWS: ConnectionViews = Object.freeze({});

/** Strict: any value that is not exactly the stored shape gives no entries at all. */
export function parseViews(value: unknown): ConnectionViews {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return NO_VIEWS;
  }

  const entries = Object.entries(value);

  if (entries.length > MAX_CONNECTION_ENTRIES) {
    return NO_VIEWS;
  }

  const views: Record<string, ConnectionView> = {};

  for (const [name, entry] of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return NO_VIEWS;
    }

    const {chart, details} = entry as Record<string, unknown>;

    if (typeof chart !== 'boolean' || typeof details !== 'boolean') {
      return NO_VIEWS;
    }

    views[name] = {chart, details};
  }

  return views;
}

export function viewOf(views: ConnectionViews, name: string): ConnectionView {
  return views[name] ?? DEFAULT_VIEW;
}

/**
 * The views with one flag of one connection changed. Entries of connections that are gone stay (a modem may come
 * back); at the limit a new connection is not added, so the stored value stays one that `parseViews` accepts.
 */
function withFlag(views: ConnectionViews, name: string, flag: Partial<ConnectionView>): ConnectionViews {
  if (views[name] === undefined && Object.keys(views).length >= MAX_CONNECTION_ENTRIES) {
    return views;
  }

  return {...views, [name]: {...viewOf(views, name), ...flag}};
}

export function withChart(views: ConnectionViews, name: string, chart: boolean): ConnectionViews {
  return withFlag(views, name, {chart});
}

export function withDetails(views: ConnectionViews, name: string, details: boolean): ConnectionViews {
  return withFlag(views, name, {details});
}

/** Parses the stored JSON text; a missing or broken value gives no entries. */
export function parseStoredViews(text: string | null): ConnectionViews {
  if (text === null) {
    return NO_VIEWS;
  }

  try {
    return parseViews(JSON.parse(text) as unknown);
  } catch {
    return NO_VIEWS;
  }
}
