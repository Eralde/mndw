import {settled} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {testBackendErrors} from '@mndw/sdk/testing';
import type {MndwInput, MndwSegmented, MndwSwitch} from '@mndw/ui';
import {type Answer, golden, previewBody, statusBody} from './test-support/wire';
import {type Backend, type Mounted, backendWith, choose, mountPage, type} from './test-support/page';

let mounted: Mounted | null = null;
let current: Backend | null = null;

const mountedState = (): Backend => {
  if (current === null) {
    throw new Error('no page is open');
  }

  return current;
};

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.useRealTimers();
});

function open(
  change?: (backend: Backend) => void,
  live?: Parameters<typeof mountPage>[1],
  settingsHref?: string,
): Mounted {
  const state = backendWith(change);

  current = state;
  mounted = mountPage(state, live, settingsHref);

  return mounted;
}

const SETTINGS_CARD = '[data-testid="schedule-card"]';

/** Clicks a tab the way the user does and waits until its panel shows. */
async function openTab(page: Mounted, id: 'copies' | 'settings'): Promise<void> {
  const tab = page.host.querySelector<HTMLElement>(`mndw-tab#${id}`);

  if (tab === null) {
    throw new Error(`no tab ${id}`);
  }

  tab.click();
  await settled();
}

/** Waits for the page to load, then shows the given tab; Settings holds the form, Copies the run and the list. */
async function ready(page: Mounted, tab: 'copies' | 'settings' = 'settings'): Promise<void> {
  await vi.waitFor(() => expect(page.has('run-card')).toBe(true));

  if (tab === 'copies') {
    return;
  }

  await openTab(page, 'settings');
  await vi.waitFor(() => expect(page.host.querySelector(SETTINGS_CARD)).not.toBeNull());
  await vi.waitFor(() => expect(page.has('reading') || page.has('preview-error')).toBe(true));
  await settled();
}

const text = (page: Mounted, testId: string): string => (page.q(testId).textContent ?? '').replace(/\s+/g, ' ').trim();

