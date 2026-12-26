import {describe, expect, it} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import {alertCellText, alertDetailText, alertShortKey} from './node-alert-text';
import type {NodeAlert, NodeAlertKind} from './node-alerts';

const KINDS: readonly NodeAlertKind[] = [
  'device-error',
  'no-wpa3',
  'no-owe',
  'no-wpa-eap',
  'no-sae-ext-key',
  'no-gcmp256',
  'deleting',
];

type Catalog = Record<string, unknown>;

const lookup = (catalog: Catalog, key: string): string | undefined => {
  const value = key.split('.').reduce<unknown>(
    (node, part) => typeof node === 'object' && node !== null ? (node as Catalog)[part] : undefined,
    catalog,
  );

  return typeof value === 'string' ? value : undefined;
};

const english = (key: string, values?: Record<string, unknown>): string =>
  (lookup(enCatalog, key) ?? `<${key}>`).replace(
    '{count}',
    typeof values?.count === 'number' ? String(values.count) : '',
  );

const alert = (kind: NodeAlertKind, message: string | null = null): NodeAlert => ({kind, message});

describe('alert texts', () => {
  it.each(['en', 'ru'] as const)('has a short and a full text for every alert kind in %s', (language) => {
    const catalog = language === 'en' ? enCatalog : ruCatalog;

    for (const kind of KINDS) {
      expect(lookup(catalog, alertShortKey(kind)), `short ${kind}`).toBeTruthy();

      if (kind !== 'device-error') {
        expect(lookup(catalog, `alerts.${kind}`), `full ${kind}`).toBeTruthy();
      }
    }

    expect(lookup(catalog, 'alerts.device-error-generic')).toBeTruthy();
    expect(lookup(catalog, 'alerts.more')).toContain('{count}');
  });

  it('keeps the cell texts short and the drawer texts native', () => {
    for (const kind of KINDS) {
      expect(english(alertShortKey(kind)).length, kind).toBeLessThanOrEqual(30);
    }

    expect(alertDetailText(alert('no-wpa3'), english)).toBe(
      'Controller uses WPA3 network protection, which this extender does not support.',
    );
  });

  describe('alertCellText', () => {
    it('is empty without alerts', () => {
      expect(alertCellText([], english)).toBe('');
    });

    it('is the short text of a single alert', () => {
      expect(alertCellText([alert('no-owe')], english)).toBe('No OWE support');
    });

    it('adds +N for the others, counting every alert after the first', () => {
      expect(alertCellText([alert('no-wpa3'), alert('no-gcmp256')], english)).toBe('No WPA3 support +1');
      expect(alertCellText([alert('deleting'), alert('no-owe'), alert('no-wpa3')], english)).toBe(
        'Being removed +2',
      );
    });

    it('counts the other entries the cell stands for in the +N', () => {
      expect(alertCellText([alert('no-owe')], english, 2)).toBe('No OWE support +2');
      expect(alertCellText([alert('no-wpa3'), alert('deleting')], english, 1)).toBe('No WPA3 support +2');
    });

    it('never shows a device message, only the short text of its kind', () => {
      expect(alertCellText([alert('device-error', 'raw text')], english)).toBe('Device error');
    });
  });

  describe('alertDetailText', () => {
    it('shows a device message as is', () => {
      expect(alertDetailText(alert('device-error', ' Радио 5 ГГц: сбой. '), english)).toBe('Радио 5 ГГц: сбой.');
    });

    it.each([[null], [''], ['  \n']])('shows the generic text for a device error with no message (%j)', (message) => {
      expect(alertDetailText(alert('device-error', message), english)).toBe('The device reported an error.');
    });

    it('does not show a feature alert\'s message field, if one were set', () => {
      expect(alertDetailText(alert('deleting', 'ignored'), english)).toBe('Being removed from the Wi-Fi System');
    });
  });
});
