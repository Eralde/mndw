import {settled} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {PluginInstance} from '@mndw/sdk';
import {
  type TestBackend,
  type TestBackendRoute,
  type TestPluginContext,
  createTestBackend,
  createTestPluginContext,
  testBackendErrors,
} from '@mndw/sdk/testing';
import {createInstance} from './index';
import {en} from './test-support/catalogs';
import {statusBody} from './test-support/wire';

let host: HTMLElement | null = null;
let fixture: TestPluginContext | null = null;
let instance: PluginInstance | null = null;

afterEach(async () => {
  await instance?.unmount();
  instance = null;
  fixture?.unmount();
  fixture = null;
  host?.remove();
  host = null;
  vi.useRealTimers();
});

function mountTile(status: TestBackendRoute = statusBody('status-ok')): {
  backend: TestBackend;
  fixture: TestPluginContext;
  host: HTMLElement;
} {
  const backend = createTestBackend({status});

  fixture = createTestPluginContext({kind: 'widget', i18n: en, backend});
  host = document.createElement('div');
  document.body.append(host);
  instance = createInstance(host, fixture.context);

  return {backend, fixture, host};
}

describe('device-backup-page dashboard tile', () => {
  it('mounts from a widget context and shows the latest status and next run', async () => {
    const mounted = mountTile();

    await vi.waitFor(() =>
      expect(mounted.host.querySelector('[data-testid="tile-last"]')?.textContent).toContain('Last backup:')
    );
    await settled();

    expect(mounted.host.textContent).toContain('Last backup:');
    expect(mounted.host.textContent).toContain('OK');
    expect(mounted.host.textContent).toContain('Next: Mon, Dec 14, 03:30');
    expect(mounted.host.textContent).toContain('Open backup');
    expect(mounted.fixture.tileTitles).toEqual([]);
    mounted.backend.assertNoUnexpected();
  });

  it.each([
    {
      name: 'never run',
      status: statusBody('status-new'),
      text: 'Last backup: no backup yet',
    },
    {
      name: 'running',
      status: statusBody('status-ok', (body) => {
        body.run.running = true;
      }),
      text: 'Last backup: running',
    },
    {
      name: 'failed',
      status: statusBody('status-failed'),
      text: 'Failed',
    },
    {
      name: 'unconfirmed',
      status: statusBody('status-ok', (body) => {
        body.last.ok = false;
        body.last.unconfirmed = true;
      }),
      text: 'Unconfirmed',
    },
    {
      name: 'missed',
      status: statusBody('status-ok', (body) => {
        body.missed = '2026-12-14T03:30:00Z';
      }),
      text: 'Missed at Mon, Dec 14, 03:30',
    },
  ])('renders $name status', async ({name: _name, status, text}) => {
    const mounted = mountTile(status);

    await vi.waitFor(() => expect(mounted.host.textContent).toContain(text));

    if (text === 'Failed') {
      expect(mounted.host.textContent).toContain('Dec 13, 2026, 03:30');
      expect(mounted.host.textContent).not.toContain('copy-failed');
    }

    if (text === 'Unconfirmed') {
      expect(mounted.host.textContent).toContain('Dec 13, 2026, 03:30');
    }
  });

  it('hides the next run when the schedule is off', async () => {
    const mounted = mountTile(statusBody('status-new'));

    await vi.waitFor(() => expect(mounted.host.textContent).toContain('Last backup: no backup yet'));

    expect(mounted.host.querySelector('[data-testid="tile-next"]')).toBeNull();
  });

  it('opens the backup page from the tile', async () => {
    const mounted = mountTile();

    await vi.waitFor(() => expect(mounted.host.querySelector('[data-testid="tile-open"]')).not.toBeNull());
    mounted.host.querySelector<HTMLElement>('[data-testid="tile-open"]')?.click();
    await settled();

    expect(mounted.fixture.navigationCalls).toEqual([
      {kind: 'plugin-page', plugin: 'device-backup-page'},
    ]);
  });

  it.each([
    ['unavailable', testBackendErrors.unavailable('status'), 'Backup service unavailable'],
    ['not approved', testBackendErrors.notApproved('status'), 'Plugin not approved'],
  ])('shows %s when status cannot be read', async (_name, failure, message) => {
    const backend = createTestBackend({status: failure});

    fixture = createTestPluginContext({kind: 'widget', i18n: en, backend});
    host = document.createElement('div');
    document.body.append(host);
    instance = createInstance(host, fixture.context);

    await vi.waitFor(() => expect(host?.textContent).toContain(message));
  });

  it('stops its status request when the tile unmounts', async () => {
    const backend = createTestBackend({
      status: () => new Promise<Response>(() => {}),
    });

    fixture = createTestPluginContext({kind: 'widget', i18n: en, backend});
    host = document.createElement('div');
    document.body.append(host);
    instance = createInstance(host, fixture.context);

    await vi.waitFor(() => expect(backend.callsOf('fetch')).toHaveLength(1));

    const signal = backend.callsOf('fetch')[0]?.options.signal;

    expect(signal?.aborted).toBe(false);
    await instance.unmount();
    instance = null;

    expect(signal?.aborted).toBe(true);
    fixture.unmount();
  });

  it('polls a running backup faster and shows its finished status', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});

    const statuses = [
      statusBody('status-ok', (body) => {
        body.run.running = true;
      }),
      statusBody('status-ok'),
    ];
    const mounted = mountTile(() => statuses.shift() ?? statusBody('status-ok'));

    await vi.advanceTimersByTimeAsync(0);
    await settled();
    expect(mounted.host.textContent).toContain('Last backup: running');
    expect(mounted.backend.callsOf('fetch')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1999);
    expect(mounted.backend.callsOf('fetch')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settled();

    expect(mounted.host.textContent).toContain('OK');
    expect(mounted.backend.callsOf('fetch')).toHaveLength(2);
  });

  it('keeps polling while unavailable and recovers when status returns', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});

    const replies = [testBackendErrors.unavailable('status'), statusBody('status-ok')];
    const mounted = mountTile(() => replies.shift() ?? statusBody('status-ok'));

    await vi.advanceTimersByTimeAsync(0);
    await settled();
    expect(mounted.host.textContent).toContain('Backup service unavailable');
    expect(mounted.backend.callsOf('fetch')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(4999);
    expect(mounted.backend.callsOf('fetch')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settled();

    expect(mounted.host.textContent).toContain('OK');
    expect(mounted.backend.callsOf('fetch')).toHaveLength(2);
  });
});
