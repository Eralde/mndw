import type {Translator} from '@mndw/sdk';

const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;

const WALL_OPTIONS: Intl.DateTimeFormatOptions = {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'UTC',
};

/**
 * A time the backend wrote with the router zone's offset, shown as that zone's wall clock: "Tue, Dec 15, 03:30".
 * It takes the clock from the text, so the reader's own time zone never shifts it.
 */
export function formatWallClock(iso: string, i18n: Translator): string {
  const match = WALL_CLOCK.exec(iso);

  if (match === null) {
    return iso;
  }

  const [, year, month, day, hour, minute] = match.map(Number);

  return i18n.formatDate(
    new Date(Date.UTC(year ?? 0, (month ?? 1) - 1, day ?? 1, hour ?? 0, minute ?? 0)),
    WALL_OPTIONS,
  );
}

/**
 * A moment in the router's zone: "Dec 15, 2026, 03:30". An unknown zone is shown as UTC, the zone the backend then
 * schedules in. A zone name the browser does not know falls back to UTC as well.
 */
export function formatInstant(iso: string, zone: {name: string; known: boolean}, i18n: Translator): string {
  const at = new Date(iso);

  if (Number.isNaN(at.getTime())) {
    return iso;
  }

  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  };

  try {
    return i18n.formatDate(at, {...options, timeZone: zone.known ? zone.name : 'UTC'});
  } catch {
    return i18n.formatDate(at, {...options, timeZone: 'UTC'});
  }
}

/** Seconds as "1m 30s"; a duration under a second is "0s". */
export function formatSeconds(milliseconds: number, i18n: Translator): string {
  return i18n.formatDuration(Math.round(milliseconds / 1000), {style: 'short'});
}

/**
 * A byte count with a non-breaking space before the unit, so "12.3 MB" never wraps between the number and the unit. The
 * locale's own format may use a plain space.
 */
export function formatSize(bytes: number, i18n: Translator): string {
  return i18n.formatBytes(bytes).replace(/ /g, '\u00a0');
}

/** The disk's name for the picker: label, else make and model, else the file system. */
export function diskName(disk: {label: string; manufacturer: string; product: string; fsType: string}): string {
  if (disk.label !== '') {
    return disk.label;
  }

  const model = [disk.manufacturer, disk.product].filter((part) => part !== '').join(' ');

  return model !== '' ? model : disk.fsType;
}