describe('the backup password', () => {
  it('shows that a password is set, through the browser session and without the backend', async () => {
    const page = open((backend) => {
      backend.down = testBackendErrors.unavailable('status');
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.has('password-card')).toBe(true));

    expect(page.q('password-card').dataset.state).toBe('set');
    expect(text(page, 'password-card')).toContain('Set');
    expect(page.rci.queries[0]?.path).toBe('show.system.backup.status');
  });

  it('says why the key matters when it is not set', async () => {
    const page = open((backend) => {
      backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('not-set'));

    expect(text(page, 'password-card')).toContain('Security key');
    expect(text(page, 'password-card')).toContain('only when a security key is set');
  });

  it('says a firmware without the endpoint has no full backup', async () => {
    const page = open((backend) => {
      backend.password = () => Promise.resolve(Object.assign(new Error('not found'), {status: 404}));
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('unsupported'));

    expect(text(page, 'password-card')).toContain('This firmware has no full backup.');
  });

  it('says so when the router could not be asked', async () => {
    const page = open((backend) => {
      backend.password = () => Promise.resolve(new Error('network'));
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('unknown'));
  });

  it.each(['unsupported', 'unknown'] as const)('offers no key form when the state is %s', async (state) => {
    const page = open((backend) => {
      backend.password = () =>
        state === 'unknown'
          ? Promise.resolve(new Error('network'))
          : Promise.resolve(Object.assign(new Error('not found'), {status: 404}));
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe(state));

    expect(page.has('key-form')).toBe(false);
  });
});

describe('setting the security key', () => {
  const KEY = 'correct horse 9';

  type Control = HTMLElement & {value: string; disabled: boolean};

  const control = (page: Mounted, testId: string): Control => page.q(testId) as Control;

  const fill = async (page: Mounted, key: string, repeat: string): Promise<void> => {
    await type(control(page, 'key'), key);
    await type(control(page, 'key-repeat'), repeat);
  };

  const press = async (page: Mounted): Promise<void> => {
    control(page, 'key-set').click();
    await vi.waitFor(() => expect(page.q('key-outcome').dataset.outcome).not.toBe(''));
  };

  const notSet = (backend: Backend): void => {
    backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
  };

  const openForm = async (change?: (backend: Backend) => void): Promise<Mounted> => {
    const page = open((backend) => {
      notSet(backend);
      change?.(backend);
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.has('key-form')).toBe(true));

    return page;
  };

  it('keeps Set off until both fields hold the same, non-empty key, and says when they differ', async () => {
    const page = await openForm();

    expect(control(page, 'key-set').disabled).toBe(true);

    await fill(page, KEY, '');

    expect(control(page, 'key-set').disabled).toBe(true);

    await fill(page, KEY, `${KEY}x`);

    expect(control(page, 'key-set').disabled).toBe(true);
    expect(page.host.textContent).toContain('The keys do not match.');

    await fill(page, KEY, KEY);

    expect(control(page, 'key-set').disabled).toBe(false);
    expect(page.host.textContent).not.toContain('The keys do not match.');
    expect(page.rci.queries.map((query) => query.path)).not.toContain('system.backup.password.set');
  });

  it('sends the key once to the router, then reads the state again and shows Set', async () => {
    let isSet = false;
    const page = await openForm((backend) => {
      backend.password = () => Promise.resolve({'password-set': isSet, 'state': 'idle'});
      backend.setKey = () => {
        isSet = true;

        return Promise.resolve({});
      };
    });

    await fill(page, KEY, KEY);
    await press(page);

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('set'));

    expect(page.rci.queries.filter((query) => query.path === 'system.backup.password.set')).toEqual([
      {path: 'system.backup.password.set', data: {password: KEY}, extractData: false},
    ]);
    expect(page.rci.queries.map((query) => query.path)).toEqual([
      'show.system.backup.status',
      'system.backup.password.set',
      'show.system.backup.status',
    ]);
    expect(page.q('key-outcome').dataset.outcome).toBe('saved');
    expect(text(page, 'key-outcome')).toBe('The router took the security key.');
    expect(text(page, 'password-card')).toContain('does not re-encrypt the copies already on the disk');
  });

  it('warns that the key cannot be recovered, and that a change leaves the old copies on the old key', async () => {
    const unset = await openForm();

    expect(text(unset, 'password-card')).toContain('cannot be recovered from the router');
    expect(text(unset, 'password-card')).not.toContain('does not re-encrypt');

    await unset.unmount();
    mounted = null;

    const set = await openForm((backend) => {
      backend.password = () => Promise.resolve({'password-set': true, 'state': 'idle'});
    });

    expect(text(set, 'password-card')).toContain('cannot be recovered from the router');
    expect(text(set, 'password-card')).toContain('they keep the old key');
  });

  it.each([
    ['an error status in the reply', () =>
      Promise.resolve({system: {backup: {password: {set: {status: [{
        status: 'error',
        code: '1',
        message: `rejected ${KEY}`,
      }]}}}}})],
    ['a request that fails', () => Promise.reject(new Error(`network ${KEY}`))],
  ])('says so in plain words on %s, and does not read the state again', async (_name, answer) => {
    const page = await openForm((backend) => {
      backend.setKey = answer;
    });

    await fill(page, KEY, KEY);
    await press(page);

    expect(page.q('key-outcome').dataset.outcome).toBe('failed');
    expect(text(page, 'key-outcome')).toBe('The router did not accept the security key. Try again.');
    expect(page.host.textContent).not.toContain(KEY);
    expect(page.host.textContent).not.toContain('rejected');
    expect(page.q('password-card').dataset.state).toBe('not-set');
    expect(page.rci.queries.filter((query) => query.path === 'show.system.backup.status')).toHaveLength(1);
  });

  it.each([
    ['takes it', () => Promise.resolve({})],
    ['refuses it', () => Promise.resolve({status: [{status: 'error'}]})],
    ['does not answer', () => Promise.reject(new Error('network'))],
  ])('empties both fields once the router %s', async (_name, answer) => {
    const page = await openForm((backend) => {
      backend.setKey = answer;
    });

    await fill(page, KEY, KEY);
    await press(page);

    expect(control(page, 'key').value).toBe('');
    expect(control(page, 'key-repeat').value).toBe('');
    expect(control(page, 'key-set').disabled).toBe(true);
  });

  it.each([
    ['takes it', () => Promise.resolve({})],
    ['refuses it', () => Promise.resolve({status: [{status: 'error', message: KEY}]})],
    ['does not answer', () => Promise.reject(new Error(KEY))],
  ])('hands the key only to the router when it %s', async (_name, answer) => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined)
    );
    const page = await openForm((backend) => {
      backend.setKey = answer;
    });

    await fill(page, KEY, KEY);
    await press(page);
    await settled();

    const leaked = (value: unknown): boolean => JSON.stringify(value)?.includes(KEY) === true;

    expect(spies.flatMap((spy) => spy.mock.calls).some(leaked)).toBe(false);
    expect(leaked(page.fixture.toastCalls)).toBe(false);
    expect(leaked(page.backend.callsOf('fetch'))).toBe(false);
    expect(leaked({...localStorage})).toBe(false);
    expect(leaked({...sessionStorage})).toBe(false);
    expect(leaked(await page.fixture.context.storage.instance.keys())).toBe(false);
    expect(leaked(await page.fixture.context.storage.shared.keys())).toBe(false);
    expect(leaked(location.href)).toBe(false);
    expect(leaked(page.host.textContent)).toBe(false);

    vi.restoreAllMocks();
  });
});

