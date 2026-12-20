import {CUSTOM_INTERFACE_TYPE, DEVICE_INTERFACE_TYPE, ENTITY_STATUS, INTERLAYER_NAME} from '@rci-tools/interfaces';
import {describe, expect, it} from 'vitest';
import en from '../../i18n/en.json';
import ru from '../../i18n/ru.json';
import {statusKey, typeLabel} from './labels';

const enCatalog: Record<string, unknown> = en;
const ruCatalog: Record<string, unknown> = ru;
const translateEnglish = (key: string): string => {
  const value = enCatalog[key];

  return typeof value === 'string' ? value : key;
};

describe('labels', () => {
  it('builds status keys and translated type labels with unknown fallback', () => {
    expect(statusKey(ENTITY_STATUS.CONNECTED)).toBe('status.CONNECTED');
    expect(typeLabel(['ipoe', 'PPPoE', 'VendorTunnel'], translateEnglish)).toBe(
      'Ethernet / PPPoE / VendorTunnel',
    );
    expect(enCatalog[statusKey(ENTITY_STATUS.UNPLUGGED)]).toBe('Modem is unplugged');
    expect(ruCatalog[statusKey(ENTITY_STATUS.UNPLUGGED)]).toBe('Модем отключён');
    expect(enCatalog[statusKey(ENTITY_STATUS.INITIALIZING_DEVICE)]).toBe('Modem is starting');
    expect(ruCatalog[statusKey(ENTITY_STATUS.INITIALIZING_DEVICE)]).toBe('Модем запускается');
  });

  it('has a label in both catalogs for every status and known type part', () => {
    const typeParts = [
      'MwsMobile',
      ...Object.values(INTERLAYER_NAME),
      ...Object.values(DEVICE_INTERFACE_TYPE),
      ...Object.values(CUSTOM_INTERFACE_TYPE),
    ];

    for (const status of Object.values(ENTITY_STATUS)) {
      expect(enCatalog[statusKey(status)], `missing English status ${status}`).toBeTruthy();
      expect(ruCatalog[statusKey(status)], `missing Russian status ${status}`).toBeTruthy();
    }

    for (const part of typeParts) {
      expect(enCatalog[`type.${part}`], `missing English type ${part}`).toBeTruthy();
      expect(ruCatalog[`type.${part}`], `missing Russian type ${part}`).toBeTruthy();
    }
  });
});
