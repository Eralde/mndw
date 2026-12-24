import {type RciQuery, RciResponseHelper} from '@rci-tools/core';
import type {
  ConnectionPolicy,
  HostPolicyBinding,
  InterfaceReplies,
  PolicyChoice,
  PolicyReadIssue,
  PolicySection,
  PolicySnapshot,
  SegmentPolicyBinding,
} from '@mndw/sdk';
import {deepFreeze} from '../../../runtime/device-info-context.js';

export const POLICY_READ_QUERIES: readonly RciQuery[] = Object.freeze([
  {path: 'show.sc.ip.policy'},
  {path: 'show.sc.ip.hotspot.host'},
  {path: 'show.sc.ip.hotspot.policy'},
  {path: 'show.sc.ip.hotspot.default-policy'},
]);

const POLICY_PATHS = [
  'show sc ip policy',
  'show sc ip hotspot host',
  'show sc ip hotspot policy',
  'show sc ip hotspot default-policy',
] as const;

type RecordValue = Record<string, unknown>;

class ShapeProblem extends Error {
  constructor() {
    super('unknown reply shape');
  }
}

export class PolicyReadError extends Error {
  public readonly path: string;
  public readonly index: number;

  constructor(path: string, index: number) {
    super(`Policy read failed: ${path} at index ${index}`);

    this.name = 'PolicyReadError';
    this.path = path;
    this.index = index;
  }
}

const isRecord = (value: unknown): value is RecordValue => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

