import type {RciQuery} from '@mndw/sdk';
import {normalizeMac} from './normalize';

export type MwsPortRole = 'disabled' | 'primary' | {segment: string};

const SAVE_QUERY: RciQuery = {path: 'system.configuration.save'};

function saved(query: RciQuery): RciQuery[] {
  return [query, SAVE_QUERY];
}

function normalizedMember(mac: string): string {
  return normalizeMac(mac);
}

export function buildSetNameQueries(mac: string, name: string | null): RciQuery[] {
  const trimmedName = name?.trim() ?? '';
  const data = trimmedName === ''
    ? {mac: normalizedMember(mac), no: true}
    : {mac: normalizedMember(mac), name: trimmedName};

  return saved({path: 'known.host', data});
}

export function buildSetStaticIpQueries(mac: string, ip: string | null): RciQuery[] {
  const data = ip === null || ip.trim() === ''
    ? {mac: normalizedMember(mac), no: true}
    : {mac: normalizedMember(mac), ip: ip.trim()};

  return saved({path: 'ip.dhcp.host', data});
}

export function buildSetUpdateChannelQueries(mac: string, channel: string | null): RciQuery[] {
  const member = normalizedMember(mac);
  const data = channel === null || channel.trim() === ''
    ? {member, update: {channel: {no: true}}}
    : {member, update: {channel: channel.trim()}};

  return saved({path: 'mws.member', data});
}

function assertPortRole(role: MwsPortRole): void {
  if (role === 'disabled' || role === 'primary') {
    return;
  }

  if (typeof role !== 'object' || role === null || typeof role.segment !== 'string' || role.segment.trim() === '') {
    throw new Error('invalid port role');
  }
}

function sameRole(left: MwsPortRole, right: MwsPortRole): boolean {
  if (left === right) {
    return true;
  }

  return typeof left === 'object'
    && left !== null
    && typeof right === 'object'
    && right !== null
    && left.segment.trim() === right.segment.trim();
}

export function buildSetPortRoleQueries(
  mac: string,
  port: string,
  previousRole: MwsPortRole,
  nextRole: MwsPortRole,
): RciQuery[] {
  const member = normalizedMember(mac);

  if (typeof port !== 'string' || !/^\d+$/.test(port)) {
    throw new Error('invalid port');
  }

  assertPortRole(previousRole);
  assertPortRole(nextRole);

  if (sameRole(previousRole, nextRole)) {
    return [];
  }

  const commands: RciQuery[] = [];
  const memberPort = (data: Record<string, unknown>): RciQuery => ({
    path: 'mws.member',
    data: {member, port: {port, ...data}},
  });

  if (nextRole === 'disabled') {
    if (previousRole !== 'disabled') {
      commands.push(memberPort({access: {no: true}}));
    }

    commands.push(memberPort({disable: {}}));
  } else {
    if (previousRole === 'disabled') {
      commands.push(memberPort({disable: {no: true}}));
    }

    const access = nextRole === 'primary'
      ? {no: true}
      : {interface: nextRole.segment.trim()};

    commands.push(memberPort({access}));
  }

  return [...commands, SAVE_QUERY];
}

export function buildSetBackhaulQueries(enabled: boolean): RciQuery[] {
  return saved({path: 'mws.backhaul', data: enabled ? {} : {shutdown: true}});
}

export function buildSetAutoApShutdownQueries(enabled: boolean): RciQuery[] {
  return saved({path: 'mws.auto-ap-shutdown', data: enabled ? {} : {no: true}});
}

export function buildSetAutoUpdateQueries(enabled: boolean): RciQuery[] {
  return saved({path: 'components.auto-update', data: {disable: !enabled}});
}

export function buildSetAutoUpdateScheduleQueries(schedule: string | null): RciQuery[] {
  return saved({
    path: 'components.auto-update',
    data: schedule === null || schedule.trim() === '' ? {schedule: {no: true}} : {schedule: schedule.trim()},
  });
}

const WLAN_ID_PATTERN = /^[A-Za-z0-9_]{1,32}$/;

/** Whether `wlan` is an id the band write accepts; the settings show any other network read only. */
export function isWritableWlanId(wlan: string): boolean {
  return typeof wlan === 'string' && WLAN_ID_PATTERN.test(wlan);
}

export function sortedBands(bands: readonly string[]): string[] {
  return [...new Set(bands)].sort((left, right) => Number(left) - Number(right));
}

/**
 * Writes the set of bands one network is switched off on for one extender.
 *
 * Native order: clear the network's list (`no: true`), then one `disable-band` per band switched off, then save.
 * `previousDisabledBands` is only compared, not validated: a stale band must not block switching a network back on.
 * Equal to `disabledBands` gives no queries. An empty `disabledBands` only clears the list.
 * Every band must be one of the member's `memberBands` indexes.
 */
export function buildSetNetworkBandsQueries(
  mac: string,
  wlan: string,
  previousDisabledBands: readonly string[],
  disabledBands: readonly string[],
  memberBands: readonly string[],
): RciQuery[] {
  const member = normalizedMember(mac);

  if (!isWritableWlanId(wlan)) {
    throw new Error('invalid wlan');
  }

  const known = new Set(memberBands);

  for (const band of disabledBands) {
    if (typeof band !== 'string' || !known.has(band)) {
      throw new Error('invalid band');
    }
  }

  const previous = sortedBands(previousDisabledBands);
  const next = sortedBands(disabledBands);

  if (previous.length === next.length && previous.every((band, index) => band === next[index])) {
    return [];
  }

  const disableBand = (data: Record<string, unknown>): RciQuery => ({
    path: 'mws.member.wlan.disable-band',
    data: {member, wlan, ...data},
  });

  return [
    disableBand({no: true}),
    ...next.map((band) => disableBand({band})),
    SAVE_QUERY,
  ];
}

export interface RemoveExtenderOptions {
  /** Also forget the extender's registered name (native "Remove extender registration"). */
  forgetName?: boolean;
  /** Also release the extender's fixed IP address. Has no effect without `hasFixedIp`. */
  releaseIp?: boolean;
  /**
   * Whether the extender has a fixed IP address. The IP delete is sent only when it does: the device's answer to
   * deleting an entry that is not there is unknown, and an error would fail a removal that already went through.
   */
  hasFixedIp?: boolean;
}

/**
 * Removes an extender from the Wi-Fi System (native `removeSelectedNodes`, then its "Related actions").
 *
 * The member goes first. The firmware removes the zone entries of the clients pinned to the extender by itself, so no
 * `mws zone` deletes are sent. The fixed IP is released when the extender has one and the caller asks for it or forgets
 * the name (the native dialog forces the release with the registration, and sends it only for a node with a fixed IP).
 * The native code names the member by its id; this names it by its MAC, as every other `mws member` write does.
 */
export function buildRemoveExtenderQueries(mac: string, options: RemoveExtenderOptions = {}): RciQuery[] {
  const member = normalizedMember(mac);
  const forgetName = options.forgetName === true;
  const releaseIp = options.hasFixedIp === true && (options.releaseIp === true || forgetName);
  const queries: RciQuery[] = [{path: 'mws.member', data: {member, no: true}}];

  if (forgetName) {
    queries.push({path: 'known.host', data: {mac: member, no: true}});
  }

  if (releaseIp) {
    queries.push({path: 'ip.dhcp.host', data: {mac: member, no: true}});
  }

  return [...queries, SAVE_QUERY];
}
