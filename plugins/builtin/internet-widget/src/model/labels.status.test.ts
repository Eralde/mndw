import {type DeviceResponses, ENTITY_STATUS, STATUS_TYPE} from '@rci-tools/interfaces';
import {describe, expect, it} from 'vitest';
import en from '../../i18n/en.json';
import ru from '../../i18n/ru.json';
import {createCollection} from '../fixtures/model-fixture';
import {entityTypeLabel, statusKey, statusTone, typeLabel} from './labels';

const enCatalog: Record<string, unknown> = en;
const ruCatalog: Record<string, unknown> = ru;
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

  // A tunnel with peers and none online is a connection that does not work, so its badge is red like the others.
  it('names a WireGuard tunnel with no peer online and shows it as a failure', () => {
    const responses: DeviceResponses = {
      show: {
        Wireguard0: {
          id: 'Wireguard0',
          type: 'Wireguard',
          traits: ['Ip'],
          state: 'up',
          summary: {layer: {conf: 'running', link: 'pending'}},
          details: {wireguard: {layer: 'link', status: 'pending'}},
          wireguard: {peer: [{online: false}]},
        },
      },
      sc: {Wireguard0: {ip: {global: {order: 0, priority: 100}}}},
    };
    const tunnel = createCollection(responses).get('Wireguard0');

    if (tunnel === null) {
      throw new Error('expected the WireGuard tunnel');
    }

    const status = tunnel.getStatus(true);

    expect(entityTypeLabel(tunnel, translateEnglish)).toBe('WireGuard');
    expect(status.status).toBe(ENTITY_STATUS.NO_HANDSHAKE);
    expect(statusTone(status.type)).toBe('danger');
    expect(enCatalog[statusKey(status.status)]).toBe('No peer is connected');
    expect(ruCatalog[statusKey(status.status)]).toBe('Нет подключённых пиров');
    expect(ruCatalog['type.Wireguard']).toBe('WireGuard');
  });

  it('maps every status type to its badge tone', () => {
    expect(statusTone(STATUS_TYPE.SUCCESS)).toBe('success');
    expect(statusTone(STATUS_TYPE.WARNING)).toBe('danger');
    expect(statusTone(STATUS_TYPE.INFO)).toBe('neutral');
    expect(statusTone(STATUS_TYPE.SPECIAL)).toBe('neutral');
  });
});
