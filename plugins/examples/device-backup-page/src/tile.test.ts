import {readFileSync} from 'node:fs';
import {settled} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {PluginInstance} from '@mndw/sdk';
import {
  type TestBackend,
  type TestBackendRoute,
  type TestPluginContext,
  type TestRci,
  createTestBackend,
  createTestPluginContext,
  createTestRci,
  testBackendErrors,
} from '@mndw/sdk/testing';
import {createInstance} from './index';
import {en} from './test-support/catalogs';
import {type Answer, golden, statusBody} from './test-support/wire';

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

interface TileOptions {
  /** What the run route answers; the default starts a run. */
  run?: Answer;
  /** The password flag the router reports; the default has the key set. */
  password?: Record<string, unknown>;
  /** The copies answer; the default is the golden list, with its disk there. */
  copies?: Record<string, unknown>;
}

function mountTile(status: TestBackendRoute = statusBody('status-ok'), options: TileOptions = {}): {
  backend: TestBackend;
  fixture: TestPluginContext;
  host: HTMLElement;
  rci: TestRci;
} {
  const backend = createTestBackend({
    status,
    copies: () => options.copies ?? golden<Answer>('copies').body,
    run: () => {
      const answer = options.run ?? {status: 202, body: {ok: true, started: true}};

      return new Response(JSON.stringify(answer.body), {status: answer.status});
    },
  });
  const rci = createTestRci({
    'probe': () => Promise.resolve({found: true}),
    'show.system.backup.status': () => Promise.resolve(options.password ?? {'password-set': true, 'state': 'idle'}),
  });

  fixture = createTestPluginContext({kind: 'widget', i18n: en, backend, device: {rci}});
  host = document.createElement('div');
  document.body.append(host);
  instance = createInstance(host, fixture.context);

  return {backend, fixture, host, rci};
}

const statusCalls = (backend: TestBackend): unknown[] =>
  backend.callsOf('fetch').filter((call) => call.id === 'status');

