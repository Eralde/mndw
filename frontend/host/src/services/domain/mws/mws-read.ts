import {RciResponseHelper} from '@rci-tools/core';
import {
  type MwsExtender,
  type MwsNodeFirmware,
  type MwsNodeLink,
  type MwsNodeLoad,
  type MwsNodePort,
  MwsReadError,
  type MwsSnapshot,
  type MwsSupport,
} from '@mndw/sdk';

type RecordValue = Record<string, unknown>;
type MwsIssue = MwsSnapshot['issues'][number];

const MAC_SUFFIX_PATTERN = /((?:[0-9a-f]{2}:){5}[0-9a-f]{2})$/;
const MAC_PAIR_PATTERN = /^[0-9a-f]{2}$/i;
const MAC_QUAD_PATTERN = /^[0-9a-f]{4}$/i;
const MEMBER_LIST_UNSUPPORTED = {code: '7405600', ident: 'Mws::MemberList'};

interface MwsReadResult {
  readonly snapshot: MwsSnapshot;
  readonly memberMacs: ReadonlySet<string>;
  readonly memberNodes: readonly MwsMemberNode[];
}

export interface MwsMemberNode {
  readonly cid: string;
  readonly mac: string | null;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();

  return trimmed === '' ? null : trimmed;
}

function finiteNumber(value: unknown): number | null {
  const candidate = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : null;
}

export function parseMwsMacAddress(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const colon = value.split(':');

  if (colon.length === 6 && colon.every((part) => MAC_PAIR_PATTERN.test(part))) {
    return colon.join(':').toLowerCase();
  }

  const hyphen = value.split('-');

  if (hyphen.length === 6 && hyphen.every((part) => MAC_PAIR_PATTERN.test(part))) {
    return hyphen.join(':').toLowerCase();
  }

  const dots = value.split('.');

  if (dots.length === 3 && dots.every((part) => MAC_QUAD_PATTERN.test(part))) {
    return dots.map((part) => `${part.slice(0, 2)}:${part.slice(2)}`).join(':')
      .toLowerCase();
  }

  return null;
}

function parentMac(value: unknown): string | null {
  const bridge = text(value);
  const match = bridge === null ? null : MAC_SUFFIX_PATTERN.exec(bridge.trim().toLowerCase());

  return match?.[1] ?? null;
}

function duplex(value: unknown): 'full' | 'half' | null {
  if (typeof value === 'boolean') {
    return value ? 'full' : 'half';
  }

  return value === 'full' || value === 'half' ? value : null;
}

function loadOf(value: unknown): MwsNodeLoad | null {
  if (value === null || value === undefined) {
    return null;
  }

  const system = isRecord(value) ? value : {};
  const memory = typeof system.memory === 'string' ? /^(\d+)\/(\d+)$/.exec(system.memory) : null;

  return {
    cpuPercent: finiteNumber(system.cpuload),
    memoryUsedKb: finiteNumber(memory?.[1]),
    memoryTotalKb: finiteNumber(memory?.[2]),
    uptimeSec: finiteNumber(system.uptime),
  };
}

function linkOf(value: unknown): MwsNodeLink {
  if (!isRecord(value)) {
    return {kind: 'unknown', parentMac: null};
  }

  const bridgeParent = parentMac(value.bridge);
  const accessPoint = text(value.ap);
  const uplink = text(value.uplink);

  if (accessPoint !== null || uplink?.startsWith('WifiMaster') === true) {
    return {
      kind: 'wifi',
      parentMac: bridgeParent,
      accessPoint,
      rssi: finiteNumber(value.rssi),
      txRateMbps: finiteNumber(value.txrate),
      standard: text(value.mode),
      security: text(value.security),
    };
  }

  const portLabel = text(value['port-label']);

  if ((uplink !== null && /ethernet/i.test(uplink)) || portLabel !== null) {
    return {
      kind: 'wired',
      parentMac: bridgeParent,
      port: portLabel,
      speedMbps: finiteNumber(value.speed),
      duplex: duplex(value.duplex),
    };
  }

  return {kind: 'unknown', parentMac: bridgeParent};
}

function portsOf(value: unknown): MwsNodePort[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.map((entry: unknown, index: number) => {
    const port = isRecord(entry) ? entry : {};
    const label = text(port.label);
    const link = text(port.link);

    return {
      index,
      label,
      appearance: text(port.appearance),
      link: link === 'up' || link === 'down' ? link : null,
      speedMbps: finiteNumber(port.speed),
      duplex: duplex(port.duplex),
    };
  });
}

const BAND_LABELS = new Map<unknown, '2.4' | '5' | '6'>([
  [0, '2.4'],
  ['0', '2.4'],
  ['2.4', '2.4'],
  [1, '5'],
  ['1', '5'],
  ['5', '5'],
  [2, '6'],
  ['2', '6'],
  ['6', '6'],
]);

function bandsOf(value: unknown): MwsExtender['bands'] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry: unknown) => {
    const band = BAND_LABELS.get(isRecord(entry) ? entry.index : entry);

    return band === undefined ? [] : [band];
  });
}

