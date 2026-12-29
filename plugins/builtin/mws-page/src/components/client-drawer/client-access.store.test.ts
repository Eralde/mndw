import {TestBed} from '@angular/core/testing';
import type {ClientSettings, ClientsSnapshot, PluginClients, PluginPolicies, PolicySnapshot} from '@mndw/sdk';
import {createTestI18n} from '@mndw/sdk/testing';
import {Subject} from 'rxjs';
import {beforeEach, describe, expect, it} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import {ACCESS_MAC, accessOptionsFor, accessSettingsOf} from '../../test-support/client-access-test-support';
import {DEVICE_CLIENTS, DEVICE_POLICIES, TRANSLATOR} from '../../tokens';
import {ClientAccessStore, segmentPolicyLabelOf} from './client-access.store';

const i18n = createTestI18n(enCatalog);

type SegmentChoice = NonNullable<PolicySnapshot['segments']>[number]['choice'];

function policySnapshot(choice: SegmentChoice): PolicySnapshot {
  return {
    policies: [{id: 'Policy0', label: 'Work', multipath: false, auto: false, members: [], hasRateLimit: false}],
    connections: null,
    hosts: [],
    segments: [{segment: 'Bridge0', choice}],
    defaultPolicy: null,
    issues: [],
    writable: true,
    readAt: 1,
    configChecksum: null,
  };
}

let snapshots: Subject<PolicySnapshot>;

function create(initial: PolicySnapshot | null = null, withPriorities = true): ClientAccessStore {
  snapshots = new Subject<PolicySnapshot>();

  const clients = {
    ...(withPriorities ? {priorities: [1, 2, 3, 4, 5, 6, 7].map((value) => ({value, isDefault: value === 6}))} : {}),
    speedLimitRange: {minKbps: 64, maxKbps: 2500000},
    snapshot: {clients: [{mac: ACCESS_MAC, segment: {id: 'Bridge0'}}], extenders: []} as unknown as ClientsSnapshot,
    accessOptions: accessOptionsFor,
  } as unknown as PluginClients;
  const policies = {snapshot: initial, snapshot$: snapshots.asObservable()} as unknown as PluginPolicies;

  TestBed.configureTestingModule({
    providers: [
      {provide: TRANSLATOR, useValue: i18n},
      {provide: DEVICE_CLIENTS, useValue: clients},
      {provide: DEVICE_POLICIES, useValue: policies},
      ClientAccessStore,
    ],
  });

  return TestBed.inject(ClientAccessStore);
}

function open(store: ClientAccessStore, settings: ClientSettings = accessSettingsOf()): void {
  store.use(ACCESS_MAC, settings, false);

  TestBed.tick();
}