describe('the tabs', () => {
  const selected = (page: Mounted): string => (page.q('tabs') as HTMLElement & {value: string}).value;

  it('opens on Copies, with the run and the list and none of the settings', async () => {
    const page = open();

    await ready(page, 'copies');
    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    expect([...page.host.querySelectorAll('mndw-tab')].map((tab) => tab.textContent?.trim())).toEqual([
      'Copies',
      'Settings',
    ]);
    expect(selected(page)).toBe('copies');
    expect(page.has('run-now')).toBe(true);

    for (const settingsOnly of ['destination-card', 'schedule-card', 'save', 'password-card']) {
      expect(page.has(settingsOnly), settingsOnly).toBe(false);
    }
  });

  it('keeps the disk, the schedule, Save and the security key in Settings, and the run and the list out of it', async () => {
    const page = open();

    await ready(page);

    expect(selected(page)).toBe('settings');

    for (const settingsOnly of ['destination-card', 'schedule-card', 'save', 'password-card']) {
      expect(page.has(settingsOnly), settingsOnly).toBe(true);
    }

    for (const copiesOnly of ['run-card', 'run-now', 'copies-card']) {
      expect(page.has(copiesOnly), copiesOnly).toBe(false);
    }
  });

  it.each([
    ['no-disk', 'Choose a disk and save first.', (backend: Backend) => {
      backend.status = statusBody('status-new');
    }],
    ['no-password', 'Set the security key first.', (backend: Backend) => {
      backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
    }],
    ['disk-away', 'The disk is not connected. The list shows what was saved', (backend: Backend) => {
      backend.copies = {...backend.copies, diskPresent: false};
    }],
  ])('puts one notice on Copies when %s, and its button opens Settings', async (reason, sentence, change) => {
    const page = open(change);

    await vi.waitFor(() => expect(page.has('blocked')).toBe(true));

    expect(page.host.querySelectorAll('[data-testid="blocked"]')).toHaveLength(1);
    expect(page.q('blocked').dataset.reason).toBe(reason);
    expect(text(page, 'blocked')).toContain(sentence);
    expect((page.q('run-now') as HTMLElement & {disabled: boolean}).disabled).toBe(true);

    page.q('open-settings').click();
    await settled();

    expect(selected(page)).toBe('settings');
    await vi.waitFor(() => expect(page.has('schedule-card')).toBe(true));
    expect(page.has('blocked')).toBe(false);
  });

  it('says a firmware without a full backup blocks the run, with nothing to change in Settings', async () => {
    const page = open((backend) => {
      backend.password = () => Promise.resolve(Object.assign(new Error('not found'), {status: 404}));
    });

    await vi.waitFor(() => expect(page.has('blocked')).toBe(true));

    expect(page.q('blocked').dataset.reason).toBe('unsupported');
    expect(page.has('open-settings')).toBe(false);
  });

  it('shows no notice when nothing blocks the run', async () => {
    const page = open();

    await ready(page, 'copies');
    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    expect(page.has('blocked')).toBe(false);
    expect((page.q('run-now') as HTMLElement & {disabled: boolean}).disabled).toBe(false);
  });

  it('stays on the chosen tab when a poll redraws the page, and opens on Copies at the next visit', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    await settled();

    expect(page.count('status')).toBeGreaterThan(2);
    expect(selected(page)).toBe('settings');
    expect(page.has('schedule-card')).toBe(true);
    expect(page.has('run-card')).toBe(false);

    await page.unmount();

    const again = open();

    await ready(again, 'copies');

    expect(selected(again)).toBe('copies');
  });

  it('stays on the chosen tab while a run is polled every 2 s', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open((backend) => {
      backend.status = statusBody('status-ok', (body) => {
        body.run = {running: true, phase: 'copying', startedAt: '2026-12-13T12:00:00Z', elapsedSec: 12};
      });
    });

    await ready(page);
    await vi.advanceTimersByTimeAsync(6000);
    await settled();

    expect(page.count('status')).toBeGreaterThan(2);
    expect(selected(page)).toBe('settings');
    expect(page.has('schedule-card')).toBe(true);
  });

  it('keeps the tabs and the security key reachable when the backend does not answer', async () => {
    const page = open((backend) => {
      backend.down = testBackendErrors.unavailable('status');
    });

    await vi.waitFor(() => expect(page.has('backend-down')).toBe(true));

    expect(selected(page)).toBe('copies');

    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('password-card')).toBe(true));

    expect(page.has('schedule-card')).toBe(false);
  });
});

describe('a backend that does not answer', () => {
  it.each(
    [
      ['blocked', {kind: 'service', state: 'blocked', retryAfterSeconds: null, blockers: [{
        capability: 'persistent-rci-session:write',
        reason: 'capability-not-granted',
      }]}, 'Grant write access and enable the router session in Settings.'],
      [
        'unavailable',
        {kind: 'service', state: 'unavailable', retryAfterSeconds: null},
        'does not answer. Grant write access',
      ],
      ['starting', {kind: 'service', state: 'starting', retryAfterSeconds: 2}, 'The backup service is starting.'],
      ['disabled', {kind: 'service', state: 'disabled', retryAfterSeconds: null}, 'The plugin is disabled.'],
      ['not-approved', {kind: 'service', state: 'not-approved', retryAfterSeconds: null}, 'not approved yet'],
    ] as const,
  )('explains a %s backend', async (reason, live, sentence) => {
    const page = open((backend) => {
      backend.down = testBackendErrors.unavailable('status');
    }, live as never);

    await vi.waitFor(() => expect(page.has('backend-down')).toBe(true));

    expect(page.q('backend-down').dataset.reason).toBe(reason);
    expect(text(page, 'backend-down')).toContain(sentence);
    // Nothing else can work without the backend.
    expect(page.has('destination-card')).toBe(false);
    expect(page.has('schedule-card')).toBe(false);
  });

  it('links to Settings for a missing grant', async () => {
    const page = open((backend) => {
      backend.down = testBackendErrors.unavailable('status');
    }, {kind: 'service', state: 'blocked', retryAfterSeconds: null, blockers: [{
      capability: 'persistent-rci-session:write',
      reason: 'capability-not-granted',
    }]}, '/settings/plugins');

    await vi.waitFor(() => expect(page.has('backend-down')).toBe(true));

    const link = page.q('backend-down').querySelector('a');

    expect(link?.textContent).toBe('Open Settings');
    expect(link?.getAttribute('href')).toBe('/settings/plugins');
  });

  it('recovers by itself once the backend answers', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const state = backendWith((backend) => {
      backend.down = testBackendErrors.unavailable('status');
    });

    mounted = mountPage(state);
    await vi.waitFor(() => expect(mounted?.has('backend-down')).toBe(true));

    state.down = null;
    await vi.advanceTimersByTimeAsync(5000);
    await vi.waitFor(() => expect(mounted?.has('run-card')).toBe(true));

    expect(mounted.has('backend-down')).toBe(false);
  });
});

