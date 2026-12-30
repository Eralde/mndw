// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import {translateHostMessage} from '../../../services/locale.service.svelte.js';
import type {PluginStagedEntry, PluginUpdateChanges} from '../../../runtime/plugin-types.js';
import UpdateChanges from './UpdateChanges.svelte';

type Runtime = 'native-standalone' | 'native-guest' | 'embedded-lua';

function stagedEntry(
  capabilities: string[],
  runtime?: Runtime,
  kind: 'service' | 'exec' = 'service',
): PluginStagedEntry {
  return {
    name: 'demo',
    type: 'widget',
    version: '2.0.0',
    label: 'Demo',
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    capabilities,
    backend: {...(runtime === undefined ? {} : {runtime}), routes: {}},
    review: {kind},
    size: {w: 4, h: 3},
  };
}

function capabilityChanges(before: readonly string[], after: readonly string[]): PluginUpdateChanges {
  const added = after.filter((capability) => !before.includes(capability));
  const removed = before.filter((capability) => !after.includes(capability));

  return {
    needsApproval: true,
    backendFiles: false,
    otherFiles: false,
    ...(added.length > 0 ? {addedCapabilities: added} : {}),
    ...(removed.length > 0 ? {removedCapabilities: removed} : {}),
  };
}

function mountChanges(
  changes: PluginUpdateChanges,
  entry: PluginStagedEntry = stagedEntry([]),
): {component: ReturnType<typeof mount>; target: HTMLElement} {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(UpdateChanges, {target, props: {changes, entry}});

  flushSync();

  return {component, target};
}

function linesIn(target: HTMLElement, selector: string): (string | undefined)[] {
  return [...target.querySelectorAll(`${selector} li`)].map((item) => item.textContent?.trim());
}

function labelsIn(target: HTMLElement): (string | undefined)[] {
  return [...target.querySelectorAll('.mndw-update-changes__label')].map((item) => item.textContent?.trim());
}

function readingOrder(target: HTMLElement): (string | undefined)[] {
  return [
    ...target.querySelectorAll(
      '.mndw-update-changes__title, .mndw-update-changes__label, .mndw-update-changes__events-title, .mndw-update-changes li',
    ),
  ].map((item) => item.textContent?.trim());
}

const EVENT_READING_ORDER_CASES = [
  [
    'only events added',
    [],
    ['events:wifi'],
    [
      'What changed',
      'New capabilities:',
      'Events the background process receives',
      'Wi-Fi clients',
    ],
  ],
  [
    'only events removed',
    ['events:wifi'],
    [],
    [
      'What changed',
      'Capabilities removed:',
      'Events the background process receives',
      'Wi-Fi clients',
    ],
  ],
  [
    'both events added and removed',
    ['events:wifi'],
    ['events:port'],
    [
      'What changed',
      'New capabilities:',
      'Events the background process receives',
      'network ports',
      'Capabilities removed:',
      'Events the background process receives',
      'Wi-Fi clients',
    ],
  ],
  [
    'events together with other capabilities',
    ['persistent-rci-session:write', 'events:port'],
    ['persistent-rci-session:read', 'events:wifi'],
    [
      'What changed',
      'New capabilities:',
      'persistent-rci-session:read',
      'Events the background process receives',
      'Wi-Fi clients',
      'Capabilities removed:',
      'persistent-rci-session:write',
      'Events the background process receives',
      'network ports',
    ],
  ],
] as const;

