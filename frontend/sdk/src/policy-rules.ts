import type {
  HostPolicyBinding,
  PolicyChange,
  PolicyChoice,
  PolicyIssue,
  PolicyMember,
  PolicySnapshot,
  SegmentPolicyBinding,
} from './policy-source.js';

export const POLICY_LIMITS = Object.freeze({maxPolicies: 16, maxLabelLength: 256});

type PolicyChangeRecord = Record<PropertyKey, unknown>;
type ChangeKind = 'create' | 'update' | 'delete' | 'bind-host' | 'bind-segment';

const CHANGE_KEYS: Readonly<Record<ChangeKind, readonly string[]>> = {
  'create': ['kind', 'label', 'multipath', 'auto', 'members'],
  'update': ['kind', 'id', 'label', 'multipath', 'auto', 'members'],
  'delete': ['kind', 'id'],
  'bind-host': ['kind', 'mac', 'choice'],
  'bind-segment': ['kind', 'segment', 'choice'],
};

const isRecord = (value: unknown): value is PolicyChangeRecord => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const hasUnknownKeys = (value: PolicyChangeRecord, allowed: readonly string[]): boolean => {
  return Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.includes(key));
};

function choiceIsKnown(value: unknown): boolean {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    return false;
  }

  if (value.kind === 'policy') {
    return typeof value.id === 'string' && !hasUnknownKeys(value, ['kind', 'id']);
  }

  if (value.kind === 'permit' || value.kind === 'deny' || value.kind === 'conform') {
    return !hasUnknownKeys(value, ['kind']);
  }

  return false;
}

function changeIsKnown(value: unknown): value is PolicyChangeRecord & {kind: ChangeKind} {
  if (!isRecord(value) || typeof value.kind !== 'string' || !Object.hasOwn(CHANGE_KEYS, value.kind)) {
    return false;
  }

  const kind = value.kind as ChangeKind;

  if (hasUnknownKeys(value, CHANGE_KEYS[kind])) {
    return false;
  }

  if ((kind === 'bind-host' || kind === 'bind-segment') && !choiceIsKnown(value.choice)) {
    return false;
  }

  if ((kind === 'create' || kind === 'update') && value.members !== undefined) {
    if (
      !Array.isArray(value.members) || value.members.some((member: unknown) => {
        return !isRecord(member) || typeof member.interface !== 'string' || typeof member.included !== 'boolean'
          || hasUnknownKeys(member, ['interface', 'included']);
      })
    ) {
      return false;
    }
  }

  if (kind === 'create') {
    return typeof value.label === 'string' && typeof value.multipath === 'boolean' && typeof value.auto === 'boolean'
      && Array.isArray(value.members);
  }

  if (kind === 'update') {
    return typeof value.id === 'string'
      && (value.label === undefined || typeof value.label === 'string')
      && (value.multipath === undefined || typeof value.multipath === 'boolean')
      && (value.auto === undefined || typeof value.auto === 'boolean');
  }

  if (kind === 'delete') {
    return typeof value.id === 'string';
  }

  if (kind === 'bind-host') {
    return typeof value.mac === 'string';
  }

  return typeof value.segment === 'string';
}

const normalizedLabel = (label: unknown): string => {
  return typeof label === 'string' ? label.trim().toLowerCase() : '';
};

const policyIds = (snapshot: PolicySnapshot): ReadonlySet<string> | null => {
  return snapshot.policies === null ? null : new Set(snapshot.policies.map((policy) => policy.id));
};

function membersAfter(
  requested: readonly PolicyMember[],
  previous: readonly PolicyMember[],
  connections: readonly string[] | null,
): readonly PolicyMember[] {
  const included = requested.filter((member) => member.included);
  const includedIds = new Set(included.map((member) => member.interface));
  const ids = [
    ...(connections ?? []),
    ...previous.map((member) => member.interface),
    ...requested.map((member) => member.interface),
  ];
  const excludedIds = [...new Set(ids)].filter((id) => !includedIds.has(id));

  return [...included, ...excludedIds.map((id) => ({interface: id, included: false}))];
}

