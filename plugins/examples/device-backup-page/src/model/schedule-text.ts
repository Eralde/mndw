import type {Translator} from '@mndw/sdk';
import type {CronFields, FieldValue, ScheduleError} from './api';
import {WEEKDAY_ORDER, formatTime} from './quick-choice';

/** Codes of the parser's errors that name the field they sit in. */
const FIELD_ERRORS: readonly string[] = ['syntax', 'unknown-name', 'out-of-range', 'range-order', 'bad-step'];

/** Every code of backend/internal/schedule/error.go; each has a sentence `error.<code>` in the catalogs. */
export const SCHEDULE_ERROR_CODES: readonly string[] = [
  'field-count',
  'too-long',
  'syntax',
  'unknown-name',
  'out-of-range',
  'range-order',
  'bad-step',
  'unsupported',
  'one-minute',
  'never-runs',
  'invalid',
];

/** Every note code of the preview; each has a line `note.<code>`. */
export const SCHEDULE_NOTE_CODES: readonly string[] = ['dom-step-restarts-monthly'];

/** The parser's error in words, in the page's language. */
export function describeScheduleError(error: ScheduleError, i18n: Translator): string {
  const code = SCHEDULE_ERROR_CODES.includes(error.code) ? error.code : 'invalid';
  const field = error.field !== null && FIELD_ERRORS.includes(code) ? i18n.t(`field.${error.field}`) : '';

  return i18n.t(`error.${code}`, {
    field,
    token: error.token ?? '',
    min: error.min ?? 0,
    max: error.max ?? 0,
    found: error.found ?? 0,
  });
}

export function describeNote(code: string, i18n: Translator): string | null {
  return SCHEDULE_NOTE_CODES.includes(code) ? i18n.t(`note.${code}`) : null;
}

type Range = readonly [first: number, last: number];

/** Consecutive values as ranges, in the given order of the values. */
function ranges(values: readonly number[]): Range[] {
  const result: Array<[number, number]> = [];

  for (const value of values) {
    const last = result[result.length - 1];

    if (last !== undefined && last[1] + 1 === value) {
      last[1] = value;
    } else {
      result.push([value, value]);
    }
  }

  return result;
}

/** A run of three or more is written as a range; one or two values stay single. */
function rangeParts(values: readonly number[]): Array<{range: Range | null; value: number}> {
  const parts: Array<{range: Range | null; value: number}> = [];

  for (const range of ranges(values)) {
    if (range[1] - range[0] >= 2) {
      parts.push({range, value: range[0]});
    } else {
      for (let value = range[0]; value <= range[1]; value += 1) {
        parts.push({range: null, value});
      }
    }
  }

  return parts;
}

function numberList(values: readonly number[], format: (value: number) => string): string {
  return rangeParts(values)
    .map((part) => part.range === null ? format(part.value) : `${format(part.range[0])}–${format(part.range[1])}`)
    .join(', ');
}

/** Constant step of three or more values: `*\/2` over the days is 1, 3, 5, … */
function progression(values: readonly number[]): {start: number; step: number} | null {
  const [first, second] = values;

  if (values.length < 3 || first === undefined || second === undefined) {
    return null;
  }

  const step = second - first;

  if (step < 2) {
    return null;
  }

  for (let index = 1; index < values.length; index += 1) {
    if ((values[index] ?? 0) - (values[index - 1] ?? 0) !== step) {
      return null;
    }
  }

  return {start: first, step};
}

const values = (field: FieldValue): number[] => field === '*' ? [] : field;

function join(items: string[], i18n: Translator): string {
  if (items.length < 2) {
    return items[0] ?? '';
  }

  try {
    return new Intl.ListFormat(i18n.locale, {style: 'long', type: 'conjunction'}).format(items);
  } catch {
    return items.join(', ');
  }
}