function hasOnlyKeys(value: RecordValue, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function section<T>(
  name: PolicySection,
  path: string,
  index: number,
  read: () => T,
): {readonly value: T | null; readonly issue: PolicyReadIssue | null} {
  try {
    return {value: read(), issue: null};
  } catch {
    return {
      value: null,
      issue: Object.freeze({section: name, path, index}),
    };
  }
}

function parsePolicy(value: unknown, id: string): ConnectionPolicy {
  if (
    !isRecord(value) || !hasOnlyKeys(value, ['description', 'multipath', 'permit', 'rate-limit'])
    || typeof value.description !== 'string'
    || (value.multipath !== undefined && typeof value.multipath !== 'boolean')
    || (value.permit !== undefined && !Array.isArray(value.permit))
    || (value['rate-limit'] !== undefined && !Array.isArray(value['rate-limit']))
  ) {
    throw new ShapeProblem();
  }

  const permitRows = value.permit ?? [];
  const members: Array<{readonly interface: string; readonly included: boolean}> = [];
  let auto = false;
  let autoSeen = false;
  let excludedSeen = false;
  const seen = new Set<string>();

  permitRows.forEach((row: unknown, rowIndex: number) => {
    if (!isRecord(row)) {
      throw new ShapeProblem();
    }

    if (Object.hasOwn(row, 'auto')) {
      if (
        !hasOnlyKeys(row, ['auto']) || typeof row.auto !== 'boolean' || autoSeen || rowIndex !== permitRows.length - 1
      ) {
        throw new ShapeProblem();
      }

      auto = row.auto;
      autoSeen = true;

      return;
    }

    if (
      !hasOnlyKeys(row, ['interface', 'enabled', 'no']) || typeof row.interface !== 'string'
      || row.interface.length === 0 || typeof row.enabled !== 'boolean'
      || (row.no !== undefined && typeof row.no !== 'boolean')
    ) {
      throw new ShapeProblem();
    }

    if (seen.has(row.interface)) {
      throw new ShapeProblem();
    }

    seen.add(row.interface);

    const included = row.enabled && row.no !== true;

    if (!included) {
      excludedSeen = true;
    } else if (excludedSeen) {
      throw new ShapeProblem();
    }

    members.push({interface: row.interface, included});
  });

  const rateLimit = value['rate-limit'];

  return {
    id,
    label: value.description,
    multipath: value.multipath === true,
    auto,
    members,
    hasRateLimit: Array.isArray(rateLimit) && rateLimit.length > 0,
  };
}

function parsePolicies(reply: unknown): readonly ConnectionPolicy[] {
  if (!isRecord(reply)) {
    throw new ShapeProblem();
  }

  const policies: ConnectionPolicy[] = [];
  const entries = Object.entries(reply);

  entries.forEach(([id, value]) => {
    if (!/^Policy\d+$/.test(id)) {
      throw new ShapeProblem();
    }

    policies.push(parsePolicy(value, id));
  });

  return policies;
}

function policyChoice(value: unknown): PolicyChoice | null {
  if (value === undefined) {
    return null;
  }

  if (typeof value === 'string' && value.length > 0) {
    return {kind: 'policy', id: value};
  }

  if (isRecord(value) && hasOnlyKeys(value, ['no']) && value.no === true) {
    return null;
  }

  throw new ShapeProblem();
}

function parseHostChoice(record: RecordValue): PolicyChoice {
  const policy = policyChoice(record.policy);

  if (policy !== null) {
    return policy;
  }

  if (record.conform === true) {
    return {kind: 'conform'};
  }

  if (record.deny === true || record.access === 'deny') {
    return {kind: 'deny'};
  }

  return {kind: 'permit'};
}

function parseHosts(reply: unknown): readonly HostPolicyBinding[] {
  if (!Array.isArray(reply)) {
    throw new ShapeProblem();
  }

  return reply.map((value: unknown) => {
    if (
      !isRecord(value) || typeof value.mac !== 'string' || value.mac.length === 0
      || (value.access !== undefined && value.access !== 'permit' && value.access !== 'deny')
      || (value.conform !== undefined && typeof value.conform !== 'boolean')
      || (value.permit !== undefined && typeof value.permit !== 'boolean')
      || (value.deny !== undefined && typeof value.deny !== 'boolean')
    ) {
      throw new ShapeProblem();
    }

    return {mac: value.mac, choice: parseHostChoice(value)};
  });
}

function parseSegmentChoice(record: RecordValue): PolicyChoice {
  const policy = policyChoice(record.policy);

  if (policy !== null) {
    return policy;
  }

  return record.access === 'deny' ? {kind: 'deny'} : {kind: 'permit'};
}

function parseSegments(reply: unknown): readonly SegmentPolicyBinding[] {
  if (!Array.isArray(reply)) {
    throw new ShapeProblem();
  }

  return reply.map((value: unknown) => {
    if (
      !isRecord(value) || typeof value.interface !== 'string' || value.interface.length === 0
      || (value.access !== undefined && value.access !== 'permit' && value.access !== 'deny')
    ) {
      throw new ShapeProblem();
    }

    return {segment: value.interface, choice: parseSegmentChoice(value)};
  });
}

function parseDefaultPolicy(reply: unknown): string | null {
  if (reply === undefined || reply === null || (isRecord(reply) && Object.keys(reply).length === 0)) {
    return null;
  }

  if (typeof reply === 'string' && reply.length > 0) {
    return reply;
  }

  if (isRecord(reply) && hasOnlyKeys(reply, ['policy'])) {
    const choice = policyChoice(reply.policy);

    return choice?.kind === 'policy' ? choice.id : null;
  }

  throw new ShapeProblem();
}

function readFailure(reply: unknown, path: string, index: number): void {
  if (!isRecord(reply)) {
    return;
  }

  if (Object.keys(RciResponseHelper.getErrors(reply)).length > 0) {
    throw new PolicyReadError(path, index);
  }
}

export function connectionsFrom(replies: InterfaceReplies | null): readonly string[] | null {
  if (replies === null) {
    return null;
  }

  const ordered: Array<{readonly id: string; readonly order: number}> = [];

  for (const [id, value] of Object.entries(replies.sc)) {
    if (!isRecord(value) || !isRecord(value.ip) || !isRecord(value.ip.global)) {
      continue;
    }

    const global = value.ip.global;

    if (typeof global.order !== 'number' || !Number.isFinite(global.order)) {
      continue;
    }

    ordered.push({id, order: global.order});
  }

  ordered.sort((left, right) => left.order - right.order);

  return ordered.map(({id}) => id);
}

export function parsePolicySnapshot(
  replies: readonly unknown[],
  connections: readonly string[] | null,
  readAt: number,
  configChecksum: string | null,
): PolicySnapshot {
  const [policyReply, hostReply, segmentReply, defaultPolicyReply] = replies;

  for (let index = 0; index < POLICY_PATHS.length; index += 1) {
    readFailure(replies[index], POLICY_PATHS[index] ?? POLICY_PATHS[0], index);
  }

  const policies = section('policies', POLICY_PATHS[0], 0, () => parsePolicies(policyReply));
  const hosts = section('hosts', POLICY_PATHS[1], 1, () => parseHosts(hostReply));
  const segments = section('segments', POLICY_PATHS[2], 2, () => parseSegments(segmentReply));
  const defaultPolicy = section('default-policy', POLICY_PATHS[3], 3, () => parseDefaultPolicy(defaultPolicyReply));
  const issues = [policies.issue, hosts.issue, segments.issue, defaultPolicy.issue].filter(
    (issue): issue is PolicyReadIssue => issue !== null,
  );

  return deepFreeze({
    policies: policies.value,
    connections: connections === null ? null : [...connections],
    hosts: hosts.value,
    segments: segments.value,
    defaultPolicy: defaultPolicy.value,
    issues,
    writable: issues.length === 0,
    readAt,
    configChecksum,
  });
}
