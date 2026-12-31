import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import type {ClientIssue, ClientSettings, PluginClients} from '@mndw/sdk';
import {createTestI18n} from '@mndw/sdk/testing';
import {of, throwError} from 'rxjs';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import {MwsApiService, type SystemSettings} from '../../api/mws-api.service';
import {ACCESS_MAC, accessOptionsFor, accessSettingsOf} from '../../test-support/client-access-test-support';
import {DEVICE_CLIENTS, DEVICE_POLICIES, TRANSLATOR} from '../../tokens';
import template from './client-access.component.html?raw';
import styles from './client-access.component.scss?raw';
import {ClientAccessComponent} from './client-access.component';
import {ClientAccessStore} from './client-access.store';

type Host = HTMLElement & {value: string; checked: boolean; indeterminate: boolean; disabled: boolean};
type FieldHost = HTMLElement & {label: string; hint: string; error: string};

const SPEED_RANGE = 'Enter a speed from 0.064 to 2500 Mbit/s.';

let showSystemSettings: ReturnType<typeof vi.fn>;
let fixture: ComponentFixture<ClientAccessComponent>;
let store: ClientAccessStore;

const settingsOfSchedules: SystemSettings = {
  backhaulEnabled: false,
  autoApShutdownEnabled: false,
  autoUpdateEnabled: false,
  autoUpdateSchedule: null,
  schedules: {
    schedule1: {description: 'schedule1', action: [{action: 'start', hour: '8', min: '30', dow: '*'}]},
  },
};

async function settle(): Promise<void> {
  fixture.detectChanges();

  for (let turn = 0; turn < 6; turn += 1) {
    await Promise.resolve();
  }

  fixture.detectChanges();
}

async function mount(
  settings: ClientSettings = accessSettingsOf(),
  options: {locale?: 'en' | 'ru'; registered?: boolean; issue?: ClientIssue} = {},
): Promise<void> {
  const ru = options.locale === 'ru';

  TestBed.resetTestingModule();

  await resolveComponentResources((url: string) => Promise.resolve(url.endsWith('.html') ? template : styles));
  await TestBed.configureTestingModule({
    imports: [ClientAccessComponent],
    providers: [
      {
        provide: TRANSLATOR,
        useValue: ru ? createTestI18n(ruCatalog, 'ru') : createTestI18n(enCatalog),
      },
      {
        provide: DEVICE_CLIENTS,
        useValue: {
          priorities: [1, 2, 3, 4, 5, 6, 7].map((value) => ({value, isDefault: value === 6})),
          speedLimitRange: {minKbps: 64, maxKbps: 2500000},
          snapshot: null,
          accessOptions: accessOptionsFor,
        } as unknown as PluginClients,
      },
      {
        provide: DEVICE_POLICIES,
        useValue: null,
      },
      {
        provide: MwsApiService,
        useValue: {showSystemSettings},
      },
      ClientAccessStore,
    ],
  }).compileComponents();

  store = TestBed.inject(ClientAccessStore);

  store.use(ACCESS_MAC, settings, false);

  fixture = TestBed.createComponent(ClientAccessComponent);

  fixture.componentRef.setInput('registered', options.registered ?? true);
  fixture.componentRef.setInput('speedIssue', options.issue);

  await settle();
}

const root = (): HTMLElement => fixture.nativeElement;
const one = (selector: string): Host | null => root().querySelector(selector);
const labels = (): string[] => [...root().querySelectorAll<FieldHost>('mndw-field')].map((field) => field.label);
const optionsOf = (selector: string): string[] =>
  [...(one(selector)?.querySelectorAll('mndw-option') ?? [])].map((option) => option.textContent?.trim() ?? '');

async function choose(selector: string, value: string): Promise<void> {
  const select = one(selector) as Host;

  select.value = value;

  select.dispatchEvent(new Event('change', {bubbles: true}));
  await settle();
}