/** Days of the week as indexes of a Monday-first week, so that Saturday and Sunday are neighbors. */
function mondayFirst(days: readonly number[]): number[] {
  return days.map((day) => WEEKDAY_ORDER.indexOf(day)).sort((left, right) => left - right);
}

function weekday(index: number): number {
  return WEEKDAY_ORDER[index] ?? 0;
}

function timePhrase(fields: CronFields, i18n: Translator): string {
  const minute = values(fields.minute)[0] ?? 0;
  const hours = values(fields.hour);

  if (fields.hour === '*') {
    return i18n.t('reading.every-hour', {minute});
  }

  const steps = progression(hours);

  if (hours.length > 6 && steps !== null) {
    return i18n.t('reading.time-step', {step: steps.step, first: formatTime(steps.start, minute)});
  }

  if (hours.length > 6) {
    return i18n.t('reading.minute-of-hours', {
      minute,
      hours: numberList(hours, String),
    });
  }

  return i18n.t('reading.at', {time: join(hours.map((hour) => formatTime(hour, minute)), i18n)});
}

function daysOfMonthPhrase(field: FieldValue, i18n: Translator): string {
  const days = values(field);
  const steps = progression(days);

  if (steps !== null && steps.step === 2 && (steps.start === 1 || steps.start === 2)) {
    return i18n.t(steps.start === 1 ? 'reading.dom-odd' : 'reading.dom-even');
  }

  if (steps !== null) {
    return i18n.t('reading.dom-step', {step: steps.step, start: steps.start});
  }

  return i18n.t('reading.dom', {count: days.length, days: numberList(days, String)});
}

function daysOfWeekPhrase(field: FieldValue, i18n: Translator): string {
  const parts = rangeParts(mondayFirst(values(field)));

  if (parts.every((part) => part.range === null)) {
    const days = parts.map((part) => i18n.t(`weekday.${weekday(part.value)}.each`));

    return i18n.t('reading.dow-each', {days: join(days, i18n)});
  }

  const items = parts.map((part) => {
    if (part.range === null) {
      return i18n.t('reading.dow-extra', {day: i18n.t(`weekday.${weekday(part.value)}.each`)});
    }

    return i18n.t('reading.weekday-range', {
      from: i18n.t(`weekday.${weekday(part.range[0])}.from`),
      to: i18n.t(`weekday.${weekday(part.range[1])}.to`),
    });
  });

  return join(items, i18n);
}

function shortWeekdays(field: FieldValue, i18n: Translator): string {
  return numberList(mondayFirst(values(field)), (index) => i18n.t(`weekday.${weekday(index)}.short`));
}

function dayPhrase(fields: CronFields, i18n: Translator): string {
  switch (fields.dayMatch) {
    case 'every':
      return i18n.t('reading.every-day');
    case 'dom':
      return daysOfMonthPhrase(fields.dom, i18n);
    case 'dow':
      return daysOfWeekPhrase(fields.dow, i18n);
    case 'either':
      return i18n.t('reading.either', {
        dom: daysOfMonthPhrase(fields.dom, i18n),
        dow: daysOfWeekPhrase(fields.dow, i18n),
      });
    case 'both':
      return i18n.t('reading.both', {
        dom: daysOfMonthPhrase(fields.dom, i18n),
        days: shortWeekdays(fields.dow, i18n),
      });
  }
}

function monthPhrase(fields: CronFields, i18n: Translator): string | null {
  if (fields.month === '*') {
    return null;
  }

  const name = (month: number): string => i18n.formatDate(new Date(2000, month - 1, 15), {month: 'long'});

  return i18n.t('reading.in-months', {months: numberList(fields.month, name)});
}

/** The cron fields in words: "At 03:30, Monday to Friday". The page never reads the cron text itself. */
export function describeCron(fields: CronFields, i18n: Translator): string {
  const day = [dayPhrase(fields, i18n), monthPhrase(fields, i18n)].filter((part) => part !== null).join(' ');

  return `${timePhrase(fields, i18n)}, ${day}`;
}