function labelChangesFor(
  changes: readonly PolicyChange[],
  policies: PolicySnapshot['policies'],
): readonly PolicyIssue[] {
  if (policies === null) {
    return [];
  }

  const issues: PolicyIssue[] = [];
  const entries = new Map<string, {label: string; change?: number}>();

  for (const policy of policies) {
    entries.set(policy.id, {label: policy.label});
  }

  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];

    if (change === undefined) {
      continue;
    }

    if (change.kind === 'delete') {
      entries.delete(change.id);
    } else if (change.kind === 'update' && change.label !== undefined) {
      entries.set(change.id, {label: change.label, change: index});
    } else if (change.kind === 'create') {
      entries.set(`create:${index}`, {label: change.label, change: index});
    }
  }

  const byLabel = new Map<string, (number | undefined)[]>();

  for (const {label, change} of entries.values()) {
    const normalized = normalizedLabel(label);

    if (
      typeof label !== 'string' || normalized.length === 0
      || label.trim().length > POLICY_LIMITS.maxLabelLength
    ) {
      continue;
    }

    const indexes = byLabel.get(normalized) ?? [];

    indexes.push(change);
    byLabel.set(normalized, indexes);
  }

  for (const indexes of byLabel.values()) {
    if (indexes.length < 2) {
      continue;
    }

    for (const change of indexes) {
      if (change !== undefined) {
        issues.push({change, code: 'LABEL_TAKEN', field: 'label'});
      }
    }
  }

  return issues;
}

function policyCountIssues(
  changes: readonly PolicyChange[],
  policies: PolicySnapshot['policies'],
  knownIds: ReadonlySet<string> | null,
): readonly PolicyIssue[] {
  if (policies === null) {
    return [];
  }

  const deleted = new Set<string>();
  const creates: number[] = [];

  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];

    if (change?.kind === 'create') {
      creates.push(index);
    } else if (change?.kind === 'delete' && knownIds?.has(change.id) === true) {
      deleted.add(change.id);
    }
  }

  const finalCount = policies.length - deleted.size + creates.length;
  const overflow = Math.max(0, finalCount - POLICY_LIMITS.maxPolicies);

  return creates.slice(creates.length - overflow).map((change) => ({
    change,
    code: 'TOO_MANY_POLICIES',
  }));
}

function validateChange(
  change: PolicyChange,
  index: number,
  ids: ReadonlySet<string> | null,
  knownMembers: ReadonlySet<string> | null,
  policies: PolicySnapshot['policies'],
): readonly PolicyIssue[] {
  const issues: PolicyIssue[] = [];

  if (change.kind === 'create' || (change.kind === 'update' && change.label !== undefined)) {
    const label = change.kind === 'create' ? change.label.trim() : change.label?.trim() ?? '';

    if (label.length === 0) {
      issues.push({change: index, code: 'LABEL_EMPTY', field: 'label'});
    } else if (label.length > POLICY_LIMITS.maxLabelLength) {
      issues.push({change: index, code: 'LABEL_TOO_LONG', field: 'label'});
    }
  }

  if ((change.kind === 'update' || change.kind === 'delete') && ids !== null && !ids.has(change.id)) {
    issues.push({change: index, code: 'UNKNOWN_POLICY', field: 'exists'});
  }

  if (change.kind === 'bind-host' || change.kind === 'bind-segment') {
    const choice = change.choice;

    if (choice.kind === 'policy' && ids !== null && !ids.has(choice.id)) {
      issues.push({change: index, code: 'UNKNOWN_POLICY', field: 'choice'});
    }

    if (change.kind === 'bind-segment' && choice.kind === 'conform') {
      issues.push({change: index, code: 'CONFORM_NOT_ALLOWED', field: 'choice'});
    }
  }

  if (change.kind === 'create' || (change.kind === 'update' && change.members !== undefined)) {
    const members = change.members;

    if (members !== undefined) {
      const existingMembers = change.kind === 'update'
        ? new Set(policies?.find((policy) => policy.id === change.id)?.members.map((member) => member.interface) ?? [])
        : new Set<string>();
      const memberIds = new Set<string>();
      let hasDuplicate = false;
      let hasUnknown = false;

      for (const member of members) {
        if (memberIds.has(member.interface)) {
          hasDuplicate = true;
        }

        memberIds.add(member.interface);

        if (knownMembers !== null && !knownMembers.has(member.interface) && !existingMembers.has(member.interface)) {
          hasUnknown = true;
        }
      }

      if (hasDuplicate) {
        issues.push({change: index, code: 'DUPLICATE_MEMBER', field: 'members'});
      }

      if (hasUnknown) {
        issues.push({change: index, code: 'UNKNOWN_MEMBER', field: 'members'});
      }
    }
  }

  return issues;
}

