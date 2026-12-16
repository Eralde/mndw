import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import type {ScheduleDefinition} from '../../api/mws-api.service';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import {formatSchedulePreview} from './schedule-preview';

describe('formatSchedulePreview', () => {
  it.each([
    {
      name: 'formats a start action and daily schedule in English',
      locale: 'en',
      catalog: enCatalog,
      action: [{action: 'start', hour: '3', min: '0', dow: '*'}],
      expected: 'Start at 03:00 (every day)',
    },
    {
      name: 'localizes a stop action and daily schedule in Russian',
      locale: 'ru',
      catalog: ruCatalog,
      action: [{action: 'stop', hour: '5', min: '0', dow: '*'}],
      expected: 'Остановка в 05:00 (ежедневно)',
    },
    {
      name: 'preserves an unconfirmed day-of-week token',
      locale: 'en',
      catalog: enCatalog,
      action: [{action: 'start', hour: '3', min: '0', dow: 'unconfirmed-dow-token'}],
      expected: 'Start at 03:00 (unconfirmed-dow-token)',
    },
    {
      name: 'joins multiple actions in firmware order',
      locale: 'en',
      catalog: enCatalog,
      action: [
        {action: 'start', hour: '1', min: '0', dow: '*'},
        {action: 'stop', hour: '5', min: '0', dow: '*'},
      ],
      expected: 'Start at 01:00 (every day), Stop at 05:00 (every day)',
    },
  ])('$name', ({locale, catalog, action, expected}) => {
    const translator = createTestI18n(catalog, locale);
    const schedule: ScheduleDefinition = {description: 'test', action};

    expect(formatSchedulePreview(translator, schedule)).toBe(expected);
  });

  it('returns an empty preview when there is no selected schedule', () => {
    expect(formatSchedulePreview(createTestI18n(enCatalog), null)).toBe('');
  });
});
