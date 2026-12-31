import type {MwsBackhaul, MwsClient, MwsLink, MwsNode} from '../domain/mws/mws.types';

export function testNode(id: string, name: string, overrides: Partial<MwsNode> = {}): MwsNode {
  return {
    id,
    cid: null,
    name,
    model: null,
    ip: null,
    mac: id,
    isController: false,
    isOnline: true,
    fw: '5.2',
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: true,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
    ...overrides,
  };
}

export function testClient(mac: string, name: string, overrides: Partial<MwsClient> = {}): MwsClient {
  return {
    mac,
    name,
    registered: true,
    ip: null,
    uptime: null,
    lastSeen: null,
    connection: 'wifi',
    port: null,
    speed: null,
    active: true,
    ...overrides,
  };
}

export const CABLE_100: MwsBackhaul = {
  ap: null,
  rssi: null,
  txrate: null,
  mode: null,
  security: null,
  speed: '100',
  duplex: 'full',
  portLabel: '0',
};

export const WIFI_840: MwsBackhaul = {
  ap: 'WifiMaster1/AccessPoint0',
  rssi: -50,
  txrate: 840,
  mode: '11ax',
  security: null,
  speed: null,
  duplex: null,
  portLabel: null,
};

/** The nodes joined under a parent, with the link both ways. */
export function attach(parent: MwsNode, ...children: MwsNode[]): MwsNode {
  for (const child of children) {
    const type: MwsLink['type'] = child.backhaul === CABLE_100 ? 'wired' : 'wireless';

    child.parent = {type, node: parent};

    parent.children.push({type, node: child});
  }

  return parent;
}

/**
 * What a browser does and happy-dom does not: an element that is moved inside the page loses its focus. Returns the
 * function that puts the real behavior back.
 */
export function dropFocusOnMove(): () => void {
  // Called back with the right `this` below.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = Node.prototype.insertBefore;

  Node.prototype.insertBefore = function insertBefore<T extends Node>(this: Node, node: T, child: Node | null): T {
    const active = document.activeElement;

    if (active !== null && active !== document.body && node.contains(active)) {
      (active as HTMLElement).blur();
    }

    return original.call(this, node, child) as T;
  };

  return () => {
    Node.prototype.insertBefore = original;
  };
}
