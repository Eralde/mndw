import type {ClientAccessOption, ClientAccessOptionsInput, ClientSettings} from '@mndw/sdk';

export const ACCESS_MAC = '02:7d:4a:91:c3:43';

/** A registered client with the default policy, priority 6 and no limit, and two schedules on the device. */
export function accessSettingsOf(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: ACCESS_MAC,
    name: 'Client A',
    fixedIp: null,
    lanNetworks: [],
    wifi: null,
    readAt: 1,
    access: {kind: 'permit'},
    storedSchedule: null,
    priority: 6,
    speedLimit: {kind: 'none'},
    schedules: [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: null}],
    policyIds: ['Policy0'],
    ...overrides,
  };
}

/** The choices in the host's order: as the segment, default, by schedule, no internet, then each user policy. */
export function accessOptionsFor(
  settings: ClientSettings,
  input?: ClientAccessOptionsInput,
): readonly ClientAccessOption[] {
  const blocked = settings.access === null;
  const scheduleId = settings.access?.kind === 'schedule'
    ? settings.access.id
    : settings.storedSchedule ?? settings.schedules[0]?.id ?? null;
  const labelOf = (id: string): string => input?.policies?.policies?.find((policy) => policy.id === id)?.label ?? id;

  return [
    {
      access: {kind: 'conform'},
      label: {kind: 'segment', policy: input?.segmentPolicyLabel ?? null},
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
    ...settings.policyIds.map((id): ClientAccessOption => ({
      access: {kind: 'policy', id},
      label: {kind: 'policy', text: labelOf(id)},
      disabled: blocked,
    })),
  ];
}
