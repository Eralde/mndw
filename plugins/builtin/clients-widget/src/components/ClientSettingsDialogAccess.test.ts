// @vitest-environment happy-dom
import {
  type ClientAccessOption,
  type ClientAccessOptionsInput,
  type ClientApplyResult,
  type ClientSettings,
  type ClientSpeedLimit,
  ClientWriteError,
  type ClientsSnapshot,
  type OverlayConfirmOptions,
  type PluginClients,
  type PolicySnapshot,
} from '@mndw/sdk';
import {
  type TestClientsOptions,
  type TestPluginContext,
  createTestI18n,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import {type App as VueApp, createApp, nextTick} from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import enCatalog from '../../i18n/en.json';
import type {ClientRecord} from '../services/clients.js';
import ClientSettingsDialog from './ClientSettingsDialog.vue';

const MAC = '02:7d:4a:91:c3:43';
const TWO_RATES: ClientSpeedLimit = {
  kind: 'limited',
  downloadKbps: 10000,
  uploadKbps: 5000,
  schedule: 'schedule0',
};
const plain = (kbps: number): ClientSpeedLimit => ({kind: 'limited', downloadKbps: kbps, uploadKbps: kbps,
  schedule: null});

const SPEED_RANGE = 'Enter a speed from 0.064 to 2500 Mbit/s.';
const SPEED_DECIMALS = 'Use at most three decimal places.';
const ACCESS_HINT =
  'The device stores this client\'s access in a form this page does not support. Change it in the device\'s web interface.';

type MndwInputHost = HTMLElement & {value: string; readonly: boolean};
type MndwSelectHost = HTMLElement & {value: string; disabled: boolean};
type MndwCheckboxHost = HTMLElement & {checked: boolean; indeterminate: boolean; disabled: boolean};
type MndwFieldHost = HTMLElement & {label: string; hint: string; error: string; updateComplete: Promise<unknown>};
type MndwButtonHost = HTMLElement & {disabled: boolean};

interface MountOptions {
  client?: Partial<ClientRecord>;
  clients?: TestClientsOptions;
  policies?: PolicySnapshot | null;
  confirm?: (options: OverlayConfirmOptions) => Promise<boolean>;
  wrap?: (clients: PluginClients) => PluginClients;
}

let host: HTMLElement;
let fixture: TestPluginContext | undefined;
let app: VueApp | null = null;
let confirm: ReturnType<typeof vi.fn<(options: OverlayConfirmOptions) => Promise<boolean>>>;
let close: ReturnType<typeof vi.fn>;
let saved: ReturnType<typeof vi.fn>;
let notify: ReturnType<typeof vi.fn<(tone: string, message: string) => void>>;
let warn: ReturnType<typeof vi.spyOn>;

function client(overrides: Partial<ClientRecord> = {}): ClientRecord {
  return {
    mac: MAC,
    displayName: 'Client A',
    hostname: 'client-a',
    ip: '192.168.1.46',
    link: 'up',
    active: true,
    connectionType: 'unknown',
    connection: null,
    uptime: null,
    lastSeen: null,
    traffic: null,
    remembered: null,
    ...overrides,
  };
}

function settings(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: MAC,
    name: 'Client A',
    fixedIp: null,
    lanNetworks: [
      {segment: 'Bridge0', description: 'Home', network: '192.168.1.0/24', address: '192.168.1.1'},
    ],
    wifi: null,
    access: {kind: 'permit'},
    storedSchedule: null,
    priority: 6,
    speedLimit: {kind: 'none'},
    schedules: [],
    policyIds: [],
    readAt: 1,
    ...overrides,
  };
}

function accessOptionsFor(value: ClientSettings, input?: ClientAccessOptionsInput): readonly ClientAccessOption[] {
  const blocked = value.access === null
    || input?.policies?.issues.some((issue) => issue.section === 'hosts') === true;
  const scheduleId = value.access?.kind === 'schedule'
    ? value.access.id
    : value.storedSchedule ?? value.schedules[0]?.id ?? null;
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
    ...value.policyIds.map((id) => ({
      access: {kind: 'policy', id} as const,
      label: {kind: 'policy', text: labelOf(id)} as const,
      disabled: blocked,
    })),
  ];
}

function policySnapshot(overrides: Partial<PolicySnapshot> = {}): PolicySnapshot {
  return {
    policies: [{id: 'Policy0', label: 'Work', multipath: false, auto: false, members: [], hasRateLimit: false}],
    connections: null,
    hosts: [],
    segments: [],
    defaultPolicy: null,
    issues: [],
    writable: true,
    readAt: 1,
    configChecksum: null,
    ...overrides,
  };
}

function snapshotWithSegment(segment: string): ClientsSnapshot {
  return {
    clients: [{mac: MAC, segment: {id: segment, name: null, description: null}}],
    extenders: [],
  } as unknown as ClientsSnapshot;
}

function cleanup(): void {
  app?.unmount();

  app = null;

  fixture?.unmount();

  fixture = undefined;

  host?.remove();
}