describe('the destination', () => {
  it('offers the disks with size, free space and file system, and the Entware line for the chosen one', async () => {
    const page = open((backend) => {
      backend.disks = {ok: true, disks: [
        {...(golden<Answer>('disks').body.disks as Array<Record<string, unknown>>)[0], totalBytes: 2_000_000_000_000,
          freeBytes: 1_500_000_000_000},
        {uuid: 'aaaa-bbbb', label: 'Camera', manufacturer: '', product: '', fsType: 'ntfs', totalBytes: 8_000_000_000,
          freeBytes: 1_000_000_000, usable: false, problem: 'unsupported-filesystem', entware: false},
        {uuid: 'cccc-dddd', label: '', manufacturer: 'Samsung', product: 'T7', fsType: 'ext4',
          totalBytes: 1_000_000_000, freeBytes: 0, usable: false, problem: 'not-mounted', entware: false},
      ]};
    });

    await ready(page);
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBeGreaterThan(2));

    const options = [...page.q('destination-card').querySelectorAll('mndw-option')];

    expect(options.map((option) => option.textContent?.trim())).toEqual([
      'ext4 · 2 TB · 1.5 TB free · ext4',
      'Camera · 8 GB · 1 GB free · ntfs · file system not supported',
      'Samsung T7 · 1 GB · 0 B free · ext4 · not mounted',
    ]);
    expect(options.map((option) => (option as HTMLElement & {disabled: boolean}).disabled)).toEqual([
      false,
      true,
      true,
    ]);
    expect(page.q('entware-line').textContent).toBe('Entware is on this disk; if the disk fails, both are lost.');
  });

  it('shows "No external disk" and keeps the schedule off until a disk is chosen', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-new');
      backend.disks = {ok: true, disks: []};
    });

    await ready(page);
    await vi.waitFor(() => expect(page.has('no-disk')).toBe(true));

    expect(text(page, 'no-disk')).toContain('No external disk');
    expect((page.q('schedule-switch') as MndwSwitch).disabled).toBe(true);
    expect(text(page, 'schedule-card')).toContain('Choose a disk to turn the schedule on.');

    await openTab(page, 'copies');

    expect((page.q('run-now') as HTMLElement & {disabled: boolean}).disabled).toBe(true);
    expect(page.has('copies-card')).toBe(false);
  });

  it('turns the schedule switch on once a disk is chosen', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-new');
    });

    await ready(page);
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(1));
    await choose(page.q('disk-select'), 'd4d01d6d-bba0-45dd-adcd-16c9ea80c1d0');

    expect((page.q('schedule-switch') as MndwSwitch).disabled).toBe(false);
  });

  it.each([
    [503, 'no-access', 'Could not read the disks: the plugin has no access to the router.'],
    [502, 'timeout', 'The router did not answer when asked for its disks.'],
    [500, 'io-error', 'Could not read the list of disks.'],
  ])('reports a disk list the router refused (%s %s)', async (status, code, sentence) => {
    const page = open((backend) => {
      backend.disks = {ok: false, error: {code}};
      backend.disksStatus = status;
    });

    await ready(page);
    await vi.waitFor(() => expect(page.has('disks-error')).toBe(true));

    expect(text(page, 'disks-error')).toBe(sentence);
    // The saved destination stays on the form, so the page does not forget it.
    expect(page.has('subfolder')).toBe(true);
    expect(page.has('no-disk')).toBe(false);
  });
});

