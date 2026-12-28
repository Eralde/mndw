// @vitest-environment happy-dom
import {
  type ClientAccessOption,
  type ClientAccessOptionsInput,
  type ClientIssue,
  type ClientSettings,
  type ClientSpeedLimit,
  type ClientSpeedLimitRange,
  type PluginClients,
  type Translator,
} from '@mndw/sdk';
import {
  type TestClientsOptions,
  type TestPluginContext,
  createTestI18n,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import {type App as VueApp, createApp, nextTick, reactive} from 'vue';
import {afterEach, describe, expect, it, vi} from 'vitest';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import ClientAccessSection from './ClientAccessSection.vue';
import {accessDraftOf, priorityDraftOf, speedDraftOf} from './client-access.js';

const MAC = '02:7d:4a:91:c3:43';
const plain = (kbps: number): ClientSpeedLimit => ({kind: 'limited', downloadKbps: kbps, uploadKbps: kbps,
  schedule: null});

const ACCESS_HINT =
  'The device stores this client\'s access in a form this page does not support. Change it in the device\'s web interface.';
const NO_SCHEDULES = 'No schedules yet. Create one in the device\'s web interface.';
const SPEED_RANGE = 'Enter a speed from 0.064 to 2500 Mbit/s.';
const SPEED_DECIMALS = 'Use at most three decimal places.';

type MndwInputHost = HTMLElement & {value: string; readonly: boolean};
type MndwSelectHost = HTMLElement & {value: string; disabled: boolean};
type MndwCheckboxHost = HTMLElement & {checked: boolean; indeterminate: boolean; disabled: boolean};
type MndwFieldHost = HTMLElement & {label: string; hint: string; error: string; updateComplete: Promise<unknown>};
type MndwOptionHost = HTMLElement & {value: string; disabled: boolean};

interface MountOptions {
  settings?: Partial<ClientSettings>;
  clients?: TestClientsOptions;
  segmentPolicyLabel?: string | null;
  translator?: Translator;
  range?: ClientSpeedLimitRange;
  registered?: boolean;
  locked?: boolean;
  drafts?: Record<string, string>;
}

let host: HTMLElement;
let fixture: TestPluginContext | undefined;
let app: VueApp | null = null;
let drafts: Record<string, string>;
let onChange: ReturnType<typeof vi.fn<(field: string, value: string) => void>>;

function settings(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: MAC,
    name: 'Client A',
    fixedIp: null,
    lanNetworks: [],
    wifi: null,
    readAt: 1,
    access: {kind: 'permit'},
    storedSchedule: null,
    priority: 6,
    speedLimit: {kind: 'none'},
    schedules: [],
    policyIds: [],
    ...overrides,
  };
}