function mount(options: MountOptions = {}): void {
  cleanup();

  host = document.createElement('div');

  document.body.append(host);

  const clientsOptions: TestClientsOptions = {
    accessOptions: accessOptionsFor,
    ...options.clients,
    settings: options.clients?.settings ?? (() => settings()),
  };

  fixture = createTestPluginContext({
    device: {
      domain: {
        clients: clientsOptions,
        ...(options.policies === undefined
          ? {}
          : {policies: options.policies === null ? {} : {snapshot: options.policies}}),
      },
    },
  });

  const source = fixture.clients?.source as PluginClients;

  confirm = vi.fn(options.confirm ?? (() => Promise.resolve(true)));
  close = vi.fn();
  saved = vi.fn();
  notify = vi.fn();
  app = createApp(
    ClientSettingsDialog,
    {
      client: client(options.client),
      clients: options.wrap === undefined ? source : options.wrap(source),
      policies: fixture.policies?.source ?? null,
      translator: createTestI18n(enCatalog),
      confirm,
      notify,
      close,
      saved,
      signal: new AbortController().signal,
    },
  );

  app.mount(host);
}

async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await Promise.resolve();
    await nextTick();
    await Promise.all(
      [...host.querySelectorAll<HTMLElement & {updateComplete?: Promise<unknown>}>('*')]
        .map((element) => element.updateComplete)
        .filter((value): value is Promise<unknown> => value !== undefined),
    );
  }
}

function fields(): MndwFieldHost[] {
  return [...host.querySelectorAll<MndwFieldHost>('mndw-field')];
}

function fieldByLabel(label: string): MndwFieldHost {
  const found = fields().find((field) => field.label === label);

  if (found === undefined) {
    throw new Error(`no field: ${label}`);
  }

  return found;
}

function inputByField(field: MndwFieldHost): MndwInputHost {
  const found = field.querySelector<MndwInputHost>('mndw-input');

  if (found === null) {
    throw new Error(`no input in field: ${field.label}`);
  }

  return found;
}

function selectByLabel(label: string): MndwSelectHost {
  const found = fieldByLabel(label).querySelector<MndwSelectHost>('mndw-select');

  if (found === null) {
    throw new Error(`no select in field: ${label}`);
  }

  return found;
}

function groupByLabel(label: string): HTMLElement {
  const found = [...host.querySelectorAll<HTMLElement>('[role="group"]')]
    .find((group) => group.getAttribute('aria-label') === label);

  if (found === undefined) {
    throw new Error(`no group: ${label}`);
  }

  return found;
}

function fieldInGroup(group: HTMLElement, label: string): MndwFieldHost {
  const found = [...group.querySelectorAll<MndwFieldHost>('mndw-field')].find((field) => field.label === label);

  if (found === undefined) {
    throw new Error(`no field in group ${group.getAttribute('aria-label')}: ${label}`);
  }

  return found;
}

function optionTexts(select: MndwSelectHost): string[] {
  return [...select.querySelectorAll('mndw-option')].map((option) => option.textContent?.trim() ?? '');
}

function speedSchedule(): MndwSelectHost {
  return fieldInGroup(groupByLabel('Limit speed'), 'Schedule')
    .querySelector<MndwSelectHost>('mndw-select') as MndwSelectHost;
}

function speedCheckbox(): MndwCheckboxHost {
  const found = host.querySelector<MndwCheckboxHost>('.client-access__speed mndw-checkbox');

  if (found === null) {
    throw new Error('no speed checkbox');
  }

  return found;
}

function asymmetricCheckbox(): MndwCheckboxHost {
  const found = host.querySelectorAll<MndwCheckboxHost>('.client-access__speed mndw-checkbox')[1];

  if (found === undefined) {
    throw new Error('no asymmetric checkbox');
  }

  return found;
}

function speedInput(): MndwInputHost {
  const found = host.querySelector<MndwInputHost>('.client-access__speed mndw-input');

  if (found === null) {
    throw new Error('no speed input');
  }

  return found;
}

function speedField(): MndwFieldHost {
  const found = host.querySelector<MndwFieldHost>('.client-access__speed mndw-field');

  if (found === null) {
    throw new Error('no speed field');
  }

  return found;
}

function fieldError(field: MndwFieldHost): string {
  return field.querySelector('.mndw-field__error')?.textContent?.trim() ?? '';
}

function setInput(input: MndwInputHost, value: string): void {
  input.value = value;

  input.dispatchEvent(new Event('input', {bubbles: true}));
}

function setSelect(select: MndwSelectHost, value: string): void {
  select.value = value;

  select.dispatchEvent(new Event('change', {bubbles: true}));
}

function button(label: string): MndwButtonHost {
  const found = [...host.querySelectorAll<MndwButtonHost>('mndw-button')]
    .find((element) => element.textContent?.trim() === label);

  if (found === undefined) {
    throw new Error(`no button: ${label}`);
  }

  return found;
}