describe('the schedule card', () => {
  it.each([
    ['0 4 * * *', 'daily'],
    ['0 4 * * 1', 'weekly'],
    ['0 4 * * 1-5', 'custom'],
    ['0 4 15 * *', 'monthly'],
    ['0 4 29 * *', 'custom'],
  ])('shows the saved %s as %s', async (cron, choice) => {
    const page = open((backend) => {
      backend.status = statusBody('status-ok', (body) => {
        body.settings.cron = cron;
        body.next = undefined;
      });
    });

    await ready(page);
    await vi.waitFor(() => expect((page.q('quick-choice') as MndwSegmented).value).toBe(choice));
    expect(page.has('quick-time')).toBe(choice !== 'custom');
  });

  it('reads the saved schedule in words with the next runs and the router zone', async () => {
    const page = open((backend) => {
      backend.previewOf = (cron) => ({
        ...previewBody(cron),
        zone: 'Europe/Brussels',
        zoneKnown: true,
        next: ['2026-12-14T03:30:00+01:00', '2026-12-15T03:30:00+01:00', '2027-03-28T03:30:00+02:00'],
      });
    });

    await ready(page);

    expect(text(page, 'reading')).toBe('At 03:30, every day');
    expect(text(page, 'preview')).toContain('Next runs (router time, Europe/Brussels)');
    expect([...page.q('next-runs').querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      'Mon, Dec 14, 03:30',
      'Tue, Dec 15, 03:30',
      'Sun, Mar 28, 03:30',
    ]);
  });

  it('says when the router zone is not known', async () => {
    const page = open();

    await ready(page);

    expect(text(page, 'preview')).toContain('Next runs (UTC; the router\'s time zone is not known)');
  });

  it('writes the cron field for a quick choice and previews it at once', async () => {
    const page = open();

    await ready(page);
    await choose(page.q('quick-choice'), 'weekly');

    expect((page.q('cron') as MndwInput).value).toBe('30 3 * * 1');
    await vi.waitFor(() => expect(page.posted('schedule-preview')).toContainEqual({cron: '30 3 * * 1'}));
    await vi.waitFor(() => expect(text(page, 'reading')).toBe('At 03:30, every Monday'));
    expect((page.q('quick-choice') as MndwSegmented).value).toBe('weekly');
  });

  it('changes the time, weekday and day of a quick choice', async () => {
    const page = open();

    await ready(page);
    await choose(page.q('quick-choice'), 'weekly');
    await vi.waitFor(() => expect(page.has('quick-weekday')).toBe(true));
    await type(page.q('quick-time'), '4:15', 'change');
    await vi.waitFor(() => expect((page.q('cron') as MndwInput).value).toBe('15 4 * * 1'));
    await choose(page.q('quick-weekday'), '0');
    await vi.waitFor(() => expect((page.q('cron') as MndwInput).value).toBe('15 4 * * 0'));
    await choose(page.q('quick-choice'), 'monthly');
    await vi.waitFor(() => expect(page.has('quick-day')).toBe(true));
    await choose(page.q('quick-day'), '28');
    await vi.waitFor(() => expect((page.q('cron') as MndwInput).value).toBe('15 4 28 * *'));
  });

  it('refuses a time that is not HH:MM and leaves the cron field alone', async () => {
    const page = open();

    await ready(page);
    await type(page.q('quick-time'), '25:00', 'change');

    expect(page.q('schedule-card').textContent).toContain('Enter the time as HH:MM');
    expect((page.q('cron') as MndwInput).value).toBe('30 3 * * *');
    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(true);
  });

  it('keeps Custom when the user picks it, even for a text that fits a quick choice', async () => {
    const page = open();

    await ready(page);
    await choose(page.q('quick-choice'), 'custom');

    expect(page.has('quick-time')).toBe(false);
    expect((page.q('cron') as MndwInput).value).toBe('30 3 * * *');
  });

  it('previews typed text after 300 ms, once, and words it', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);

    const before = page.count('schedule-preview');

    await type(page.q('cron'), '0 4 * * 1');
    await type(page.q('cron'), '0 4 * * 1-');
    await type(page.q('cron'), '0 4 * * 1-5');
    await vi.advanceTimersByTimeAsync(299);

    expect(page.count('schedule-preview')).toBe(before);

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(page.count('schedule-preview')).toBe(before + 1));
    await vi.waitFor(() => expect(text(page, 'reading')).toBe('At 04:00, Monday to Friday'));

    expect(page.posted('schedule-preview').at(-1)).toEqual({cron: '0 4 * * 1-5'});
    expect((page.q('quick-choice') as MndwSegmented).value).toBe('custom');
  });

  it.each([
    ['0 25 * * *', 'Hour 25 is outside 0–23'],
    ['0 4 * *', 'Five fields are needed, found 4'],
    ['* 3 * * *', 'Runs at most once an hour: give one minute value'],
    ['0 0 30 2 *', 'This schedule never runs (for example, 30 February)'],
  ])('words the error of %s and keeps Save off', async (cron, sentence) => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await type(page.q('cron'), cron);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(page.has('preview-error')).toBe(true));

    expect(text(page, 'preview-error')).toBe(sentence);
    expect(page.has('next-runs')).toBe(false);
    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(true);
  });

  it('says so when the schedule could not be checked at all', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open((backend) => {
      backend.previewOf = () => {
        throw new Error('down');
      };
    });

    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('preview-error')).toBe(true));

    expect(text(page, 'preview-error')).toBe('Could not check the schedule. Try again.');
  });

  it('notes that a day step restarts every month', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-ok', (body) => {
        body.settings.cron = '0 4 */2 * *';
      });
    });

    await ready(page);

    expect(text(page, 'reading')).toBe('At 04:00, on odd days');
    expect(text(page, 'preview')).toContain('The count restarts on the 1st of each month');
  });
});