describe('device-backup-page dashboard tile', () => {
  it('mounts from a widget context and shows the latest status and next run', async () => {
    const mounted = mountTile();

    await vi.waitFor(() =>
      expect(mounted.host.querySelector('[data-testid="tile-last"]')?.textContent).toContain('Last backup:')
    );
    await settled();

    expect(mounted.host.textContent).toContain('Last backup:');
    expect(mounted.host.textContent).toContain('Dec 13, 2026, 03:30');
    expect(mounted.host.textContent).not.toContain('OK');
    expect(mounted.host.textContent).toContain('Next: Mon, Dec 14, 03:30');
    expect(mounted.host.textContent).toContain('Go to copies');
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

  it('shows the last backup time in the coloured stamp of the page, with no outcome word on success', async () => {
    const mounted = mountTile();

    await vi.waitFor(() => expect(mounted.host.querySelector('[data-testid="tile-time"]')).not.toBeNull());

    const time = mounted.host.querySelector('[data-testid="tile-time"]');

    expect(time?.textContent).toBe('Dec 13, 2026, 03:30');
    expect(time?.getAttribute('data-tone')).toBe('success');
    expect(time?.classList.contains('stamp--success')).toBe(true);
    expect(mounted.host.querySelector('[data-testid="tile-last"]')?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
      'Last backup: Dec 13, 2026, 03:30',
    );
    expect(mounted.host.querySelector('[data-testid="tile-outcome"]')).toBeNull();
    expect(mounted.host.textContent).not.toContain('OK');
  });

  it.each([
    {
      name: 'failed',
      status: statusBody('status-failed'),
      tone: 'error',
      word: 'Failed',
    },
    {
      name: 'unconfirmed',
      status: statusBody('status-ok', (body) => {
        body.last.ok = false;
        body.last.unconfirmed = true;
      }),
      tone: 'warning',
      word: 'Unconfirmed',
    },
  ])('tones the time and names the outcome of a $name backup', async ({status, tone, word}) => {
    const mounted = mountTile(status);

    await vi.waitFor(() => expect(mounted.host.querySelector('[data-testid="tile-outcome"]')).not.toBeNull());

    const time = mounted.host.querySelector('[data-testid="tile-time"]');
    const outcome = mounted.host.querySelector('[data-testid="tile-outcome"]');

    expect(time?.getAttribute('data-tone')).toBe(tone);
    expect(time?.textContent).toBe('Dec 13, 2026, 03:30');
    expect(outcome?.textContent).toBe(word);
    expect(outcome?.getAttribute('data-tone')).toBe(tone);
  });

  it.each([
    ['never run', statusBody('status-new')],
    [
      'running',
      statusBody('status-ok', (body) => {
        body.run.running = true;
      }),
    ],
    [
      'missed',
      statusBody('status-ok', (body) => {
        body.missed = '2026-12-14T03:30:00Z';
      }),
    ],
  ])('keeps the plain text, with no stamp, for a %s backup', async (_name, status) => {
    const mounted = mountTile(status);

    await vi.waitFor(() => expect(mounted.host.querySelector('[data-testid="tile-last"]')?.textContent).toContain(':'));

    expect(mounted.host.querySelector('[data-testid="tile-time"]')).toBeNull();
    expect(mounted.host.querySelector('[data-testid="tile-outcome"]')).toBeNull();
  });

  it('hides the next run when the schedule is off', async () => {
    const mounted = mountTile(statusBody('status-new'));

    await vi.waitFor(() => expect(mounted.host.textContent).toContain('Last backup: no backup yet'));

    expect(mounted.host.querySelector('[data-testid="tile-next"]')).toBeNull();
  });

  it('opens the backup page from Go to copies', async () => {
    const mounted = mountTile();

    await vi.waitFor(() => expect(mounted.host.querySelector('[data-testid="tile-copies"]')).not.toBeNull());
    mounted.host.querySelector<HTMLElement>('[data-testid="tile-copies"]')?.click();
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
    expect(statusCalls(mounted.backend)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1999);
    expect(statusCalls(mounted.backend)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settled();

    expect(mounted.host.textContent).toContain('Dec 13, 2026, 03:30');
    expect(statusCalls(mounted.backend)).toHaveLength(2);
  });

  it('keeps polling while unavailable and recovers when status returns', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});

    const replies = [testBackendErrors.unavailable('status'), statusBody('status-ok')];
    const mounted = mountTile(() => replies.shift() ?? statusBody('status-ok'));

    await vi.advanceTimersByTimeAsync(0);
    await settled();
    expect(mounted.host.textContent).toContain('Backup service unavailable');
    expect(statusCalls(mounted.backend)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(4999);
    expect(statusCalls(mounted.backend)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settled();

    expect(mounted.host.textContent).toContain('Dec 13, 2026, 03:30');
    expect(statusCalls(mounted.backend)).toHaveLength(2);
  });
});

describe('device-backup-page tile buttons', () => {
  const q = (root: HTMLElement, testId: string): HTMLElement & {disabled: boolean} | null =>
    root.querySelector(`[data-testid="${testId}"]`);
  const runs = (mounted: ReturnType<typeof mountTile>): number =>
    mounted.backend.callsOf('fetch').filter((call) => call.id === 'run').length;

  it('shows Back up now and Go to copies, in the page\'s words', async () => {
    const mounted = mountTile();

    await vi.waitFor(() => expect(q(mounted.host, 'tile-run')).not.toBeNull());

    expect(q(mounted.host, 'tile-run')?.textContent).toBe('Back up now');
    expect(q(mounted.host, 'tile-copies')?.textContent).toBe('Go to copies');
    expect(q(mounted.host, 'tile-run')?.disabled).toBe(false);
    expect(q(mounted.host, 'tile-blocked')).toBeNull();
  });

  it('starts a run when Back up now is pressed', async () => {
    const mounted = mountTile();

    await vi.waitFor(() => expect(q(mounted.host, 'tile-run')).not.toBeNull());
    q(mounted.host, 'tile-run')?.click();
    await vi.waitFor(() => expect(runs(mounted)).toBe(1));
    await settled();

    expect(q(mounted.host, 'tile-run-problem')).toBeNull();
  });

  it('shows the running state instead of the button while a run goes, and the button again after it', async () => {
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

    expect(q(mounted.host, 'tile-running')?.textContent?.trim()).toBe('Backup in progress');
    expect(q(mounted.host, 'tile-run')).toBeNull();
    expect(q(mounted.host, 'tile-copies')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(2000);
    await settled();

    expect(q(mounted.host, 'tile-running')).toBeNull();
    expect(q(mounted.host, 'tile-run')).not.toBeNull();
  });

  it.each([
    {
      name: 'no disk chosen',
      reason: 'no-disk',
      text: 'Choose a disk and save first.',
      options: {},
      status: statusBody('status-ok', (body) => {
        body.settings.disk = '';
      }),
    },
    {
      name: 'no security key',
      reason: 'no-password',
      text: 'Set the security key first.',
      options: {password: {'password-set': false, 'state': 'idle'}},
      status: statusBody('status-ok'),
    },
    {
      name: 'a firmware without a full backup',
      reason: 'unsupported',
      text: 'This firmware has no full backup.',
      options: {password: {}},
      status: statusBody('status-ok'),
    },
    {
      name: 'a disk that is away',
      reason: 'disk-away',
      text: 'The disk is not connected.',
      options: {copies: {...golden<Answer>('copies').body, diskPresent: false}},
      status: statusBody('status-ok'),
    },
  ])('keeps Back up now off for $name', async ({reason, text, options, status}) => {
    const mounted = mountTile(status, options);

    await vi.waitFor(() => expect(q(mounted.host, 'tile-blocked')?.getAttribute('data-reason')).toBe(reason));

    expect(q(mounted.host, 'tile-blocked')?.textContent).toContain(text);
    expect(q(mounted.host, 'tile-run')?.disabled).toBe(true);
    q(mounted.host, 'tile-run')?.click();
    await settled();

    expect(runs(mounted)).toBe(0);
  });

  it.each([
    ['no-disk', 409, 'Choose a disk and save first.'],
    ['no-access', 503, 'No access to the router. Grant write access and enable the router session in Settings.'],
    ['unexpected', 500, 'Could not start the backup.'],
  ])('shows the page\'s text when the backend refuses a run with %s', async (code, status, text) => {
    const mounted = mountTile(statusBody('status-ok'), {run: {status, body: {ok: false, error: {code}}}});

    await vi.waitFor(() => expect(q(mounted.host, 'tile-run')).not.toBeNull());
    q(mounted.host, 'tile-run')?.click();
    await vi.waitFor(() => expect(q(mounted.host, 'tile-run-problem')).not.toBeNull());

    expect(q(mounted.host, 'tile-run-problem')?.textContent?.trim()).toBe(text);
  });

  it('reads the status again at once after Back up now, so the running line replaces the button', async () => {
    // The poll is 15 s and no timer is advanced: only the read that follows the start can show the run.
    let started: ReturnType<typeof mountTile> | null = null;
    const mounted = mountTile(() =>
      started !== null && runs(started) > 0
        ? statusBody('status-ok', (body) => {
          body.run.running = true;
        })
        : statusBody('status-ok')
    );

    started = mounted;
    await vi.waitFor(() => expect(q(mounted.host, 'tile-run')).not.toBeNull());
    expect(statusCalls(mounted.backend)).toHaveLength(1);

    q(mounted.host, 'tile-run')?.click();
    await vi.waitFor(() => expect(q(mounted.host, 'tile-running')).not.toBeNull());

    expect(statusCalls(mounted.backend)).toHaveLength(2);
    expect(q(mounted.host, 'tile-run')).toBeNull();
  });

  it('is not an error when a run is already going', async () => {
    const mounted = mountTile(statusBody('status-ok'), {
      run: {status: 409, body: {ok: false, error: {code: 'already-running'}}},
    });

    await vi.waitFor(() => expect(q(mounted.host, 'tile-run')).not.toBeNull());
    q(mounted.host, 'tile-run')?.click();
    // The status read that follows the reply: the start has finished and the tile has judged the answer.
    await vi.waitFor(() => expect(statusCalls(mounted.backend)).toHaveLength(2));
    await settled();

    expect(runs(mounted)).toBe(1);
    expect(q(mounted.host, 'tile-run-problem')).toBeNull();
  });

  it('has no Back up now when the service is down', async () => {
    const backend = createTestBackend({status: testBackendErrors.unavailable('status')});

    fixture = createTestPluginContext({kind: 'widget', i18n: en, backend});
    host = document.createElement('div');
    document.body.append(host);
    instance = createInstance(host, fixture.context);

    await vi.waitFor(() => expect(host?.textContent).toContain('Backup service unavailable'));

    expect(q(host, 'tile-run')).toBeNull();
    expect(q(host, 'tile-copies')).not.toBeNull();
  });
});

describe('device-backup-page tile layout', () => {
  it('asks the dashboard for a 4 by 4 tile that is never shorter than 4 rows', () => {
    const manifest = JSON.parse(readFileSync('manifest.json', 'utf8')) as {widget: {size: Record<string, number>}};

    expect(manifest.widget.size).toEqual({w: 4, h: 4, minW: 3, minH: 4});
  });

  it('keeps a spacing-token gap between the text and the buttons, which wrap when they do not fit', () => {
    const source = readFileSync('src/tile/BackupTile.svelte', 'utf8');

    expect(source).toMatch(/\.actions\s*{[^}]*flex-wrap: wrap;[^}]*margin-top: var\(--mndw-space-3\);/);
    expect(source).not.toMatch(/\d(rem|px)\s*;/);
  });
});