function accessOptionsFor(value: ClientSettings, input?: ClientAccessOptionsInput): readonly ClientAccessOption[] {
  const blocked = value.access === null;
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

  const value = settings(options.settings);
  const translator = options.translator ?? createTestI18n(enCatalog);

  fixture = createTestPluginContext({
    device: {domain: {clients: {accessOptions: accessOptionsFor, ...options.clients}}},
  });

  const source = fixture.clients?.source as PluginClients;
  const clients = options.range === undefined ? source : {...source, speedLimitRange: options.range};

  drafts = reactive<Record<string, string>>({
    'access': accessDraftOf(value),
    'priority': priorityDraftOf(value),
    'speed-limit': speedDraftOf(value, translator),
    ...(options.drafts ?? {}),
  });
  onChange = vi.fn((field: string, next: string) => {
    drafts[field] = next;
  });
  app = createApp(
    ClientAccessSection,
    {
      clients,
      settings: value,
      drafts,
      policies: null,
      segmentPolicyLabel: options.segmentPolicyLabel ?? null,
      translator,
      busy: false,
      locked: options.locked ?? false,
      registered: options.registered ?? true,
      issueFor: (): ClientIssue | undefined => undefined,
      setDraft: onChange,
      onEnter: vi.fn(),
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

function fieldByLabel(label: string): MndwFieldHost {
  const found = [...host.querySelectorAll<MndwFieldHost>('mndw-field')].find((field) => field.label === label);

  if (found === undefined) {
    throw new Error(`no field: ${label}`);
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

function optionTexts(select: MndwSelectHost): string[] {
  return [...select.querySelectorAll('mndw-option')].map((option) => option.textContent?.trim() ?? '');
}

function optionValues(select: MndwSelectHost): string[] {
  return [...select.querySelectorAll<MndwOptionHost>('mndw-option')].map((option) => option.value);
}

function speedCheckbox(): MndwCheckboxHost {
  const found = host.querySelector<MndwCheckboxHost>('.client-access__speed mndw-checkbox');

  if (found === null) {
    throw new Error('no speed checkbox');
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

function setSelect(select: MndwSelectHost, value: string): void {
  select.value = value;

  select.dispatchEvent(new Event('change', {bubbles: true}));
}

function setInput(input: MndwInputHost, value: string): void {
  input.value = value;

  input.dispatchEvent(new Event('input', {bubbles: true}));
}

afterEach(cleanup);

describe('access', () => {
  it('renders access choices in accessOptions order with the accepted labels', async () => {
    mount({settings: {policyIds: ['Policy0']}, segmentPolicyLabel: 'Work'});
    await settle();

    const access = selectByLabel('Internet access');

    expect(optionTexts(access)).toEqual([
      'As the segment (Work)',
      'Default policy',
      'By schedule',
      'No internet',
      'Policy0',
    ]);
    expect(access.value).toBe('permit');
  });

  it('shows the schedule select while By schedule is chosen, offers the client own schedule and changes it', async () => {
    mount({
      settings: {
        access: {kind: 'permit'},
        storedSchedule: 'schedule1',
        schedules: [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: null}],
      },
    });
    await settle();
    setSelect(selectByLabel('Internet access'), 'schedule');
    await settle();

    expect(onChange).toHaveBeenCalledWith('access', 'schedule:schedule1');
    expect(optionTexts(selectByLabel('Schedule'))).toEqual(['Night (schedule0)', 'schedule1']);
    expect(selectByLabel('Schedule').value).toBe('schedule1');

    setSelect(selectByLabel('Schedule'), 'schedule0');
    await settle();
    expect(onChange).toHaveBeenLastCalledWith('access', 'schedule:schedule0');
  });

  it('disables By schedule with the T4 hint when the device has no schedules, tied to the select', async () => {
    mount({settings: {access: {kind: 'permit'}, schedules: []}});
    await settle();

    const access = selectByLabel('Internet access');
    const scheduleOption = [...access.querySelectorAll<MndwOptionHost>('mndw-option')]
      .find((option) => option.textContent?.trim() === 'By schedule');

    expect(scheduleOption?.disabled).toBe(true);
    expect(fieldByLabel('Internet access').hint).toBe(NO_SCHEDULES);
    expect(access.getAttribute('aria-describedby'))
      .toContain(fieldByLabel('Internet access').querySelector('.mndw-field__hint')?.id ?? '');
    expect(host.querySelectorAll('mndw-select')).toHaveLength(2);
  });

  it('disables the access select with the T11 hint when locked, keeps priority and speed editable, and locks schedule', async () => {
    mount({settings: {access: {kind: 'permit'}, schedules: []}, locked: true});
    await settle();

    const access = selectByLabel('Internet access');

    expect(access.disabled).toBe(true);
    expect(fieldByLabel('Internet access').hint).toBe(ACCESS_HINT);
    expect(selectByLabel('Traffic priority').disabled).toBe(false);
    expect(speedCheckbox().disabled).toBe(false);

    mount({settings: {access: {kind: 'schedule', id: 'schedule0'}, schedules: [{id: 'schedule0', label: null}]},
      locked: true});
    await settle();

    expect(selectByLabel('Internet access').disabled).toBe(true);
    expect(selectByLabel('Schedule').disabled).toBe(true);
    expect(fieldByLabel('Internet access').hint).toBe(ACCESS_HINT);
  });
});

describe('priority', () => {
  it('lists the seven native levels in order with 6 selected, and shows unknown as no level', async () => {
    mount({settings: {priority: 6}});
    await settle();

    const priority = selectByLabel('Traffic priority');

    expect(optionValues(priority)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(optionTexts(priority)).toEqual([
      'Top',
      'Critical',
      'High',
      'Medium-high',
      'Medium',
      'Normal (Default)',
      'Low',
    ]);
    expect(priority.value).toBe('6');

    mount({settings: {priority: null}});
    await settle();
    expect(selectByLabel('Traffic priority').value).toBe('');
    expect(optionValues(selectByLabel('Traffic priority'))).not.toContain('');
  });
});

describe('speed limit', () => {
  it('shows the download rate, and no hint that both directions are limited when the upload rate is another one', async () => {
    mount({settings: {speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null}}});
    await settle();

    expect(speedInput().value).toBe('10');
    expect(speedField().hint).toBe('');
  });

  it('shows 1111000 as 1111, 0 unchecked, unknown indeterminate, and restores the stored rate after unticking', async () => {
    mount({settings: {speedLimit: plain(1111000)}});
    await settle();

    expect(speedCheckbox().checked).toBe(true);
    expect(speedInput().value).toBe('1111');
    expect(speedInput().getAttribute('aria-label')).toBe('Limit speed');
    expect(speedField().hint).toBe('Limits both download and upload.');
    expect(host.textContent).toContain('Mbit/s');

    speedCheckbox().click();
    await settle();
    speedCheckbox().click();
    await settle();
    expect(speedInput().value).toBe('1111');

    mount({settings: {speedLimit: {kind: 'none'}}});
    await settle();
    expect(speedCheckbox().checked).toBe(false);
    expect(speedCheckbox().indeterminate).toBe(false);
    expect(host.querySelector('.client-access__speed mndw-input')).toBeNull();

    mount({settings: {speedLimit: null}});
    await settle();
    expect(speedCheckbox().checked).toBe(false);
    expect(speedCheckbox().indeterminate).toBe(true);
    expect(host.querySelector('.client-access__speed mndw-input')).toBeNull();
  });

  it.each([
    ['0.063', SPEED_RANGE],
    ['2500.001', SPEED_RANGE],
    ['abc', SPEED_RANGE],
    ['1.2345', SPEED_DECIMALS],
    ['1,2345', SPEED_DECIMALS],
    ['0,064', ''],
    ['1,5', ''],
    ['2500', ''],
  ])('validates a whole kbit/s speed with comma or point: %s', async (text, message) => {
    mount({settings: {speedLimit: {kind: 'none'}}});
    await settle();
    speedCheckbox().click();
    await settle();

    const input = speedInput();

    expect(input.value).toBe('');
    expect(fieldError(speedField())).toBe('');

    input.dispatchEvent(new Event('focusout', {bubbles: true}));
    await settle();
    expect(fieldError(speedField())).toBe(SPEED_RANGE);

    setInput(input, text);
    await settle();
    expect(fieldError(speedField())).toBe(message);
    expect(input.getAttribute('aria-invalid')).toBe(message === '' ? null : 'true');

    if (message !== '') {
      expect(input.getAttribute('aria-describedby')).toContain(
        speedField().querySelector('.mndw-field__error')?.id ?? '',
      );
    }
  });

  it('uses the locale decimal comma and T9 numbers without grouping', async () => {
    const translator = createTestI18n(ruCatalog, 'ru');

    mount({settings: {speedLimit: plain(1500)}, translator});
    await settle();
    expect(speedInput().value).toBe('1,5');

    mount({settings: {speedLimit: {kind: 'none'}}, translator});
    await settle();
    speedCheckbox().click();
    await settle();
    setInput(speedInput(), '0');
    await settle();
    expect(fieldError(speedField())).toBe('Введите скорость от 0,064 до 2500 Мбит/с.');
  });

  it('uses the range the host gives', async () => {
    mount({
      settings: {speedLimit: {kind: 'none'}},
      drafts: {'speed-limit': 'on:0.08'},
      range: {minKbps: 100, maxKbps: 200},
    });
    await settle();
    speedInput().dispatchEvent(new Event('focusout', {bubbles: true}));
    await settle();

    expect(fieldError(speedField())).toBe('Enter a speed from 0.1 to 0.2 Mbit/s.');
  });
});

describe('unregistered client', () => {
  it('shows the accepted note instead of the access and speed controls', async () => {
    mount({registered: false});
    await settle();

    expect(host.textContent).toContain('Give the client a name to set access and speed.');
    expect(host.querySelectorAll('mndw-select')).toHaveLength(0);
    expect(host.querySelectorAll('mndw-checkbox')).toHaveLength(0);
  });
});
