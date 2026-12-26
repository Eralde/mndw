import type {DeviceHostRecord, MwsMemberRecord} from '../../api/rci.types';

export interface MwsWidgetSummary {
  readonly online: number;
  readonly total: number;
  readonly clients: number;
  readonly offline: number;
  readonly updates: number;
}

export type MwsWidgetSummaryResult = {readonly kind: 'empty'} | {
  readonly kind: 'ready';
  readonly summary: MwsWidgetSummary;
};

export function summarizeMwsWidget(
  members: readonly MwsMemberRecord[],
  clients: readonly DeviceHostRecord[],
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

  return {
    kind: 'ready',
    summary: {
      online: uniqueMembers.length - offline + 1,
      total: uniqueMembers.length + 1,
      clients: clients.length,
      offline,
      updates,
    },
  };
}
