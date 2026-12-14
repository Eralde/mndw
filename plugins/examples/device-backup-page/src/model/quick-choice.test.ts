import {describe, expect, it} from 'vitest';
import {fieldsOf, previewOf} from '../test-support/wire';
import {type QuickChoice, canBecomeTime, cronOf, formatTime, parseTime, quickPartsOf} from './quick-choice';

describe('the quick choice read back from the parsed fields', () => {
  it.each<[string, QuickChoice]>([
    ['0 4 * * *', 'daily'],
    ['30 3 * * *', 'daily'],
    ['0 4 * * 1', 'weekly'],
    ['0 4 * * 7', 'weekly'],
    ['0 4 * * 0', 'weekly'],
    ['0 4 15 * *', 'monthly'],
    ['0 4 1 * *', 'monthly'],
    ['0 4 * * 1-5', 'custom'],
    ['0 4 * * 1,3,5', 'custom'],
    ['0 4 * * mon-fri', 'custom'],
    ['0 4 29 * *', 'custom'],
    ['0 4 */2 * *', 'custom'],
    ['0 4 1 * 1', 'custom'],
    ['0 4 * 3-5 *', 'custom'],
    ['0 3,15 * * *', 'custom'],
    ['15 * * * *', 'custom'],
  ])('reads %s as %s', (cron, choice) => {
    expect(quickPartsOf(fieldsOf(cron)).choice).toBe(choice);
  });

  it('takes the time, weekday and day from the fields', () => {
    expect(quickPartsOf(fieldsOf('30 3 * * *'))).toMatchObject({hour: 3, minute: 30});
    expect(quickPartsOf(fieldsOf('0 4 * * 1'))).toMatchObject({hour: 4, minute: 0, weekday: 1});
    expect(quickPartsOf(fieldsOf('0 4 * * 7'))).toMatchObject({weekday: 0});
    expect(quickPartsOf(fieldsOf('0 4 15 * *'))).toMatchObject({day: 15});
  });

  it('keeps the defaults where the fields hold no single value', () => {
    expect(quickPartsOf(fieldsOf('0 3,15 * * *'))).toMatchObject({choice: 'custom', hour: 3, minute: 0});
    expect(quickPartsOf(fieldsOf('15 * * * *'))).toMatchObject({choice: 'custom', hour: 3, minute: 15});
  });

  it('reads back the text each quick choice writes', () => {
    const parts = {hour: 4, minute: 0, weekday: 1, day: 15};

    for (const choice of ['daily', 'weekly', 'monthly'] as const) {
      const preview = previewOf(cronOf(choice, parts));

      expect(preview.ok && quickPartsOf(preview.fields).choice).toBe(choice);
    }
  });
});

describe('the cron text a quick choice writes', () => {
  it.each(
    [
      ['daily', '0 4 * * *'],
      ['weekly', '0 4 * * 1'],
      ['monthly', '0 4 15 * *'],
    ] as const,
  )('writes %s as %s', (choice, cron) => {
    expect(cronOf(choice, {hour: 4, minute: 0, weekday: 1, day: 15})).toBe(cron);
  });

  it('keeps a monthly day to 1–28, so no month is skipped', () => {
    expect(cronOf('monthly', {hour: 4, minute: 0, weekday: 1, day: 31})).toBe('0 4 28 * *');
    expect(cronOf('monthly', {hour: 4, minute: 0, weekday: 1, day: 0})).toBe('0 4 1 * *');
  });
});

describe('the time field', () => {
  it.each([
    ['03:30', {hour: 3, minute: 30}],
    ['3:05', {hour: 3, minute: 5}],
    [' 23:59 ', {hour: 23, minute: 59}],
    ['00:00', {hour: 0, minute: 0}],
  ])('reads %s', (text, time) => {
    expect(parseTime(text)).toEqual(time);
  });

  it.each(['', '24:00', '12:60', '1230', '12:5', 'ab:cd', '12:30:00'])('refuses "%s"', (text) => {
    expect(parseTime(text)).toBeNull();
  });

  it.each(['', '2', '22', '22:', '22:2', '22:25', '4:1', '0:5'])('lets "%s" still become a time', (text) => {
    expect(canBecomeTime(text)).toBe(true);
  });

  it.each(['22:222', '25', '24:00', ':3', '12:6', '12:60', 'ab', '1:2:3', '123'])('knows "%s" cannot', (text) => {
    expect(canBecomeTime(text)).toBe(false);
  });

  it('writes the time with two digits', () => {
    expect(formatTime(3, 5)).toBe('03:05');
  });
});