describe('saving', () => {
  const NAME = 'd4d01d6d-bba0-45dd-adcd-16c9ea80c1d0';

  it('sends the destination and the schedule in one request', async () => {
    const page = open();

    await ready(page);
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(1));
    await type(page.q('subfolder'), 'nightly');
    await choose(page.q('quick-choice'), 'monthly');
    await type(page.q('keep'), '12');
    await vi.waitFor(() => expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(false));

    (page.q('save')).click();

    await vi.waitFor(() => expect(page.has('saved')).toBe(true));

    expect(page.posted('settings')).toEqual([
      {enabled: true, cron: '30 3 1 * *', keepLocal: 12, disk: NAME, subfolder: 'nightly'},
    ]);
    expect(page.has('form-problem')).toBe(false);
  });

  it('keeps Save off until something changes', async () => {
    const page = open();

    await ready(page);

    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(true);

    await type(page.q('subfolder'), 'other');

    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(false);
    expect(page.q('save').parentElement?.textContent).toContain('Unsaved changes');
  });

  it.each([
    ['0', 'Keep from 1 to 30 copies.'],
    ['31', 'Keep from 1 to 30 copies.'],
    ['', 'Keep from 1 to 30 copies.'],
    ['2.5', 'Keep from 1 to 30 copies.'],
  ])('keeps copies to 1–30: %s is refused before it is sent', async (value, sentence) => {
    const page = open();

    await ready(page);
    await type(page.q('keep'), value);

    expect(page.q('schedule-card').textContent).toContain(sentence);
    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(true);
  });

  it.each(['1', '30'])('accepts %s copies', async (value) => {
    const page = open();

    await ready(page);
    await type(page.q('keep'), value);

    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(false);
  });

  it.each([
    ['settings-bad-subfolder', 'destination-card', 'Use letters, digits, dot, dash and underscore'],
    ['settings-bad-cron', 'schedule-card', 'Hour 25 is outside 0–23'],
    ['settings-disk-missing', 'destination-card', 'This disk is not connected.'],
    ['settings-no-disk', 'destination-card', 'Choose a disk first.'],
  ])('shows the refusal %s at its field', async (name, card, sentence) => {
    const refusals = golden<Record<string, Answer>>('errors');
    const page = open((backend) => {
      backend.settings = refusals[name] ?? null;
    });

    await ready(page);
    await type(page.q('subfolder'), 'other');
    (page.q('save')).click();

    await vi.waitFor(() => expect(page.q(card).textContent).toContain(sentence));

    const other = card === 'destination-card' ? 'schedule-card' : 'destination-card';

    expect(page.q(other).textContent).not.toContain(sentence);
    expect(page.has('saved')).toBe(false);
  });

  it('clears a field\'s refusal when the user edits it', async () => {
    const refusals = golden<Record<string, Answer>>('errors');
    const page = open((backend) => {
      backend.settings = refusals['settings-bad-subfolder'] ?? null;
    });

    await ready(page);
    await type(page.q('subfolder'), 'taken');
    (page.q('save')).click();
    await vi.waitFor(() => expect(page.q('destination-card').textContent).toContain('Use letters'));
    await type(page.q('subfolder'), 'fine');

    expect(page.q('destination-card').textContent).not.toContain('Use letters');
  });

  it('shows a refusal that belongs to no field at the form', async () => {
    const page = open((backend) => {
      backend.settings = {status: 503, body: {ok: false, error: {code: 'no-access'}}};
    });

    await ready(page);
    await type(page.q('subfolder'), 'other');
    (page.q('save')).click();

    await vi.waitFor(() => expect(page.has('form-problem')).toBe(true));

    expect(text(page, 'form-problem')).toContain('No access to the router');
  });
});

describe('the last run', () => {
  it('shows when it ran, how it went, how long it took and the size', async () => {
    const page = open();

    await ready(page, 'copies');

    expect(text(page, 'last-run')).toBe('Backup saved Dec 13, 2026, 03:30 · took 14s · 34 MB');
    expect(page.q('last-result').dataset.tone).toBe('success');
    expect(text(page, 'next-run')).toBe('Mon, Dec 14, 03:30');
  });

  it('words a failure, and the missed slot', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-failed');
    });

    await ready(page, 'copies');

    expect(text(page, 'last-result')).toBe('The router could not write the backup: no space left on device');
    expect(page.q('last-result').dataset.tone).toBe('error');
    expect(text(page, 'missed')).toContain('A backup planned for Sat, Dec 12, 03:30 did not run');
  });

  it('says when no backup was made yet and the schedule is off', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-new');
    });

    await ready(page, 'copies');

    expect(text(page, 'last-run')).toBe('No backup yet');
    expect(text(page, 'next-run')).toBe('The schedule is off');
  });

  it('shows the retry time of a failed scheduled run', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-failed', (body) => {
        body.run.retryAt = '2026-12-13T14:00:00Z';
      });
    });

    await ready(page, 'copies');

    expect(text(page, 'next-run')).toContain('retry at Sun, Dec 13, 14:00');
  });

  it('words a copy kept after a timeout as unconfirmed', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-failed', (body) => {
        body.last.code = 'timeout';
        body.last.unconfirmed = true;
        body.last.size = 33_902_592;
      });
    });

    await ready(page, 'copies');

    expect(page.q('last-result').dataset.tone).toBe('warning');
    expect(text(page, 'last-result')).toContain('did not confirm it');
  });
});