function capabilitiesOf(value: unknown): MwsExtender['capabilities'] {
  if (!isRecord(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'),
  );
}

function deviceErrorsOf(value: unknown): MwsExtender['deviceErrors'] {
  const errors: string[] = [];

  const walk = (node: unknown, depth: number): void => {
    if (depth > 8 || typeof node !== 'object' || node === null) {
      return;
    }

    if (isRecord(node) && node.status === 'error') {
      errors.push(text(node.message) ?? '');

      return;
    }

    for (const child of Object.values(node)) {
      walk(child, depth + 1);
    }
  };

  walk(value, 0);

  return errors;
}

function channelsOf(value: unknown): MwsNodeFirmware['channels'] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.version !== 'string') {
      return [];
    }

    return [{name: entry.name, version: entry.version}];
  });
}

function ipv4Of(value: unknown): string | null {
  const address = text(value);

  return address === '0.0.0.0' ? null : address;
}

function extenderOf(value: RecordValue, cid: string, mac: string): MwsExtender {
  const name = text(value['known-host']);
  const model = text(value.model);
  const online = value.backhaul !== null && value.backhaul !== undefined;

  return {
    cid,
    mac,
    name,
    displayName: name ?? model ?? mac,
    model,
    hardwareId: text(value['hw-id'] ?? value.hw_id),
    online,
    removing: value.deleted === true,
    ipv4: ipv4Of(value.ip),
    link: online ? linkOf(value.backhaul) : null,
    load: loadOf(value.system),
    firmware: {
      version: text(value.fw),
      release: text(value['fw-release']),
      available: text(value['fw-available']),
      updateAvailable: value['fw-update-available'] === true,
      channel: text(value['fw-update-sandbox']),
      channels: channelsOf(value['fw-update-sandboxes']),
    },
    ports: portsOf(value.port),
    bands: bandsOf(isRecord(value.wireless) ? value.wireless.band : undefined),
    capabilities: capabilitiesOf(value.capabilities),
    deviceErrors: deviceErrorsOf(value.rci),
  };
}

function unsupported(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.status)) {
    return false;
  }

  return value.status.some((entry: unknown) =>
    isRecord(entry)
    && entry.status === 'error'
    && (entry.code === MEMBER_LIST_UNSUPPORTED.code || entry.code === 7405600)
    && entry.ident === MEMBER_LIST_UNSUPPORTED.ident
  );
}

function rowsOf(reply: unknown): unknown[] {
  if (Array.isArray(reply)) {
    return reply;
  }

  if (isRecord(reply) && Object.keys(reply).length === 0) {
    return [];
  }

  if (isRecord(reply) && text(reply.cid) !== null) {
    return [reply];
  }

  throw new MwsReadError('SHAPE', 'MWS member read did not return a member list.');
}

export function parseMwsSnapshot(reply: unknown, readAt: number): MwsReadResult {
  if (unsupported(reply)) {
    throw new MwsReadError('UNSUPPORTED', 'MWS member lists are not supported by this device.');
  }

  const rows = rowsOf(reply);
  const extenders: MwsExtender[] = [];
  const issues: MwsIssue[] = [];
  const memberMacs = new Set<string>();
  const memberNodes: MwsMemberNode[] = [];
  const seenMacs = new Set<string>();
  const seenCids = new Set<string>();

  rows.forEach((value: unknown, index: number) => {
    if (!isRecord(value)) {
      issues.push({index, reason: 'not-an-object'});

      return;
    }

    const mac = parseMwsMacAddress(value.mac);

    if (mac !== null) {
      memberMacs.add(mac);
    }

    const cid = text(value.cid);

    if (cid === null) {
      issues.push({index, reason: 'no-cid'});

      return;
    }

    if (value.deleted !== true) {
      memberNodes.push({cid, mac});
    }

    if (mac === null) {
      issues.push({index, reason: 'invalid-mac'});

      return;
    }

    if (seenMacs.has(mac)) {
      return;
    }

    seenMacs.add(mac);

    if (seenCids.has(cid)) {
      issues.push({index, reason: 'duplicate-cid'});
    }

    seenCids.add(cid);
    extenders.push(extenderOf(value, cid, mac));
  });

  return {snapshot: {controller: null, extenders, issues, readAt}, memberMacs, memberNodes};
}

export function parseMwsSupport(modeReply: unknown, components: readonly string[] | null | undefined): MwsSupport {
  if (!isRecord(modeReply) || RciResponseHelper.hasErrors(modeReply)) {
    return {kind: 'unknown'};
  }

  const activeMode = text(modeReply.active);

  if (activeMode === null) {
    return {kind: 'unknown'};
  }

  if (activeMode !== 'router') {
    return {kind: 'not-controller', reason: 'not-router-mode'};
  }

  if (components === null || components === undefined || components.length === 0) {
    return {kind: 'unknown'};
  }

  if (!components.some((component) => component.trim().toLowerCase() === 'mws')) {
    return {kind: 'not-controller', reason: 'no-mws-component'};
  }

  return {kind: 'controller'};
}
