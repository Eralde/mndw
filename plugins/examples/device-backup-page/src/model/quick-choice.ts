import type {CronFields, FieldValue} from './api';

export type QuickChoice = 'daily' | 'weekly' | 'monthly' | 'custom';

/** What the quick controls show: the choice, and the time, weekday and day they would write. */
export interface QuickParts {
  choice: QuickChoice;
  hour: number;
  minute: number;
  /** 0 is Sunday, as in the day-of-week field. */
  weekday: number;
  day: number;
}

export const DEFAULT_PARTS: Readonly<Omit<QuickParts, 'choice'>> = {hour: 3, minute: 30, weekday: 1, day: 1};

/** Monday first. */
export const WEEKDAY_ORDER: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

/** The last day a monthly run may use: 29 to 31 would skip short months, so only Custom allows them. */
export const MAX_MONTHLY_DAY = 28;

const single = (value: FieldValue): number | null => {
  return Array.isArray(value) && value.length === 1 ? (value[0] ?? null) : null;
};

/**
 * Reads the quick choice back from the parsed fields, never from the cron text: a single minute and hour in every
 * month, and then both day fields `*` for Every day, only one weekday for Weekly, only one day 1–28 for Monthly.
 * Anything else is Custom. The parts fall back to the defaults where the fields do not hold a single value.
 */
export function quickPartsOf(fields: CronFields): QuickParts {
  const minute = single(fields.minute);
  const hour = single(fields.hour);
  const weekday = single(fields.dow);
  const day = single(fields.dom);
  const parts = {
    hour: hour ?? DEFAULT_PARTS.hour,
    minute: minute ?? DEFAULT_PARTS.minute,
    weekday: weekday ?? DEFAULT_PARTS.weekday,
    day: day ?? DEFAULT_PARTS.day,
  };

  if (minute === null || hour === null || fields.month !== '*') {
    return {choice: 'custom', ...parts};
  }

  if (fields.dom === '*' && fields.dow === '*') {
    return {choice: 'daily', ...parts};
  }

  if (fields.dom === '*' && weekday !== null) {
    return {choice: 'weekly', ...parts};
  }

  if (fields.dow === '*' && day !== null && day >= 1 && day <= MAX_MONTHLY_DAY) {
    return {choice: 'monthly', ...parts};
  }

  return {choice: 'custom', ...parts};
}

/** The cron text a quick choice writes into the field. Custom keeps whatever is there. */
export function cronOf(choice: Exclude<QuickChoice, 'custom'>, parts: Omit<QuickParts, 'choice'>): string {
  const time = `${parts.minute} ${parts.hour}`;

  switch (choice) {
    case 'daily':
      return `${time} * * *`;
    case 'weekly':
      return `${time} * * ${parts.weekday}`;
    case 'monthly':
      return `${time} ${Math.min(Math.max(parts.day, 1), MAX_MONTHLY_DAY)} * *`;
  }
}

const pad = (value: number): string => String(value).padStart(2, '0');

export function formatTime(hour: number, minute: number): string {
  return `${pad(hour)}:${pad(minute)}`;
}

/**
 * Whether more typing could still turn the text into a time `parseTime` accepts. `22:2` can, `22:222` and `25` cannot;
 * the field flags the second kind at once and leaves the first alone until the user leaves it.
 */
export function canBecomeTime(text: string): boolean {
  const match = /^(\d{0,2})(?::(\d{0,2}))?$/.exec(text.trim());

  if (match === null) {
    return false;
  }

  const [, hour = '', minute] = match;

  if (hour.length === 2 && Number(hour) > 23) {
    return false;
  }

  if (minute === undefined) {
    return true;
  }

  return hour !== '' && (minute.length === 0 || Number(minute[0]) <= 5);
}

/** `H:MM` or `HH:MM` on the 24-hour clock; null for anything else. */
export function parseTime(text: string): {hour: number; minute: number} | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());

  if (match === null) {
    return null;
  }

  const hour = Number(match[1]);
  const minute = Number(match[2]);

  return hour <= 23 && minute <= 59 ? {hour, minute} : null;
}