describe('ClientAccessStore', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  it('sends nothing that was not changed, and the changes in the order access, priority, speed', () => {
    const store = create();

    open(store);

    expect(store.changes(true)).toEqual([]);

    store.setDraft('priority', '2');
    store.setDraft('priority', '6');
    store.setDraft('access', 'deny');
    store.setDraft('access', 'permit');
    store.setDraft('speed-limit', 'on');
    store.setDraft('speed-limit', 'off');

    expect(store.changes(true)).toEqual([]);

    store.setDraft('speed-limit', 'on');
    store.setDraft('speed-download', '8');
    store.setDraft('priority', '2');
    store.setDraft('access', 'deny');

    expect(store.changes(true)).toEqual([
      {
        field: 'access',
        change: {kind: 'access', access: {kind: 'deny'}},
      },
      {
        field: 'priority',
        change: {kind: 'priority', priority: 2},
      },
      {
        field: 'speed-limit',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: null}},
      },
    ]);
    expect(store.changes(false)).toEqual([]);
  });

  it('shows a client without a name the defaults, and sends a choice made by hand even when it equals them', () => {
    const store = create();

    open(store, accessSettingsOf({name: null, access: null, priority: null, speedLimit: null}));

    expect(store.drafts()).toMatchObject({'access': 'permit', 'priority': '6', 'speed-limit': 'off'});
    expect(store.locked()).toBe(false);
    expect(store.changes(true)).toEqual([]);

    store.setDraft('access', 'permit');

    expect(store.changes(true)).toEqual([{field: 'access', change: {kind: 'access', access: {kind: 'permit'}}}]);

    store.reset();

    expect(store.changes(true)).toEqual([]);
  });

  it('keeps what was typed when the settings are read again, and lets the rest follow the device', () => {
    const store = create();

    open(store);
    store.setDraft('priority', '3');
    store.use(ACCESS_MAC, accessSettingsOf({access: {kind: 'deny'}, priority: 1}), true);

    expect(store.drafts()).toMatchObject({priority: '3', access: 'deny'});

    store.use(ACCESS_MAC, accessSettingsOf({priority: 1}), false);

    expect(store.drafts()).toMatchObject({priority: '1', access: 'permit'});
  });

  it('puts a choice the device no longer offers back to what the device holds', () => {
    const store = create();

    open(store);
    store.setDraft('access', 'policy:Policy0');
    store.setDraft('speed-limit', 'on');
    store.setDraft('speed-schedule', 'schedule1');
    store.use(ACCESS_MAC, accessSettingsOf({policyIds: [], schedules: [{id: 'schedule0', label: null}]}), true);
    TestBed.tick();

    expect(store.drafts()).toMatchObject({'access': 'permit', 'speed-schedule': ''});
  });

  it('does not send an access once the device stores it in a form that cannot be written', () => {
    const store = create();

    open(store);
    store.setDraft('access', 'deny');
    store.use(ACCESS_MAC, accessSettingsOf({access: null}), true);
    TestBed.tick();

    expect(store.locked()).toBe(true);
    expect(store.draft('access')).toBe('');
    expect(store.changes(true)).toEqual([]);
  });

  it('does not send an access over a locked row before the drafts are put back', () => {
    const store = create();

    open(store);
    store.setDraft('access', 'deny');
    store.use(ACCESS_MAC, accessSettingsOf({access: null}), true);

    expect(store.changes(true)).toEqual([]);
  });

  it('offers nothing on a host that has no client priorities', () => {
    const store = create(null, false);

    open(store);
    store.setDraft('priority', '2');
    store.setDraft('speed-limit', 'on');
    store.setDraft('speed-download', 'abc');

    expect(store.supported).toBe(false);
    expect(store.locked()).toBe(false);
    expect(store.changes(true)).toEqual([]);
    expect(store.speedError(true)).toBe('');
  });

  it('names a speed that cannot be written only for a client with a name', () => {
    const store = create();

    open(store);
    store.setDraft('speed-limit', 'on');
    store.setDraft('speed-download', 'abc');

    expect(store.speedError(true)).not.toBe('');
    expect(store.speedError(false)).toBe('');
  });

  it('follows the policies without touching what was typed', () => {
    const store = create(policySnapshot({kind: 'permit'}));

    open(store);
    store.setDraft('speed-limit', 'on');
    store.setDraft('speed-download', '8');

    expect(store.segmentPolicyLabel()).toBe('Default policy');

    snapshots.next(policySnapshot({kind: 'policy', id: 'Policy0'}));
    TestBed.tick();

    expect(store.segmentPolicyLabel()).toBe('Work');
    expect(store.drafts()).toMatchObject({'speed-limit': 'on', 'speed-download': '8'});
  });

  it('puts every draft back to what the device holds', () => {
    const store = create();

    open(store);
    store.setDraft('priority', '2');
    store.reset();

    expect(store.draft('priority')).toBe('6');
    expect(store.changes(true)).toEqual([]);
  });

  it.each(
    [
      {name: 'the policy of the segment', choice: {kind: 'policy', id: 'Policy0'}, label: 'Work'},
      {name: 'a policy with no label', choice: {kind: 'policy', id: 'Policy7'}, label: 'Policy7'},
      {name: 'the default policy', choice: {kind: 'permit'}, label: 'Default policy'},
      {name: 'no internet', choice: {kind: 'deny'}, label: 'No internet'},
    ] as const,
  )('names $name in "As the segment"', ({choice, label}) => {
    expect(segmentPolicyLabelOf(policySnapshot(choice), 'Bridge0', i18n)).toBe(label);
  });

  it('names no policy for a segment that is not known', () => {
    expect(segmentPolicyLabelOf(policySnapshot({kind: 'permit'}), 'Bridge9', i18n)).toBeNull();
    expect(segmentPolicyLabelOf(policySnapshot({kind: 'permit'}), null, i18n)).toBeNull();
    expect(segmentPolicyLabelOf(null, 'Bridge0', i18n)).toBeNull();
  });
});
