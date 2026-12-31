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
import {accessDraftOf, priorityDraftOf, storedSpeedDrafts} from './client-access.js';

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
  issue?: ClientIssue;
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
    access: accessDraftOf(value),
    priority: priorityDraftOf(value),
    ...storedSpeedDrafts(value, translator),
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
      issueFor: (): ClientIssue | undefined => options.issue,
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

function inputByLabel(label: string): MndwInputHost {
  const found = fieldByLabel(label).querySelector<MndwInputHost>('mndw-input');

  if (found === null) {
    throw new Error(`no input in field: ${label}`);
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
  it('shows one Download & Upload field for equal rates, none for no limit, and indeterminate for unknown', async () => {
    mount({settings: {speedLimit: plain(1111000)}});
    await settle();
    expect(speedCheckbox().checked).toBe(true);
    expect(speedCheckbox().indeterminate).toBe(false);
    expect(inputByLabel('Download & Upload').value).toBe('1111');
    expect(asymmetricCheckbox().checked).toBe(false);
    expect(host.querySelectorAll('.client-access__speed mndw-input')).toHaveLength(1);
    expect(host.textContent).toContain('Mbit/s');

    speedCheckbox().click();
    await settle();
    expect(host.querySelector('.client-access__speed mndw-input')).toBeNull();
    expect(host.querySelectorAll('.client-access__speed mndw-checkbox')).toHaveLength(1);
    speedCheckbox().click();
    await settle();
    expect(inputByLabel('Download & Upload').value).toBe('1111');

    mount({settings: {speedLimit: {kind: 'none'}}});
    await settle();
    expect(speedCheckbox().checked).toBe(false);
    expect(host.querySelector('.client-access__speed mndw-input')).toBeNull();
    speedCheckbox().click();
    await settle();
    expect(inputByLabel('Download & Upload').value).toBe('');

    mount({settings: {speedLimit: null}});
    await settle();
    expect(speedCheckbox().checked).toBe(false);
    expect(speedCheckbox().indeterminate).toBe(true);
    expect(host.querySelector('.client-access__speed mndw-input')).toBeNull();
    expect(host.querySelectorAll('.client-access__speed mndw-checkbox')).toHaveLength(1);
  });

  it('opens unequal rates with download first and Asymmetric ticked', async () => {
    mount({settings: {speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null}}});
    await settle();

    const group = groupByLabel('Limit speed');
    const fields = [...group.querySelectorAll<MndwFieldHost>('mndw-field')];

    expect(fields.map((field) => field.label)).toEqual(['Download', 'Upload']);
    expect(fields.map((field) => field.querySelector<MndwInputHost>('mndw-input')?.value)).toEqual(['10', '5']);
    expect(asymmetricCheckbox().checked).toBe(true);
    expect(group.querySelector('[aria-label="Download & Upload"]')).toBeNull();
    expect(group.classList.contains('mndw-subfields')).toBe(true);
  });

  it('copies the present value on ticking Asymmetric and makes upload equal download on unticking', async () => {
    mount({settings: {speedLimit: plain(5000)}});
    await settle();

    asymmetricCheckbox().click();
    await settle();
    expect(asymmetricCheckbox().checked).toBe(true);
    expect(inputByLabel('Download').value).toBe('5');
    expect(inputByLabel('Upload').value).toBe('5');

    setInput(inputByLabel('Upload'), '2');
    await settle();
    expect(inputByLabel('Upload').value).toBe('2');

    asymmetricCheckbox().click();
    await settle();
    expect(asymmetricCheckbox().checked).toBe(false);
    expect(inputByLabel('Download & Upload').value).toBe('5');
    expect(drafts['speed-upload']).toBe('5');

    asymmetricCheckbox().click();
    await settle();
    expect(inputByLabel('Download').value).toBe('5');
    expect(inputByLabel('Upload').value).toBe('5');

    mount({settings: {speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 2000, schedule: null}}});
    await settle();
    asymmetricCheckbox().click();
    await settle();
    expect(asymmetricCheckbox().checked).toBe(false);
    expect(inputByLabel('Download & Upload').value).toBe('10');
    expect(drafts['speed-upload']).toBe('10');
    asymmetricCheckbox().click();
    await settle();
    expect(inputByLabel('Download').value).toBe('10');
    expect(inputByLabel('Upload').value).toBe('2');

    mount({
      settings: {speedLimit: plain(5000)},
      drafts: {'speed-limit': 'on', 'speed-download': '7', 'speed-upload': '2', 'speed-asymmetric': '0'},
    });
    await settle();
    expect(inputByLabel('Download & Upload').value).toBe('7');
    asymmetricCheckbox().click();
    await settle();
    expect(inputByLabel('Download').value).toBe('7');
    expect(inputByLabel('Upload').value).toBe('7');
  });

  it('lists Always first and then the device schedules with the access labels, with the hint only on a schedule', async () => {
    mount({
      settings: {
        speedLimit: plain(1500),
        schedules: [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: null}],
      },
    });
    await settle();

    const group = groupByLabel('Limit speed');
    const schedule = fieldInGroup(group, 'Schedule').querySelector<MndwSelectHost>('mndw-select');

    expect(schedule).not.toBeNull();
    expect(optionTexts(schedule as MndwSelectHost)).toEqual(['Always', 'Night (schedule0)', 'schedule1']);
    expect((schedule as MndwSelectHost).value).toBe('');
    expect(fieldInGroup(group, 'Schedule').hint).toBe('');

    setSelect(schedule as MndwSelectHost, 'schedule1');
    await settle();
    expect(onChange).toHaveBeenLastCalledWith('speed-schedule', 'schedule1');
    expect(fieldInGroup(group, 'Schedule').hint).toBe(
      'The limit applies only during the hours of the schedule.',
    );
    expect((schedule as MndwSelectHost).value).toBe('schedule1');

    mount({
      settings: {
        speedLimit: {kind: 'limited', downloadKbps: 1500, uploadKbps: 1500, schedule: 'schedule0'},
        schedules: [{id: 'schedule0', label: 'Night'}],
      },
    });
    await settle();
    expect(fieldInGroup(groupByLabel('Limit speed'), 'Schedule').hint).toBe(
      'The limit applies only during the hours of the schedule.',
    );
  });

  it('keeps a stored schedule missing from the list as its id, and shows no select without schedules or a schedule', async () => {
    mount({
      settings: {
        speedLimit: {kind: 'limited', downloadKbps: 1500, uploadKbps: 1500, schedule: 'schedule9'},
        schedules: [{id: 'schedule0', label: 'Night'}],
      },
    });
    await settle();

    const group = groupByLabel('Limit speed');
    const schedule = fieldInGroup(group, 'Schedule').querySelector<MndwSelectHost>('mndw-select') as MndwSelectHost;

    expect(optionTexts(schedule)).toEqual(['Always', 'Night (schedule0)', 'schedule9']);
    expect(optionValues(schedule)).toEqual(['', 'schedule0', 'schedule9']);
    expect(schedule.value).toBe('schedule9');
    setSelect(schedule, '');
    await settle();
    expect(onChange).toHaveBeenLastCalledWith('speed-schedule', '');

    mount({settings: {speedLimit: {kind: 'none'}, schedules: []}});
    await settle();
    speedCheckbox().click();
    await settle();
    expect([...groupByLabel('Limit speed').querySelectorAll<MndwFieldHost>('mndw-field')]
      .some((field) => field.label === 'Schedule')).toBe(false);
    expect(host.querySelectorAll('mndw-select')).toHaveLength(2);

    mount({
      settings: {
        speedLimit: {kind: 'limited', downloadKbps: 1500, uploadKbps: 1500, schedule: 'schedule9'},
        schedules: [],
      },
    });
    await settle();
    expect(
      optionTexts(
        fieldInGroup(groupByLabel('Limit speed'), 'Schedule').querySelector<MndwSelectHost>(
          'mndw-select',
        ) as MndwSelectHost,
      ),
    )
      .toEqual(['Always', 'schedule9']);
  });

  it('orders Limit speed, the fields, Asymmetric and the schedule one under the other', async () => {
    mount({
      settings: {
        speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: 'schedule0'},
        schedules: [{id: 'schedule0', label: 'Night'}],
      },
    });
    await settle();

    const speed = host.querySelector('.client-access__speed');
    const group = groupByLabel('Limit speed');
    const children = [
      ...(speed?.children[0]?.tagName === 'MNDW-CHECKBOX' ? [speed.children[0]] : []),
      ...[...group.children],
    ];

    expect(children.map((child) =>
      child.tagName === 'MNDW-CHECKBOX'
        ? child.textContent?.trim()
        : (child as MndwFieldHost).label
    )).toEqual([
      'Limit speed',
      'Download',
      'Upload',
      'Asymmetric',
      'Schedule',
    ]);
  });

  it.each([
    {
      why: 'after ticking Asymmetric with a wrong rate in the one field',
      stored: plain(10000),
      prepare: async () => {
        setInput(speedInput(), 'abc');
        await settle();
        asymmetricCheckbox().click();
        await settle();
      },
      wrong: 'Upload',
      right: '',
    },
    {
      why: 'after unticking and ticking Limit speed with a wrong rate',
      stored: plain(10000),
      prepare: async () => {
        setInput(speedInput(), 'abc');
        await settle();
        speedCheckbox().click();
        await settle();
        speedCheckbox().click();
        await settle();
      },
      wrong: 'Download & Upload',
      right: '',
    },
    {
      why: 'when only Upload is typed in a fresh asymmetric limit',
      stored: {kind: 'none'} as ClientSpeedLimit,
      prepare: async () => {
        speedCheckbox().click();
        await settle();
        asymmetricCheckbox().click();
        await settle();
        setInput(inputByLabel('Upload'), '5');
        await settle();
      },
      wrong: 'Download',
      right: 'Upload',
    },
  ])('shows the error under the wrong field $why', async ({stored, prepare, wrong, right}) => {
    mount({settings: {speedLimit: stored}});
    await settle();
    await prepare();

    expect(fieldError(fieldByLabel(wrong))).toBe(SPEED_RANGE);

    if (right !== '') {
      expect(fieldError(fieldByLabel(right))).toBe('');
    }
  });

  it('puts a wrong rate and a SPEED_INVALID part under its own field', async () => {
    const stored = {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null} as const;

    mount({settings: {speedLimit: stored}});
    await settle();
    setInput(inputByLabel('Download'), '8');
    setInput(inputByLabel('Upload'), '1.2345');
    await settle();
    expect(fieldError(fieldByLabel('Download'))).toBe('');
    expect(fieldError(fieldByLabel('Upload'))).toBe('Use at most three decimal places.');
    expect(inputByLabel('Upload').getAttribute('aria-invalid')).toBe('true');

    for (
      const [part, label, other] of [['upload', 'Upload', 'Download'], ['download', 'Download', 'Upload']] as const
    ) {
      mount({settings: {speedLimit: stored}, issue: {change: 0, code: 'SPEED_INVALID', part}});
      await settle();

      for (const name of [label, other]) {
        inputByLabel(name).dispatchEvent(new Event('focusout', {bubbles: true}));
      }

      await settle();
      expect(fieldError(fieldByLabel(label))).toBe(SPEED_RANGE);
      expect(fieldError(fieldByLabel(other))).toBe('');
    }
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

  it('uses the range the host gives', async () => {
    mount({
      settings: {speedLimit: {kind: 'none'}},
      drafts: {'speed-limit': 'on', 'speed-download': '0.08', 'speed-upload': '0.08'},
      range: {minKbps: 100, maxKbps: 200},
    });
    await settle();
    speedInput().dispatchEvent(new Event('focusout', {bubbles: true}));
    await settle();

    expect(fieldError(speedField())).toBe('Enter a speed from 0.1 to 0.2 Mbit/s.');
  });

  it('uses the accepted words in Russian, including the locale decimal comma', async () => {
    const translator = createTestI18n(ruCatalog, 'ru');

    mount({settings: {speedLimit: plain(1500), schedules: [{id: 'schedule0', label: 'Ночь'}]}, translator});
    await settle();
    expect(inputByLabel('Входящее и исходящее').value).toBe('1,5');
    asymmetricCheckbox().click();
    await settle();
    expect(inputByLabel('Входящее').value).toBe('1,5');
    expect(inputByLabel('Исходящее').value).toBe('1,5');
    expect(optionTexts(fieldByLabel('Расписание').querySelector<MndwSelectHost>('mndw-select') as MndwSelectHost)[0])
      .toBe('Всегда');

    mount({settings: {speedLimit: {kind: 'none'}}, translator});
    await settle();
    speedCheckbox().click();
    await settle();
    setInput(speedInput(), '0');
    speedInput().dispatchEvent(new Event('focusout', {bubbles: true}));
    await settle();
    expect(fieldError(speedField())).toBe('Введите скорость от 0,064 до 2500 Мбит/с.');
  });

  it('keeps the accepted speed texts word for word and drops the old hint', () => {
    const keys = [
      ['schedule', 'Schedule', 'Расписание'],
      ['speed-download-upload', 'Download & Upload', 'Входящее и исходящее'],
      ['speed-download', 'Download', 'Входящее'],
      ['speed-upload', 'Upload', 'Исходящее'],
      ['speed-asymmetric', 'Asymmetric', 'Асимметрично'],
      ['speed-schedule-always', 'Always', 'Всегда'],
      [
        'speed-schedule-hint',
        'The limit applies only during the hours of the schedule.',
        'Ограничение действует только в часы расписания.',
      ],
    ] as const;
    const en = enCatalog['client-dialog'] as Record<string, string>;
    const ru = ruCatalog['client-dialog'] as Record<string, string>;

    for (const [key, english, russian] of keys) {
      expect([en[key], ru[key]]).toEqual([english, russian]);
    }

    expect(en['speed-hint']).toBeUndefined();
    expect(ru['speed-hint']).toBeUndefined();
  });
});

describe('accessible groups', () => {
  it('names the access and speed groups after their first control so the two Schedule selects are told apart', async () => {
    mount({
      settings: {
        access: {kind: 'schedule', id: 'schedule0'},
        schedules: [{id: 'schedule0', label: 'Night'}],
        speedLimit: {kind: 'limited', downloadKbps: 1500, uploadKbps: 1500, schedule: 'schedule0'},
      },
    });
    await settle();

    const access = groupByLabel('Internet access');
    const speed = groupByLabel('Limit speed');

    expect(access.contains(fieldByLabel('Internet access'))).toBe(false);
    expect(speed.contains(speedCheckbox())).toBe(false);
    expect(fieldInGroup(access, 'Schedule')).toBeDefined();
    expect(fieldInGroup(speed, 'Schedule')).toBeDefined();
    expect(host.querySelectorAll('[role="group"]')).toHaveLength(2);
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
