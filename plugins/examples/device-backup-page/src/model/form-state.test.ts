import {describe, expect, it} from 'vitest';
import type {Settings} from './api';
import {type FormValues, normalizeCron, sameAsSaved} from './form-state';

const SAVED: Settings = {
  enabled: true,
  cron: '30 3 * * *',
  keepLocal: 7,
  disk: 'd4d01d6d-bba0-45dd-adcd-16c9ea80c1d0',
  subfolder: 'mndw-backups',
};

const FORM: FormValues = {
  enabled: true,
  cron: '30 3 * * *',
  keepText: '7',
  disk: SAVED.disk,
  subfolder: SAVED.subfolder,
};

describe('sameAsSaved', () => {
  it('holds for a form that has the saved values', () => {
    expect(sameAsSaved(FORM, SAVED)).toBe(true);
  });

  // Every field: a different value is a change; the saved value typed back is not one.
  it.each<[string, Partial<FormValues>]>([
    ['the switch', {enabled: false}],
    ['the disk', {disk: ''}],
    ['the folder', {subfolder: 'other'}],
    ['the folder, a letter added', {subfolder: 'mndw-backups2'}],
    ['the cron text', {cron: '0 4 * * 1'}],
    ['the schedule choice (weekly)', {cron: '30 3 * * 1'}],
    ['the schedule choice (monthly)', {cron: '30 3 1 * *'}],
    ['the copies to keep', {keepText: '8'}],
    ['the copies to keep, empty', {keepText: ''}],
    ['the copies to keep, not a number', {keepText: '7.5'}],
  ])('sees a change in %s, and not once it is put back', (_name, change) => {
    const changed = {...FORM, ...change};

    expect(sameAsSaved(changed, SAVED)).toBe(false);
    expect(
      sameAsSaved({...changed,
        ...Object.fromEntries(Object.keys(change).map((key) => [key, FORM[key as keyof FormValues]]))}, SAVED),
    )
      .toBe(true);
  });

  it.each(
    [
      ['spaces around the copies', {keepText: ' 7 '}],
      ['a leading zero in the copies', {keepText: '07'}],
      ['spaces between the cron fields', {cron: '30  3 * * *'}],
      ['spaces around the cron text', {cron: ' 30 3 * * * '}],
      ['a leading zero in the cron hour', {cron: '30 03 * * *'}],
    ] as const,
  )('does not see a change in %s: the value is the same', (_name, change) => {
    expect(sameAsSaved({...FORM, ...change}, SAVED)).toBe(true);
  });

  it('does not take a different number for the same one', () => {
    expect(sameAsSaved({...FORM, cron: '30 13 * * *'}, SAVED)).toBe(false);
    expect(sameAsSaved({...FORM, cron: '3 3 * * *'}, SAVED)).toBe(false);
    expect(sameAsSaved({...FORM, keepText: '70'}, SAVED)).toBe(false);
  });

  it('compares the disk and the folder exactly', () => {
    expect(sameAsSaved({...FORM, subfolder: 'MNDW-backups'}, SAVED)).toBe(false);
    expect(sameAsSaved({...FORM, subfolder: 'mndw-backups '}, SAVED)).toBe(false);
  });
});

describe('normalizeCron', () => {
  it.each([
    ['30 3 * * *', '30 3 * * *'],
    ['  30   03 * * * ', '30 3 * * *'],
    ['00 00 * * 00', '0 0 * * 0'],
    ['*/05 10 * * *', '*/5 10 * * *'],
    ['0 4 1-05 * *', '0 4 1-5 * *'],
  ])('writes %j as %j', (text, normal) => {
    expect(normalizeCron(text)).toBe(normal);
  });
});
