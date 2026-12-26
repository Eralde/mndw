import type {MwsWlanNetwork} from '../api/rci.types';
import type {MwsNode} from '../domain/mws/mws.types';
import type {WlanSecurity} from '../domain/mws/node-alerts';
import {extenderMac} from './large-mock-data';
import {MAX_MOCK_EXTENDERS} from './mock-options';

interface AlertCase {
  readonly deviceErrors?: readonly string[];
  readonly deleted?: boolean;
  readonly hasModem?: boolean;
  readonly capabilities?: Readonly<Record<string, boolean>>;
}

const FULL_SUPPORT: Readonly<Record<string, boolean>> = {
  'wpa3': true,
  'owe': true,
  'wpa-eap': true,
  'sae-ext-key': true,
  'gcmp256': true,
};

/** Extender A to G: one case each, so the page shows every shape of the alert UI. The rest have full support. */
const ALERT_CASES: readonly AlertCase[] = [
  {capabilities: {...FULL_SUPPORT, wpa3: false}},
  {deviceErrors: ['Radio 5 GHz: firmware error 0x2f.', 'Backhaul link lost twice in the last hour.']},
  {capabilities: {...FULL_SUPPORT, 'wpa3': false, 'sae-ext-key': false, 'gcmp256': false}},
  {deleted: true},
  {hasModem: true, capabilities: {...FULL_SUPPORT, owe: false}},
  {capabilities: FULL_SUPPORT},
  {deviceErrors: ['']},
];

/** Networks the mock controller broadcasts: they make `wpa3`, `sae-ext-key` and `gcmp256` matter, and `owe` not. */
export function createMockWlanSecurity(): WlanSecurity {
  const networks: MwsWlanNetwork[] = [
    {
      id: 'DEFAULT__',
      ssid: 'Home',
      enabled: true,
      bands: ['0', '1'],
      segment: 'Bridge0',
      encryption: 'wpa2+3',
      hasPsk: true,
      saeExtKey: false,
      gcmp256: false,
    },
    {
      id: 'Secure__',
      ssid: 'Home Secure',
      enabled: true,
      bands: ['0', '1'],
      segment: 'Bridge1',
      encryption: 'wpa3',
      hasPsk: true,
      saeExtKey: true,
      gcmp256: true,
    },
  ];

  return {networks, radiusSegments: new Set()};
}

/**
 * Gives the first mock extenders their alert data. The nodes are the ones the mock service has just built, so they are
 * changed in place.
 */
export function applyAlertMockNodes(roots: MwsNode[]): MwsNode[] {
  const cases = new Map<string, AlertCase>();

  for (let index = 0; index < MAX_MOCK_EXTENDERS; index += 1) {
    cases.set(extenderMac(index), ALERT_CASES[index] ?? {capabilities: FULL_SUPPORT});
  }

  const stack = [...roots];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node === undefined) {
      continue;
    }

    const alertCase = cases.get(node.mac);

    if (alertCase !== undefined && !node.isController) {
      node.deviceErrors = [...alertCase.deviceErrors ?? []];
      node.deleted = alertCase.deleted === true;
      node.hasModem = alertCase.hasModem === true;
      node.capabilities = {...alertCase.capabilities};
    }

    for (const link of node.children) {
      stack.push(link.node);
    }
  }

  return roots;
}
