import {STATUS_TYPE} from '@rci-tools/interfaces';
import {describe, expect, it} from 'vitest';
import en from '../../i18n/en.json';
import {createCollection} from '../fixtures/model-fixture';
import {entityTypeLabel, statusTone, typeLabel} from './labels';

const enCatalog: Record<string, unknown> = en;
const translateEnglish = (key: string): string => {
  const value = enCatalog[key];

  return typeof value === 'string' ? value : key;
};

describe('connection labels', () => {
  it('uses the station band and translates MwsMobile', () => {
    const wifi = createCollection().get('WifiMaster0/WifiStation0');

    if (wifi === null) {
      throw new Error('expected the Wi-Fi station from the fixture');
    }

    expect(entityTypeLabel(wifi, translateEnglish)).toBe('Wi-Fi 2.4 GHz');
    expect(typeLabel(['MwsMobile'], translateEnglish)).toBe('Mobile connection');
  });

  it('maps every status type to its badge tone', () => {
    expect(statusTone(STATUS_TYPE.SUCCESS)).toBe('success');
    expect(statusTone(STATUS_TYPE.WARNING)).toBe('danger');
    expect(statusTone(STATUS_TYPE.INFO)).toBe('neutral');
    expect(statusTone(STATUS_TYPE.SPECIAL)).toBe('neutral');
  });
});
