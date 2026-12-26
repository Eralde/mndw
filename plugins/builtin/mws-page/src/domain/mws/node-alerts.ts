import type {MwsWlanNetwork} from '../../api/rci.types';
import type {MwsNode} from './mws.types';

export type NodeAlertKind =
  | 'device-error'
  | 'no-wpa3'
  | 'no-owe'
  | 'no-wpa-eap'
  | 'no-sae-ext-key'
  | 'no-gcmp256'
  | 'deleting';

export interface NodeAlert {
  readonly kind: NodeAlertKind;
  /** The device's own text, unchanged (device language). Set for `device-error` only. */
  readonly message: string | null;
}

/** What the rules need to know about the controller's Wi-Fi networks. */
export interface WlanSecurity {
  readonly networks: readonly MwsWlanNetwork[];
  /** Segments that have RADIUS settings (`show sc interface <segment>` has `wpa-eap.radius`). */
  readonly radiusSegments: ReadonlySet<string>;
}

const WPA3_ONLY: ReadonlySet<string> = new Set(['wpa3', 'wpa3-eap', 'wpa3-eap-suite-b', 'wpa3-sae-ext']);
const WPA_EAP: ReadonlySet<string> = new Set([
  'wpa2-eap',
  'wpa+wpa2-eap',
  'wpa2+3-eap-transition',
  'wpa3-eap',
  'wpa3-eap-suite-b',
]);
const EAP_VARIANT: Readonly<Record<string, string>> = {
  'wpa2': 'wpa2-eap',
  'wpa2+3': 'wpa2+3-eap-transition',
  'wpa3': 'wpa3-eap',
};

/**
 * The encryption the network really uses, as the native KeeneticOS page works it out: a network without a password
 * on a segment with RADIUS settings is the EAP variant of its configured encryption; WPA3 with the SAE extended key
 * is `wpa3-sae-ext`.
 */
export const effectiveEncryption = (network: MwsWlanNetwork, radiusSegments: ReadonlySet<string>): string => {
  if (!network.hasPsk && network.segment !== null && radiusSegments.has(network.segment)) {
    return EAP_VARIANT[network.encryption] ?? network.encryption;
  }

  if (network.saeExtKey && network.encryption === 'wpa3') {
    return 'wpa3-sae-ext';
  }

  return network.encryption;
};

const lacks = (node: MwsNode, capability: string): boolean => {
  return node.capabilities[capability] === false;
};

const featureAlerts = (node: MwsNode, security: WlanSecurity): NodeAlertKind[] => {
  // Like the native page, a network that is not bound to a segment is not looked at for its encryption.
  const enabled = security.networks.filter((network) => network.enabled && network.segment !== null);
  const encryptions = enabled.map((network) => effectiveEncryption(network, security.radiusSegments));
  const kinds: NodeAlertKind[] = [];

  if (lacks(node, 'wpa3') && encryptions.some((encryption) => WPA3_ONLY.has(encryption))) {
    kinds.push('no-wpa3');
  }

  if (lacks(node, 'owe') && encryptions.some((encryption) => encryption === 'owe')) {
    kinds.push('no-owe');
  }

  if (lacks(node, 'wpa-eap') && encryptions.some((encryption) => WPA_EAP.has(encryption))) {
    kinds.push('no-wpa-eap');
  }

  if (lacks(node, 'sae-ext-key') && encryptions.some((encryption) => encryption === 'wpa3-sae-ext')) {
    kinds.push('no-sae-ext-key');
  }

  if (lacks(node, 'gcmp256') && security.networks.some((network) => network.gcmp256)) {
    kinds.push('no-gcmp256');
  }

  return kinds;
};

/**
 * Alerts of one node, in display order: device errors, unsupported Wi-Fi security, removal.
 *
 * - The controller never has alerts.
 * - Device errors need the member to be online (offline members report no `rci`).
 * - A capability the device does not report is unknown and raises nothing.
 * - Networks without a segment do not count for the encryption alerts; `no-gcmp256` looks at every network.
 * - Without `security` (not loaded or failed) only device errors and removal are computed.
 */
export const computeNodeAlerts = (node: MwsNode, security: WlanSecurity | null): NodeAlert[] => {
  if (node.isController) {
    return [];
  }

  const alerts: NodeAlert[] = [];

  if (node.isOnline) {
    for (const message of node.deviceErrors) {
      alerts.push({kind: 'device-error', message});
    }
  }

  if (security !== null) {
    for (const kind of featureAlerts(node, security)) {
      alerts.push({kind, message: null});
    }
  }

  if (node.deleted) {
    alerts.push({kind: 'deleting', message: null});
  }

  return alerts;
};