describe('Back up now', () => {
  it('starts a run and follows it by polling until it ends', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page, 'copies');

    const listsBefore = page.count('copies');
    const running = statusBody('status-ok', (body) => {
      body.run = {running: true, phase: 'copying', startedAt: '2026-12-13T12:00:00Z', elapsedSec: 12};
    });

    // The next status answer shows the run; the one after it shows the end.
    mountedState().status = running;
    (page.q('run-now')).click();

    await vi.waitFor(() => expect(page.has('running')).toBe(true));

    expect(page.count('run')).toBe(1);
    expect(page.q('running').dataset.phase).toBe('copying');
    expect(text(page, 'running')).toContain('The router is writing the backup to the disk');
    expect(text(page, 'running')).toContain('12s elapsed');
    expect(page.has('run-now')).toBe(false);

    const statusCalls = page.count('status');

    mountedState().status = statusBody('status-ok');
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(page.has('running')).toBe(false));

    expect(page.count('status')).toBeGreaterThan(statusCalls);
    // The end of a run refreshes the copies and the disks.
    await vi.waitFor(() => expect(page.count('copies')).toBeGreaterThan(listsBefore));
    expect(page.has('run-now')).toBe(true);
  });

  it('polls every 15 s when nothing runs', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page, 'copies');

    const calls = page.count('status');

    await vi.advanceTimersByTimeAsync(14_000);
    expect(page.count('status')).toBe(calls);
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.count('status')).toBe(calls + 1);
  });

  it('explains a refusal to start', async () => {
    const page = open((backend) => {
      backend.run = {status: 409, body: {ok: false, error: {code: 'no-disk', field: 'disk'}}};
    });

    await ready(page, 'copies');
    (page.q('run-now')).click();

    await vi.waitFor(() => expect(page.has('run-problem')).toBe(true));

    expect(text(page, 'run-problem')).toBe('Choose a disk and save first.');
  });

  it('is not an error when a run is already going', async () => {
    const page = open((backend) => {
      backend.run = {status: 409, body: {ok: false, error: {code: 'already-running'}}};
    });

    await ready(page, 'copies');
    (page.q('run-now')).click();
    await vi.waitFor(() => expect(page.count('run')).toBe(1));
    await settled();

    expect(page.has('run-problem')).toBe(false);
  });

  it('warns that unsaved changes are not used', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'other');
    await openTab(page, 'copies');

    expect(text(page, 'run-card')).toContain('Unsaved changes are not used by this backup.');
  });
});

describe('what Save sends', () => {
  const saveButton = (page: Mounted): HTMLElement & {disabled: boolean} =>
    page.q('save') as HTMLElement & {disabled: boolean};

  it('keeps Save off while the preview of the typed cron is on its way, then on once it is fine', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await type(page.q('cron'), '0 4 * * 1');

    expect(saveButton(page).disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(saveButton(page).disabled).toBe(false));
  });

  it('keeps Save off while a cron that is wrong is waiting for its preview, so it is never sent', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await type(page.q('cron'), '0 25 * * *');
    (saveButton(page)).click();
    await vi.advanceTimersByTimeAsync(299);

    expect(page.count('settings')).toBe(0);
    expect(saveButton(page).disabled).toBe(true);
  });

  it('keeps Save off when the preview could not be made', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    mountedState().previewOf = () => {
      throw new Error('down');
    };
    await type(page.q('cron'), '0 4 * * 2');
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(text(page, 'preview-error')).toBe('Could not check the schedule. Try again.'));

    expect(saveButton(page).disabled).toBe(true);
  });

  it.each([
    ['../x'],
    ['.hidden'],
    ['a/b'],
    ['a'.repeat(65)],
    [''],
    ['with space'],
  ])('refuses the subfolder %j in the page, at its field, and does not send it', async (value) => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), value);

    expect(page.q('destination-card').textContent).toContain('Use letters, digits, dot, dash and underscore');
    expect(saveButton(page).disabled).toBe(true);
    (saveButton(page)).click();
    expect(page.count('settings')).toBe(0);
  });

  it.each([['nightly'], ['_x'], ['-x'], ['a.b'], ['a'.repeat(64)]])('accepts the subfolder %j', async (value) => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), value);

    expect(page.q('destination-card').textContent).not.toContain('Use letters');
    expect(saveButton(page).disabled).toBe(false);
  });
});

