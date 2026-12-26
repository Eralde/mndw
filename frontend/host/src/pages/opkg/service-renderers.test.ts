// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {flushSync} from 'svelte';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import type {ServiceEntry} from '../../services/service-client.js';
import type {ServiceRow} from './service-row.js';
import {serviceActionsRenderer} from './service-actions-renderer.svelte.js';
import {serviceAutostartRenderer} from './service-autostart-renderer.svelte.js';

function entry(overrides: Partial<ServiceEntry> = {}): ServiceEntry {
  return {
    name: 'nginx',
    label: 'nginx',
    state: 'running',
    enabledAtBoot: true,
    protected: false,
    autostartPinned: false,
    ...overrides,
  } as ServiceEntry;
}

let host: HTMLElement;

beforeEach(() => {
  defineMndwUi();

  host = document.createElement('div');

  document.body.appendChild(host);
});

afterEach(() => {
  host.remove();
});

describe('serviceAutostartRenderer', () => {
  it('mounts a switch and forwards (service, enabled) through the closed-over callback', () => {
    const calls: Array<{name: string; enabled: boolean}> = [];
    const renderer = serviceAutostartRenderer((service, enabled) => calls.push({name: service.name, enabled}))();
    const row: ServiceRow = {service: entry({enabledAtBoot: true}), busy: false, rowError: false, compact: false};

    renderer.mount({node: host, row, value: undefined, colId: 'autostart'});
    flushSync();

    const control = host.querySelector<HTMLElement & {checked: boolean}>('mndw-switch');

    if (control === null) {
      throw new Error('switch not rendered');
    }

    control.checked = !control.checked;

    control.dispatchEvent(new Event('change', {bubbles: true}));

    expect(calls).toEqual([{name: 'nginx', enabled: false}]);
    renderer.destroy();
  });
});

describe('serviceAutostartRenderer row changes', () => {
  it('keeps the same switch node and moves focus to the wrapper when a focused row becomes pinned', () => {
    const renderer = serviceAutostartRenderer(() => {})();
    const open: ServiceRow = {service: entry(), busy: false, rowError: false, compact: false};
    const pinned: ServiceRow = {...open, service: entry({autostartPinned: true})};

    renderer.mount({node: host, row: open, value: undefined, colId: 'autostart'});
    flushSync();

    const control = host.querySelector<HTMLElement>('mndw-switch');

    expect(control?.parentElement?.hasAttribute('tabindex')).toBe(false);
    control?.focus();
    expect(document.activeElement).toBe(control);

    renderer.update({node: host, row: pinned, value: undefined, colId: 'autostart'});
    flushSync();

    expect(host.querySelector('mndw-switch')).toBe(control);
    expect(control?.parentElement?.getAttribute('tabindex')).toBe('0');
    // The browser drops focus from a switch that becomes disabled, so the wrapper that carries the reason takes it.
    expect(document.activeElement).toBe(control?.parentElement);
    renderer.destroy();
  });
});

describe('serviceActionsRenderer', () => {
  it('forwards (action, name) through the closed-over callback', () => {
    const runs: Array<{action: string; name: string}> = [];
    const renderer = serviceActionsRenderer((action, name) => runs.push({action, name}))();
    const row: ServiceRow = {service: entry({name: 'sshd', state: 'stopped'}), busy: false, rowError: false,
      compact: false};

    renderer.mount({node: host, row, value: undefined, colId: 'actions'});
    flushSync();

    const buttons = Array.from(host.querySelectorAll<HTMLElement>('mndw-button'));

    buttons[0]?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    expect(runs).toEqual([{action: 'start', name: 'sshd'}]);
    renderer.destroy();
  });

  it('keeps the action callback bound to the current row after an update', () => {
    const runs: Array<{action: string; name: string}> = [];
    const renderer = serviceActionsRenderer((action, name) => runs.push({action, name}))();
    const first: ServiceRow = {service: entry({name: 'first', state: 'stopped'}), busy: false, rowError: false,
      compact: false};
    const second: ServiceRow = {service: entry({name: 'second', state: 'stopped'}), busy: false, rowError: false,
      compact: false};

    renderer.mount({node: host, row: first, value: undefined, colId: 'actions'});
    flushSync();
    renderer.update({node: host, row: second, value: undefined, colId: 'actions'});
    flushSync();

    Array.from(host.querySelectorAll<HTMLElement>('mndw-button'))[0]
      ?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    expect(runs).toEqual([{action: 'start', name: 'second'}]);
    renderer.destroy();
  });
});
