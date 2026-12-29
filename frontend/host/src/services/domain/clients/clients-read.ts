import {type Client, type ClientLink, type ClientNode, ClientsReadError, type ClientsSnapshot} from '@mndw/sdk';

type RecordValue = Record<string, unknown>;
type ClientIssue = ClientsSnapshot['issues'][number];

const MAC_PATTERN = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();

  return trimmed === '' ? null : trimmed;
}

function number(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);

    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function port(value: unknown): string | null {
  const parsed = number(value);

  if (parsed !== null && typeof value === 'number') {
    return String(parsed);
  }

  return text(value);
}

function normalizeMac(value: unknown): string | null {
  const raw = text(value)?.toLowerCase()
    .replaceAll('-', ':') ?? null;

  if (raw === null || !MAC_PATTERN.test(raw)) {
    return null;
  }

  const firstOctet = Number.parseInt(raw.slice(0, 2), 16);

  return firstOctet % 2 === 0 ? raw : null;
}

function macKind(mac: string): Client['macKind'] {
  return Number.parseInt(mac.slice(0, 2), 16) % 4 >= 2 ? 'random' : 'global';
}

function mwsOf(host: RecordValue): RecordValue | null {
  return isRecord(host.mws) ? host.mws : null;
}

function nodeOf(mws: RecordValue | null): ClientNode {
  const cid = text(mws?.cid);

  return cid === null ? {kind: 'controller'} : {kind: 'extender', cid};
}

function hasMld(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.trim() !== '';
  }

  return Array.isArray(value) && value.length > 0;
}

function bandOf(accessPoint: string | null): '2.4' | '5' | '6' | null {
  const radioIndex = accessPoint?.match(/^WifiMaster([012])\//)?.[1];

  if (radioIndex === '0') {
    return '2.4';
  }

  if (radioIndex === '1') {
    return '5';
  }

  if (radioIndex === '2') {
    return '6';
  }

  return null;
}

function linkOf(host: RecordValue, mws: RecordValue | null, node: ClientNode): ClientLink {
  if (host.active !== true) {
    return {kind: 'unknown', node: null};
  }

  const details = node.kind === 'extender' && mws !== null ? mws : host;
  const hostPort = port(host.port);
  const mwsPort = port(mws?.port);

  if (hostPort !== null || mwsPort !== null) {
    return {
      kind: 'wired',
      node,
      port: port(details.port),
      speed: number(details.speed),
    };
  }

  const accessPoint = text(details.ap);
  const hasAccessPoint = text(host.ap) !== null || text(mws?.ap) !== null;
  const mlo = hasMld(host.mld) || hasMld(mws?.mld);

  if (hasAccessPoint || mlo) {
    return {
      kind: 'wifi',
      node,
      accessPoint,
      band: bandOf(accessPoint),
      mlo,
      rssi: number(details.rssi),
      txRate: number(details.txrate),
      spatialStreams: number(details.txss),
    };
  }

  return {kind: 'unknown', node};
}

function segmentOf(value: unknown): Client['segment'] {
  if (!isRecord(value)) {
    return null;
  }

  const id = text(value.id);

  return id === null ? null : {id, name: text(value.name), description: text(value.description)};
}

function ipv6Of(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.map(text).filter((entry): entry is string => entry !== null);
}

function trafficOf(host: RecordValue): Client['traffic'] {
  const rx = number(host.rxbytes);
  const tx = number(host.txbytes);

  return rx === null || tx === null ? null : {rx, tx};
}

function clientOf(host: RecordValue, mac: string): Client {
  const name = text(host.name);
  const hostname = text(host.hostname);
  const ipv4Value = text(host.ip);
  const mws = mwsOf(host);
  const node = nodeOf(mws);
  const ipv6 = ipv6Of(host.ip6 ?? host.ipv6);

  return {
    mac,
    macKind: macKind(mac),
    name,
    hostname,
    displayName: name ?? hostname ?? mac,
    registered: host.registered === true,
    ipv4: ipv4Value === '0.0.0.0' ? null : ipv4Value,
    ipv6,
    segment: segmentOf(host.interface),
    online: host.active === true,
    link: linkOf(host, mws, node),
    uptime: number(host.uptime),
    firstSeen: number(host['first-seen']),
    lastSeen: number(host['last-seen']),
    traffic: trafficOf(host),
    lastLink: null,
  };
}

function normalizedMemberMacs(memberMacs: ReadonlySet<string>): ReadonlySet<string> {
  const normalized = new Set<string>();

  for (const memberMac of memberMacs) {
    const mac = normalizeMac(memberMac);

    if (mac !== null) {
      normalized.add(mac);
    }
  }

  return normalized;
}

function isExtender(host: RecordValue, mac: string, memberMacs: ReadonlySet<string>): boolean {
  if (host['system-mode'] === 'extender' || host['mws-backhaul'] === true) {
    return true;
  }

  return memberMacs.has(mac);
}

export function parseClientsSnapshot(
  reply: unknown,
  source: ClientsSnapshot['source'],
  readAt: number,
  memberMacs: ReadonlySet<string> = new Set(),
  memory: ClientsSnapshot['memory'] = 'unavailable',
): ClientsSnapshot {
  if (!isRecord(reply) || !Array.isArray(reply.host)) {
    throw new ClientsReadError('SHAPE', 'Client read did not return a host list.');
  }

  const clients: Client[] = [];
  const extenders: Client[] = [];
  const issues: ClientIssue[] = [];
  const normalizedMembers = normalizedMemberMacs(memberMacs);

  reply.host.forEach((value: unknown, index: number) => {
    if (!isRecord(value)) {
      issues.push({index, reason: 'not-an-object'});

      return;
    }

    const mac = normalizeMac(value.mac);

    if (mac === null) {
      issues.push({index, reason: 'invalid-mac'});

      return;
    }

    const client = clientOf(value, mac);

    if (isExtender(value, mac, normalizedMembers)) {
      extenders.push(client);
    } else {
      clients.push(client);
    }
  });

  return {
    clients,
    extenders,
    source,
    issues,
    memory,
    readAt,
  };
}