describe('UpdateChanges', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each(
    [
      [
        'authorChanged',
        'The author of this plugin changed. Review the update as if it were a new plugin.',
        '.mndw-update-changes__author-changed',
        '.mndw-update-changes__source-changed',
      ],
      [
        'sourceChanged',
        'This update comes from another source than the installed version. Review it fully.',
        '.mndw-update-changes__source-changed',
        '.mndw-update-changes__author-changed',
      ],
    ] as const,
  )('shows the %s review line with warning styling as the only change', (flag, text, selector, other) => {
    const {component, target} = mountChanges({
      needsApproval: true,
      backendFiles: false,
      otherFiles: false,
      [flag]: true,
    });
    const line = target.querySelector(selector);

    expect(line?.textContent?.trim()).toBe(text);
    expect(line?.classList.contains('mndw-update-changes__warning')).toBe(true);
    expect(target.querySelector(other)).toBeNull();

    void unmount(component);
  });

  it('names a new or changed removal script on its own warning line, not in the settings list', () => {
    const {component, target} = mountChanges({
      needsApproval: true,
      backendFiles: true,
      otherFiles: false,
      backendSettings: ['command', 'removeCommand'],
    });
    const line = target.querySelector('.mndw-update-changes__remove-script');

    expect(line?.textContent?.trim()).toBe('Script that runs on deletion');
    expect(line?.classList.contains('mndw-update-changes__warning')).toBe(true);
    expect(target.querySelector('.mndw-update-changes__settings')?.textContent?.trim())
      .toBe('Backend settings changed: command');

    void unmount(component);
  });

  it('lists a changed history declaration, even when it is the only change', () => {
    const {component, target} = mountChanges({
      needsApproval: false,
      backendFiles: false,
      otherFiles: false,
      historyChanged: true,
    });

    expect(linesIn(target, '.mndw-update-changes__list')).toEqual(['Changes the history it keeps on the device']);

    void unmount(component);
  });

  it('warns that part of the recorded history will not be shown, and only then', () => {
    const reset = mountChanges({needsApproval: false, backendFiles: false, otherFiles: false, historyReset: true});
    const line = reset.target.querySelector('.mndw-update-changes__history-reset');

    expect(line?.textContent?.trim()).toBe(
      'After the update, part of the history this plugin recorded will not be shown.',
    );
    expect(line?.classList.contains('mndw-update-changes__warning')).toBe(true);

    void unmount(reset.component);

    const kept = mountChanges({needsApproval: false, backendFiles: false, otherFiles: false, historyChanged: true});

    expect(kept.target.querySelector('.mndw-update-changes__history-reset')).toBeNull();

    void unmount(kept.component);
  });

  it('uses the Russian update-history text', () => {
    const key = 'settings.plugin-manager.update-history-reset';

    expect(translateHostMessage(key, undefined, 'ru'))
      .toBe('После обновления часть истории, которую записал плагин, не будет видна.');
  });

  it('shows the removal script line even when it is the only change', () => {
    const {component, target} = mountChanges({
      needsApproval: true,
      backendFiles: false,
      otherFiles: false,
      backendSettings: ['removeCommand'],
    });

    expect(target.querySelector('.mndw-update-changes__remove-script')).not.toBeNull();
    expect(target.querySelector('.mndw-update-changes__settings')).toBeNull();

    void unmount(component);
  });

  it('summarizes added and removed events capabilities with warnings and hides the raw strings', () => {
    const after = ['events:wifi,auth'];
    const changes = capabilityChanges(['events:port,usb'], after);
    const {component, target} = mountChanges(changes, stagedEntry(after));

    expect(linesIn(target, '.mndw-update-changes__events-added')).toEqual([
      'logins: user names and IP addresses',
      'Wi-Fi clients',
    ]);
    expect(linesIn(target, '.mndw-update-changes__events-removed')).toEqual([
      'network ports',
      'drives and storage',
    ]);
    expect(labelsIn(target)).toEqual(['New capabilities:', 'Capabilities removed:']);

    const addedItems = [...target.querySelectorAll('.mndw-update-changes__events-added li')];
    const warningItems = addedItems.filter((item) => item.classList.contains('mndw-update-changes__warning'));

    expect(warningItems.map((item) => item.textContent?.trim())).toEqual(['logins: user names and IP addresses']);
    expect(target.textContent).not.toContain('events:');

    void unmount(component);
  });
});

describe('UpdateChanges events outside a service backend', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('keeps raw events strings for an exec backend', () => {
    const {component, target} = mountChanges(
      {
        needsApproval: true,
        backendFiles: false,
        otherFiles: false,
        addedCapabilities: ['events:wifi,auth'],
        removedCapabilities: ['events:wifi'],
      },
      stagedEntry(['events:wifi,auth'], undefined, 'exec'),
    );

    expect(target.querySelector('.mndw-update-changes__events-added')).toBeNull();
    expect(target.querySelector('.mndw-update-changes__events-removed')).toBeNull();
    expect(linesIn(target, '.mndw-update-changes__added')).toEqual(['events:wifi,auth']);
    expect(linesIn(target, '.mndw-update-changes__removed')).toEqual(['events:wifi']);
    expect(target.textContent).not.toContain('logins: user names and IP addresses');

    void unmount(component);
  });

  it('still summarizes exec capabilities', () => {
    const {component, target} = mountChanges({
      needsApproval: true,
      backendFiles: false,
      otherFiles: false,
      addedCapabilities: ['exec:./probe'],
      removedCapabilities: ['exec:ping,traceroute'],
    });

    expect(linesIn(target, '.mndw-update-changes__added')).toEqual(['runs its own program: probe']);
    expect(linesIn(target, '.mndw-update-changes__removed')).toEqual(['runs: ping, traceroute']);
    expect(target.textContent).not.toContain('exec:');

    void unmount(component);
  });
});

