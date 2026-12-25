import type {RciQuery} from '@rci-tools/core';
import type {ConnectionPolicy, PolicyChange, PolicyChoice, PolicySnapshot} from '@mndw/sdk';

export interface BuiltPolicyChange {
  readonly queries: readonly RciQuery[];
  readonly snapshot: PolicySnapshot;
  readonly createdId?: string;
}

function policyOf(snapshot: PolicySnapshot, id: string): ConnectionPolicy | undefined {
  return snapshot.policies?.find((policy) => policy.id === id);
}

function nextPolicyId(snapshot: PolicySnapshot): string {
  const existing = new Set((snapshot.policies ?? []).map((policy) => policy.id));

  for (let index = 0;; index += 1) {
    const id = `Policy${index}`;

    if (!existing.has(id)) {
      return id;
    }
  }
}

function membersAfter(
  requested: ConnectionPolicy['members'],
  previous: ConnectionPolicy['members'],
  connections: readonly string[] | null,
): ConnectionPolicy['members'] {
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

function membershipQuery(policy: ConnectionPolicy, connections: readonly string[] | null): RciQuery {
  const included = policy.members.filter((member) => member.included).map((member) => member.interface);
  const includedSet = new Set(included);
  const all = [...(connections ?? []), ...policy.members.map((member) => member.interface)];
  const unique = [...new Set(all)];
  const permit = [
    ...included.map((name) => ({interface: name, no: false})),
    ...unique.filter((name) => !includedSet.has(name)).map((name) => ({interface: name, no: true})),
    {auto: policy.auto},
  ];

  return {path: 'ip.policy', data: [{name: policy.id, permit}]};
}

function createPolicy(change: Extract<PolicyChange, {kind: 'create'}>, snapshot: PolicySnapshot): ConnectionPolicy {
  return {
    id: nextPolicyId(snapshot),
    label: change.label,
    multipath: change.multipath,
    auto: change.auto,
    members: membersAfter(change.members, [], snapshot.connections),
    hasRateLimit: false,
  };
}

function updatePolicy(
  change: Extract<PolicyChange, {kind: 'update'}>,
  policy: ConnectionPolicy,
  connections: readonly string[] | null,
): ConnectionPolicy {
  return {
    ...policy,
    ...(change.label === undefined ? {} : {label: change.label}),
    ...(change.multipath === undefined ? {} : {multipath: change.multipath}),
    ...(change.auto === undefined ? {} : {auto: change.auto}),
    ...(change.members === undefined ? {} : {members: membersAfter(change.members, policy.members, connections)}),
  };
}

function choiceQuery(choice: PolicyChoice): string | {readonly no: true} {
  return choice.kind === 'policy' ? choice.id : {no: true};
}

function bindHostQuery(change: Extract<PolicyChange, {kind: 'bind-host'}>): RciQuery {
  const host = {mac: change.mac.toLowerCase()};

  if (change.choice.kind === 'policy') {
    return {path: 'ip.hotspot.host', data: {...host, permit: true, policy: choiceQuery(change.choice)}};
  }

  if (change.choice.kind === 'deny') {
    return {path: 'ip.hotspot.host', data: {...host, deny: true, policy: {no: true}, conform: false}};
  }

  if (change.choice.kind === 'conform') {
    return {path: 'ip.hotspot.host', data: {...host, conform: true, permit: true, policy: {no: true}}};
  }

  return {path: 'ip.hotspot.host', data: {...host, permit: true, conform: false, policy: {no: true}}};
}

function bindSegmentQuery(change: Extract<PolicyChange, {kind: 'bind-segment'}>): RciQuery {
  const base = {interface: change.segment};

  if (change.choice.kind === 'policy') {
    return {path: 'ip.hotspot.policy', data: {...base, policy: choiceQuery(change.choice)}};
  }

  return {
    path: 'ip.hotspot.policy',
    data: {...base, access: change.choice.kind === 'deny' ? 'deny' : 'permit'},
  };
}

export function buildPolicyChange(change: PolicyChange, snapshot: PolicySnapshot): BuiltPolicyChange {
  if (change.kind === 'create') {
    const policy = createPolicy(change, snapshot);
    const queries: RciQuery[] = [{
      path: 'ip.policy',
      data: {name: policy.id, multipath: policy.multipath, description: policy.label},
    }];

    if (policy.auto || policy.members.some((member) => member.included)) {
      queries.push(membershipQuery(policy, snapshot.connections));
    }

    return {
      queries,
      snapshot: {...snapshot, policies: [...(snapshot.policies ?? []), policy]},
      createdId: policy.id,
    };
  }

  if (change.kind === 'update') {
    const previous = policyOf(snapshot, change.id);

    if (previous === undefined) {
      return {queries: [], snapshot};
    }

    const policy = updatePolicy(change, previous, snapshot.connections);
    const queries: RciQuery[] = [];

    if (change.label !== undefined || change.multipath !== undefined) {
      queries.push({
        path: 'ip.policy',
        data: {name: policy.id, multipath: policy.multipath, description: policy.label},
      });
    }

    if (change.members !== undefined || change.auto !== undefined) {
      queries.push(membershipQuery(policy, snapshot.connections));
    }

    return {
      queries,
      snapshot: {
        ...snapshot,
        policies: (snapshot.policies ?? []).map((candidate) => candidate.id === policy.id ? policy : candidate),
      },
    };
  }

  if (change.kind === 'delete') {
    return {
      queries: [{path: 'ip.policy', data: {name: change.id, no: true}}],
      snapshot: {...snapshot, policies: (snapshot.policies ?? []).filter((policy) => policy.id !== change.id)},
    };
  }

  if (change.kind === 'bind-host') {
    return {queries: [bindHostQuery(change)], snapshot};
  }

  if (change.kind === 'bind-segment') {
    return {queries: [bindSegmentQuery(change)], snapshot};
  }

  return {queries: [], snapshot};
}