function saveAriaDisabled(): string | null {
  return button('Save').getAttribute('aria-disabled');
}

function refuse(message: string, next: ClientSettings, change = 0): never {
  throw new ClientWriteError('REFUSED', 'refused', {failures: [{change, message}], settings: next});
}

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  warn.mockRestore();
});

describe('access and speed saving', () => {
  it('sends nothing without a change and all changed fields in one apply', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({access: {kind: 'deny'}, priority: 3, speedLimit: plain(1500)}),
      unconfirmed: [],
    }));

    mount({clients: {apply}});
    await settle();
    expect(saveAriaDisabled()).toBe('true');
    button('Save').click();
    await settle();
    expect(apply).not.toHaveBeenCalled();

    setSelect(selectByLabel('Internet access'), 'deny');
    setSelect(selectByLabel('Traffic priority'), '3');
    speedCheckbox().click();
    await settle();
    setInput(speedInput(), '1,5');
    await settle();
    expect(saveAriaDisabled()).toBeNull();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(
      MAC,
      [
        {kind: 'access', access: {kind: 'deny'}},
        {kind: 'priority', priority: 3},
        {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 1500, uploadKbps: 1500, schedule: null}},
      ],
    );
    expect(saved).toHaveBeenCalledOnce();
  });

  it('sends nothing when typed values are put back, including comma and point for the same rate', async () => {
    const apply = vi.fn((): ClientApplyResult => ({kind: 'unchanged'}));

    mount({
      clients: {
        apply,
        settings: () =>
          settings({
            access: {kind: 'policy', id: 'Policy0'},
            policyIds: ['Policy0'],
            priority: 4,
            speedLimit: plain(1500),
          }),
      },
    });
    await settle();
    expect(speedInput().value).toBe('1.5');

    setSelect(selectByLabel('Internet access'), 'deny');
    await settle();
    expect(saveAriaDisabled()).toBeNull();
    setSelect(selectByLabel('Internet access'), 'policy:Policy0');
    await settle();
    expect(saveAriaDisabled()).toBe('true');

    setSelect(selectByLabel('Traffic priority'), '2');
    await settle();
    setSelect(selectByLabel('Traffic priority'), '4');
    await settle();
    expect(saveAriaDisabled()).toBe('true');

    setInput(speedInput(), '2');
    await settle();
    expect(saveAriaDisabled()).toBeNull();
    setInput(speedInput(), '1,500');
    await settle();
    expect(saveAriaDisabled()).toBe('true');
    button('Save').click();
    await settle();
    expect(apply).not.toHaveBeenCalled();
  });

  it('writes no limit when the limit checkbox is unchecked', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({speedLimit: {kind: 'none'}}),
      unconfirmed: [],
    }));

    mount({clients: {apply, settings: () => settings({speedLimit: plain(1500)})}});
    await settle();
    speedCheckbox().click();
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'speed-limit', limit: {kind: 'none'}}]);
  });

  it('keeps a limit untouched when the person changes another field', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: 'Client B', speedLimit: TWO_RATES}),
      unconfirmed: [],
    }));

    mount({clients: {apply, settings: () => settings({speedLimit: TWO_RATES})}});
    await settle();
    expect(inputByField(fieldByLabel('Download')).value).toBe('10');

    setInput(inputByField(fieldByLabel('Name')), 'Client B');
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'name', name: 'Client B'}]);
  });

  it.each(
    [
      {
        why: 'in the download field of a two-rate limit only the download rate',
        stored: TWO_RATES,
        open: false,
        action: 'input' as const,
        field: 'Download',
        value: '8',
        limit: {kind: 'limited', downloadKbps: 8000},
      },
      {
        why: 'when only Upload changes in a two-rate limit',
        stored: TWO_RATES,
        open: false,
        action: 'input' as const,
        field: 'Upload',
        value: '4',
        limit: {kind: 'limited', uploadKbps: 4000},
      },
      {
        why: 'in the one field of equal rates both rates together',
        stored: plain(10000),
        open: false,
        action: 'input' as const,
        field: 'Download & Upload',
        value: '8',
        limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000},
      },
      {
        why: 'over no limit every member, with no schedule',
        stored: {kind: 'none'} as ClientSpeedLimit,
        open: true,
        action: 'input' as const,
        field: 'Download & Upload',
        value: '8',
        limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: null},
      },
      {
        why: 'over an unread limit every member, with no schedule',
        stored: null,
        open: true,
        action: 'input' as const,
        field: 'Download & Upload',
        value: '8',
        limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: null},
      },
      {
        why: 'when Asymmetric is unticked, making upload equal download',
        stored: TWO_RATES,
        open: false,
        action: 'untick' as const,
        field: '',
        value: '',
        limit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 10000},
      },
    ] as const,
  )('saves a new rate $why', async ({stored, open, action, field, value, limit}) => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({speedLimit: stored}),
      unconfirmed: [],
    }));

    mount({clients: {apply, settings: () => settings({speedLimit: stored})}});
    await settle();

    if (open) {
      speedCheckbox().click();
      await settle();
    }

    if (action === 'untick') {
      asymmetricCheckbox().click();
      await settle();
      expect(inputByField(fieldByLabel('Download & Upload')).value).toBe('10');
    } else {
      setInput(inputByField(fieldByLabel(field)), value);
      await settle();
    }

    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'speed-limit', limit}]);
  });

  it('sends only the schedule member when the schedule changes', async () => {
    const schedules = [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: 'Day'}];

    for (
      const [stored, chosen, expected] of [
        ['schedule0', 'schedule1', {kind: 'limited', schedule: 'schedule1'}],
        ['schedule0', '', {kind: 'limited', schedule: null}],
        ['schedule9', 'schedule0', {kind: 'limited', schedule: 'schedule0'}],
      ] as const
    ) {
      const apply = vi.fn((): ClientApplyResult => ({
        kind: 'written',
        settings: settings({speedLimit: {...TWO_RATES, schedule: stored}}),
        unconfirmed: [],
      }));

      mount({
        clients: {
          apply,
          settings: () => settings({speedLimit: {...TWO_RATES, schedule: stored}, schedules}),
        },
      });
      await settle();

      const schedule = speedSchedule();

      if (stored === 'schedule9') {
        expect(optionTexts(schedule)).toEqual(['Always', 'Night (schedule0)', 'Day (schedule1)', 'schedule9']);
        expect(schedule.value).toBe('schedule9');
      }

      setSelect(schedule, chosen);
      await settle();
      button('Save').click();
      await settle();

      expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'speed-limit', limit: expected}]);
    }
  });

  it('returns a picked schedule to the stored one when it leaves the settings', async () => {
    const apply = vi.fn((): ClientApplyResult => {
      throw new ClientWriteError(
        'INVALID',
        'The client changes are invalid.',
        {
          issues: [{change: 0, code: 'UNKNOWN_SCHEDULE'}],
          settings: settings({
            schedules: [{id: 'schedule0', label: 'Night'}],
            speedLimit: {...TWO_RATES, schedule: 'schedule0'},
          }),
        },
      );
    });

    mount({
      clients: {
        apply,
        settings: () =>
          settings({
            schedules: [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: 'Day'}],
            speedLimit: {...TWO_RATES, schedule: 'schedule0'},
          }),
      },
    });
    await settle();
    setSelect(speedSchedule(), 'schedule1');
    await settle();
    button('Save').click();
    await settle();

    expect(optionTexts(speedSchedule())).toEqual(['Always', 'Night (schedule0)']);
    expect(speedSchedule().value).toBe('schedule0');
    expect(saveAriaDisabled()).toBe('true');
  });

  it('writes the whole limit with its chosen schedule when the stored limit is unknown', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({speedLimit: plain(8000)}),
      unconfirmed: [],
    }));

    mount({
      clients: {
        apply,
        settings: () => settings({speedLimit: null, schedules: [{id: 'schedule0', label: 'Night'}]}),
      },
    });
    await settle();
    speedCheckbox().click();
    await settle();
    setInput(inputByField(fieldByLabel('Download & Upload')), '8');
    setSelect(speedSchedule(), 'schedule0');
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(
      MAC,
      [{
        kind: 'speed-limit',
        limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: 'schedule0'},
      }],
    );
  });

  it('sends nothing after ticking and unticking either box or choosing the stored schedule back', async () => {
    const apply = vi.fn((): ClientApplyResult => ({kind: 'unchanged'}));

    mount({clients: {apply, settings: () => settings({speedLimit: TWO_RATES})}});
    await settle();
    speedCheckbox().click();
    await settle();
    speedCheckbox().click();
    await settle();

    expect(inputByField(fieldByLabel('Download')).value).toBe('10');
    expect(inputByField(fieldByLabel('Upload')).value).toBe('5');
    expect(asymmetricCheckbox().checked).toBe(true);
    expect(saveAriaDisabled()).toBe('true');

    asymmetricCheckbox().click();
    await settle();
    asymmetricCheckbox().click();
    await settle();
    expect(inputByField(fieldByLabel('Download')).value).toBe('10');
    expect(inputByField(fieldByLabel('Upload')).value).toBe('5');
    expect(saveAriaDisabled()).toBe('true');

    mount({clients: {apply, settings: () => settings({speedLimit: plain(5000)})}});
    await settle();
    asymmetricCheckbox().click();
    await settle();
    asymmetricCheckbox().click();
    await settle();
    expect(inputByField(fieldByLabel('Download & Upload')).value).toBe('5');
    expect(saveAriaDisabled()).toBe('true');

    mount({
      clients: {
        apply,
        settings: () =>
          settings({speedLimit: {...TWO_RATES, schedule: 'schedule0'},
            schedules: [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: 'Day'}]}),
      },
    });
    await settle();

    const schedule = speedSchedule();

    setSelect(schedule, 'schedule1');
    await settle();
    setSelect(schedule, 'schedule0');
    await settle();
    expect(saveAriaDisabled()).toBe('true');
  });

  it('keeps Save off when an unknown limit is ticked without a rate until the box is unticked', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: 'Client B', speedLimit: null}),
      unconfirmed: [],
    }));

    mount({
      clients: {
        apply,
        settings: () => settings({speedLimit: null, schedules: [{id: 'schedule0', label: 'Night'}]}),
      },
    });
    await settle();
    speedCheckbox().click();
    await settle();
    setSelect(speedSchedule(), 'schedule0');
    setInput(inputByField(fieldByLabel('Name')), 'Client B');
    await settle();
    expect(saveAriaDisabled()).toBe('true');
    button('Save').click();
    await settle();
    expect(apply).not.toHaveBeenCalled();

    speedCheckbox().click();
    await settle();
    expect(saveAriaDisabled()).toBeNull();
    button('Save').click();
    await settle();
    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'name', name: 'Client B'}]);
  });

  it.each(
    [
      [{policyIds: ['Policy0']}, 'policy:Policy0', {kind: 'policy', id: 'Policy0'}],
      [{}, 'deny', {kind: 'deny'}],
      [{}, 'permit', {kind: 'permit'}],
      [{schedules: [{id: 'schedule0', label: null}]}, 'schedule', {kind: 'schedule', id: 'schedule0'}],
      [{access: {kind: 'deny'}}, 'conform', {kind: 'conform'}],
    ] as const,
  )('sends the chosen access choice with %j', async (overrides, choice, expected) => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({access: expected}),
      unconfirmed: [],
    }));

    mount({
      clients: {
        apply,
        settings: () => settings({access: {kind: 'conform'}, ...overrides}),
      },
    });
    await settle();
    setSelect(selectByLabel('Internet access'), choice);
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'access', access: expected}]);
  });
});

