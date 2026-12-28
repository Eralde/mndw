import type {
  ClientAccess,
  ClientAccessOption,
  ClientAccessOptionsInput,
  ClientSchedule,
  ClientSettings,
} from '@mndw/sdk';
import {isRecord} from '../policies/policies-utils.js';
import {readPriority, readTrafficShape} from './clients-limits.js';
import {canonicalMac} from './clients-mac.js';

/**
 * What a client list row says about how the client may use the internet, and of its priority and speed limit. A field
 * is `null` when the row does not carry it in a form this host knows: an empty text means "none", a missing one means
 * "not reported", and the two must never be mixed (a row that does not report its policy would otherwise look like the
 * default policy).
 */
export interface HostAccessRow {
  readonly access: 'permit' | 'deny' | null;
  readonly policy: string | null;
  readonly schedule: string | null;
  /** 1 to 7; null when the row does not carry a whole number in that range. */
  readonly priority: number | null;
  /** The two rates of `traffic-shape` in kbit/s (0: no limit); null when the row does not carry them as numbers, or the limit works by a schedule. */
  readonly rx: number | null;
  readonly tx: number | null;
}

export interface AccessReading {
  readonly access: ClientAccess | null;
  readonly storedSchedule: string | null;
}

export class AccessParseError extends Error {
  constructor(message: string) {
    super(message);

    this.name = 'AccessParseError';
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** The access fields of each host of a `show device-list` or `show ip hotspot` reply, by MAC. */
export function parseHostAccessRows(reply: unknown): ReadonlyMap<string, HostAccessRow> {
  const rows = new Map<string, HostAccessRow>();

  if (!isRecord(reply) || !Array.isArray(reply.host)) {
    return rows;
  }

  for (const host of reply.host) {
    const mac = isRecord(host) ? canonicalMac(host.mac) : null;

    if (!isRecord(host) || mac === null) {
      continue;
    }

    rows.set(
      mac,
      {
        access: host.access === 'permit' || host.access === 'deny' ? host.access : null,
        policy: text(host.policy),
        schedule: text(host.schedule),
        priority: readPriority(host.priority),
        ...readTrafficShape(host),
      },
    );
  }

  return rows;
}

/**
 * The client's row in `show sc ip hotspot host`: the saved configuration, which can lag behind a write by about a
 * minute. `access` is null when the client has no row or the row does not say; `policy` and `schedule` are empty
 * texts when the row has none.
 */
export interface SavedHost {
  readonly conform: boolean;
  readonly access: 'permit' | 'deny' | null;
  readonly policy: string;
  readonly schedule: string;
}

/** What the saved configuration says of a client that has no row in it. */
export const NO_SAVED_ROW: SavedHost = {conform: false, access: null, policy: '', schedule: ''};

/**
 * The access a row stands for. The client list is current but carries no `conform`, and on firmware without
 * `show device-list` no policy and schedule either; the saved row (`null`: refused or unusable) fills both when the
 * list carries neither. What the list does say wins, so a saved row that still shows an old choice cannot override a newer
 * one. A row that does not say its policy and schedule reads as unknown, except for no internet, which needs neither.
 *
 * A client without a registered name follows its segment: it has no row of its own.
 *
 * Outside the hours of its schedule a client may be listed as `deny` with its schedule still in the row. That row
 * reads as what the saved row says, which does not depend on the time of day.
 */
export function readAccess(
  row: HostAccessRow | undefined,
  saved: SavedHost | null,
  registered: boolean = true,
): AccessReading {
  if (!registered) {
    return {access: {kind: 'conform'}, storedSchedule: null};
  }

  const unknown: AccessReading = {access: null, storedSchedule: null};

  const listed = row?.access ?? null;

  if (row === undefined || listed === null) {
    return unknown;
  }

  // Firmware without `show device-list` lists neither; a row that carries only one of them is in a form not known.
  const listSilent = row.policy === null && row.schedule === null;
  const policy = listSilent ? saved?.policy ?? null : row.policy;
  const schedule = listSilent ? saved?.schedule ?? null : row.schedule;
  const stored = schedule === null || schedule === '' ? null : schedule;
  const viaSchedule = (conform: boolean): AccessReading =>
    conform || stored === null
      ? {access: conform ? {kind: 'conform'} : {kind: 'permit'}, storedSchedule: stored}
      : {access: {kind: 'schedule', id: stored}, storedSchedule: null};

  if (row.access === 'deny') {
    if (stored === null || (policy !== null && policy !== '')) {
      return {access: {kind: 'deny'}, storedSchedule: stored};
    }

    if (saved?.access === 'deny') {
      return {access: {kind: 'deny'}, storedSchedule: stored};
    }

    return saved?.access === 'permit' ? viaSchedule(saved.conform) : unknown;
  }

  if (policy === null || schedule === null) {
    return unknown;
  }

  if (policy !== '') {
    return {access: {kind: 'policy', id: policy}, storedSchedule: stored};
  }

  return saved === null ? unknown : viaSchedule(saved.conform);
}

/**
 * Whether the client list shows what an access write set. A field the row does not report cannot disagree; a row with
 * no `access` at all, or no row, shows nothing. A schedule counts as shown when the row has its id, whatever `access`
 * says: outside the hours of its schedule the device may list the client as `deny`. `conform` is not in the list:
 * its reply confirms it.
 */
export function listShowsAccess(access: ClientAccess, row: HostAccessRow | undefined): boolean {
  if (row === undefined) {
    return false;
  }

  if (access.kind === 'deny') {
    return row.access === 'deny';
  }

  if (row.access === null) {
    return false;
  }

  const policy = access.kind === 'policy' ? access.id : '';

  if (row.policy !== null && row.policy !== policy) {
    return false;
  }

  const outOfHours = row.access === 'deny' && row.schedule !== null && row.schedule !== '';

  if (access.kind === 'schedule') {
    return row.schedule === access.id || (row.schedule === null && row.access === 'permit');
  }

  if (access.kind === 'conform') {
    return row.access === 'permit' || outOfHours;
  }

  return row.access === 'permit' && (row.schedule === null || row.schedule === '');
}

function savedAccessOf(row: Record<string, unknown>): SavedHost['access'] {
  if (row.access === 'permit' || row.access === 'deny') {
    return row.access;
  }

  if (row.deny === true) {
    return 'deny';
  }

  return row.permit === true ? 'permit' : null;
}

/**
 * The row of one client in `show sc ip hotspot host`: a list of rows, or one row. A client with no row, and an empty
 * reply, give `NO_SAVED_ROW`.
 */
export function parseSavedHost(raw: unknown, mac: string): SavedHost {
  if (raw === null || raw === undefined || (isRecord(raw) && Object.keys(raw).length === 0)) {
    return NO_SAVED_ROW;
  }

  if (!Array.isArray(raw) && !isRecord(raw)) {
    throw new AccessParseError('show.sc.ip.hotspot.host: expected a list of hosts');
  }

  const rows: unknown[] = Array.isArray(raw) ? raw : [raw];
  const row = rows.find((candidate) => isRecord(candidate) && canonicalMac(candidate.mac) === mac);

  return !isRecord(row)
    ? NO_SAVED_ROW
    : {
      conform: row.conform === true,
      access: savedAccessOf(row),
      policy: text(row.policy) ?? '',
      schedule: text(row.schedule) ?? '',
    };
}

/** `show sc schedule`: a map of id to `{description, action}`. A reply that is not usable lists no schedule. */
export function parseSchedules(raw: unknown): ClientSchedule[] {
  if (!isRecord(raw)) {
    return [];
  }

  return Object.entries(raw).flatMap(([id, entry]) => {
    if (!isRecord(entry)) {
      return [];
    }

    const label = text(entry.description)?.trim() ?? '';

    return [{id, label: label === '' ? null : label}];
  });
}

/** `show sc ip policy`: a map of `Policy<n>` to its row. Only the ids are read. A reply that is not usable lists none. */
export function parsePolicyIds(raw: unknown): string[] {
  return isRecord(raw) ? Object.keys(raw).filter((id) => /^Policy\d+$/.test(id)) : [];
}

function scheduleOptionId(settings: ClientSettings): string | null {
  const known = new Set(settings.schedules.map(({id}) => id));
  const own = settings.access?.kind === 'schedule' ? settings.access.id : settings.storedSchedule;

  return own !== null && known.has(own) ? own : settings.schedules[0]?.id ?? null;
}

/**
 * The access choices in display order: as the segment, default policy, by schedule, no internet, then each user
 * policy of the device. Data only; each UI words the labels. All of them are disabled while the host cannot write the
 * client's access: its row has a form this host does not know, or `domain.policies` found the hosts it shares the row
 * with unwritable.
 */
export function buildAccessOptions(
  settings: ClientSettings,
  {policies = null, segmentPolicyLabel = null}: ClientAccessOptionsInput = {},
): readonly ClientAccessOption[] {
  const blocked = settings.access === null || policies?.issues.some((issue) => issue.section === 'hosts') === true;
  const scheduleId = scheduleOptionId(settings);
  const labelOf = (id: string): string => policies?.policies?.find((policy) => policy.id === id)?.label ?? id;

  return [
    {
      access: {kind: 'conform'},
      label: {kind: 'segment', policy: segmentPolicyLabel},
      disabled: blocked,
    },
    {
      access: {kind: 'permit'},
      label: {kind: 'default'},
      disabled: blocked,
    },
    {
      access: scheduleId === null ? null : {kind: 'schedule', id: scheduleId},
      label: {kind: 'schedule'},
      disabled: blocked || scheduleId === null,
    },
    {
      access: {kind: 'deny'},
      label: {kind: 'deny'},
      disabled: blocked,
    },
    ...settings.policyIds.map((id) => ({
      access: {kind: 'policy', id} as const,
      label: {kind: 'policy', text: labelOf(id)} as const,
      disabled: blocked,
    })),
  ];
}
