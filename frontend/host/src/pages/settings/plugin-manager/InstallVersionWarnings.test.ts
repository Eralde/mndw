// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import type {HostLock, InstallVersionWarning} from '../../../runtime/plugin-lock.js';

const {getInstallVersionWarnings} = vi.hoisted(() => ({
  getInstallVersionWarnings: vi.fn<(lock: HostLock) => InstallVersionWarning[]>(),
}));

vi.mock('../../../runtime/plugin-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../runtime/plugin-lock.js')>();

  return {...actual, getInstallVersionWarnings};
});

import InstallVersionWarnings from './InstallVersionWarnings.svelte';
import {appState} from '../../../state/app.svelte.js';

const lock: HostLock = {sdkVersion: '2.0.0', sharedDependencies: {}};

let component: ReturnType<typeof mount> | undefined;

function mountWarnings(lockValue: HostLock | null = lock): HTMLElement {
  const target = document.createElement('div');

  document.body.appendChild(target);

  component = mount(
    InstallVersionWarnings,
    {
      target,
      props: lockValue === null ? {} : {lock: lockValue},
    },
  );

  flushSync();

  return target;
}

function warning(kind: InstallVersionWarning['kind'], name: string): InstallVersionWarning {
  return {
    kind,
    name,
    pluginVersion: '2.0.0',
    hostVersion: '0.5.0',
  };
}

beforeEach(() => {
  appState.locale = 'en';

  getInstallVersionWarnings.mockReset();
  getInstallVersionWarnings.mockReturnValue([]);
});

afterEach(async () => {
  if (component !== undefined) {
    await unmount(component);

    component = undefined;
  }

  document.body.innerHTML = '';
});

describe('InstallVersionWarnings', () => {
  it('renders the SDK major version warning', () => {
    getInstallVersionWarnings.mockReturnValue([warning('sdk-major', '@mndw/sdk')]);

    const target = mountWarnings();

    expect(target.querySelector('[role="note"]')?.textContent).toContain('Version compatibility');
    expect(target.querySelector('li')?.textContent).toBe(
      'Built for @mndw/sdk 2.0.0; this dashboard provides 0.5.0. The plugin may not work.',
    );
    expect(target.textContent).toContain('You can still install it.');
  });

  it('renders the newer SDK minor warning', () => {
    getInstallVersionWarnings.mockReturnValue([{
      kind: 'sdk-newer-minor',
      name: '@mndw/sdk',
      pluginVersion: '1.5.0',
      hostVersion: '1.3.0',
    }]);

    const target = mountWarnings();

    expect(target.querySelector('li')?.textContent).toBe(
      'Built for a newer @mndw/sdk (1.5.0) than this dashboard provides (1.3.0). Some features may not work.',
    );
  });

  it('renders the shared dependency major warning', () => {
    getInstallVersionWarnings.mockReturnValue([warning('shared-major', 'rxjs')]);

    const target = mountWarnings();

    expect(target.querySelector('li')?.textContent).toBe(
      'Built for rxjs 2.0.0; this dashboard provides 0.5.0. The plugin may not work.',
    );
  });

  it('renders no warning section when there are no warnings', () => {
    const target = mountWarnings();

    expect(getInstallVersionWarnings).toHaveBeenCalledWith(lock);
    expect(target.querySelector('[role="note"]')).toBeNull();
    expect(target.textContent).not.toContain('Version compatibility');
    expect(target.textContent).not.toContain('You can still install it.');
  });

  it('renders no warning section when no lock is provided', () => {
    const target = mountWarnings(null);

    expect(getInstallVersionWarnings).not.toHaveBeenCalled();
    expect(target.querySelector('[role="note"]')).toBeNull();
  });
});