describe('access and speed validation and results', () => {
  it('keeps Save off on T9 and T20, shows no error before typing or leaving, and saves on Enter', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({speedLimit: plain(64)}),
      unconfirmed: [],
    }));

    mount({clients: {apply}});
    await settle();
    speedCheckbox().click();
    await settle();
    expect(speedInput().value).toBe('');
    expect(fieldError(speedField())).toBe('');
    expect(saveAriaDisabled()).toBe('true');

    speedInput().dispatchEvent(new Event('focusout', {bubbles: true}));
    await settle();
    expect(fieldError(speedField())).toBe(SPEED_RANGE);
    expect(saveAriaDisabled()).toBe('true');

    setInput(speedInput(), '0.063');
    await settle();
    expect(saveAriaDisabled()).toBe('true');
    setInput(speedInput(), '1.2345');
    await settle();
    expect(fieldError(speedField())).toBe(SPEED_DECIMALS);
    expect(saveAriaDisabled()).toBe('true');

    setInput(speedInput(), '0,064');
    await settle();
    expect(saveAriaDisabled()).toBeNull();
    speedInput().dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    await settle();
    expect(apply).toHaveBeenCalledWith(
      MAC,
      [{kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 64, uploadKbps: 64, schedule: null}}],
    );
  });

  it('locks the access and speed controls while saving', async () => {
    let resolveApply: (value: ClientApplyResult) => void = () => {};
    const pending = new Promise<ClientApplyResult>((resolve) => {
      resolveApply = resolve;
    });
    const apply = vi.fn(() => pending);

    mount({
      clients: {
        apply,
        settings: () => settings({schedules: [{id: 'schedule0', label: 'Night'}]}),
      },
    });
    await settle();
    setSelect(selectByLabel('Internet access'), 'deny');
    setSelect(selectByLabel('Traffic priority'), '3');
    speedCheckbox().click();
    await settle();
    setInput(speedInput(), '1.5');
    asymmetricCheckbox().click();
    await settle();
    button('Save').click();
    await settle();

    expect(selectByLabel('Internet access').disabled).toBe(true);
    expect(selectByLabel('Traffic priority').disabled).toBe(true);
    expect(selectByLabel('Schedule').disabled).toBe(true);
    expect(speedCheckbox().disabled).toBe(true);
    expect(asymmetricCheckbox().disabled).toBe(true);
    expect(inputByField(fieldByLabel('Download')).readonly).toBe(true);
    expect(inputByField(fieldByLabel('Upload')).readonly).toBe(true);

    resolveApply({kind: 'written', settings: settings(), unconfirmed: []});
    await settle();
  });

  it('shows a partial refusal and keeps every typed value', async () => {
    const apply = vi.fn(() =>
      refuse(
        'access refused',
        settings({access: {kind: 'permit'}, priority: 3, speedLimit: plain(1500)}),
      )
    );

    mount({clients: {apply}});
    await settle();
    setSelect(selectByLabel('Internet access'), 'deny');
    setSelect(selectByLabel('Traffic priority'), '3');
    speedCheckbox().click();
    await settle();
    setInput(speedInput(), '1,5');
    await settle();
    button('Save').click();
    await settle();

    expect(host.textContent).toContain('Some settings could not be saved. access refused');
    expect(saved).not.toHaveBeenCalled();
    expect(selectByLabel('Internet access').value).toBe('deny');
    expect(selectByLabel('Traffic priority').value).toBe('3');
    expect(speedInput().value).toBe('1,5');
  });

  it('keeps typed speed members and lets unmodified ones follow what the device kept after a refusal', async () => {
    const schedules = [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: 'Day'}];
    const apply = vi.fn(() =>
      refuse(
        'schedule refused',
        settings({
          schedules,
          speedLimit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 4000, schedule: 'schedule0'},
        }),
      )
    );

    mount({clients: {apply, settings: () => settings({schedules, speedLimit: {...TWO_RATES, schedule: 'schedule0'}})}});
    await settle();
    setInput(inputByField(fieldByLabel('Download')), '8');
    setSelect(speedSchedule(), 'schedule1');
    await settle();
    button('Save').click();
    await settle();

    expect(inputByField(fieldByLabel('Download')).value).toBe('8');
    expect(inputByField(fieldByLabel('Upload')).value).toBe('4');
    expect(speedSchedule().value).toBe('schedule1');
    expect(asymmetricCheckbox().checked).toBe(true);
  });

  it('lets the Asymmetric box follow the device after a refusal', async () => {
    const apply = vi.fn(() => refuse('limit refused', settings({speedLimit: plain(10000)})));

    mount({clients: {apply, settings: () => settings({speedLimit: TWO_RATES})}});
    await settle();
    setInput(inputByField(fieldByLabel('Download')), '8');
    await settle();
    button('Save').click();
    await settle();

    expect(asymmetricCheckbox().checked).toBe(false);
    expect(inputByField(fieldByLabel('Download & Upload')).value).toBe('8');
  });
});