describe('the disk and the copies stay current', () => {
  const COPIES_FIXTURE = 'copies-card';

  it('reloads the copies together with the disks when the disks are refreshed by hand', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has(COPIES_FIXTURE)).toBe(true));
    await openTab(page, 'settings');

    const disks = page.count('disks');
    const copies = page.count('copies');

    mountedState().copies = {...mountedState().copies, diskPresent: false};
    (page.q('refresh-disks')).click();

    await vi.waitFor(() => expect(page.count('disks')).toBe(disks + 1));
    await vi.waitFor(() => expect(page.count('copies')).toBe(copies + 1));
    await openTab(page, 'copies');
    await vi.waitFor(() => expect(page.has('blocked')).toBe(true));

    expect(page.q('blocked').dataset.reason).toBe('disk-away');
  });

  it('turns Download and Delete off on an idle poll after the disk is pulled out', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await vi.waitFor(() => expect(page.has(COPIES_FIXTURE)).toBe(true));
    await ready(page, 'copies');

    expect(page.has('blocked')).toBe(false);

    mountedState().copies = {...mountedState().copies, diskPresent: false};
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(page.has('blocked')).toBe(true));

    expect(page.q('blocked').dataset.reason).toBe('disk-away');

    expect(page.host.querySelectorAll('[data-testid="download-off"]').length).toBeGreaterThan(0);
  });

  it('reloads the copies when the last-run record changed between two polls', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await vi.waitFor(() => expect(page.has(COPIES_FIXTURE)).toBe(true));
    await ready(page, 'copies');

    const disks = page.count('disks');
    const copies = page.count('copies');

    // The run started and ended inside one poll, so the page never saw `running`.
    mountedState().status = statusBody('status-ok', (body) => {
      body.last.startedAt = '2026-12-14T03:30:00Z';
      body.last.finishedAt = '2026-12-14T03:30:20Z';
    });
    await vi.advanceTimersByTimeAsync(15_000);

    await vi.waitFor(() => expect(page.count('disks')).toBe(disks + 1));
    expect(page.count('copies')).toBeGreaterThan(copies);
  });

  it('leaves the disks alone on an idle poll that sees nothing new, and asks for the copies only', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await vi.waitFor(() => expect(page.has(COPIES_FIXTURE)).toBe(true));
    await ready(page, 'copies');

    const disks = page.count('disks');
    const copies = page.count('copies');

    await vi.advanceTimersByTimeAsync(15_000);

    await vi.waitFor(() => expect(page.count('copies')).toBe(copies + 1));
    expect(page.count('disks')).toBe(disks);
  });
});

describe('the copies', () => {
  const NAME = 'KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z';

  it('lists time and size, with a plain download link and no duration column', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const rows = page.host.querySelectorAll('[data-testid="copy-row"]');

    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent?.replace(/\s+/g, ' ')).toContain('Dec 12, 2026, 20:23');
    expect(rows[0]?.textContent).toContain('10 B');
    expect(rows[0]?.textContent).not.toContain('13s');
    expect(page.host.querySelectorAll('thead th')).toHaveLength(3);

    const link = rows[0]?.querySelector('a');

    expect(link?.getAttribute('href')).toBe(`/api/plugins/device-backup-page/download?name=${NAME}`);
    expect(link?.getAttribute('download')).toBe(NAME);
  });

  it('marks a copy the router did not confirm', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const marks = page.host.querySelectorAll('[data-testid="unconfirmed"]');

    expect(marks).toHaveLength(1);
    expect(marks[0]?.closest('tr')?.textContent).toContain('.unconfirmed');
    expect(marks[0]?.textContent).toBe('The router did not confirm this copy');
  });

  it('keeps the list but turns Download and Delete off while the disk is away', async () => {
    const page = open((backend) => {
      backend.copies = {...backend.copies, diskPresent: false};
    });

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    expect(page.host.querySelectorAll('[data-testid="copy-row"]')).toHaveLength(2);
    expect(page.has('download')).toBe(false);
    expect(page.host.querySelectorAll('[data-testid="download-off"]')).toHaveLength(2);
    expect(page.host.querySelector('[data-testid="download-off"]')?.getAttribute('aria-disabled')).toBe('true');

    for (const button of page.host.querySelectorAll<HTMLElement & {disabled: boolean}>('[data-testid="delete"]')) {
      expect(button.disabled).toBe(true);
    }

    expect(text(page, 'blocked')).toContain('The disk is not connected');
  });

  it('asks before deleting, and deletes nothing when the user declines', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));
    (page.host.querySelector('[data-testid="delete"]') as HTMLElement).click();
    await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(1));

    expect(page.fixture.overlay.confirms[0]?.options).toMatchObject({
      title: 'Delete this copy?',
      message: `${NAME} will be removed from the disk.`,
      confirmLabel: 'Delete',
      danger: true,
    });

    page.fixture.overlay.confirms[0]?.answer(false);
    await settled();

    expect(page.count('delete-copy')).toBe(0);
  });

  it('deletes the copy once confirmed and lists again', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const lists = page.count('copies');

    (page.host.querySelector('[data-testid="delete"]') as HTMLElement).click();
    await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(1));
    page.fixture.overlay.confirms[0]?.answer(true);

    await vi.waitFor(() => expect(page.count('delete-copy')).toBe(1));

    expect(page.posted('delete-copy')).toEqual([{name: NAME}]);
    await vi.waitFor(() => expect(page.count('copies')).toBe(lists + 1));
  });

  it('shows why a delete failed', async () => {
    const page = open((backend) => {
      backend.deleteCopy = {status: 409, body: {ok: false, error: {code: 'disk-missing', field: 'disk'}}};
    });

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));
    (page.host.querySelector('[data-testid="delete"]') as HTMLElement).click();
    await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(1));
    page.fixture.overlay.confirms[0]?.answer(true);

    await vi.waitFor(() => expect(page.has('copies-problem')).toBe(true));

    expect(text(page, 'copies-problem')).toBe('The disk is not connected.');
  });

  it('says in one line that restore is done in the router\'s web interface', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    expect(text(page, 'copies-card')).toContain(
      'To restore, open the router\'s web interface and load the file there.',
    );
  });
});