describe('UpdateChanges events for hosted services', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each(
    [
      ['an embedded Lua service', 'embedded-lua'],
      ['a hosted native service', 'native-guest'],
    ] as const,
  )('summarizes events for %s', (_name, runtime) => {
    const after = ['events:wifi,auth'];
    const {component, target} = mountChanges(
      capabilityChanges(['events:wifi'], after),
      stagedEntry(after, runtime),
    );

    expect(linesIn(target, '.mndw-update-changes__events-added')).toEqual([
      'logins: user names and IP addresses',
    ]);
    expect(linesIn(target, '.mndw-update-changes__events-removed')).toEqual([]);
    expect(target.textContent).not.toContain('events:');

    void unmount(component);
  });
});

describe('UpdateChanges event declaration changes', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each(
    [
      ['wan to wan,net', ['events:wan'], ['events:wan', 'events:net'], [
        'Internet, network, names and addresses of clients',
      ], []],
      ['wan to net', ['events:wan'], ['events:net'], ['Internet, network, names and addresses of clients'], []],
      ['wan and net to wan', ['events:wan', 'events:net'], ['events:wan'], [], []],
      [
        'wan to *',
        ['events:wan'],
        ['events:*'],
        ['all events, including logins with user names and IP addresses'],
        [],
      ],
      [
        '* to wan',
        ['events:*'],
        ['events:wan'],
        [],
        ['all events, including logins with user names and IP addresses'],
      ],
      ['* and auth to *', ['events:*', 'events:auth'], ['events:*'], [], []],
      ['zigbee to zigbee,matter', ['events:zigbee'], ['events:zigbee,matter'], ['matter'], []],
      [
        'wifi to wifi,auth',
        ['events:wifi'],
        ['events:wifi', 'events:auth'],
        ['logins: user names and IP addresses'],
        [],
      ],
      ['order', ['events:wifi,auth'], ['events:auth,wifi'], [], []],
      ['split entries', ['events:wifi,auth'], ['events:wifi', 'events:auth'], [], []],
    ] as const,
  )('shows the event change for %s', (_name, before, after, addedEvents, removedEvents) => {
    const changes = capabilityChanges(before, after);
    const {component, target} = mountChanges(changes, stagedEntry([...after]));

    expect(linesIn(target, '.mndw-update-changes__events-added')).toEqual([...addedEvents]);
    expect(linesIn(target, '.mndw-update-changes__events-removed')).toEqual([...removedEvents]);
    expect(labelsIn(target)).toEqual([
      ...(addedEvents.length > 0 ? ['New capabilities:'] : []),
      ...(removedEvents.length > 0 ? ['Capabilities removed:'] : []),
    ]);
    expect(target.textContent).not.toContain('events:');

    void unmount(component);
  });
});

describe('UpdateChanges event section layout', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('nests the events title inside the capability part, not as another capability label', () => {
    const after = ['events:wifi'];
    const {component, target} = mountChanges(capabilityChanges([], after), stagedEntry(after));
    const eventsTitle = target.querySelector('.mndw-update-changes__events-title');

    expect(labelsIn(target)).toEqual(['New capabilities:']);
    expect(eventsTitle?.textContent?.trim()).toBe('Events the background process receives');
    expect(eventsTitle?.classList.contains('mndw-update-changes__label')).toBe(false);
    expect(
      eventsTitle?.closest('.mndw-update-changes__events')?.parentElement?.classList.contains(
        'mndw-update-changes__part',
      ),
    ).toBe(true);

    void unmount(component);
  });
});

describe('UpdateChanges event reading order', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each(EVENT_READING_ORDER_CASES)('reads in order for %s', (_name, before, after, expected) => {
    const changes = capabilityChanges(before, after);
    const {component, target} = mountChanges(changes, stagedEntry([...after]));

    expect(readingOrder(target)).toEqual([...expected]);

    void unmount(component);
  });
});