describe('unregistered and clearing names', () => {
  it('opens the section at once when a name is typed, showing default policy, priority 6 and no limit, and writes the name first', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: 'New Client'}),
      unconfirmed: [],
    }));

    mount({
      clients: {
        apply,
        settings: () =>
          settings({
            name: null,
            access: {kind: 'conform'},
            priority: null,
            speedLimit: null,
          }),
      },
    });
    await settle();
    expect(host.textContent).toContain('Give the client a name to set access and speed.');
    expect(host.querySelectorAll('.client-access mndw-select')).toHaveLength(0);

    setInput(inputByField(fieldByLabel('Name')), 'New Client');
    await settle();
    expect(host.querySelectorAll('.client-access mndw-select')).toHaveLength(2);
    expect(selectByLabel('Internet access').value).toBe('permit');
    expect(selectByLabel('Traffic priority').value).toBe('6');
    expect(speedCheckbox().checked).toBe(false);
    expect(speedCheckbox().indeterminate).toBe(false);

    setSelect(selectByLabel('Internet access'), 'deny');
    setSelect(selectByLabel('Traffic priority'), '2');
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(
      MAC,
      [
        {kind: 'name', name: 'New Client'},
        {kind: 'access', access: {kind: 'deny'}},
        {kind: 'priority', priority: 2},
      ],
    );
  });

  it('always sends a hand-picked access for a client without a stored name, Default policy and As the segment too', async () => {
    for (const choice of ['permit', 'conform'] as const) {
      const apply = vi.fn((): ClientApplyResult => ({
        kind: 'written',
        settings: settings({name: 'New Client', access: {kind: choice}}),
        unconfirmed: [],
      }));

      mount({
        clients: {
          apply,
          settings: () => settings({name: null, access: {kind: 'conform'}}),
        },
      });
      await settle();
      setInput(inputByField(fieldByLabel('Name')), 'New Client');
      await settle();
      setSelect(selectByLabel('Internet access'), 'deny');
      await settle();
      setSelect(selectByLabel('Internet access'), choice);
      await settle();
      button('Save').click();
      await settle();

      expect(apply).toHaveBeenCalledWith(
        MAC,
        [
          {kind: 'name', name: 'New Client'},
          {kind: 'access', access: {kind: choice}},
        ],
      );
    }
  });

  it('does not keep a hand-picked access as a change after the first save accepted name and access but refused speed', async () => {
    let calls = 0;
    const apply = vi.fn((): ClientApplyResult => {
      calls += 1;

      if (calls === 1) {
        refuse(
          'speed refused',
          settings({name: 'New Client', access: {kind: 'permit'}, speedLimit: {kind: 'none'}}),
          2,
        );
      }

      return {kind: 'written', settings: settings({name: 'New Client', speedLimit: plain(1500)}), unconfirmed: []};
    });

    mount({
      clients: {
        apply,
        settings: () => settings({name: null, access: {kind: 'conform'}}),
      },
    });
    await settle();
    setInput(inputByField(fieldByLabel('Name')), 'New Client');
    await settle();
    setSelect(selectByLabel('Internet access'), 'deny');
    await settle();
    setSelect(selectByLabel('Internet access'), 'permit');
    await settle();
    speedCheckbox().click();
    await settle();
    setInput(speedInput(), '1,5');
    await settle();
    button('Save').click();
    await settle();

    expect(saveAriaDisabled()).toBeNull();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenNthCalledWith(
      2,
      MAC,
      [{kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 1500, uploadKbps: 1500, schedule: null}}],
    );
    expect(saved).toHaveBeenCalledOnce();
  });

  it('keeps a hand-picked access as a change when the first save accepted the name and refused the access', async () => {
    let calls = 0;
    const apply = vi.fn((): ClientApplyResult => {
      calls += 1;

      if (calls === 1) {
        refuse(
          'access refused',
          settings({name: 'New Client', access: {kind: 'conform'}, speedLimit: {kind: 'none'}}),
          1,
        );
      }

      return {kind: 'written', settings: settings({name: 'New Client', access: {kind: 'permit'}}), unconfirmed: []};
    });

    mount({
      clients: {
        apply,
        settings: () => settings({name: null, access: {kind: 'conform'}}),
      },
    });
    await settle();
    setInput(inputByField(fieldByLabel('Name')), 'New Client');
    await settle();
    setSelect(selectByLabel('Internet access'), 'deny');
    await settle();
    setSelect(selectByLabel('Internet access'), 'permit');
    await settle();
    button('Save').click();
    await settle();

    expect(saveAriaDisabled()).toBeNull();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenNthCalledWith(2, MAC, [{kind: 'access', access: {kind: 'permit'}}]);
    expect(saved).toHaveBeenCalledOnce();
  });

  it('asks before clearing a name and sends no hidden access or speed change', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: null}),
      unconfirmed: [],
    }));

    mount({clients: {apply}});
    await settle();
    setSelect(selectByLabel('Traffic priority'), '3');
    await settle();
    setInput(inputByField(fieldByLabel('Name')), '');
    await settle();

    expect(host.textContent).toContain('Give the client a name to set access and speed.');
    expect(host.querySelectorAll('.client-access mndw-select')).toHaveLength(0);
    button('Save').click();
    await settle();

    expect(confirm).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'name', name: null}]);
  });

  it('shows the fixed address field empty after a name removal released it', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: null, fixedIp: null}),
      unconfirmed: [],
    }));

    mount({clients: {apply, settings: () => settings({fixedIp: '192.168.1.50'})}});
    await settle();
    expect(inputByField(fieldByLabel('Fixed IP address')).value).toBe('192.168.1.50');
    setInput(inputByField(fieldByLabel('Name')), '');
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'name', name: null}]);
    expect(inputByField(fieldByLabel('Fixed IP address')).value).toBe('');
  });

  it('does not call a refused save of a client without a name a partial save', async () => {
    const apply = vi.fn(() => refuse('name refused', settings({name: null})));

    mount({clients: {apply, settings: () => settings({name: null, access: {kind: 'conform'}})}});
    await settle();
    setInput(inputByField(fieldByLabel('Name')), 'New Client');
    await settle();
    button('Save').click();
    await settle();

    expect(host.textContent).toContain('Could not save client settings.');
    expect(host.textContent).not.toContain('Some settings could not be saved.');
    expect(saved).not.toHaveBeenCalled();
  });

  it.each([
    {
      removed: 'address',
      message: 'address still fixed',
      next: settings({name: null, fixedIp: '192.168.1.50'}),
      ipValue: '192.168.1.50',
    },
    {
      removed: 'name',
      message: 'name refused',
      next: settings({name: 'Client A', fixedIp: null}),
      ipValue: '',
    },
  ])('says a part was saved when a refused change still removed the $removed', async ({message, next, ipValue}) => {
    const apply = vi.fn(() => refuse(message, next));

    mount({clients: {apply, settings: () => settings({fixedIp: '192.168.1.50'})}});
    await settle();
    setInput(inputByField(fieldByLabel('Name')), '');
    await settle();
    button('Save').click();
    await settle();

    expect(host.textContent).toContain(`Some settings could not be saved. ${message}`);
    expect(host.textContent).not.toContain('Could not save client settings.');
    expect(saved).not.toHaveBeenCalled();
    expect(inputByField(fieldByLabel('Name')).value).toBe('');
    expect(inputByField(fieldByLabel('Fixed IP address')).value).toBe(ipValue);
  });
});

