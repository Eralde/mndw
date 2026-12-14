import {describe, expect, it} from 'vitest';
import {en, goConstants, ru} from '../test-support/catalogs';
import {PREVIEW_CRONS, fieldsOf, previewBody} from '../test-support/wire';
import {decodeScheduleError} from './decode';
import {
  SCHEDULE_ERROR_CODES,
  SCHEDULE_NOTE_CODES,
  describeCron,
  describeNote,
  describeScheduleError,
} from './schedule-text';

describe('the cron fields in words', () => {
  it.each<[string, string, string]>([
    ['30 3 * * *', 'At 03:30, every day', 'В 03:30, каждый день'],
    ['0 4 * * 1', 'At 04:00, every Monday', 'В 04:00, по понедельникам'],
    ['0 4 * * 1-5', 'At 04:00, Monday to Friday', 'В 04:00, с понедельника по пятницу'],
    ['0 4 * * mon-fri', 'At 04:00, Monday to Friday', 'В 04:00, с понедельника по пятницу'],
    ['0 4 * * 1,3,5', 'At 04:00, every Monday, Wednesday, and Friday', 'В 04:00, по понедельникам, средам и пятницам'],
    ['0 4 * * 0', 'At 04:00, every Sunday', 'В 04:00, по воскресеньям'],
    ['0 4 * * 7', 'At 04:00, every Sunday', 'В 04:00, по воскресеньям'],
    ['0 4 15 * *', 'At 04:00, on day 15', 'В 04:00, 15-го числа'],
    ['0 4 29 * *', 'At 04:00, on day 29', 'В 04:00, 29-го числа'],
    ['0 4 */2 * *', 'At 04:00, on odd days', 'В 04:00, в нечётные дни'],
    ['0 4 2/2 * *', 'At 04:00, on even days', 'В 04:00, в чётные дни'],
    ['0 4 1 * 1', 'At 04:00, on day 1 or every Monday', 'В 04:00, 1-го числа или по понедельникам'],
    [
      '0 4 */2 * 1',
      'At 04:00, on odd days, only if the weekday is Mon',
      'В 04:00, в нечётные дни, только если день недели: пн',
    ],
    ['0 4 * 3-5 *', 'At 04:00, every day in March–May', 'В 04:00, каждый день в месяцах: март–май'],
    ['0 4 * jan,jun *', 'At 04:00, every day in January, June', 'В 04:00, каждый день в месяцах: январь, июнь'],
    ['0 3,15 * * *', 'At 03:00 and 15:00, every day', 'В 03:00 и 15:00, каждый день'],
    ['30 */6 * * *', 'At 00:30, 06:30, 12:30, and 18:30, every day', 'В 00:30, 06:30, 12:30 и 18:30, каждый день'],
    ['15 * * * *', 'Every hour, at minute 15, every day', 'Каждый час, на 15-й минуте, каждый день'],
    ['0 */2 * * *', 'Every 2 hours, from 00:00, every day', 'Каждые 2 ч, начиная с 00:00, каждый день'],
    ['0 8-20 * * *', 'At minute 0 of hours 8–20, every day', 'На 0-й минуте часов: 8–20, каждый день'],
  ])('reads %s', (cron, english, russian) => {
    const fields = fieldsOf(cron);

    expect(describeCron(fields, en)).toBe(english);
    expect(describeCron(fields, ru)).toBe(russian);
  });

  it('puts Saturday and Sunday next to each other, as in a Monday-first week', () => {
    const fields = {...fieldsOf('0 4 * * 1'), dow: [0, 5, 6]};

    expect(describeCron(fields, en)).toBe('At 04:00, Friday to Sunday');
  });
});

describe('the parser errors in words', () => {
  const failing = PREVIEW_CRONS.filter((cron) => previewBody(cron).ok === false);

  it('has a sentence for every code the parser has', () => {
    const goCodes = goConstants('schedule/error.go', 'Code');

    expect([...goCodes].sort()).toEqual([...SCHEDULE_ERROR_CODES].sort());

    for (const code of goCodes) {
      for (const i18n of [en, ru]) {
        expect(i18n.t(`error.${code}`), `${i18n.locale} ${code}`).not.toBe(`error.${code}`);
      }
    }
  });

  it('has a line for every note the parser gives', () => {
    expect(goConstants('schedule/schedule.go', 'Note')).toEqual(SCHEDULE_NOTE_CODES);
    expect(describeNote('dom-step-restarts-monthly', en)).toBe(
      'The count restarts on the 1st of each month, so two runs can be a day apart.',
    );
    expect(describeNote('something-new', en)).toBeNull();
  });

  it.each<[string, string, string]>([
    ['0 25 * * *', 'Hour 25 is outside 0–23', 'Час 25 вне диапазона 0–23'],
    ['0 4 * *', 'Five fields are needed, found 4', 'Нужно пять полей, найдено 4'],
    ['0 4 * * * *', 'Five fields are needed, found 6', 'Нужно пять полей, найдено 6'],
    [
      '* 3 * * *',
      'Runs at most once an hour: give one minute value',
      'Не чаще раза в час: укажите одно значение минуты',
    ],
    [
      '0,30 3 * * *',
      'Runs at most once an hour: give one minute value',
      'Не чаще раза в час: укажите одно значение минуты',
    ],
    [
      '0 0 30 2 *',
      'This schedule never runs (for example, 30 February)',
      'Это расписание никогда не сработает (например, 30 февраля)',
    ],
    [
      '@daily',
      '“@daily” is not supported. Use five plain fields.',
      '«@daily» не поддерживается. Используйте пять простых полей.',
    ],
    ['0 4 * * foo', 'Day of week: “foo” is not a known name', 'День недели: «foo» — неизвестное название'],
    ['0 4 x * *', 'Day of month: “x” is not a known name', 'День месяца: «x» — неизвестное название'],
    [
      '0 4 5-1 * *',
      'Day of month: the range “5-1” ends before it starts',
      'День месяца: диапазон «5-1» заканчивается раньше, чем начинается',
    ],
    [
      '0 4 */40 * *',
      'Day of month: the step in “*/40” must be from 1 to 30',
      'День месяца: шаг в «*/40» должен быть от 1 до 30',
    ],
    ['0 4 * * 8', 'Day of week 8 is outside 0–7', 'День недели 8 вне диапазона 0–7'],
  ])('words %s', (cron, english, russian) => {
    const answer = previewBody(cron);
    const error = decodeScheduleError(answer.error);

    expect(answer.ok).toBe(false);
    expect(describeScheduleError(error, en)).toBe(english);
    expect(describeScheduleError(error, ru)).toBe(russian);
  });

  it('words every failing text the backend recorded, without a leftover key or placeholder', () => {
    expect(failing.length).toBeGreaterThan(10);

    for (const cron of failing) {
      const error = decodeScheduleError(previewBody(cron).error);

      for (const i18n of [en, ru]) {
        const sentence = describeScheduleError(error, i18n);

        expect(sentence, `${i18n.locale} ${cron}`).not.toMatch(/^error\.|\{|\}/);
      }
    }
  });

  it('falls back to a plain sentence for a code it does not know', () => {
    const error = decodeScheduleError({code: 'something-new'});

    expect(describeScheduleError(error, en)).toBe('This schedule is not valid');
  });
});