export function validate(changes: readonly PolicyChange[], snapshot: PolicySnapshot): readonly PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const knownChanges: PolicyChange[] = [];
  const initialIds = policyIds(snapshot);
  const ids = initialIds === null ? null : new Set(initialIds);
  const knownMembers = snapshot.connections === null ? null : new Set(snapshot.connections);
  let policies = snapshot.policies;

  for (let index = 0; index < changes.length; index += 1) {
    const change: unknown = changes[index];

    if (!changeIsKnown(change)) {
      issues.push({change: index, code: 'UNKNOWN_CHANGE'});

      continue;
    }

    const knownChange = change as unknown as PolicyChange;

    knownChanges.push(knownChange);
    issues.push(...validateChange(knownChange, index, ids, knownMembers, policies));

    if (knownChange.kind === 'delete' && ids?.has(knownChange.id) === true) {
      ids.delete(knownChange.id);

      policies = policies?.filter((policy) => policy.id !== knownChange.id) ?? null;
    } else if (knownChange.kind === 'update' && policies !== null) {
      policies = policies.map((policy) => {
        if (policy.id !== knownChange.id) {
          return policy;
        }

        return {
          ...policy,
          ...(knownChange.label === undefined ? {} : {label: knownChange.label}),
          ...(knownChange.multipath === undefined ? {} : {multipath: knownChange.multipath}),
          ...(knownChange.auto === undefined ? {} : {auto: knownChange.auto}),
          ...(knownChange.members === undefined
            ? {}
            : {members: membersAfter(knownChange.members, policy.members, snapshot.connections)}),
        };
      });
    }
  }

  issues.push(...labelChangesFor(knownChanges, snapshot.policies));
  issues.push(...policyCountIssues(knownChanges, snapshot.policies, initialIds));

  return Object.freeze(issues.map((issue) => Object.freeze(issue)));
}

export function usersOf(
  snapshot: PolicySnapshot,
  id: string,
): {readonly hosts: readonly string[]; readonly segments: readonly string[]} {
  const hosts = (snapshot.hosts ?? [])
    .filter((binding: HostPolicyBinding) => binding.choice.kind === 'policy' && binding.choice.id === id)
    .map((binding) => binding.mac);
  const segments = (snapshot.segments ?? [])
    .filter((binding: SegmentPolicyBinding) => binding.choice.kind === 'policy' && binding.choice.id === id)
    .map((binding) => binding.segment);

  return Object.freeze({hosts: Object.freeze(hosts), segments: Object.freeze(segments)});
}

type EffectiveChoice = Exclude<PolicyChoice, {kind: 'conform'}> | {readonly kind: 'unknown'; readonly id: string};

export function effectiveFor(
  snapshot: PolicySnapshot,
  mac: string,
  segment: string | null,
): {readonly choice: EffectiveChoice; readonly inherited: boolean} {
  const ids = policyIds(snapshot);
  const resolve = (choice: PolicyChoice, inherited: boolean): {choice: EffectiveChoice; inherited: boolean} => {
    if (choice.kind === 'policy' && ids?.has(choice.id) !== true) {
      return {choice: {kind: 'unknown', id: choice.id}, inherited};
    }

    return {choice: choice.kind === 'conform' ? {kind: 'permit'} : choice, inherited};
  };
  const host = snapshot.hosts?.find((binding) => binding.mac === mac);

  if (host === undefined) {
    return {choice: {kind: 'permit'}, inherited: false};
  }

  if (host.choice.kind !== 'conform') {
    return resolve(host.choice, false);
  }

  if (segment === null) {
    return {choice: {kind: 'permit'}, inherited: true};
  }

  const segmentBinding = snapshot.segments?.find((binding) => binding.segment === segment);

  if (segmentBinding === undefined) {
    return {choice: {kind: 'permit'}, inherited: true};
  }

  return resolve(segmentBinding.choice, true);
}