describe('policies', () => {
  it('names the segment policy in the As the segment option', async () => {
    const cases = [
      {choice: {kind: 'permit'} as const, label: 'Default policy'},
      {choice: {kind: 'deny'} as const, label: 'No internet'},
      {choice: {kind: 'policy', id: 'Policy0'} as const, label: 'Work'},
    ];

    for (const entry of cases) {
      mount({
        clients: {snapshot: snapshotWithSegment('Bridge0'), settings: () => settings({policyIds: ['Policy0']})},
        policies: policySnapshot({segments: [{segment: 'Bridge0', choice: entry.choice}]}),
      });
      await settle();
      expect(optionTexts(selectByLabel('Internet access'))).toContain(`As the segment (${entry.label})`);
    }
  });

  it('uses policies that arrive after opening', async () => {
    mount({clients: {snapshot: snapshotWithSegment('Bridge0')}, policies: null});
    await settle();
    expect(optionTexts(selectByLabel('Internet access'))).toContain('As the segment');

    fixture?.policies?.setSnapshot(policySnapshot({
      segments: [{segment: 'Bridge0', choice: {kind: 'deny'}}],
    }));
    await settle();
    expect(optionTexts(selectByLabel('Internet access'))).toContain('As the segment (No internet)');
  });

  it('locks access and drops a picked value when policies arrive with unusable hosts', async () => {
    mount({clients: {snapshot: snapshotWithSegment('Bridge0')}, policies: null});
    await settle();
    setSelect(selectByLabel('Internet access'), 'deny');
    await settle();
    expect(saveAriaDisabled()).toBeNull();

    fixture?.policies?.setSnapshot(policySnapshot({
      issues: [{section: 'hosts', path: 'show sc ip hotspot host', index: 0}],
    }));
    await settle();

    expect(selectByLabel('Internet access').disabled).toBe(true);
    expect(selectByLabel('Internet access').value).toBe('permit');
    expect(fieldByLabel('Internet access').hint).toBe(ACCESS_HINT);
    expect(saveAriaDisabled()).toBe('true');
  });

  it('drops a picked access when a refused save leaves it unknown', async () => {
    const apply = vi.fn(() => refuse('denied', settings({access: null})));

    mount({
      clients: {
        apply,
        settings: () => settings({access: {kind: 'policy', id: 'Policy0'}, policyIds: ['Policy0']}),
      },
    });
    await settle();
    setSelect(selectByLabel('Internet access'), 'deny');
    await settle();
    button('Save').click();
    await settle();

    expect(selectByLabel('Internet access').disabled).toBe(true);
    expect(selectByLabel('Internet access').value).toBe('');
    expect(fieldByLabel('Internet access').hint).toBe(ACCESS_HINT);
    expect(saveAriaDisabled()).toBe('true');
  });

  it('hides the limit when a refused save leaves it unknown and sends nothing more', async () => {
    const apply = vi.fn(() => refuse('no such schedule', settings({speedLimit: null})));

    mount({clients: {apply, settings: () => settings({speedLimit: TWO_RATES})}});
    await settle();
    setInput(speedInput(), '8');
    await settle();
    button('Save').click();
    await settle();

    expect(speedCheckbox().indeterminate).toBe(true);
    expect(host.querySelector('.client-access__speed mndw-input')).toBeNull();
    expect(saveAriaDisabled()).toBe('true');
  });

  it('replaces a limit that was not read, whole, for a client without a name', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: 'New Client', speedLimit: plain(8000)}),
      unconfirmed: [],
    }));

    mount({clients: {apply, settings: () => settings({name: null, speedLimit: null})}});
    await settle();
    setInput(inputByField(fieldByLabel('Name')), 'New Client');
    await settle();
    speedCheckbox().click();
    await settle();
    setInput(speedInput(), '8');
    await settle();
    button('Save').click();
    await settle();

    expect(apply).toHaveBeenCalledWith(
      MAC,
      expect.arrayContaining([
        {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: null}},
      ]),
    );
  });

  it('drops a picked policy the new settings no longer offer', async () => {
    const apply = vi.fn(() => refuse('gone', settings({access: {kind: 'permit'}, policyIds: []})));

    mount({
      clients: {
        apply,
        settings: () => settings({access: {kind: 'permit'}, policyIds: ['Policy0']}),
      },
    });
    await settle();
    setSelect(selectByLabel('Internet access'), 'policy:Policy0');
    await settle();
    button('Save').click();
    await settle();

    expect(selectByLabel('Internet access').value).toBe('permit');
    expect(saveAriaDisabled()).toBe('true');
  });
});

describe('older host', () => {
  it('shows the slice 11 dialog without the section when priorities are missing', async () => {
    const apply = vi.fn((): ClientApplyResult => ({
      kind: 'written',
      settings: settings({name: 'Client B'}),
      unconfirmed: [],
    }));
    const without = (clients: PluginClients): PluginClients => {
      const next = {...clients} as Record<string, unknown>;

      Reflect.deleteProperty(next, 'priorities');

      return next as unknown as PluginClients;
    };

    mount({clients: {apply}, wrap: without});
    await settle();

    expect(host.querySelector('.client-access')).toBeNull();
    expect(host.textContent).not.toContain('Access and speed');
    expect(warn).not.toHaveBeenCalled();
    setInput(inputByField(fieldByLabel('Name')), 'Client B');
    await settle();
    button('Save').click();
    await settle();
    expect(apply).toHaveBeenCalledWith(MAC, [{kind: 'name', name: 'Client B'}]);
  });
});
