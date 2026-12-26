import type {DeviceHostRecord, MwsMemberRecord} from '../../api/rci.types';

export interface MwsWidgetSummary {
  readonly online: number;
  readonly total: number;
  readonly clients: number;
  readonly offline: number;
  readonly updates: number;
  readonly nodes: readonly MwsWidgetNodeSummary[];
}

export interface MwsWidgetNodeSummary {
  readonly id: string;
  readonly name: string | null;
  readonly online: boolean;
  readonly clients: number;
  readonly cpuPercent: number | null;
  readonly memoryPercent: number | null;
}

export type MwsWidgetSummaryResult = {readonly kind: 'empty'} | {
  readonly kind: 'ready';
  readonly summary: MwsWidgetSummary;
};

function memoryPercent(member: MwsMemberRecord): number | null {
  const system = member.system;

  if (system === null) {
    return null;
  }

  if (system.memoryUsed === null || system.memoryTotal === null || system.memoryTotal <= 0) {
    return null;
  }

  return (system.memoryUsed / system.memoryTotal) * 100;
}

export function summarizeMwsWidget(
  members: readonly MwsMemberRecord[],
  clients: readonly DeviceHostRecord[],
  controllerName: string | null = null,
): MwsWidgetSummaryResult {
  const uniqueMembers: MwsMemberRecord[] = [];
  const seenMacs = new Set<string>();

  for (const member of members) {
    if (!seenMacs.has(member.mac)) {
      seenMacs.add(member.mac);
      uniqueMembers.push(member);
    }
  }

  if (uniqueMembers.length === 0) {
    return {kind: 'empty'};
  }

  const offline = uniqueMembers.filter((member) => member.backhaul === null).length;
  const updates = uniqueMembers.filter((member) => member.fwUpdateAvailable).length;
  const controllerRow: MutableMwsWidgetNodeSummary = {
    id: 'controller',
    name: controllerName?.trim() || null,
    online: true,
    clients: 0,
    cpuPercent: null,
    memoryPercent: null,
  };
  const extenderRows = uniqueMembers.map((member): MutableMwsWidgetNodeSummary => ({
    id: member.mac,
    name: member.knownHost ?? member.model ?? member.mac,
    online: member.backhaul !== null,
    clients: 0,
    cpuPercent: member.system?.cpuload ?? null,
    memoryPercent: memoryPercent(member),
  }));
  const cidCounts = new Map<string, number>();

  for (const member of uniqueMembers) {
    cidCounts.set(member.cid, (cidCounts.get(member.cid) ?? 0) + 1);
  }

  const byUniqueCid = new Map<string, MutableMwsWidgetNodeSummary>();

  for (let index = 0; index < uniqueMembers.length; index += 1) {
    const member = uniqueMembers[index];

    if (member !== undefined && cidCounts.get(member.cid) === 1) {
      const row = extenderRows[index];

      if (row !== undefined) {
        byUniqueCid.set(member.cid, row);
      }
    }
  }

  for (const client of clients) {
    const target = client.mwsCid === null ? undefined : byUniqueCid.get(client.mwsCid);

    (target ?? controllerRow).clients += 1;
  }

  return {
    kind: 'ready',
    summary: {
      online: uniqueMembers.length - offline + 1,
      total: uniqueMembers.length + 1,
      clients: clients.length,
      offline,
      updates,
      nodes: [controllerRow, ...extenderRows],
    },
  };
}

interface MutableMwsWidgetNodeSummary {
  id: string;
  name: string | null;
  online: boolean;
  clients: number;
  cpuPercent: number | null;
  memoryPercent: number | null;
}