async function tick(selector: string, checked: boolean): Promise<void> {
  const box = one(selector) as Host;

  box.checked = checked;

  box.dispatchEvent(new Event('change', {bubbles: true}));
  await settle();
}

async function type(field: string, value: string): Promise<void> {
  const input = one(`[data-field="${field}"]`) as Host;

  input.value = value;

  input.dispatchEvent(new Event('input', {bubbles: true}));
  await settle();
}

describe('ClientAccessComponent', () => {
  beforeEach(() => {
    showSystemSettings = vi.fn(() => of(settingsOfSchedules));
  });

  it.each(
    [
      {
        locale: 'en',
        heading: 'Access and speed',
        fields: ['Internet access', 'Traffic priority'],
        choices: ['As the segment', 'Default policy', 'By schedule', 'No internet', 'Policy0'],
        limit: 'Limit speed',
      },
      {
        locale: 'ru',
        heading: 'Доступ и скорость',
        fields: ['Доступ в интернет', 'Приоритет трафика'],
        choices: ['Как у сегмента', 'Политика по умолчанию', 'По расписанию', 'Без доступа в интернет', 'Policy0'],
        limit: 'Ограничить скорость',
      },
    ] as const,
  )('shows the fields of the client dialog in its order and its words in $locale', async (row) => {
    await mount(accessSettingsOf(), {locale: row.locale});

    expect(root().querySelector('h5')?.textContent).toBe(row.heading);
    expect(labels()).toEqual([...row.fields]);
    expect(optionsOf('[data-field="access"]')).toEqual([...row.choices]);
    expect(optionsOf('[data-field="priority"]')).toHaveLength(7);
    expect(root().querySelector('mndw-checkbox')?.textContent?.trim()).toBe(row.limit);
  });

  it('says what to do for a client without a name and shows no field', async () => {
    await mount(accessSettingsOf(), {registered: false});

    expect(root().textContent).toContain('Give the client a name to set access and speed.');
    expect(labels()).toEqual([]);
  });

  it('writes the access that was picked, and lets a disabled choice be', async () => {
    await mount();
    await choose('[data-field="access"]', 'deny');

    expect(store.draft('access')).toBe('deny');
    expect(one('[data-field="access"]')?.value).toBe('deny');
  });

  it('locks the access select with the note when the access cannot be written, not the other fields', async () => {
    await mount(accessSettingsOf({access: null}));

    expect(one('[data-field="access"]')?.disabled).toBe(true);
    expect(one('[data-field="priority"]')?.disabled).toBe(false);
    expect([...root().querySelectorAll<FieldHost>('mndw-field')][0]?.hint).toBe(
      'The device stores this client\'s access in a form this page does not support. Change it in the device\'s web interface.',
    );
  });

  it('says there are no schedules and offers "By schedule" no choice', async () => {
    await mount(accessSettingsOf({schedules: []}));

    expect([...root().querySelectorAll<FieldHost>('mndw-field')][0]?.hint).toBe(
      'No schedules yet. Create one in the device\'s web interface.',
    );
    expect(
      root().querySelector('mndw-option:nth-child(3)')
        ?.hasAttribute('disabled'),
    ).toBe(true);
  });

  it('shows the schedule of the access with the preview of the page, read once', async () => {
    await mount(accessSettingsOf({access: {kind: 'schedule', id: 'schedule1'}}));

    const schedule = root().querySelector<FieldHost>('[role="group"] mndw-field');

    expect(schedule?.label).toBe('Schedule');
    expect(schedule?.hint).toBe('Start at 08:30 (every day)');
    expect(optionsOf('[data-field="access-schedule"]')).toEqual(['Night (schedule0)', 'schedule1']);

    await choose('[data-field="access-schedule"]', 'schedule0');

    expect(store.draft('access')).toBe('schedule:schedule0');
    expect(root().querySelector<FieldHost>('[role="group"] mndw-field')?.hint).toBe('');
    expect(showSystemSettings).toHaveBeenCalledTimes(1);
  });

  it('shows the schedule without a preview when the page cannot read the schedules', async () => {
    showSystemSettings = vi.fn(() => throwError(() => new Error('offline')));

    await mount(accessSettingsOf({access: {kind: 'schedule', id: 'schedule1'}}));

    expect(root().querySelector<FieldHost>('[role="group"] mndw-field')?.hint).toBe('');
    expect(one('[data-field="access-schedule"]')).not.toBeNull();
  });

  it('reads no schedules while the access does not use one', async () => {
    await mount();

    expect(showSystemSettings).not.toHaveBeenCalled();
  });

  it('tells the two Schedule selects apart by the name of their group', async () => {
    await mount(accessSettingsOf({
      access: {kind: 'schedule', id: 'schedule1'},
      speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 10000, schedule: 'schedule0'},
    }));

    const groups = [...root().querySelectorAll('[role="group"]')];

    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['Internet access', 'Limit speed']);
    expect(groups.every((group) => group.classList.contains('mndw-subfields'))).toBe(true);
    expect(
      groups.map((group) =>
        [...group.querySelectorAll<FieldHost>('mndw-field')].some(({label}) => label === 'Schedule')
      ),
    ).toEqual([true, true]);
  });

  it('shows one field for equal rates and two for different ones, download first', async () => {
    await mount(
      accessSettingsOf({speedLimit: {kind: 'limited', downloadKbps: 25000, uploadKbps: 25000, schedule: null}}),
    );

    expect(labels()).toContain('Download & Upload');
    expect(one('[data-field="speed-download"]')?.value).toBe('25');
    expect(one('[data-field="speed-upload"]')).toBeNull();

    await tick('[data-field="speed-asymmetric"]', true);

    expect(labels().slice(-3, -1)).toEqual(['Download', 'Upload']);
    expect(one('[data-field="speed-upload"]')?.value).toBe('25');
  });

  it('brings the stored upload rate back when Asymmetric is ticked again over the stored download', async () => {
    await mount(
      accessSettingsOf({speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null}}),
    );
    await tick('[data-field="speed-asymmetric"]', false);

    expect(store.draft('speed-upload')).toBe('10');

    await tick('[data-field="speed-asymmetric"]', true);

    expect(store.draft('speed-upload')).toBe('5');
  });

  it('shows an unknown limit as a box that is neither on nor off, with no field', async () => {
    await mount(accessSettingsOf({speedLimit: null}));

    expect(one('[data-field="speed-limit"]')?.indeterminate).toBe(true);
    expect(one('[data-field="speed-download"]')).toBeNull();

    await tick('[data-field="speed-limit"]', true);

    expect(one('[data-field="speed-download"]')?.value).toBe('');

    await tick('[data-field="speed-limit"]', false);

    expect(one('[data-field="speed-limit"]')?.indeterminate).toBe(true);
    expect(store.draft('speed-limit')).toBe('unknown');
  });

  it('shows no error for a rate field that was opened and not typed in yet', async () => {
    await mount(accessSettingsOf({speedLimit: {kind: 'none'}}));
    await tick('[data-field="speed-limit"]', true);

    const errors = (): string[] =>
      [...root().querySelectorAll<FieldHost>('mndw-field')].map((field) => field.error ?? '');

    expect(errors().filter((error) => error !== '')).toEqual([]);

    one('[data-field="speed-download"]')?.dispatchEvent(new Event('focusout', {bubbles: true}));
    await settle();

    expect(errors().filter((error) => error !== '')).toEqual([SPEED_RANGE]);

    await tick('[data-field="speed-limit"]', false);
    await tick('[data-field="speed-limit"]', true);

    expect(errors().filter((error) => error !== '')).toEqual([]);
  });

  it('puts the error of a wrong rate under its own field, and none before anything is typed', async () => {
    await mount(
      accessSettingsOf({speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null}}),
    );

    const errors = (): string[] =>
      [...root().querySelectorAll<FieldHost>('mndw-field')].map((field) => field.error ?? '');

    expect(errors().filter((error) => error !== '')).toEqual([]);

    await type('speed-upload', 'abc');

    expect(errors().slice(-3)).toEqual(['', SPEED_RANGE, '']);
  });

  it('puts the error the host gives for a rate under the field of its part', async () => {
    await mount(
      accessSettingsOf({speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null}}),
      {issue: {change: 2, code: 'SPEED_INVALID', part: 'upload'} as ClientIssue},
    );

    const errors = [...root().querySelectorAll<FieldHost>('mndw-field')].map((field) => field.error ?? '');

    expect(errors.slice(-3)).toEqual(['', SPEED_RANGE, '']);
  });

  it('puts Always first and the hint only on a schedule, with a stored schedule that is gone as its id', async () => {
    await mount(accessSettingsOf({
      schedules: [{id: 'schedule0', label: 'Night'}],
      speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 10000, schedule: 'schedule7'},
    }));

    const hint = (): string =>
      root().querySelector<FieldHost>('[data-field="speed-schedule"]')
        ?.closest('mndw-field')
        ?.hint ?? '';

    expect(optionsOf('[data-field="speed-schedule"]')).toEqual(['Always', 'Night (schedule0)', 'schedule7']);
    expect(hint()).toBe('The limit applies only during the hours of the schedule.');

    await choose('[data-field="speed-schedule"]', '');

    expect(hint()).toBe('');
  });

  it('asks the drawer to save on Enter in a rate field', async () => {
    await mount(
      accessSettingsOf({speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 10000, schedule: null}}),
    );

    const entered = vi.fn();

    fixture.componentInstance.enter.subscribe(entered);

    const event = new KeyboardEvent('keydown', {key: 'Enter', cancelable: true, bubbles: true});

    one('[data-field="speed-download"]')?.dispatchEvent(event);

    expect(entered).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('locks every control while the drawer saves', async () => {
    await mount(
      accessSettingsOf({speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 10000, schedule: null}}),
    );
    fixture.componentRef.setInput('busy', true);
    await settle();

    const locked = [...root().querySelectorAll<Host>('mndw-select, mndw-checkbox')].map((control) => control.disabled);

    expect(locked.length).toBeGreaterThanOrEqual(4);
    expect(locked.every(Boolean)).toBe(true);
    expect(one('[data-field="speed-download"]')?.getAttribute('readonly')).toBe('');
  });

  it('tells the drawer about every change made by hand, and about nothing else', async () => {
    await mount(
      accessSettingsOf({speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null}}),
    );

    const edited = vi.fn();

    fixture.componentInstance.edited.subscribe(edited);

    await choose('[data-field="priority"]', '2');
    await choose('[data-field="access"]', 'deny');
    await choose('[data-field="speed-schedule"]', 'schedule0');
    await type('speed-download', '8');

    expect(edited).toHaveBeenCalledTimes(4);

    one('[data-field="speed-download"]')?.dispatchEvent(new Event('focusout', {bubbles: true}));
    await settle();

    expect(edited).toHaveBeenCalledTimes(4);

    await tick('[data-field="speed-asymmetric"]', false);
    await tick('[data-field="speed-limit"]', false);

    expect(edited).toHaveBeenCalledTimes(6);
  });

  it('does not take a change that arrives while the drawer saves', async () => {
    await mount(accessSettingsOf());
    fixture.componentRef.setInput('busy', true);
    await settle();

    await choose('[data-field="priority"]', '2');
    await choose('[data-field="access"]', 'deny');
    await tick('[data-field="speed-limit"]', true);

    expect(store.drafts()).toMatchObject({'priority': '6', 'access': 'permit', 'speed-limit': 'off'});
  });
});
