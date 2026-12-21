import {readFileSync} from 'node:fs';
import {settled} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {testBackendErrors} from '@mndw/sdk/testing';
import type {MndwField, MndwInput, MndwSegmented, MndwSwitch} from '@mndw/ui';
import {VALIDATE_REPLIES} from './test-support/validate-replies';
import {type Answer, golden, previewBody, statusBody} from './test-support/wire';
import {type Backend, type Mounted, backendWith, choose, mountPage, type} from './test-support/page';
import {en, enCatalog, ruCatalog} from './test-support/catalogs';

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

/** Save is off, or the bar that holds it is not on the page: a clean tab has no bar. */
const saveOff = (page: Mounted): boolean => {
  const save = page.host.querySelector<HTMLElement & {disabled: boolean}>('[data-testid="save"]');

  return save === null || save.disabled;
};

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
    // The badge stands in the heading row, with the title, and the button is the row's other end.
    expect(page.q('key-badge').textContent).toBe('Set');
    expect(page.q('key-badge').parentElement).toBe(page.q('password-card').querySelector('h2')?.parentElement);
    expect(page.q('key-badge').parentElement?.parentElement).toBe(page.q('key-open').parentElement);
    expect(page.rci.queries.map((query) => query.path)).toEqual(['probe', 'show.system.backup.status']);
  });

  it('says why the key matters when it is not set', async () => {
    const page = open((backend) => {
      backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('not-set'));

    expect(text(page, 'password-card')).toContain('Security key');
    expect(text(page, 'password-card')).toContain('only when a security key is set');
    expect(page.q('key-badge').textContent).toBe('Not set');
    expect(page.q('key-badge').parentElement).toBe(page.q('password-card').querySelector('h2')?.parentElement);
  });

  it('says a firmware without the endpoint has no full backup', async () => {
    const page = open((backend) => {
      backend.password = () => Promise.resolve(Object.assign(new Error('not found'), {status: 404}));
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('unsupported'));

    expect(text(page, 'password-card')).toContain('This firmware has no full backup.');
  });

  it('says a firmware that does not know the key command has no full backup, without reading the status', async () => {
    const page = open((backend) => {
      backend.probe = () => Promise.resolve({found: false});
    });

    await openTab(page, 'settings');

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('unsupported'));

    expect(page.rci.queries.map((query) => query.path)).toEqual(['probe']);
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
  const KEY = 'fake-key-for-tests-9';

  type Control = HTMLElement & {value: string; disabled: boolean};

  /** The open key dialog's own DOM, which the host's modal holds. */
  const dialog = (page: Mounted): HTMLElement => {
    const layer = page.fixture.overlay.openLayers[0];

    if (layer === undefined) {
      throw new Error('no dialog is open');
    }

    return layer.contentElement;
  };

  const inDialog = (page: Mounted, testId: string): Control => {
    const found = dialog(page).querySelector<Control>(`[data-testid="${testId}"]`);

    if (found === null) {
      throw new Error(`no element with data-testid="${testId}" in the dialog`);
    }

    return found;
  };

  const dialogText = (page: Mounted): string => (dialog(page).textContent ?? '').replace(/\s+/g, ' ').trim();

  const fill = async (page: Mounted, key: string, repeat: string): Promise<void> => {
    await type(inDialog(page, 'key'), key);
    await type(inDialog(page, 'key-repeat'), repeat);
  };

  const notSet = (backend: Backend): void => {
    backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
  };

  /** Settings tab, the card's button pressed, the dialog open. */
  const openDialog = async (change?: (backend: Backend) => void): Promise<Mounted> => {
    const page = open((backend) => {
      notSet(backend);
      change?.(backend);
    });

    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('key-open')).toBe(true));
    page.q('key-open').click();
    await vi.waitFor(() => expect(page.fixture.overlay.openLayers).toHaveLength(1));
    await vi.waitFor(() => expect(dialog(page).querySelector('[data-testid="key"]')).not.toBeNull());

    return page;
  };

  const setQueries = (page: Mounted): string[] =>
    page.rci.queries.map((query) => query.path).filter((path) => !path.endsWith('.validate'));

  /** Presses Set and waits until the request has been made and answered. */
  const press = async (page: Mounted): Promise<void> => {
    await vi.waitFor(() => expect(inDialog(page, 'key-set').disabled).toBe(false));
    inDialog(page, 'key-set').click();
    await vi.waitFor(() => expect(setQueries(page)).toContain('system.backup.password.set'));
    await settled();
    await settled();
  };

  it('keeps the key block at the top of Settings, with a button that opens the dialog', async () => {
    const page = open();

    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('schedule-card')).toBe(true));

    const panel = page.q('password-card').parentElement;

    expect(panel?.firstElementChild?.getAttribute('data-testid')).toBe('password-card');
    expect(page.fixture.overlay.openLayers).toHaveLength(0);
    expect(page.has('key')).toBe(false);
  });

  it.each([
    ['not set', {'password-set': false, 'state': 'idle'}, 'Set the key'],
    ['set', {'password-set': true, 'state': 'idle'}, 'Change the key'],
  ])('names the button, and the dialog, for a key that is %s', async (_name, answer, label) => {
    const page = await openDialog((backend) => {
      backend.password = () => Promise.resolve(answer);
    });

    expect(text(page, 'key-open')).toBe(label);
    expect(page.fixture.overlay.openLayers[0]?.options.title).toBe(label);
    expect(inDialog(page, 'key-set').textContent).toBe(label);
  });

  it('keeps Set off until both fields hold the same, non-empty key, and says when they differ', async () => {
    const page = await openDialog();

    expect(inDialog(page, 'key-set').disabled).toBe(true);

    await fill(page, KEY, '');

    expect(inDialog(page, 'key-set').disabled).toBe(true);

    await fill(page, KEY, `${KEY}x`);

    expect(inDialog(page, 'key-set').disabled).toBe(true);
    expect(dialogText(page)).toContain('The keys do not match.');

    await fill(page, KEY, KEY);

    // Set waits for the router's verdict on this text (300 ms pause and one question).
    expect(inDialog(page, 'key-set').disabled).toBe(true);
    await vi.waitFor(() => expect(inDialog(page, 'key-set').disabled).toBe(false));
    expect(dialogText(page)).not.toContain('The keys do not match.');
    expect(setQueries(page)).not.toContain('system.backup.password.set');
  });

  it('sends the key once to the router, closes, reads the state again and shows Set', async () => {
    let isSet = false;
    const page = await openDialog((backend) => {
      backend.password = () => Promise.resolve({'password-set': isSet, 'state': 'idle'});
      backend.setKey = () => {
        isSet = true;

        return Promise.resolve({});
      };
    });

    await fill(page, KEY, KEY);
    await press(page);

    await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('set'));

    expect(page.fixture.overlay.openLayers).toHaveLength(0);
    expect(page.rci.queries.filter((query) => query.path === 'system.backup.password.set')).toEqual([
      {path: 'system.backup.password.set', data: {password: KEY}, extractData: false},
    ]);
    expect(setQueries(page)).toEqual([
      'probe',
      'show.system.backup.status',
      'system.backup.password.set',
      'show.system.backup.status',
    ]);
    expect(page.q('key-outcome').dataset.outcome).toBe('saved');
    expect(text(page, 'key-outcome')).toBe('The router took the security key.');
  });

  describe('when the dialog is closed while the router is still answering', () => {
    /** A router that takes the key only when the test lets it. */
    const slowRouter = (): {change: (backend: Backend) => void; release: () => void} => {
      let isSet = false;
      let finish: () => void = () => undefined;

      return {
        change: (backend) => {
          backend.password = () => Promise.resolve({'password-set': isSet, 'state': 'idle'});
          backend.setKey = () =>
            new Promise((resolve) => {
              finish = () => {
                isSet = true;
                resolve({});
              };
            });
        },
        release: () => finish(),
      };
    };

    const pressAndWait = async (page: Mounted): Promise<void> => {
      await fill(page, KEY, KEY);
      await vi.waitFor(() => expect(inDialog(page, 'key-set').disabled).toBe(false));
      inDialog(page, 'key-set').click();
      await vi.waitFor(() => expect(setQueries(page)).toContain('system.backup.password.set'));
      await settled();
    };

    it.each(['escape', 'outside-click'] as const)(
      'shows the key as set when it was taken after the dialog was closed with %s',
      async (how) => {
        const router = slowRouter();
        const page = await openDialog(router.change);

        await pressAndWait(page);
        page.fixture.overlay.openLayers[0]?.cancel(how);
        await settled();

        expect(page.fixture.overlay.openLayers).toHaveLength(0);
        // The state read at the close still says "not set": the router has not taken the key yet.
        await vi.waitFor(() =>
          expect(page.rci.queries.filter((query) => query.path === 'show.system.backup.status')).toHaveLength(2)
        );
        expect(page.q('password-card').dataset.state).toBe('not-set');

        router.release();
        await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('set'));

        // No "no security key" error is left in the header.
        expect(page.q('header-status').dataset.reason).not.toBe('no-key');
        expect(page.q('header-status').dataset.state).not.toBe('error');
      },
    );

    it('keeps Cancel off while the request runs, so the dialog stays until the router has answered', async () => {
      const router = slowRouter();
      const page = await openDialog(router.change);

      await pressAndWait(page);

      expect(inDialog(page, 'key-cancel').disabled).toBe(true);

      inDialog(page, 'key-cancel').click();
      await settled();

      expect(page.fixture.overlay.openLayers).toHaveLength(1);

      router.release();
      await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('set'));
      expect(page.fixture.overlay.openLayers).toHaveLength(0);
    });

    it('reads the key state again after a close with no result, even when nothing was sent', async () => {
      const page = await openDialog();
      const reads = (): number => page.rci.queries.filter((query) => query.path === 'show.system.backup.status').length;
      const before = reads();

      page.fixture.overlay.openLayers[0]?.cancel('escape');
      await settled();

      await vi.waitFor(() => expect(reads()).toBe(before + 1));
    });

    it('reads the state once, not twice, when the request ends while the dialog is still open', async () => {
      let isSet = false;
      const page = await openDialog((backend) => {
        backend.password = () => Promise.resolve({'password-set': isSet, 'state': 'idle'});
        backend.setKey = () => {
          isSet = true;

          return Promise.resolve({});
        };
      });

      await fill(page, KEY, KEY);
      await press(page);
      await vi.waitFor(() => expect(page.q('password-card').dataset.state).toBe('set'));

      expect(page.rci.queries.filter((query) => query.path === 'show.system.backup.status')).toHaveLength(2);
    });
  });

  it('keeps the dialog\'s title in the language of the page when the language changes while it is open', async () => {
    const page = await openDialog();

    expect(page.fixture.overlay.openLayers[0]?.options.title).toBe('Set the key');

    try {
      en.setLocale('ru', ruCatalog);
      await vi.waitFor(() =>
        expect(page.fixture.overlay.openLayers[0]?.options.title).toBe(ruCatalog['password.save'])
      );
    } finally {
      en.setLocale('en', enCatalog);
    }
  });

  it('closes without a request when the user cancels', async () => {
    const page = await openDialog();

    await fill(page, KEY, KEY);
    inDialog(page, 'key-cancel').click();
    await settled();

    expect(page.fixture.overlay.openLayers).toHaveLength(0);
    expect(setQueries(page)).toEqual(['probe', 'show.system.backup.status']);
    expect(page.q('key-outcome').dataset.outcome).toBe('');
  });

  it('warns that the key cannot be recovered, and, for a key that is set, that old copies keep the old key', async () => {
    const unset = await openDialog();

    expect(dialogText(unset)).toContain('cannot be recovered from the router');
    expect(dialogText(unset)).not.toContain('does not re-encrypt');

    await unset.unmount();
    mounted = null;

    const set = await openDialog((backend) => {
      backend.password = () => Promise.resolve({'password-set': true, 'state': 'idle'});
    });

    expect(dialogText(set)).toContain('cannot be recovered from the router');
    expect(dialogText(set)).toContain('they keep the old key');
  });

  it.each([
    ['an error status in the reply', () =>
      Promise.resolve({system: {backup: {password: {set: {status: [{
        status: 'error',
        code: '1',
        message: `rejected ${KEY}`,
      }]}}}}})],
    ['a request that fails', () => Promise.reject(new Error(`network ${KEY}`))],
  ])('says so in plain words on %s, stays open, and does not read the state again', async (_name, answer) => {
    const page = await openDialog((backend) => {
      backend.setKey = answer;
    });

    await fill(page, KEY, KEY);
    await press(page);

    expect(page.fixture.overlay.openLayers).toHaveLength(1);
    expect(text(page, 'key-outcome')).toBe('');
    expect(inDialog(page, 'key-failed').textContent).toBe('The router did not accept the security key. Try again.');
    expect(dialogText(page)).not.toContain(KEY);
    expect(dialogText(page)).not.toContain('rejected');
    expect(page.q('password-card').dataset.state).toBe('not-set');
    expect(page.rci.queries.filter((query) => query.path === 'show.system.backup.status')).toHaveLength(1);
  });

  it.each([
    ['takes it', () => Promise.resolve({}), false],
    ['refuses it', () => Promise.resolve({status: [{status: 'error'}]}), true],
    ['does not answer', () => Promise.reject(new Error('network')), true],
  ])('empties both fields once the router %s', async (_name, answer, staysOpen) => {
    const page = await openDialog((backend) => {
      backend.setKey = answer;
    });
    const key = inDialog(page, 'key');
    const repeat = inDialog(page, 'key-repeat');

    await fill(page, KEY, KEY);
    await vi.waitFor(() => expect(inDialog(page, 'key-set').disabled).toBe(false));
    inDialog(page, 'key-set').click();
    await vi.waitFor(() => expect(setQueries(page)).toContain('system.backup.password.set'));
    await settled();
    await settled();

    if (staysOpen) {
      await vi.waitFor(() => expect(key.value).toBe(''));
      expect(key.value).toBe('');
      expect(repeat.value).toBe('');
      expect(inDialog(page, 'key-set').disabled).toBe(true);
    } else {
      // The dialog is gone with its fields, so no field keeps the text.
      expect(page.fixture.overlay.openLayers).toHaveLength(0);
      expect(key.isConnected).toBe(false);
    }
  });

  it.each([
    ['takes it', () => Promise.resolve({})],
    ['refuses it', () => Promise.resolve({status: [{status: 'error', message: KEY}]})],
    ['does not answer', () => Promise.reject(new Error(KEY))],
  ])('hands the key only to the router when it %s', async (_name, answer) => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined)
    );
    const page = await openDialog((backend) => {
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
    expect(leaked(document.body.textContent)).toBe(false);

    vi.restoreAllMocks();
  });
});

describe('the strength of the key', () => {
  const KEY = 'fake-key-for-tests-9';

  const dialogOf = (page: Mounted): HTMLElement => {
    const layer = page.fixture.overlay.openLayers[0];

    if (layer === undefined) {
      throw new Error('no dialog is open');
    }

    return layer.contentElement;
  };

  type Control = HTMLElement & {value: string; disabled: boolean; invalid: boolean};

  const field = (page: Mounted, testId: string): Control =>
    dialogOf(page).querySelector(`[data-testid="${testId}"]`) as Control;

  const strength = (page: Mounted): HTMLElement => field(page, 'key-strength');

  const validations = (page: Mounted): unknown[] =>
    page.rci.queries.filter((query) => query.path === 'system.backup.password.validate').map((query) => query.data);

  const openWith = async (reply: () => Promise<unknown>): Promise<Mounted> => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open((backend) => {
      backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
      backend.validate = reply;
    });

    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('key-open')).toBe(true));
    page.q('key-open').click();
    await vi.waitFor(() => expect(page.fixture.overlay.openLayers).toHaveLength(1));
    await vi.waitFor(() => expect(field(page, 'key')).not.toBeNull());

    return page;
  };

  const typeBoth = async (page: Mounted, key: string): Promise<void> => {
    await type(field(page, 'key'), key);
    await type(field(page, 'key-repeat'), key);
  };

  const settle = async (page: Mounted): Promise<void> => {
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(validations(page).length).toBeGreaterThan(0));
    await settled();
  };

  it.each(
    [
      ['tooShort', 'weak', 'too-short', 'Too short: use at least 8 characters. 15 characters or more is best.'],
      ['blocklist', 'weak', 'blocklist', 'This key is too common or too simple.'],
      ['formatShort', 'weak', 'format', 'Spaces and non-Latin letters are not allowed.'],
      ['formatLong', 'weak', 'format', 'Spaces and non-Latin letters are not allowed.'],
      ['truncated', 'weak', 'truncated', 'Too long: use at most 64 characters.'],
      ['fairShort', 'average', '', 'Average key. 15 characters or more is best.'],
      ['fairLong', 'average', '', 'Average key. Mix upper and lower case, digits and symbols to make it strong.'],
      ['good', 'strong', '', 'Strong key.'],
    ] as const,
  )('shows the router\'s verdict "%s" as %s with its words under the bar', async (reply, level, reason, words) => {
    const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES[reply]));

    await typeBoth(page, KEY);
    await settle(page);

    expect(strength(page).dataset.strength).toBe(level);
    expect(strength(page).dataset.reason).toBe(reason);
    expect(text(page, 'password-card')).not.toContain(KEY);
    // One helper line, under the bar; the bar says the level, the field is in the error style for a weak key only.
    expect((strength(page).textContent ?? '').trim()).toBe(words);
    expect(field(page, 'key-bar').dataset.level).toBe(level);
    expect(field(page, 'key').invalid).toBe(level === 'weak');
    expect(strength(page).classList.contains('helper--error')).toBe(level === 'weak');
  });

  // The kit's indicator: three equal segments; weak one red + two pale red, average two amber + one pale amber,
  // strong three green, none three grey. The colors live in the dialog's CSS under the level; this pins the structure.
  it('draws a bar of three equal segments under the key field, above the helper line, grey before a verdict', async () => {
    const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));
    const bar = field(page, 'key-bar');

    expect(bar.children).toHaveLength(3);
    expect([...bar.children].every((segment) => segment.classList.contains('segment'))).toBe(true);
    expect(bar.dataset.level).toBe('');
    expect(bar.getAttribute('aria-hidden')).toBe('true');
    expect(
      field(page, 'key').closest('.key')
        ?.contains(bar),
    ).toBe(true);
    expect(bar.nextElementSibling).toBe(strength(page));
    expect(
      field(page, 'key').closest('mndw-field')
        ?.contains(bar),
    ).toBe(false);
    expect(field(page, 'key').invalid).toBe(false);
  });

  it('gives the key field the show/hide eye (a password input) and the repeat field no bar or helper line', async () => {
    const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

    expect(field(page, 'key').getAttribute('type')).toBe('password');
    expect(field(page, 'key-repeat').getAttribute('type')).toBe('password');
    expect(dialogOf(page).querySelectorAll('[data-testid="key-bar"]')).toHaveLength(1);
    expect(dialogOf(page).querySelectorAll('[data-testid="key-strength"]')).toHaveLength(1);
    expect(field(page, 'key').getAttribute('aria-describedby')).toBe('key-helper');
  });

  it('colors the segments by level with the kit tokens, in both themes', () => {
    const source = readFileSync('src/components/KeyDialog.svelte', 'utf8');
    const rule = (selector: string): string => {
      const match = new RegExp(`${selector.replace(/[[\]().]/g, '\\$&')}\\s*{([^}]*)}`).exec(source);

      return match?.[1] ?? '';
    };

    expect(rule('.bar[data-level=\'weak\'] .segment:first-child')).toContain('var(--mndw-danger)');
    expect(rule('.bar[data-level=\'weak\'] .segment')).toContain('var(--mndw-danger-bg)');
    expect(rule('.bar[data-level=\'average\'] .segment')).toContain('var(--mndw-warning)');
    expect(rule('.bar[data-level=\'average\'] .segment:last-child')).toContain('var(--mndw-warning-bg)');
    expect(rule('.bar[data-level=\'strong\'] .segment')).toContain('var(--mndw-success)');
    expect(rule('.segment')).toContain('var(--mndw-border)');
    // No fixed colors: the tokens carry both themes.
    expect(source.slice(source.indexOf('<style>'))).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i);
  });

  // The router has not rated the text yet: the bar pulses and the line says so, until the verdict, the give-up or an
  // empty field.
  describe('while the router has not rated the text', () => {
    const checking = (page: Mounted): string | undefined => field(page, 'key-bar').dataset.checking;
    const line = (page: Mounted): string =>
      (dialogOf(page).querySelector('[data-testid="key-checking"]')?.textContent ?? '').trim();

    it('marks the bar and says "Checking…" from the keystroke to the verdict, then shows the verdict', async () => {
      const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

      expect(checking(page)).toBe('false');
      expect(line(page)).toBe('');

      await type(field(page, 'key'), KEY);

      // Still in the debounce wait: nothing has been asked yet.
      expect(validations(page)).toHaveLength(0);
      expect(checking(page)).toBe('true');
      expect(line(page)).toBe('Checking…');

      await settle(page);

      expect(checking(page)).toBe('false');
      expect(line(page)).toBe('');
      expect(field(page, 'key-bar').dataset.level).toBe('strong');
      expect((strength(page).textContent ?? '').trim()).toBe('Strong key.');
    });

    it('shows no pulse for an empty field', async () => {
      const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

      await type(field(page, 'key'), KEY);
      await type(field(page, 'key'), '');

      expect(checking(page)).toBe('false');
      expect(line(page)).toBe('');
    });

    it('stops the pulse for a check that failed and for one that did not answer in 3 s', async () => {
      const failed = await openWith(() => Promise.reject(new Error('network')));

      await type(field(failed, 'key'), KEY);
      await settle(failed);

      expect(checking(failed)).toBe('false');
      expect(line(failed)).toBe('');

      const hung = await openWith(() => new Promise(() => undefined));

      await type(field(hung, 'key'), KEY);
      await vi.advanceTimersByTimeAsync(2999);

      expect(checking(hung)).toBe('true');

      await vi.advanceTimersByTimeAsync(1);
      await settled();

      expect(checking(hung)).toBe('false');
      expect(line(hung)).toBe('');
    });

    it('keeps "Checking…" out of the live region, so a screen reader does not say it for each keystroke', async () => {
      const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

      await type(field(page, 'key'), KEY);

      const spoken = strength(page);
      const visible = dialogOf(page).querySelector('[data-testid="key-checking"]');

      expect(visible?.getAttribute('aria-hidden')).toBe('true');
      expect(visible?.closest('[aria-live]')).toBeNull();
      expect(spoken.getAttribute('aria-live')).toBe('polite');
      expect(spoken.textContent).not.toContain('Checking');
    });

    it('pulses the segments and keeps still for people who ask for less motion', () => {
      const source = readFileSync('src/components/KeyDialog.svelte', 'utf8');
      const style = source.slice(source.indexOf('<style>'));

      expect(style).toMatch(
        /\.bar\[data-checking='true'\] \.segment\s*{[^}]*animation: key-checking 1s ease-in-out infinite;/,
      );
      expect(style).toMatch(/@keyframes key-checking\s*{\s*50%\s*{\s*opacity: 0\.35;/);
      expect(style).toMatch(
        /@media \(prefers-reduced-motion: reduce\)\s*{\s*\.bar\[data-checking='true'\] \.segment\s*{\s*animation: none;/,
      );
    });
  });

  // Set waits for the verdict on the text in the field, so a key the router would call low is not sent first.
  describe('before the first verdict', () => {
    const submit = async (page: Mounted): Promise<void> => {
      field(page, 'key').closest('form')
        ?.dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
      await settled();
    };
    const sets = (page: Mounted): number =>
      page.rci.queries.filter((query) => query.path === 'system.backup.password.set').length;

    it('sends nothing when the key is pasted into both fields and Enter is pressed at once', async () => {
      const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

      await typeBoth(page, KEY);

      expect(field(page, 'key-set').disabled).toBe(true);

      await submit(page);

      expect(sets(page)).toBe(0);

      // Once the router has answered, Enter sends it.
      await settle(page);

      expect(field(page, 'key-set').disabled).toBe(false);

      await submit(page);
      await vi.waitFor(() => expect(sets(page)).toBe(1));
    });

    it('sends nothing for a key the router calls low, before or after its verdict', async () => {
      const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.tooShort));

      await typeBoth(page, KEY);
      await submit(page);
      await settle(page);
      await submit(page);

      expect(field(page, 'key-set').disabled).toBe(true);
      expect(sets(page)).toBe(0);
    });

    it('holds Set back again for each new text until that text has its verdict', async () => {
      const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

      await typeBoth(page, KEY);
      await settle(page);

      expect(field(page, 'key-set').disabled).toBe(false);

      await typeBoth(page, `${KEY}x`);

      expect(field(page, 'key-set').disabled).toBe(true);
    });

    it('stops waiting for a check that does not answer 3 s after the last keystroke, and then sends', async () => {
      const page = await openWith(() => new Promise(() => undefined));

      await typeBoth(page, KEY);
      await vi.advanceTimersByTimeAsync(2999);

      expect(field(page, 'key-set').disabled).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      await settled();

      expect(field(page, 'key-set').disabled).toBe(false);

      await submit(page);
      await vi.waitFor(() => expect(sets(page)).toBe(1));
    });

    it('counts the 3 s from the last keystroke, not from the first', async () => {
      const page = await openWith(() => new Promise(() => undefined));

      await typeBoth(page, KEY);
      await vi.advanceTimersByTimeAsync(2000);
      await typeBoth(page, `${KEY}x`);
      await vi.advanceTimersByTimeAsync(2000);

      expect(field(page, 'key-set').disabled).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      await settled();

      expect(field(page, 'key-set').disabled).toBe(false);
    });

    it('does not hold Set back for a check that failed', async () => {
      const page = await openWith(() => Promise.reject(new Error('network')));

      await typeBoth(page, KEY);
      await settle(page);

      expect(field(page, 'key-set').disabled).toBe(false);
    });

    it('does not keep Set off for an emptied field that was waiting for a check', async () => {
      const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

      await typeBoth(page, KEY);
      await type(field(page, 'key'), '');
      await type(field(page, 'key'), KEY);
      await settle(page);

      expect(field(page, 'key-set').disabled).toBe(false);
    });
  });

  // The two rules the review found unpinned.
  describe('a check that is replaced or overtaken', () => {
    it('does not take the answer to an earlier text for the answer to the same text typed again', async () => {
      const held: Array<(value: unknown) => void> = [];
      const page = await openWith(() => new Promise((resolve) => held.push(resolve)));

      await type(field(page, 'key'), 'a');
      await vi.advanceTimersByTimeAsync(300);
      await vi.waitFor(() => expect(held).toHaveLength(1));

      // a -> ab -> a: the first request is aborted, and its late answer must not count for the new "a".
      await type(field(page, 'key'), 'ab');
      await type(field(page, 'key'), 'a');
      held[0]?.(VALIDATE_REPLIES.good);
      await settled();
      await settled();

      expect(strength(page).dataset.strength).toBe('');
      expect((strength(page).textContent ?? '').trim()).toBe('Use at least 8 characters; 15 or more is best.');
    });

    it('drops a check that is still on its way when Set is pressed, so its late answer is not kept for the text', async () => {
      const held: Array<(value: unknown) => void> = [];
      const page = await openWith(() => new Promise((resolve) => held.push(resolve)));

      // The router refuses the key, so the user is back at empty fields in the open dialog.
      mountedState().setKey = () => Promise.reject(new Error('refused'));

      await typeBoth(page, KEY);
      await vi.advanceTimersByTimeAsync(3000);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      await settled();
      field(page, 'key-set').click();
      await vi.waitFor(() => expect(field(page, 'key').value).toBe(''));

      // The check that was on its way answers after Set: it must not count for the text typed again.
      held[0]?.(VALIDATE_REPLIES.tooShort);
      await settled();
      await settled();
      await typeBoth(page, KEY);

      expect(strength(page).dataset.strength).toBe('');
      expect(field(page, 'key').invalid).toBe(false);

      // Nothing asks the router about the key again on its own account until the new text has had its pause.
      expect(validations(page)).toHaveLength(1);
    });
  });

  it('asks only after the typing pauses for 300 ms, once, for the last text, and not for an empty field', async () => {
    const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

    await type(field(page, 'key'), 'a');
    await type(field(page, 'key'), 'ab');
    await type(field(page, 'key'), 'abc');
    await vi.advanceTimersByTimeAsync(299);

    expect(validations(page)).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(validations(page)).toEqual([{password: 'abc'}]));

    await type(field(page, 'key'), '');
    await vi.advanceTimersByTimeAsync(1000);

    expect(validations(page)).toHaveLength(1);
    expect(strength(page).dataset.strength).toBe('');
  });

  it('shows a length hint until the router has answered', async () => {
    const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));

    expect((strength(page).textContent ?? '').trim()).toBe('Use at least 8 characters; 15 or more is best.');
  });

  it('keeps Set off while the router calls the key low, and turns it on for average and strong', async () => {
    let reply: keyof typeof VALIDATE_REPLIES = 'tooShort';
    const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES[reply]));

    await typeBoth(page, KEY);
    await settle(page);

    expect(field(page, 'key-set').disabled).toBe(true);

    reply = 'fairShort';
    await type(field(page, 'key'), `${KEY}x`);
    await type(field(page, 'key-repeat'), `${KEY}x`);
    // The old verdict does not block a text it was not asked about; the check for the new text holds Set back until
    // it answers.
    expect(field(page, 'key-set').disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(strength(page).dataset.strength).toBe('average'));

    expect(field(page, 'key-set').disabled).toBe(false);

    reply = 'good';
    await type(field(page, 'key'), `${KEY}xy`);
    await type(field(page, 'key-repeat'), `${KEY}xy`);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(strength(page).dataset.strength).toBe('strong'));

    expect(field(page, 'key-set').disabled).toBe(false);
  });

  it.each([
    ['a request that fails', () => Promise.reject(new Error('network'))],
    ['an answer that is not a verdict', () => Promise.resolve({unexpected: true})],
    ['no answer', () => Promise.resolve(undefined)],
  ])('does not block Set on %s, and says the strength is not known', async (_name, reply) => {
    const page = await openWith(reply);

    await typeBoth(page, KEY);
    await settle(page);

    expect(strength(page).dataset.strength).toBe('');
    expect((strength(page).textContent ?? '').trim()).toContain('could not check how strong');
    expect(field(page, 'key-set').disabled).toBe(false);
  });

  it('asks the router through the browser session, with the key only in the request', async () => {
    const page = await openWith(() => Promise.resolve(VALIDATE_REPLIES.good));
    const spy = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await typeBoth(page, KEY);
    await settle(page);

    expect(page.rci.queries.filter((query) => query.path.endsWith('.validate'))).toEqual([
      {path: 'system.backup.password.validate', data: {password: KEY}},
    ]);
    expect(JSON.stringify(page.backend.callsOf('fetch'))).not.toContain(KEY);
    expect(JSON.stringify(page.fixture.toastCalls)).not.toContain(KEY);
    expect(JSON.stringify(spy.mock.calls)).not.toContain(KEY);

    spy.mockRestore();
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

    for (const settingsOnly of ['destination-card', 'schedule-card', 'cloud-card', 'password-card']) {
      expect(page.has(settingsOnly), settingsOnly).toBe(false);
    }
  });

  it('keeps the disk, the schedule, Save and the security key in Settings, and the run and the list out of it', async () => {
    const page = open();

    await ready(page);

    expect(selected(page)).toBe('settings');

    for (const settingsOnly of ['destination-card', 'schedule-card', 'cloud-card', 'password-card']) {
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

describe('the status in the header', () => {
  const chip = (page: Mounted): {state: string; reason: string; text: string; why: string} => ({
    state: page.q('header-status').dataset.state ?? '',
    reason: page.q('header-status').dataset.reason ?? '',
    text: text(page, 'header-status'),
    why: page.has('header-reason') ? text(page, 'header-reason') : '',
  });

  it.each([
    ['the schedule is on and nothing is wrong', () => undefined, 'on', '', 'Runs on schedule', ''],
    [
      'the schedule is off',
      (backend: Backend) => {
        backend.status = statusBody('status-ok', (body) => {
          body.settings.enabled = false;
        });
      },
      'off',
      '',
      'Off',
      '',
    ],
    [
      'no security key is set',
      (backend: Backend) => {
        backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
      },
      'error',
      'no-key',
      'Error',
      'No security key',
    ],
    [
      'the firmware has no full backup',
      (backend: Backend) => {
        backend.password = () => Promise.resolve(Object.assign(new Error('not found'), {status: 404}));
      },
      'error',
      'unsupported',
      'Error',
      'This firmware has no full backup',
    ],
    [
      'the disk is not connected',
      (backend: Backend) => {
        backend.copies = {...backend.copies, diskPresent: false};
      },
      'error',
      'disk-away',
      'Error',
      'The disk is not connected',
    ],
    [
      'the disk has less free space than a run needs',
      (backend: Backend) => {
        backend.copies = {...backend.copies, freeBytes: 10_000_000, neededBytes: 50_000_000};
      },
      'error',
      'no-space',
      'Error',
      'Not enough free space on the disk',
    ],
    [
      'the last backup failed',
      (backend: Backend) => {
        backend.status = statusBody('status-failed');
      },
      'error',
      'last-failed',
      'Error',
      'The last backup failed',
    ],
    [
      'the last copy did not reach the cloud and no retry waits',
      (backend: Backend) => {
        backend.status = statusBody('status-cloud-failed');
      },
      'warning',
      'cloud-failed',
      'Warning',
      'The last copy did not reach the cloud',
    ],
  ])('says the right thing when %s', async (_name, change, state, reason, label, why) => {
    const page = open(change);

    await vi.waitFor(() => expect(page.has('header-status')).toBe(true));
    await vi.waitFor(() => expect(chip(page).state).toBe(state));

    expect(chip(page)).toEqual({state, reason, text: label, why});
  });

  it('says Error and why when the backend does not answer, and nothing while it starts', async () => {
    const down = open((backend) => {
      backend.down = testBackendErrors.unavailable('status');
    }, {kind: 'service', state: 'blocked', retryAfterSeconds: null, blockers: []} as never);

    await vi.waitFor(() => expect(down.has('header-status')).toBe(true));

    expect(chip(down)).toEqual({
      state: 'error',
      reason: 'backend',
      text: 'Error',
      why: 'The backup service is not available',
    });

    await down.unmount();
    mounted = null;

    const starting = open((backend) => {
      backend.down = testBackendErrors.unavailable('status');
    }, {kind: 'service', state: 'starting', retryAfterSeconds: 2} as never);

    await vi.waitFor(() => expect(starting.has('backend-down')).toBe(true));

    expect(starting.has('header-status')).toBe(false);
  });

  it('is in the page header, next to the title, whichever tab is open', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('header-status')).toBe(true));

    const chipRoot = page.q('header-status').closest('mndw-tooltip') ?? page.q('header-status');

    expect(chipRoot.previousElementSibling?.localName).toBe('h1');

    await openTab(page, 'settings');

    expect(page.has('header-status')).toBe(true);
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
  const DISK = 'd4d01d6d-bba0-45dd-adcd-16c9ea80c1d0';
  const withStatus = (name: string) => (backend: Backend) => {
    backend.status = statusBody(name);
  };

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
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBeGreaterThan(3));

    const options = [...page.q('destination-card').querySelectorAll('mndw-option')];

    // free / total, and no break inside a size
    expect(options.map((option) => option.textContent?.trim().replace(/\u00a0/g, '_'))).toEqual([
      'Not selected',
      'ext4 · 1.5_TB / 2_TB free · ext4',
      'Camera · 1_GB / 8_GB free · ntfs · file system not supported',
      'Samsung T7 · 0_B / 1_GB free · ext4 · not mounted',
    ]);
    expect(options.map((option) => (option as HTMLElement & {disabled: boolean}).disabled)).toEqual([
      false,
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
    expect(text(page, 'no-disk-note')).toBe('Choose a disk to make backups and send them to the cloud.');

    await openTab(page, 'copies');

    expect((page.q('run-now') as HTMLElement & {disabled: boolean}).disabled).toBe(true);
    expect(page.has('copies-card')).toBe(false);
  });

  it('turns the schedule switch on once a disk is chosen', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-new');
    });

    await ready(page);
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(2));
    await choose(page.q('disk-select'), 'd4d01d6d-bba0-45dd-adcd-16c9ea80c1d0');

    expect((page.q('schedule-switch') as MndwSwitch).disabled).toBe(false);
  });

  it('clears the disk with "Not selected": the schedule goes off, the rest of the tab looks inactive, and Save sends it', async () => {
    const page = open(withStatus('status-cloud-sent'));

    await ready(page);
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(2));

    expect(page.has('no-disk-note')).toBe(false);
    expect((page.q('disk-select') as HTMLElement & {value: string}).value).not.toBe('');

    await choose(page.q('disk-select'), '');

    expect(text(page, 'no-disk-note')).toBe('Choose a disk to make backups and send them to the cloud.');
    expect((page.q('schedule-switch') as MndwSwitch).checked).toBe(false);
    expect((page.q('schedule-switch') as MndwSwitch).disabled).toBe(true);

    for (const card of ['schedule-card', 'cloud-card']) {
      expect(page.q(card).classList.contains('inactive'), card).toBe(true);
    }

    expect(page.q('keep').parentElement?.classList.contains('inactive')).toBe(true);
    // Dimming must not rebuild the field's class list: the kit's `mndw-field` class puts the label above the input.
    expect(page.q('keep').parentElement?.classList.contains('mndw-field')).toBe(true);
    // The cloud values stay in the form and stay editable; the "Back up now" note would send the user nowhere.
    expect((page.q('cloud-url') as MndwInput).value).toBe('https://cloud.example.test/dav/');
    expect((page.q('cloud-url') as MndwInput).disabled).toBe(false);
    expect(page.has('cloud-schedule-off')).toBe(false);

    // Before it is saved, choosing the disk again gives the schedule back as it was.
    await choose(page.q('disk-select'), DISK);

    expect(page.has('no-disk-note')).toBe(false);
    expect((page.q('schedule-switch') as MndwSwitch).checked).toBe(true);
    expect(page.q('schedule-card').classList.contains('inactive')).toBe(false);

    await choose(page.q('disk-select'), '');
    page.q('save').click();
    await vi.waitFor(() => expect(page.has('saved')).toBe(true));

    expect(page.posted('settings').at(-1)).toMatchObject({enabled: false, disk: ''});
    expect(page.count('cloud-settings')).toBe(0);

    // Once it is saved the schedule stays off until the user turns it on.
    await choose(page.q('disk-select'), DISK);

    expect((page.q('schedule-switch') as MndwSwitch).checked).toBe(false);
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

describe('the destination card details', () => {
  it('draws Refresh disks as a secondary (outlined) button', async () => {
    const page = open();

    await ready(page);

    expect((page.q('refresh-disks') as HTMLElement & {variant: string}).variant).toBe('secondary');
  });

  it('puts Refresh disks on the row of the disk list, inside its field', async () => {
    const page = open();

    await ready(page);

    expect(page.q('refresh-disks').parentElement).toBe(page.q('disk-select').parentElement);
    expect(page.q('refresh-disks').parentElement?.localName).toBe('mndw-field');
  });

  it('shows the full place the copies go to, as the user types the folder', async () => {
    const page = open((backend) => {
      backend.disks = {ok: true, disks: [
        {...(golden<Answer>('disks').body.disks as Array<Record<string, unknown>>)[0], label: 'Backups'},
      ]};
    });

    await ready(page);
    await vi.waitFor(() => expect(page.has('folder-path')).toBe(true));

    const path = (): string => page.q('folder-path-text').textContent ?? '';
    const saved = (mountedState().status.settings as {subfolder: string}).subfolder;

    expect(path()).toBe(`Backups:/${saved}/`);

    await type(page.q('subfolder'), 'nightly');

    expect(path()).toBe('Backups:/nightly/');

    await type(page.q('subfolder'), '../x');

    expect(page.has('folder-path')).toBe(false);
  });

  it('names a disk without a label by its UUID, the way the router mounts it', async () => {
    const page = open();

    await ready(page);
    await vi.waitFor(() => expect(page.has('folder-path')).toBe(true));

    expect(page.q('folder-path-text').textContent).toMatch(/^[0-9a-f-]{36}:\//);
  });
});

describe('the schedule card', () => {
  const lastPreview = (page: Mounted): string | undefined => {
    const bodies = page.posted('schedule-preview') as Array<{cron: string}>;

    return bodies.at(-1)?.cron;
  };

  it.each([['daily', false], ['weekly', false], ['monthly', false], ['custom', true]])(
    'shows the cron field only for the Custom choice (%s)',
    async (choice, shown) => {
      const page = open();

      await ready(page);
      await choose(page.q('quick-choice'), choice);

      expect(page.has('cron')).toBe(shown);
    },
  );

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

    expect(page.has('cron')).toBe(false);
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
    await vi.waitFor(() => expect(lastPreview(page)).toBe('15 4 * * 1'));
    await choose(page.q('quick-weekday'), '0');
    await vi.waitFor(() => expect(lastPreview(page)).toBe('15 4 * * 0'));
    await choose(page.q('quick-choice'), 'monthly');
    await vi.waitFor(() => expect(page.has('quick-day')).toBe(true));
    await choose(page.q('quick-day'), '28');
    await vi.waitFor(() => expect(lastPreview(page)).toBe('15 4 28 * *'));
  });

  it('refuses a time that is not HH:MM and leaves the cron field alone', async () => {
    const page = open();

    await ready(page);
    await type(page.q('quick-time'), '25:00', 'change');

    expect(page.q('schedule-card').textContent).toContain('Enter the time as HH:MM');
    expect(lastPreview(page)).toBe('30 3 * * *');
    expect(saveOff(page)).toBe(true);
  });

  it('keeps Custom when the user picks it, even for a text that fits a quick choice', async () => {
    const page = open();

    await ready(page);
    await choose(page.q('quick-choice'), 'custom');

    expect(page.has('quick-time')).toBe(false);
    expect((page.q('cron') as MndwInput).value).toBe('30 3 * * *');
    expect(page.q('cron').closest('[data-testid="schedule-card"]')).not.toBeNull();
  });

  it('previews typed text after 300 ms, once, and words it', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await choose(page.q('quick-choice'), 'custom');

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
    await choose(page.q('quick-choice'), 'custom');
    await type(page.q('cron'), cron);
    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(page.has('preview-error')).toBe(true));

    expect(text(page, 'preview-error')).toBe(sentence);
    expect(page.has('next-runs')).toBe(false);
    expect(saveOff(page)).toBe(true);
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
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(2));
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

    expect(saveOff(page)).toBe(true);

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

    expect(page.q('destination-card').textContent).toContain(sentence);
    expect(saveOff(page)).toBe(true);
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

    expect(text(page, 'last-run')).toBe('Dec 13, 2026, 03:30 · took 14s · 34 MB');
    expect(text(page, 'run-card')).toContain('Last backup: Dec 13, 2026, 03:30');
    // The time carries the outcome in its color; a success needs no sentence besides it.
    expect(page.q('last-time').dataset.tone).toBe('success');
    expect(page.has('last-result')).toBe(false);
    expect(text(page, 'next-run')).toBe('Mon, Dec 14, 03:30');
  });

  it('words a failure, and the missed slot', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-failed');
    });

    await ready(page, 'copies');

    expect(text(page, 'last-result')).toBe('The router could not write the backup: no space left on device');
    expect(page.q('last-result').dataset.tone).toBe('error');
    expect(page.q('last-time').dataset.tone).toBe('error');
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
    expect(page.q('last-time').dataset.tone).toBe('warning');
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

    const before = page.count('status');

    (page.q('run-now')).click();
    // The status read that follows the reply: the start has finished and the page has judged the answer.
    await vi.waitFor(() => expect(page.count('status')).toBeGreaterThan(before));
    await settled();

    expect(page.count('run')).toBe(1);
    expect(page.has('run-problem')).toBe(false);
  });
});

describe('what Save sends', () => {
  const saveButton = (page: Mounted): HTMLElement & {disabled: boolean} =>
    page.q('save') as HTMLElement & {disabled: boolean};

  it('keeps Save off while the preview of the typed cron is on its way, then on once it is fine', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await choose(page.q('quick-choice'), 'custom');
    await type(page.q('cron'), '0 4 * * 1');

    expect(saveButton(page).disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    await vi.waitFor(() => expect(saveButton(page).disabled).toBe(false));
  });

  it('keeps Save off while a cron that is wrong is waiting for its preview, so it is never sent', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

    const page = open();

    await ready(page);
    await choose(page.q('quick-choice'), 'custom');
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
    await choose(page.q('quick-choice'), 'custom');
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

  it('turns the file links and Delete off on an idle poll after the disk is pulled out', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open();

    await vi.waitFor(() => expect(page.has(COPIES_FIXTURE)).toBe(true));
    await ready(page, 'copies');

    expect(page.has('blocked')).toBe(false);

    mountedState().copies = {...mountedState().copies, diskPresent: false};
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.waitFor(() => expect(page.has('blocked')).toBe(true));

    expect(page.q('blocked').dataset.reason).toBe('disk-away');

    for (const name of page.host.querySelectorAll('[data-testid="copy-name"]')) {
      expect(name.localName).toBe('span');
    }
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

  it('lists the file name as the download link, the date and the bold size under it, and no size column', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const rows = page.host.querySelectorAll('[data-testid="copy-row"]');

    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).not.toContain('13s');
    expect(page.host.querySelector('table')).toBeNull();
    expect(text(page, 'copy-saved')).toBe('Dec 12, 2026, 20:23');
    expect(rows[0]?.querySelector('[data-testid="copy-meta"]')?.textContent?.replace(/[ \n]+/g, ' ').trim())
      .toBe('Dec 12, 2026, 20:23 · 10\u00a0B In the cloud');
    expect(rows[0]?.querySelector('[data-testid="copy-size"]')?.localName).toBe('strong');

    const link = rows[0]?.querySelector('a');

    expect(link?.getAttribute('data-testid')).toBe('copy-name');
    expect(link?.textContent).toBe(NAME);
    expect(link?.getAttribute('href')).toBe(`/api/plugins/device-backup-page/download?name=${NAME}`);
    expect(link?.getAttribute('download')).toBe(NAME);
    expect(rows[0]?.textContent).not.toContain('Download');
  });

  it('keeps the actions to Delete, and lists the copies as items of a list', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    for (const row of page.host.querySelectorAll('[data-testid="copy-row"]')) {
      const actions = row.querySelector('[data-testid="copy-actions"]');

      expect([...(actions?.querySelectorAll('mndw-button') ?? [])].map((child) => child.getAttribute('data-testid')))
        .toEqual(['delete']);
    }

    const list = page.q('copies-list');

    expect(list.localName).toBe('ul');
    expect([...list.children].map((child) => child.localName)).toEqual(['li', 'li']);
  });

  it('marks a copy the router did not confirm', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const marks = page.host.querySelectorAll('[data-testid="unconfirmed"]');

    expect(marks).toHaveLength(1);
    expect(marks[0]?.closest('li')?.textContent).toContain('.unconfirmed');
    expect(marks[0]?.parentElement?.getAttribute('data-testid')).toBe('copy-meta');
    expect(marks[0]?.textContent).toBe('The router did not confirm this copy');
  });

  it('keeps the list but turns the file links and Delete off while the disk is away', async () => {
    const page = open((backend) => {
      backend.copies = {...backend.copies, diskPresent: false};
    });

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    expect(page.host.querySelectorAll('[data-testid="copy-row"]')).toHaveLength(2);
    expect(page.host.querySelectorAll('a')).toHaveLength(0);

    const names = page.host.querySelectorAll('[data-testid="copy-name"]');

    expect(names).toHaveLength(2);
    expect(names[0]?.localName).toBe('span');
    expect(names[0]?.getAttribute('aria-disabled')).toBe('true');
    expect(names[0]?.textContent).toBe(NAME);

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

describe('the next-backup tooltip on "Runs on schedule"', () => {
  const chip = (page: Mounted): HTMLElement => page.q('header-status');
  const tooltipOf = (page: Mounted): (HTMLElement & {text: string}) | null =>
    chip(page).closest<HTMLElement & {text: string}>('mndw-tooltip');

  it('carries the date and time the run card shows as "Next backup", and the badge takes keyboard focus', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('next-run')).toBe(true));

    const tooltip = tooltipOf(page);

    expect(chip(page).dataset.state).toBe('on');
    expect(tooltip).not.toBeNull();
    expect(tooltip?.text).toBe(`Next backup: ${text(page, 'next-run')}`);
    expect(tooltip?.text).toContain('Dec 14');
    // A tooltip shows on hover and on focus; the badge is the trigger, so it must be focusable.
    expect(tooltip?.firstElementChild).toBe(chip(page));
    expect(chip(page).getAttribute('tabindex')).toBe('0');
  });

  it('has no tooltip for Off', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-ok', (body) => {
        body.settings.enabled = false;
      });
    });

    await vi.waitFor(() => expect(page.has('header-status')).toBe(true));

    expect(chip(page).dataset.state).toBe('off');
    expect(tooltipOf(page)).toBeNull();
    expect(chip(page).hasAttribute('tabindex')).toBe(false);
  });

  it('has no tooltip for Error, which already shows its reason', async () => {
    const page = open((backend) => {
      backend.password = () => Promise.resolve({'password-set': false, 'state': 'idle'});
    });

    await vi.waitFor(() => expect(chip(page).dataset.state).toBe('error'));

    expect(tooltipOf(page)).toBeNull();
    expect(chip(page).hasAttribute('tabindex')).toBe(false);
    expect(page.has('header-reason')).toBe(true);
  });

  it('has no tooltip when there is no next backup to name', async () => {
    const page = open((backend) => {
      backend.status = statusBody('status-ok', (body) => {
        body.next = null;
      });
    });

    await vi.waitFor(() => expect(page.has('header-status')).toBe(true));

    expect(chip(page).dataset.state).toBe('on');
    expect(tooltipOf(page)).toBeNull();
  });
});

describe('Save follows the saved values', () => {
  const NAME = 'd4d01d6d-bba0-45dd-adcd-16c9ea80c1d0';
  const switchTo = async (page: Mounted, checked: boolean): Promise<void> => {
    (page.q('schedule-switch') as MndwSwitch).checked = checked;
    page.q('schedule-switch').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
  };
  const waitPreview = async (page: Mounted): Promise<void> => {
    await vi.waitFor(() => expect(page.q('preview').getAttribute('aria-busy')).toBe('false'));
    await settled();
  };

  // Each field: change it (Save turns on), put it back (Save turns off, no "Unsaved changes" line).
  const FIELDS: Array<[string, (page: Mounted) => Promise<void>, (page: Mounted) => Promise<void>]> = [
    ['the switch', (page) => switchTo(page, false), (page) => switchTo(page, true)],
    ['the disk', (page) => choose(page.q('disk-select'), ''), (page) => choose(page.q('disk-select'), NAME)],
    [
      'the folder',
      (page) => type(page.q('subfolder'), 'other'),
      (page) => type(page.q('subfolder'), 'mndw-backups'),
    ],
    [
      'the schedule choice',
      async (page) => {
        await choose(page.q('quick-choice'), 'weekly');
        await waitPreview(page);
      },
      async (page) => {
        await choose(page.q('quick-choice'), 'daily');
        await waitPreview(page);
      },
    ],
    [
      'the schedule choice, through monthly and weekly',
      async (page) => {
        await choose(page.q('quick-choice'), 'monthly');
        await waitPreview(page);
        await choose(page.q('quick-choice'), 'weekly');
        await waitPreview(page);
      },
      async (page) => {
        await choose(page.q('quick-choice'), 'daily');
        await waitPreview(page);
      },
    ],
    [
      'the cron text',
      async (page) => {
        await choose(page.q('quick-choice'), 'custom');
        await type(page.q('cron'), '0 4 * * 1');
        await waitPreview(page);
      },
      async (page) => {
        await type(page.q('cron'), '30 3 * * *');
        await waitPreview(page);
      },
    ],
    ['the copies to keep', (page) => type(page.q('keep'), '9'), (page) => type(page.q('keep'), '7')],
  ];

  it.each(FIELDS)('is on while %s differs and off again once it is put back', async (_name, change, undo) => {
    const page = open();

    await ready(page);
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(2));

    expect(saveOff(page)).toBe(true);

    await change(page);
    await vi.waitFor(() => expect(saveOff(page)).toBe(false));
    expect(page.q('save').parentElement?.textContent).toContain('Unsaved changes');

    await undo(page);
    await vi.waitFor(() => expect(saveOff(page)).toBe(true));
    expect(page.has('settings-bar')).toBe(false);
    expect(page.has('saved')).toBe(false);
  });

  it('stays off when a field is retyped to the saved value in other spelling', async () => {
    const page = open();

    await ready(page);
    await type(page.q('keep'), ' 07 ');

    expect(saveOff(page)).toBe(true);
  });

  it('is on for two fields until both are back', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'other');
    await type(page.q('keep'), '9');
    await type(page.q('subfolder'), 'mndw-backups');

    expect(saveOff(page)).toBe(false);

    await type(page.q('keep'), '7');

    expect(saveOff(page)).toBe(true);
  });

  it('compares with what was saved last, not with what the page loaded', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'nightly');
    page.q('save').click();
    await vi.waitFor(() => expect(page.has('saved')).toBe(true));
    await vi.waitFor(() => expect(saveOff(page)).toBe(true));

    await type(page.q('subfolder'), 'mndw-backups');

    expect(saveOff(page)).toBe(false);

    await type(page.q('subfolder'), 'nightly');

    expect(saveOff(page)).toBe(true);
  });
});

describe('the storage block', () => {
  it('is called Storage and holds the disk, the folder and the copies to keep, in that order', async () => {
    const page = open();

    await ready(page);

    const card = page.q('destination-card');

    expect(card.querySelector('h2')?.textContent?.trim()).toBe('Storage');

    const order = ['disk-select', 'subfolder', 'folder-path', 'keep'].map((id) =>
      card.querySelector(`[data-testid="${id}"]`)
    );

    expect(order.every((node) => node !== null)).toBe(true);

    for (let index = 1; index < order.length; index += 1) {
      expect(
        order[index - 1]?.compareDocumentPosition(order[index] as Node) ?? 0,
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }

    expect(page.q('schedule-card').querySelector('[data-testid="keep"]')).toBeNull();
    expect(page.q('schedule-card').textContent).not.toContain('Copies to keep');
  });

  it('shows the copies to keep even when no disk is connected', async () => {
    const page = open((backend) => {
      backend.disks = {ok: true, disks: []};
      backend.status = statusBody('status-new');
    });

    await ready(page);

    expect(page.has('no-disk')).toBe(true);
    expect(page.q('destination-card').querySelector('[data-testid="keep"]')).not.toBeNull();
  });

  it('drops the folder rules hint and says where the backups go, the path in bold', async () => {
    const page = open();

    await ready(page);
    await vi.waitFor(() => expect(page.has('folder-path')).toBe(true));

    const card = page.q('destination-card');

    expect(card.textContent).not.toContain('Letters, digits, dot, dash');
    expect(card.textContent).not.toContain('Two routers of the same model');
    expect(text(page, 'folder-path')).toMatch(/^Backups are saved to .+:\/mndw-backups\/$/);

    const path = page.q('folder-path-text');

    expect(path.localName).toBe('strong');
    expect(path.parentElement).toBe(page.q('folder-path'));
    // Right under the folder field.
    expect(page.q('subfolder').closest('mndw-field')?.nextElementSibling).toBe(page.q('folder-path'));
  });

  it('still shows the field\'s own error for a folder name the rules refuse', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), '.hidden');

    expect(page.q('destination-card').textContent).toContain('Use letters, digits, dot, dash and underscore');
    expect(page.has('folder-path')).toBe(false);
  });
});

describe('a row of the copies list', () => {
  const NAME = 'KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z';
  const component = readFileSync('src/components/CopiesCard.svelte', 'utf8');
  const style = component.slice(component.indexOf('<style>'));
  const wide = style.slice(0, style.indexOf('@container copies'));
  const narrow = style.slice(style.indexOf('@container copies (max-width: 44rem)'));
  const rule = (block: string, selector: string): string => {
    const match = new RegExp(`${selector.replace(/[[\]().|,:+ ]/g, '\\$&')}\\s*{([^}]*)}`).exec(block);

    return match?.[1] ?? '';
  };

  it('holds the name, the date and size line and the button as the children of one item', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    for (const row of page.host.querySelectorAll('[data-testid="copy-row"]')) {
      expect(row.localName).toBe('li');
      expect([...row.children].map((child) => child.getAttribute('data-testid'))).toEqual([
        'copy-name',
        'copy-meta',
        'copy-actions',
      ]);
      expect(row.querySelector('[data-testid="copy-size"]')?.closest('[data-testid="copy-meta"]')).not.toBeNull();
    }
  });

  it('lets a name break only after an underscore, and keeps its full text and the download link', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const link = page.host.querySelector('[data-testid="copy-row"] a');
    const pieces = [...(link?.querySelectorAll('.piece') ?? [])];

    expect(link?.textContent).toBe(NAME);
    expect(link?.getAttribute('download')).toBe(NAME);
    expect(pieces.map((piece) => piece.textContent).join('')).toBe(NAME);

    // A <wbr> follows each underscore and nothing else, so a break never lands inside a piece.
    expect(link?.querySelectorAll('wbr')).toHaveLength(NAME.split('_').length - 1);

    for (const wbr of link?.querySelectorAll('wbr') ?? []) {
      expect(wbr.previousSibling?.textContent?.endsWith('_')).toBe(true);
    }

    expect(link?.textContent?.endsWith('_')).toBe(false);
  });

  it('puts the name and Delete on the first line of a block and the date and size on the second', () => {
    expect(rule(wide, '.copy')).toContain('grid-template-columns: minmax(0, 1fr) auto;');
    expect(rule(wide, '.copy')).toContain('align-items: baseline;');
    expect(rule(wide, '.file')).toMatch(/grid-row: 1;[^}]*grid-column: 1;/);
    expect(rule(wide, '.actions')).toMatch(/grid-row: 1;[^}]*grid-column: 2;/);
    expect(rule(wide, '.meta')).toMatch(/grid-row: 2;[^}]*grid-column: 1 \/ -1;/);
    expect(rule(wide, '.meta')).toContain('var(--mndw-text-muted)');
    expect(rule(wide, '.size')).toContain('font-weight: var(--mndw-weight-semibold)');
  });

  it('never wraps a name on a wide card, and wraps it only after an underscore on a narrow one', () => {
    expect(rule(wide, '.file')).toContain('white-space: nowrap');
    expect(rule(wide, '.piece')).toContain('white-space: nowrap');
    expect(rule(narrow, '.file')).toContain('white-space: normal');
    // The pieces stay whole on a narrow card too: only the <wbr> after an underscore is a place to break.
    expect(narrow).not.toContain('.piece');
    expect(style).toContain('container: copies / inline-size;');
    expect(style).not.toContain('@media');
  });

  it('separates the blocks with a thin line and no cell padding on the sides', () => {
    expect(rule(wide, '.copy + .copy')).toContain('border-top: var(--mndw-border-w) solid var(--mndw-border);');
    expect(rule(wide, '.copy')).toMatch(/padding: var\(--mndw-space-2\) 0;/);
    expect(rule(wide, '.list')).toContain('list-style: none');
  });

  it('turns Delete into a trash icon, with its name and a tooltip, on a narrow card only', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const button = page.host.querySelector('[data-testid="delete"]');

    expect(button?.getAttribute('aria-label')).toBe(`Delete ${NAME}`);
    expect(button?.querySelector('mndw-icon')?.getAttribute('name')).toBe('trash');
    expect(button?.querySelector('.word')?.textContent).toBe('Delete');
    expect((button?.closest('mndw-tooltip') as (HTMLElement & {text: string}) | null)?.text).toBe('Delete');

    expect(rule(wide, '.icon')).toContain('display: none');
    expect(rule(narrow, '.word')).toContain('display: none');
    expect(rule(narrow, '.icon')).toContain('display: inline-block');
    // A wide card says "Delete" in words, so its tooltip bubble stays hidden.
    expect(rule(wide, '.tip::part(tooltip)')).toContain('display: none');
    expect(rule(narrow, '.tip::part(tooltip)')).toContain('display: block');
  });

  it('keeps Delete on the first line and separates a wrapped name from its date line', () => {
    expect(rule(narrow, '.actions')).toContain('align-self: start');
    expect(rule(narrow, '.copy')).toContain('row-gap: var(--mndw-space-2);');
    expect(rule(wide, '.copy')).not.toContain('row-gap');
  });
});

describe('the Settings tab on a phone', () => {
  const read = (file: string): string => readFileSync(`src/${file}`, 'utf8');

  it('lets every grid of the tab shrink to the screen instead of to its widest line', () => {
    expect(read('BackupPage.svelte')).toMatch(/\.panel\s*{[^}]*grid-template-columns: minmax\(0, 1fr\);/);

    for (const file of ['DestinationCard', 'ScheduleCard', 'PasswordCard']) {
      expect(read(`components/${file}.svelte`), file).toMatch(
        /\.(destination|schedule|password)\s*{[^}]*grid-template-columns: minmax\(0, 1fr\);/,
      );
    }
  });

  it('lets the schedule choices wrap their segments rather than run past the card', async () => {
    const page = open();

    await ready(page);

    expect(page.q('quick-choice').classList.contains('choices')).toBe(true);

    const style = read('components/ScheduleCard.svelte');

    expect(style).toMatch(/\.choices\s*{[^}]*max-width: 100%;/);
    expect(style).toMatch(/\.choices::part\(group\)\s*{[^}]*flex-wrap: wrap;/);
  });

  it('puts the security key button in the row of the block title, which wraps when there is no room', async () => {
    const page = open();

    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('key-open')).toBe(true));

    const heading = page.q('key-open').parentElement;

    expect(heading?.classList.contains('heading')).toBe(true);
    expect(heading?.querySelector('h2')?.textContent?.trim()).toBe('Security key');
    expect(heading?.parentElement).toBe(page.q('password-card'));
    expect(read('components/PasswordCard.svelte')).toMatch(
      /\.heading\s*{[^}]*flex-wrap: wrap;[^}]*justify-content: space-between;/,
    );
  });
});

describe('the page width', () => {
  it('is 56rem, and the wide text fields stay at 40rem', () => {
    expect(readFileSync('src/BackupPage.svelte', 'utf8')).toMatch(/\.page\s*{[^}]*max-width: 56rem;/);

    for (const file of ['DestinationCard', 'ScheduleCard']) {
      expect(readFileSync(`src/components/${file}.svelte`, 'utf8'), file).toMatch(/\.field\s*{\s*max-width: 40rem;/);
    }
  });
});

describe('what the header and the run button trust', () => {
  const chip = (page: Mounted): HTMLElement => page.q('header-status');
  const visible = (): void => {
    document.dispatchEvent(new Event('visibilitychange'));
  };

  it.each([
    ['not enough free space', {freeBytes: 10, neededBytes: 50}, 'no-space'],
    ['a disk that is away', {diskPresent: false}, 'disk-away'],
  ])(
    'forgets %s when the next read of the copies fails, so the header does not keep a verdict it cannot check',
    async (_name, bad, reason) => {
      const page = open((backend) => {
        backend.copies = {...backend.copies, ...bad};
      });

      await vi.waitFor(() => expect(chip(page).dataset.reason).toBe(reason));

      mountedState().copiesStatus = 500;
      visible();

      await vi.waitFor(() => expect(chip(page).dataset.state).toBe('on'));
      await vi.waitFor(() => expect(page.has('copies-problem')).toBe(true));

      expect(text(page, 'copies-problem')).toBe('Could not read the list of copies.');
      // The run button does not rest on a disk that is no longer known to be away.
      expect(page.has('blocked')).toBe(false);

      // The next good read brings the verdict back.
      mountedState().copiesStatus = 200;
      visible();

      await vi.waitFor(() => expect(chip(page).dataset.reason).toBe(reason));
    },
  );

  it('does not judge the old disk\'s copies against the new disk after a save, and waits for the reload', async () => {
    const other = '11111111-2222-3333-4444-555555555555';
    const first = (golden<Answer>('disks').body.disks as Array<Record<string, unknown>>)[0];
    const page = open((backend) => {
      backend.disks = {ok: true, disks: [first, {...first, uuid: other, label: 'Other'}]};
      backend.copies = {...backend.copies, diskPresent: false};
    });

    await ready(page);
    await vi.waitFor(() => expect(chip(page).dataset.reason).toBe('disk-away'));
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(3));

    // The reload for the new disk is held: until it arrives nothing is known about that disk.
    let open_: () => void = () => undefined;

    mountedState().copiesGate = new Promise<void>((resolve) => {
      open_ = resolve;
    });
    mountedState().copies = {...mountedState().copies, diskPresent: true};
    await choose(page.q('disk-select'), other);
    await vi.waitFor(() => expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(false));
    page.q('save').click();
    await vi.waitFor(() => expect(page.has('saved')).toBe(true));

    expect(chip(page).dataset.reason).toBe('');
    expect(chip(page).dataset.state).toBe('on');

    open_();
    await settled();
    await settled();

    expect(chip(page).dataset.state).toBe('on');
    expect(chip(page).dataset.reason).toBe('');

    // A different answer, once it is for the new disk, is trusted.
    mountedState().copiesGate = null;
    mountedState().copies = {...mountedState().copies, diskPresent: false};
    visible();

    await vi.waitFor(() => expect(chip(page).dataset.reason).toBe('disk-away'));
  });

  it('keeps the old disk\'s list off the Copies tab until the new disk\'s list has been read', async () => {
    const other = '11111111-2222-3333-4444-555555555555';
    const first = (golden<Answer>('disks').body.disks as Array<Record<string, unknown>>)[0];
    const page = open((backend) => {
      backend.disks = {ok: true, disks: [first, {...first, uuid: other, label: 'Other'}]};
    });

    await ready(page);
    await vi.waitFor(() => expect(page.host.querySelectorAll('mndw-option').length).toBe(3));

    mountedState().copiesGate = new Promise<void>(() => undefined);
    await choose(page.q('disk-select'), other);
    page.q('save').click();
    await vi.waitFor(() => expect(page.has('saved')).toBe(true));
    await openTab(page, 'copies');

    expect(page.has('copies-card')).toBe(false);
  });
});

describe('a status answer that was asked for before a save', () => {
  // The held answer travels through fetch and a JSON read: it lands a few ticks after the gate opens.
  const landed = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    await settled();
  };

  const holdOnePoll = async (page: Mounted): Promise<() => void> => {
    // The answer is taken when the question arrives, as the router would have it then.
    const old = structuredClone(mountedState().status);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    mountedState().down = () => gate.then(() => old);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(page.count('status')).toBeGreaterThan(1));
    mountedState().down = null;

    return release;
  };

  it('does not put the old settings back into the form or make the saved values unsaved', async () => {
    const page = open();

    await ready(page);

    const release = await holdOnePoll(page);

    await type(page.q('subfolder'), 'nightly');
    page.q('save').click();
    await vi.waitFor(() => expect(page.has('saved')).toBe(true));

    expect(saveOff(page)).toBe(true);

    release();
    await landed();

    expect((page.q('subfolder') as unknown as {value: string}).value).toBe('nightly');
    expect(saveOff(page)).toBe(true);
    expect(page.has('saved')).toBe(true);
    expect(page.q('save').parentElement?.textContent).not.toContain('Unsaved changes');

    // And what the page now calls saved is the new value: putting the old one back is a change again.
    await type(page.q('subfolder'), 'mndw-backups');

    expect(saveOff(page)).toBe(false);

    await type(page.q('subfolder'), 'nightly');

    expect(saveOff(page)).toBe(true);
  });

  it('takes the settings of an answer that was asked after the save', async () => {
    const page = open();

    await ready(page);

    const release = await holdOnePoll(page);

    await type(page.q('subfolder'), 'nightly');
    page.q('save').click();
    await vi.waitFor(() => expect(page.has('saved')).toBe(true));
    release();
    await landed();

    // The next poll is asked after the save; it carries the new settings and the form follows it.
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(page.count('status')).toBeGreaterThan(3));
    await settled();

    expect((page.q('subfolder') as unknown as {value: string}).value).toBe('nightly');
    expect(saveOff(page)).toBe(true);
  });

  it('still brings in settings changed elsewhere while the form is untouched', async () => {
    const page = open();

    await ready(page);

    mountedState().status = statusBody('status-ok', (body) => {
      body.settings.subfolder = 'changed-elsewhere';
    });
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => expect((page.q('subfolder') as unknown as {value: string}).value).toBe('changed-elsewhere'));

    expect(saveOff(page)).toBe(true);
  });
});

describe('the schedule after a detour through another choice', () => {
  const quick = (page: Mounted): MndwSegmented => page.q('quick-choice') as MndwSegmented;
  const lastPreview = (page: Mounted): string | undefined => {
    const bodies = page.posted('schedule-preview') as Array<{cron: string}>;

    return bodies.at(-1)?.cron;
  };
  const waitPreview = async (page: Mounted): Promise<void> => {
    await vi.waitFor(() => expect(page.q('preview').getAttribute('aria-busy')).toBe('false'));
    await settled();
  };
  // A preview for the plain `M H D * W` texts these tests use, built from a recorded one.
  const readCron = (cron: string): Record<string, unknown> => {
    const [minute = '', hour = '', dom = '', , dow = ''] = cron.split(' ');
    const list = (field: string): number[] | '*' => {
      if (field === '*') {
        return '*';
      }

      const range = /^(\d+)-(\d+)$/.exec(field);

      if (range !== null) {
        const from = Number(range[1]);

        return Array.from({length: Number(range[2]) - from + 1}, (_, index) => from + index);
      }

      return [Number(field)];
    };
    const template = previewBody('30 3 * * *') as {fields: Record<string, unknown>};

    return {
      ...template,
      fields: {
        ...template.fields,
        minute: list(minute),
        hour: list(hour),
        dom: list(dom),
        dow: list(dow),
        dayMatch: dom !== '*' ? 'dom' : dow !== '*' ? 'dow' : 'every',
      },
    };
  };
  const savedAs = (cron: string) => (backend: Backend): void => {
    backend.status = statusBody('status-ok', (body) => {
      body.settings.cron = cron;
      body.next = undefined;
    });
    backend.previewOf = readCron;
  };
  const pick = async (page: Mounted, choice: string): Promise<void> => {
    await choose(quick(page), choice);
    await waitPreview(page);
  };

  it('puts a weekly schedule back on its weekday after Daily', async () => {
    const page = open(savedAs('30 3 * * 5'));

    await ready(page);
    await vi.waitFor(() => expect(quick(page).value).toBe('weekly'));
    await waitPreview(page);
    await pick(page, 'daily');

    expect(saveOff(page)).toBe(false);

    await pick(page, 'weekly');

    expect(lastPreview(page)).toBe('30 3 * * 5');
    expect(saveOff(page)).toBe(true);
  });

  it('puts a monthly schedule back on its day after Daily', async () => {
    const page = open(savedAs('30 3 15 * *'));

    await ready(page);
    await vi.waitFor(() => expect(quick(page).value).toBe('monthly'));
    await waitPreview(page);
    await pick(page, 'daily');
    await pick(page, 'monthly');

    expect(lastPreview(page)).toBe('30 3 15 * *');
    expect(saveOff(page)).toBe(true);
  });

  it('puts a Custom schedule back with its typed text after Daily', async () => {
    const page = open(savedAs('30 3 * * 1-5'));

    await ready(page);
    await vi.waitFor(() => expect(quick(page).value).toBe('custom'));
    await waitPreview(page);
    await pick(page, 'daily');

    expect(page.has('cron')).toBe(false);

    await pick(page, 'custom');

    expect((page.q('cron') as MndwInput).value).toBe('30 3 * * 1-5');
    expect(saveOff(page)).toBe(true);
  });

  it('puts a weekly schedule back after Monthly and after Custom, too', async () => {
    const page = open(savedAs('30 3 * * 5'));

    await ready(page);
    await vi.waitFor(() => expect(quick(page).value).toBe('weekly'));
    await waitPreview(page);
    await pick(page, 'monthly');
    await pick(page, 'weekly');

    expect(lastPreview(page)).toBe('30 3 * * 5');
    expect(saveOff(page)).toBe(true);

    await pick(page, 'custom');

    expect((page.q('cron') as MndwInput).value).toBe('30 3 * * 5');
    expect(saveOff(page)).toBe(true);
  });

  it('keeps the weekday and the day the user picked while the choice changes', async () => {
    const page = open(savedAs('30 3 * * *'));

    await ready(page);
    await waitPreview(page);
    await pick(page, 'weekly');
    await choose(page.q('quick-weekday'), '3');
    await waitPreview(page);
    await pick(page, 'monthly');
    await choose(page.q('quick-day'), '9');
    await waitPreview(page);
    await pick(page, 'weekly');

    expect(lastPreview(page)).toBe('30 3 * * 3');

    await pick(page, 'monthly');

    expect(lastPreview(page)).toBe('30 3 9 * *');
  });

  it('gives Custom back the text typed last, not the cron of a quick choice', async () => {
    const page = open(savedAs('30 3 * * *'));

    await ready(page);
    await waitPreview(page);
    await pick(page, 'custom');
    await type(page.q('cron'), '0 4 * * 1-5');
    await waitPreview(page);
    await pick(page, 'weekly');
    await pick(page, 'custom');

    expect((page.q('cron') as MndwInput).value).toBe('0 4 * * 1-5');

    await type(page.q('cron'), '0 5 * * 1-5');
    await waitPreview(page);
    await pick(page, 'daily');
    await pick(page, 'custom');

    expect((page.q('cron') as MndwInput).value).toBe('0 5 * * 1-5');
  });

  it('keeps the time of the quick choices through a detour', async () => {
    const page = open(savedAs('30 3 * * 5'));

    await ready(page);
    await vi.waitFor(() => expect(quick(page).value).toBe('weekly'));
    await waitPreview(page);
    await type(page.q('quick-time'), '4:15', 'change');
    await waitPreview(page);
    await pick(page, 'daily');
    await pick(page, 'weekly');

    expect(lastPreview(page)).toBe('15 4 * * 5');
  });

  it('forgets what a choice held once other settings are saved', async () => {
    const page = open(savedAs('30 3 * * 5'));

    await ready(page);
    await vi.waitFor(() => expect(quick(page).value).toBe('weekly'));
    await waitPreview(page);
    await pick(page, 'daily');
    page.q('save').click();
    await vi.waitFor(() => expect(page.has('saved')).toBe(true));
    await waitPreview(page);
    await pick(page, 'weekly');

    expect(lastPreview(page)).toBe('30 3 * * 1');
  });

  it('builds two quick edits on each other even when the preview of the first is slow', async () => {
    const page = open(savedAs('30 3 * * *'));

    await ready(page);
    await waitPreview(page);

    let release: () => void = () => undefined;

    mountedState().previewGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await choose(quick(page), 'weekly');
    await vi.waitFor(() => expect(page.has('quick-weekday')).toBe(true));
    await choose(page.q('quick-weekday'), '4');
    await type(page.q('quick-time'), '5:10', 'change');
    await choose(page.q('quick-weekday'), '2');

    expect((page.q('quick-weekday') as MndwSegmented).value).toBe('2');
    expect((page.q('quick-time') as MndwInput).value).toBe('05:10');

    mountedState().previewGate = null;
    release();
    await vi.waitFor(() => expect(lastPreview(page)).toBe('10 5 * * 2'));
    await waitPreview(page);

    expect(quick(page).value).toBe('weekly');
    expect((page.q('quick-weekday') as MndwSegmented).value).toBe('2');
    expect((page.q('quick-time') as MndwInput).value).toBe('05:10');
  });

  it('leaves the controls and the cron in step when an older reading arrives after a newer edit', async () => {
    const page = open(savedAs('30 3 * * *'));

    await ready(page);
    await waitPreview(page);

    let release: () => void = () => undefined;

    mountedState().previewGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await choose(quick(page), 'weekly');
    await vi.waitFor(() => expect(page.has('quick-weekday')).toBe(true));
    // The first reading is still on its way; the next edit and a detour come in before it.
    await choose(quick(page), 'monthly');
    await choose(quick(page), 'weekly');

    mountedState().previewGate = null;
    release();
    await vi.waitFor(() => expect(page.q('preview').getAttribute('aria-busy')).toBe('false'));
    await settled();

    const shown = (page.q('quick-weekday') as MndwSegmented).value;

    expect(lastPreview(page)).toBe(`30 3 * * ${shown}`);
    expect(quick(page).value).toBe('weekly');
  });

  describe('typing the time', () => {
    const timeField = (page: Mounted): MndwInput => page.q('quick-time') as MndwInput;
    const shownError = (page: Mounted): boolean =>
      page.q('schedule-card').textContent?.includes('Enter the time as HH:MM') === true;

    it.each(['daily', 'weekly', 'monthly'] as const)(
      'turns Save on while typing, in %s, and off when undone',
      async (choice) => {
        const cron = {daily: '30 3 * * *', weekly: '30 3 * * 5', monthly: '30 3 15 * *'}[choice];
        const page = open(savedAs(cron));

        await ready(page);
        await vi.waitFor(() => expect(quick(page).value).toBe(choice));
        await waitPreview(page);
        await type(timeField(page), '4:15');
        await waitPreview(page);

        expect(saveOff(page)).toBe(false);
        expect(lastPreview(page)).toBe(cron.replace('30 3', '15 4'));

        await type(timeField(page), '03:30');
        await waitPreview(page);

        expect(saveOff(page)).toBe(true);
      },
    );

    it('shows the error for a text that cannot become a time, before the field is left', async () => {
      const page = open(savedAs('30 3 * * *'));

      await ready(page);
      await waitPreview(page);
      await type(timeField(page), '22:222');

      expect(shownError(page)).toBe(true);
      expect(saveOff(page)).toBe(true);

      await type(timeField(page), '22:25');
      await waitPreview(page);

      expect(shownError(page)).toBe(false);
      expect(saveOff(page)).toBe(false);
    });

    it('keeps Save off and the text as typed on the way to a time, and flags it only once the field is left', async () => {
      const page = open(savedAs('30 3 * * *'));

      await ready(page);
      await waitPreview(page);
      await type(timeField(page), '22:2');

      expect(shownError(page)).toBe(false);
      expect(saveOff(page)).toBe(true);
      expect(timeField(page).value).toBe('22:2');

      await type(timeField(page), '22:2', 'change');

      expect(shownError(page)).toBe(true);
      expect(saveOff(page)).toBe(true);
    });

    it('does not reformat a valid time while it is typed, only when the field is left', async () => {
      const page = open(savedAs('30 3 * * *'));

      await ready(page);
      await waitPreview(page);
      await type(timeField(page), '4:15');
      await waitPreview(page);

      expect(timeField(page).value).toBe('4:15');

      await type(timeField(page), '4:15', 'change');

      expect(timeField(page).value).toBe('04:15');
    });
  });
});

describe('the cloud', () => {
  const SECRET = 'hunter2-app-password';
  const SECRET_KEY = 'wJalrXUtnFEMI-secret-key';

  const status = (name: string, change?: (body: Record<string, any>) => void) => (backend: Backend) => {
    backend.status = statusBody(name, change);
  };
  const cloudSettings = (page: Mounted): Record<string, any> =>
    page.posted('cloud-settings').at(-1) as Record<string, any>;

  /** Opens Settings and waits for the cloud card. */
  async function openCloud(change?: (backend: Backend) => void): Promise<Mounted> {
    const page = open(change);

    await ready(page);
    await vi.waitFor(() => expect(page.has('cloud-card')).toBe(true));

    return page;
  }

  async function turnOn(page: Mounted): Promise<void> {
    (page.q('cloud-switch') as MndwSwitch).checked = true;
    page.q('cloud-switch').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
  }

  async function fillWebDav(page: Mounted): Promise<void> {
    await type(page.q('cloud-url'), 'https://cloud.example.test/dav/');
    // Spaces pasted around a login do not reach the cloud.
    await type(page.q('cloud-user'), ' router ');
    await type(page.q('cloud-password'), SECRET);
  }

  /** Presses the tab's one Save and waits for its answer: "Saved", or the cloud's refusal. */
  async function saveTab(page: Mounted, done = 'saved'): Promise<void> {
    await vi.waitFor(() => expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(false));
    page.q('save').click();
    await vi.waitFor(() => expect(page.has(done)).toBe(true));
  }

  const errorOf = (page: Mounted, testId: string): string => (page.q(testId).parentElement as MndwField).error;
  const fieldValues = (page: Mounted): string[] =>
    [...page.host.querySelectorAll<HTMLElement & {value?: string}>('mndw-input')].map((input) => input.value ?? '');

  it('sends the typed form with the tab\'s Save, tests nothing, and never shows the password once it is saved', async () => {
    const page = await openCloud();

    await turnOn(page);
    await fillWebDav(page);
    await saveTab(page);

    expect(page.posted('cloud-settings')).toHaveLength(1);
    expect(cloudSettings(page)).toEqual({
      enabled: true,
      kind: 'webdav',
      folder: 'mndw-backups',
      keepCloud: 7,
      noDelete: false,
      webdav: {url: 'https://cloud.example.test/dav/', user: 'router', password: SECRET},
      force: true,
    });
    expect(page.count('settings')).toBe(0);
    expect(page.has('cloud-password-set')).toBe(true);
    expect(page.has('cloud-password')).toBe(false);
    expect(page.host.innerHTML).not.toContain(SECRET);
    expect(fieldValues(page)).not.toContain(SECRET);
    expect(text(page, 'cloud-password-set')).toContain('Set');

    // Replacing starts from an empty field: nothing of the old text was kept in the page.
    page.q('cloud-password-replace').click();
    await settled();

    expect((page.q('cloud-password') as MndwInput).value).toBe('');
  });

  it('asks for the password again as soon as the address changes, and keeps it for a change of folder', async () => {
    const page = await openCloud(status('status-cloud-sent'));

    expect(page.has('cloud-password-set')).toBe(true);

    await type(page.q('cloud-folder'), 'other');

    expect(page.has('cloud-password-set')).toBe(true);

    await type(page.q('cloud-url'), 'https://elsewhere.example.test/dav/');

    expect(page.has('cloud-password-set')).toBe(false);
    expect(page.q('cloud-password').getAttribute('autocomplete')).toBe('new-password');
  });

  it('asks again for the secret key when the bucket changes, and shows the access key', async () => {
    const page = await openCloud(status('status-cloud-s3'));

    expect(fieldValues(page)).toContain('visible-key');
    expect(page.has('cloud-secret-key-set')).toBe(true);

    await type(page.q('cloud-bucket'), 'another-bucket');
    await type(page.q('cloud-secret-key'), `${SECRET_KEY} `);
    await saveTab(page);

    expect(cloudSettings(page).s3).toEqual({
      endpoint: 'https://s3.example.test',
      region: 'us-east-1',
      bucket: 'another-bucket',
      accessKey: 'visible-key',
      secretKey: SECRET_KEY,
    });
    expect(page.host.innerHTML).not.toContain(SECRET_KEY);
  });

  it('tests the values on screen with Check connection, shows a failure in words, and saves nothing', async () => {
    const page = await openCloud((backend) => {
      backend.cloudCheck = golden<Answer>('cloud-check-failed');
    });

    await turnOn(page);
    await fillWebDav(page);
    page.q('cloud-check').click();
    await vi.waitFor(() => expect(page.has('cloud-check-failed')).toBe(true));

    expect(text(page, 'cloud-check-failed')).toContain('did not accept the login');
    expect(text(page, 'cloud-check-failed')).toContain(
      'Step: sending the file. · The server answered 401. · Server: cloud.example.test.',
    );
    expect(text(page, 'cloud-check-failed')).toContain('You can still save the settings.');
    expect(page.has('cloud-check-ok')).toBe(false);
    // The check asks for the form as if it were on, and only checks.
    expect(cloudSettings(page)).toMatchObject({enabled: true, check: true});
    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(false);
    expect(mountedState().status.cloud.settings.enabled).toBe(false);

    mountedState().cloudCheck = golden<Answer>('cloud-checked');
    page.q('cloud-check').click();
    await vi.waitFor(() => expect(page.has('cloud-check-ok')).toBe(true));

    expect(text(page, 'cloud-check-ok')).toBe('The connection works.');
    expect(text(page, 'cloud-check-warning')).toContain('a file left by an interrupted send stays in the cloud');
    expect(page.has('cloud-check-failed')).toBe(false);
    expect(page.count('settings')).toBe(0);
  });

  it('keeps Save and Cancel off while the card checks, so a Save cannot report a cloud part it never tried', async () => {
    let release = (): void => undefined;
    const page = await openCloud((backend) => {
      backend.cloudGate = new Promise((resolve) => {
        release = resolve;
      });
    });
    const off = (testId: string): boolean => (page.q(testId) as HTMLElement & {disabled: boolean}).disabled;

    await turnOn(page);
    await fillWebDav(page);

    expect(off('save')).toBe(false);

    page.q('cloud-check').click();
    await vi.waitFor(() => expect(page.has('cloud-working')).toBe(true));

    expect(off('save')).toBe(true);
    expect(off('cancel')).toBe(true);

    release();
    await vi.waitFor(() => expect(page.has('cloud-check-ok')).toBe(true));

    expect(off('save')).toBe(false);
    expect(off('cancel')).toBe(false);
  });

  it('checks with the stored secret when the field is hidden behind "Set"', async () => {
    const page = await openCloud(status('status-cloud-sent'));

    page.q('cloud-check').click();
    await vi.waitFor(() => expect(page.has('cloud-check-ok')).toBe(true));

    expect(cloudSettings(page).webdav.password).toBe('');
  });

  it('keeps the other settings saved when the cloud part is refused, and shows the refusal at its field', async () => {
    const page = await openCloud((backend) => {
      backend.cloudSave = golden<Record<string, Answer>>('errors')['cloud-settings-bad-url'] ?? null;
    });

    await turnOn(page);
    await fillWebDav(page);
    await type(page.q('subfolder'), 'nightly');
    await saveTab(page, 'cloud-not-saved');

    expect(errorOf(page, 'cloud-url')).toBe('Enter an address that starts with https://.');
    expect(text(page, 'cloud-not-saved')).toBe('The cloud settings were not saved: see the “Cloud storage” card.');
    expect(page.has('saved')).toBe(false);
    expect(page.posted('settings')).toHaveLength(1);
    // The settings are the saved baseline now; only the cloud form still differs.
    expect(page.q('settings-bar').textContent).not.toContain('Unsaved changes');
    expect((page.q('save') as HTMLElement & {disabled: boolean}).disabled).toBe(false);
  });

  it('words a refused S3 address for more than its scheme', async () => {
    const page = await openCloud((backend) => {
      status('status-cloud-s3')(backend);
      backend.cloudSave = {status: 400, body: {ok: false, error: {code: 'bad-cloud-url', field: 'endpoint'}}};
    });

    await type(page.q('cloud-folder'), 'other');
    page.q('save').click();
    await vi.waitFor(() => expect(errorOf(page, 'cloud-endpoint')).not.toBe(''));

    expect(errorOf(page, 'cloud-endpoint')).toContain('with nothing after it');
  });

  it('never sends a secret that is typed but hidden behind "Set"', async () => {
    const page = await openCloud(status('status-cloud-sent'));

    // Replace, type, and go round through the other kind: the badge is back, so the typed text must not go.
    page.q('cloud-password-replace').click();
    await settled();
    await type(page.q('cloud-password'), SECRET);
    await choose(page.q('cloud-kind'), 's3');
    await choose(page.q('cloud-kind'), 'webdav');

    expect(page.has('cloud-password-set')).toBe(true);

    await type(page.q('cloud-folder'), 'other');
    await saveTab(page);

    expect(cloudSettings(page).webdav.password).toBe('');

    // A password typed for another address does not come back when the address is put back.
    await type(page.q('cloud-url'), 'https://elsewhere.example.test/dav/');
    await type(page.q('cloud-password'), SECRET);
    await type(page.q('cloud-url'), 'https://cloud.example.test/dav/');

    expect(page.has('cloud-password-set')).toBe(true);

    page.q('save').click();
    await vi.waitFor(() => expect(page.posted('cloud-settings')).toHaveLength(2));

    expect(cloudSettings(page).webdav.password).toBe('');
  });

  it('asks before Copies replaces a tab with unsaved changes, and stays on Settings when declined', async () => {
    const page = await openCloud(status('status-cloud-sent'));

    await openTab(page, 'copies');
    await vi.waitFor(() => expect(page.has('run-card')).toBe(true));
    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('cloud-card')).toBe(true));

    // Nothing was changed, so nothing is asked.
    expect(page.fixture.overlay.confirms).toHaveLength(0);

    await type(page.q('subfolder'), 'nightly');
    await type(page.q('cloud-folder'), 'other');
    await openTab(page, 'copies');
    await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(1));

    expect(page.fixture.overlay.confirms[0]?.options).toMatchObject({
      message: 'Unsaved changes will be lost. Switch anyway?',
      cancelLabel: 'Cancel',
    });

    page.fixture.overlay.confirms[0]?.answer(false);
    await vi.waitFor(() => expect((page.q('tabs') as HTMLElement & {value: string}).value).toBe('settings'));

    expect(page.has('cloud-card')).toBe(true);
    expect((page.q('cloud-folder') as MndwInput).value).toBe('other');
    expect((page.q('subfolder') as MndwInput).value).toBe('nightly');

    await openTab(page, 'copies');
    await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(2));
    page.fixture.overlay.confirms[1]?.answer(true);
    await vi.waitFor(() => expect(page.has('run-card')).toBe(true));

    expect(page.has('cloud-card')).toBe(false);

    // The changes were thrown away with the card: the form shows the saved values again.
    await openTab(page, 'settings');
    await vi.waitFor(() => expect(page.has('cloud-card')).toBe(true));

    expect((page.q('subfolder') as MndwInput).value).toBe('mndw-backups');
    expect((page.q('cloud-folder') as MndwInput).value).toBe('mndw-backups');
  });

  describe('while it works', () => {
    it('says it checks, and holds the form still', async () => {
      let release = (): void => undefined;
      const page = await openCloud((backend) => {
        backend.cloudGate = new Promise((resolve) => {
          release = resolve;
        });
      });

      await turnOn(page);
      await fillWebDav(page);
      page.q('cloud-check').click();
      await vi.waitFor(() => expect(page.has('cloud-working')).toBe(true));

      expect(text(page, 'cloud-working')).toBe('Checking…');
      expect((page.q('cloud-url') as MndwInput).disabled).toBe(true);
      expect((page.q('cloud-switch') as MndwSwitch).disabled).toBe(true);

      release();
      await vi.waitFor(() => expect(page.has('cloud-check-ok')).toBe(true));
    });

    it('holds the form still and says "Saving…" in the tab\'s bar while it saves', async () => {
      let release = (): void => undefined;
      const page = await openCloud((backend) => {
        backend.cloudGate = new Promise((resolve) => {
          release = resolve;
        });
      });

      await turnOn(page);
      await fillWebDav(page);
      page.q('save').click();
      await vi.waitFor(() => expect(page.q('settings-bar').textContent).toContain('Saving…'));

      expect((page.q('cloud-url') as MndwInput).disabled).toBe(true);
      expect((page.q('cancel') as HTMLElement & {disabled: boolean}).disabled).toBe(true);

      release();
      await vi.waitFor(() => expect(page.has('saved')).toBe(true));
    });

    it('says nothing of a check while the user is asked whether to erase the keys', async () => {
      const page = await openCloud(status('status-cloud-sent'));

      page.q('cloud-forget').click();
      await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(1));

      expect(page.has('cloud-working')).toBe(false);
      expect((page.q('cloud-forget') as HTMLElement & {disabled: boolean}).disabled).toBe(true);

      page.fixture.overlay.confirms[0]?.answer(false);
    });
  });

  it('hides the number of copies while old copies are not deleted, and says what that asks of the account', async () => {
    const page = await openCloud();

    expect(page.has('cloud-keep')).toBe(true);
    expect(page.has('cloud-note-webdav')).toBe(false);

    (page.q('cloud-no-delete') as HTMLElement & {checked: boolean}).checked = true;
    page.q('cloud-no-delete').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();

    expect(page.has('cloud-keep')).toBe(false);
    expect(text(page, 'cloud-note-webdav')).toContain('rename files');
  });

  it('keeps only the https and separate-folders notes in the form, for both kinds', async () => {
    for (const name of ['status-cloud-sent', 'status-cloud-s3']) {
      const page = await openCloud(status(name, (body) => {
        body.cloud.settings.noDelete = false;
      }));
      const notes = [...page.q('cloud-card').querySelectorAll('.notes li')].map((item) => item.textContent?.trim());

      expect(notes).toEqual([
        expect.stringContaining('Only https:// addresses work.'),
        expect.stringContaining('Routers of the same model need separate folders.'),
      ]);
      expect(text(page, 'cloud-card')).not.toMatch(
        /app password|keyID|applicationKey|Lifecycle|backblazeb2|eu-central/,
      );

      await page.unmount();
    }
  });

  it('puts the storage types and the Backblaze B2 names behind a (?) that opens on focus', async () => {
    const page = await openCloud(status('status-cloud-s3'));
    const tip = (testId: string): string => (page.q(testId) as HTMLElement & {text: string}).text;

    expect(tip('cloud-kind-help')).toBe(
      'WebDAV: Nextcloud, Koofr, Yandex Disk and many home servers. S3: Backblaze B2 and other storage that works like Amazon S3.',
    );
    expect(page.q('cloud-kind-help').shadowRoot?.querySelector('mndw-button')?.getAttribute('aria-label')).toBe(
      'About the storage types',
    );
    expect(tip('cloud-b2-help')).toContain('keyID');
    expect(tip('cloud-b2-help')).toContain('applicationKey');
    expect(tip('cloud-b2-help')).not.toContain('Lifecycle');
    expect(page.host.querySelectorAll('[data-testid="cloud-b2-help"]')).toHaveLength(1);

    // The note sits beside the Secret key label in one row, not inside the input, whether the key is stored or typed.
    const tipRow = (): Element | null => page.q('cloud-b2-help').parentElement;

    expect(tipRow()?.classList.contains('label-row')).toBe(true);
    expect(page.q('cloud-secret-key-set').contains(tipRow())).toBe(true);

    page.q('cloud-secret-key-replace').click();
    await settled();

    const label = tipRow()?.querySelector('label');

    expect(tipRow()?.classList.contains('label-row')).toBe(true);
    expect(label?.textContent).toBe('Secret key');
    expect(label?.htmlFor).toBe(page.q('cloud-secret-key').id);
    expect(page.q('cloud-secret-key').contains(page.q('cloud-b2-help'))).toBe(false);
    expect(text(page, 'cloud-card')).not.toContain('Using Backblaze B2?');

    await choose(page.q('cloud-kind'), 'webdav');

    expect(page.has('cloud-b2-help')).toBe(false);
  });

  it('says that with the schedule off a copy goes to the cloud only after "Back up now"', async () => {
    const page = await openCloud((backend) => {
      status('status-cloud-sent')(backend);
    });

    expect(page.has('cloud-schedule-off')).toBe(false);

    (page.q('schedule-switch') as MndwSwitch).checked = false;
    page.q('schedule-switch').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();

    expect(text(page, 'cloud-schedule-off')).toBe(
      'The schedule is off: new copies are made only when you press “Back up now”.',
    );

    // With the cloud off nothing is sent, so there is nothing to explain.
    (page.q('cloud-switch') as MndwSwitch).checked = false;
    page.q('cloud-switch').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();

    expect(page.has('cloud-schedule-off')).toBe(false);
  });

  it('puts Cancel and Save for the whole tab in one bar, and Cancel puts every field and typed secret back', async () => {
    const page = await openCloud(status('status-cloud-sent'));
    const off = (testId: string): boolean => (page.q(testId) as HTMLElement & {disabled: boolean}).disabled;

    expect(page.has('settings-bar')).toBe(false);

    await type(page.q('keep'), '9');
    expect(page.q('settings-bar').parentElement?.lastElementChild).toBe(page.q('settings-bar'));
    await type(page.q('cloud-folder'), 'other');
    page.q('cloud-password-replace').click();
    await settled();
    await type(page.q('cloud-password'), SECRET);

    expect(off('save')).toBe(false);
    expect(off('cancel')).toBe(false);

    page.q('cancel').click();
    await settled();

    expect((page.q('keep') as MndwInput).value).toBe('7');
    expect((page.q('cloud-folder') as MndwInput).value).toBe('mndw-backups');
    expect(page.has('cloud-password-set')).toBe(true);
    expect(page.host.innerHTML).not.toContain(SECRET);
    expect(page.has('settings-bar')).toBe(false);
    expect(page.count('settings') + page.count('cloud-settings')).toBe(0);
  });

  it('erases the keys only after the user confirms, and then shows the defaults', async () => {
    const page = await openCloud(status('status-cloud-sent'));

    page.q('cloud-forget').click();
    await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(1));
    page.fixture.overlay.confirms[0]?.answer(false);
    await vi.waitFor(() => expect((page.q('cloud-forget') as HTMLElement & {disabled: boolean}).disabled).toBe(false));

    expect(page.count('cloud-forget')).toBe(0);

    page.q('cloud-forget').click();
    await vi.waitFor(() => expect(page.fixture.overlay.confirms).toHaveLength(2));

    expect(page.fixture.overlay.confirms[1]?.options).toMatchObject({
      title: 'Disconnect the cloud?',
      confirmLabel: 'Disconnect',
      danger: true,
    });
    expect(String(page.fixture.overlay.confirms[1]?.options.message)).toContain('Also cancel this app password');

    page.fixture.overlay.confirms[1]?.answer(true);
    await vi.waitFor(() => expect(page.count('cloud-forget')).toBe(1));
    await vi.waitFor(() => expect(page.has('cloud-forget')).toBe(false));

    expect(fieldValues(page)).toContain('mndw-backups');
  });

  describe('Send now', () => {
    const sendState = (page: Mounted): {disabled: boolean; reason: string | null} => ({
      disabled: (page.q('send-now') as HTMLElement & {disabled: boolean}).disabled,
      reason: page.has('send-blocked') ? page.q('send-blocked').dataset.reason ?? null : null,
    });
    const unsent = (backend: Backend): void => {
      backend.copies = {
        ...backend.copies,
        copies: (backend.copies.copies as Array<Record<string, unknown>>).map(({cloudAt: _, ...rest}) => rest),
      };
    };
    const fakeTimers = (): void => {
      vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});
    };

    it.each([
      ['status-cloud-sent', 'cloud-sent', 'The newest copy is in the cloud.', false],
      ['status-cloud-retry', 'cloud-retry', 'The next try is already planned.', true],
    ])('is off with the reason of %s: "%s"', async (name, reason, sentence, withoutMarks) => {
      const page = open((backend) => {
        status(name)(backend);

        if (withoutMarks) {
          unsent(backend);
        }
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(page.has('send-blocked')).toBe(true));

      expect(sendState(page)).toEqual({disabled: true, reason});
      expect(text(page, 'send-blocked')).toBe(sentence);
      expect(page.q('send-blocked').querySelector('.mndw-spinner')).toBeNull();
    });

    it('is off and says the newest copy is being sent, with a spinner and the progress', async () => {
      const page = open((backend) => {
        status('status-cloud-uploading')(backend);
        unsent(backend);
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(page.has('send-blocked')).toBe(true));

      expect(sendState(page)).toEqual({disabled: true, reason: 'cloud-sending'});
      expect(text(page, 'send-blocked')).toContain('Sending to the cloud…');
      expect(text(page, 'send-progress')).toBe('4.1 kB of 8.2 kB');
      expect(page.q('send-blocked').querySelector('.mndw-spinner')).not.toBeNull();
    });

    it('says when a copy goes to the cloud: not on a schedule that is off, not without a disk', async () => {
      const off = open((backend) => {
        status('status-cloud-sent')(backend);
        backend.status = statusBody('status-cloud-sent', (body) => {
          body.settings.enabled = false;
        });
      });

      await ready(off, 'copies');
      await vi.waitFor(() => expect(off.has('cloud-when')).toBe(true));

      expect(text(off, 'cloud-when')).toBe(
        'The schedule is off: new copies are made only when you press “Back up now”.',
      );

      await off.unmount();

      const none = open((backend) => {
        backend.status = statusBody('status-cloud-sent', (body) => {
          body.settings.disk = '';
          body.settings.enabled = false;
        });
      });

      await ready(none, 'copies');
      await vi.waitFor(() => expect(none.has('cloud-when')).toBe(true));

      expect(text(none, 'cloud-when')).toBe('No disk is chosen, so nothing is sent to the cloud.');
    });

    it('says "sending" and polls fast after a backup made a copy the status does not show an upload for yet', async () => {
      fakeTimers();

      const page = open((backend) => {
        backend.status = statusBody('status-cloud-sent', (body) => {
          body.run = {running: true, phase: 'copying', startedAt: '2026-12-14T03:30:00Z', elapsedSec: 12};
        });
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

      // The run ends with a new confirmed copy; the copies list the page holds is still the one from before it, whose
      // newest copy is in the cloud, and no upload is named yet.
      mountedState().status = statusBody('status-cloud-sent', (body) => {
        body.last = {trigger: 'manual', startedAt: '2026-12-14T03:30:00Z', finishedAt: '2026-12-14T03:30:14Z', ok: true,
          durationMs: 14000, size: 1000, name: 'KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-14T03-30-00.000Z'};
      });
      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => expect(sendState(page)).toEqual({disabled: true, reason: 'cloud-sending'}));

      const asked = page.count('status');

      await vi.advanceTimersByTimeAsync(4000);

      expect(page.count('status') - asked).toBeGreaterThanOrEqual(2);
      expect(sendState(page).reason).toBe('cloud-sending');
    });

    it('drops the red sentence of a refused send when a newer result of a send shows', async () => {
      const page = open((backend) => {
        status('status-cloud-sent')(backend);
        unsent(backend);
        backend.cloudUpload = golden<Record<string, Answer>>('errors')['cloud-upload-off'] ?? null;
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(sendState(page).disabled).toBe(false));
      page.q('send-now').click();
      await vi.waitFor(() => expect(page.has('send-problem')).toBe(true));

      mountedState().status = statusBody('status-cloud-failed');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => expect(page.has('cloud-outcome')).toBe(true));

      expect(page.has('send-problem')).toBe(false);
    });

    it('words a refusal of the backend and sends nothing more', async () => {
      const page = open((backend) => {
        status('status-cloud-sent')(backend);
        unsent(backend);
        backend.cloudUpload = golden<Record<string, Answer>>('errors')['cloud-upload-off'] ?? null;
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(sendState(page).disabled).toBe(false));
      page.q('send-now').click();
      await vi.waitFor(() => expect(page.has('send-problem')).toBe(true));

      expect(text(page, 'send-problem')).toBe('Sending to the cloud is off. Turn it on in Settings.');
      expect(sendState(page).disabled).toBe(false);
    });

    it('keeps the button off and polls every 2 s from the accepted request until the status shows the send', async () => {
      fakeTimers();

      const page = open((backend) => {
        status('status-cloud-sent')(backend);
        unsent(backend);
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(sendState(page).disabled).toBe(false));
      page.q('send-now').click();
      await vi.waitFor(() => expect(sendState(page)).toEqual({disabled: true, reason: 'cloud-sending'}));

      // The backend has not named the upload yet, so this status shows nothing of it.
      const asked = page.count('status');

      await vi.advanceTimersByTimeAsync(4000);

      expect(page.count('status') - asked).toBeGreaterThanOrEqual(2);
      expect(sendState(page).disabled).toBe(true);
    });

    it('lets go of the button after 30 s when the status never shows the send', async () => {
      fakeTimers();

      const page = open((backend) => {
        status('status-cloud-sent')(backend);
        unsent(backend);
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(sendState(page).disabled).toBe(false));
      page.q('send-now').click();
      await vi.waitFor(() => expect(sendState(page).disabled).toBe(true));
      await vi.advanceTimersByTimeAsync(29_000);

      expect(sendState(page).disabled).toBe(true);

      await vi.advanceTimersByTimeAsync(2000);

      expect(sendState(page)).toEqual({disabled: false, reason: null});
    });

    it('lets go of the button when a newer result of a send shows, even one that failed', async () => {
      fakeTimers();

      const page = open((backend) => {
        status('status-cloud-sent')(backend);
        unsent(backend);
      });

      await ready(page, 'copies');
      await vi.waitFor(() => expect(sendState(page).disabled).toBe(false));
      page.q('send-now').click();
      await vi.waitFor(() => expect(sendState(page).disabled).toBe(true));

      mountedState().status = statusBody('status-cloud-failed');
      await vi.advanceTimersByTimeAsync(2000);
      await vi.waitFor(() => expect(page.has('cloud-outcome')).toBe(true));

      expect(sendState(page)).toEqual({disabled: false, reason: null});
    });
  });

  it('marks a copy that is in the cloud with the time it got there, and no other', async () => {
    const page = open();

    await vi.waitFor(() => expect(page.has('copies-card')).toBe(true));

    const marks = page.host.querySelectorAll('[data-testid="in-cloud"]');

    expect(marks).toHaveLength(1);
    expect(marks[0]?.textContent).toBe('In the cloud');
    expect(marks[0]?.getAttribute('title')).toBe('Sent to the cloud: Dec 13, 2026, 12:10');
    expect(marks[0]?.closest('li')?.textContent).toContain(
      `${'KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z'}`,
    );
    expect(page.host.querySelectorAll('[data-testid="copy-row"]')[1]?.querySelector('[data-testid="in-cloud"]'))
      .toBeNull();
  });

  it('polls every 2 s while a copy goes to the cloud', async () => {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']});

    const page = open(status('status-cloud-uploading'));

    await ready(page, 'copies');
    await vi.waitFor(() => expect(text(page, 'send-progress')).toBe('4.1 kB of 8.2 kB'));

    const asked = page.count('status');

    await vi.advanceTimersByTimeAsync(6000);

    expect(page.count('status') - asked).toBeGreaterThanOrEqual(2);
  });

  describe('the Save and Cancel bar', () => {
    const barShown = (page: Mounted): boolean => page.has('settings-bar');
    const shown = (page: Mounted, testId: string): string | boolean => {
      const control = page.q(testId) as HTMLElement & {value?: string; checked?: boolean};

      return control.checked ?? control.value ?? '';
    };
    const flip = async (page: Mounted, testId: string): Promise<void> => {
      const control = page.q(testId) as HTMLElement & {checked: boolean};

      control.checked = !control.checked;
      control.dispatchEvent(new Event('change', {bubbles: true}));
      await settled();
    };

    it('has no bar on a clean tab, shows it on the first edit of a setting or of a cloud field, and Cancel removes it at once', async () => {
      const page = await openCloud(status('status-cloud-sent'));

      expect(barShown(page)).toBe(false);

      await type(page.q('subfolder'), 'other');

      expect(barShown(page)).toBe(true);

      page.q('cancel').click();
      await settled();

      expect(barShown(page)).toBe(false);

      await type(page.q('cloud-folder'), 'elsewhere');

      expect(barShown(page)).toBe(true);

      page.q('cancel').click();
      await settled();

      expect(barShown(page)).toBe(false);
    });

    it('holds the bar while a Save runs, shows "Saved" for 3 s and then takes it away, and keeps it for a new edit', async () => {
      vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

      let release = (): void => undefined;
      const page = await openCloud((backend) => {
        backend.cloudGate = new Promise((resolve) => {
          release = resolve;
        });
      });

      await turnOn(page);
      await fillWebDav(page);
      page.q('save').click();
      await vi.waitFor(() => expect(page.q('settings-bar').textContent).toContain('Saving…'));
      await vi.advanceTimersByTimeAsync(5000);

      expect(barShown(page)).toBe(true);

      release();
      await vi.waitFor(() => expect(page.has('saved')).toBe(true));
      // `waitFor` moved the fake clock by a few milliseconds, so the check stays clear of the exact 3 s.
      await vi.advanceTimersByTimeAsync(2800);

      expect(barShown(page)).toBe(true);

      await vi.advanceTimersByTimeAsync(400);

      expect(barShown(page)).toBe(false);

      // A new edit while "Saved" is on brings "Unsaved changes", and the old timer must not take the bar away.
      await type(page.q('cloud-folder'), 'again');
      await vi.advanceTimersByTimeAsync(5000);

      expect(page.q('settings-bar').textContent).toContain('Unsaved changes');
    });

    it('keeps the bar with the sentence about the cloud settings that were not saved', async () => {
      const page = await openCloud((backend) => {
        backend.cloudSave = golden<Record<string, Answer>>('errors')['cloud-settings-bad-url'] ?? null;
      });

      await turnOn(page);
      await fillWebDav(page);
      await saveTab(page, 'cloud-not-saved');

      expect(barShown(page)).toBe(true);
    });

    it('keeps the bar away while the cloud card checks and nothing is changed', async () => {
      let release = (): void => undefined;
      const page = await openCloud((backend) => {
        status('status-cloud-sent')(backend);
        backend.cloudGate = new Promise((resolve) => {
          release = resolve;
        });
      });

      page.q('cloud-check').click();
      await vi.waitFor(() => expect(page.has('cloud-working')).toBe(true));

      expect(barShown(page)).toBe(false);

      release();
      await vi.waitFor(() => expect(page.has('cloud-check-ok')).toBe(true));

      expect(barShown(page)).toBe(false);
    });

    it.each([
      ['a WebDAV cloud', 'status-cloud-sent', true],
      ['a WebDAV cloud that deletes old copies', 'status-cloud-sent', false],
      ['an S3 cloud', 'status-cloud-s3', true],
      ['an S3 cloud that deletes old copies', 'status-cloud-s3', false],
    ])(
      'saves "Not selected" for the disk next to the stored secret of %s without running the cloud step',
      async (_name, fixture, noDelete) => {
        const page = await openCloud(status(fixture, (body) => {
          body.cloud.settings.noDelete = noDelete;
        }));

        expect(page.has('cloud-password-set') || page.has('cloud-secret-key-set')).toBe(true);

        await choose(page.q('disk-select'), '');
        await saveTab(page);

        expect(page.has('cloud-not-saved')).toBe(false);
        expect(page.posted('cloud-settings')).toHaveLength(0);
        expect(page.posted('settings').at(-1)).toMatchObject({disk: ''});
        expect((page.q('disk-select') as HTMLElement & {value: string}).value).toBe('');
      },
    );

    it('saves "Not selected" right after the same session saved a cloud with a typed secret', async () => {
      const page = await openCloud();

      await turnOn(page);
      await fillWebDav(page);
      await saveTab(page);
      await vi.waitFor(() => expect(page.has('cloud-password-set')).toBe(true));

      await choose(page.q('disk-select'), '');
      await saveTab(page);

      expect(page.has('cloud-not-saved')).toBe(false);
      expect(page.posted('cloud-settings')).toHaveLength(1);
      expect(page.posted('settings').at(-1)).toMatchObject({disk: ''});
    });

    it('shows the saved value in every control of the tab after Cancel, for the settings and for a WebDAV cloud', async () => {
      const page = await openCloud(status('status-cloud-sent'));
      const ids = [
        'schedule-switch',
        'disk-select',
        'subfolder',
        'keep',
        'quick-choice',
        'quick-time',
        'cloud-switch',
        'cloud-kind',
        'cloud-url',
        'cloud-user',
        'cloud-folder',
        'cloud-no-delete',
      ];
      const before = Object.fromEntries(ids.map((id) => [id, shown(page, id)]));

      await flip(page, 'schedule-switch');
      await choose(page.q('disk-select'), '');
      await type(page.q('subfolder'), 'other');
      await type(page.q('keep'), '9');
      await choose(page.q('quick-choice'), 'weekly');
      await type(page.q('quick-time'), '04:15');
      await flip(page, 'cloud-switch');
      await type(page.q('cloud-url'), 'https://other.example.test/dav/');
      await type(page.q('cloud-user'), 'someone');
      await type(page.q('cloud-folder'), 'elsewhere');
      await flip(page, 'cloud-no-delete');

      expect(Object.fromEntries(ids.map((id) => [id, shown(page, id)]))).not.toEqual(before);

      page.q('cancel').click();
      await settled();

      expect(Object.fromEntries(ids.map((id) => [id, shown(page, id)]))).toEqual(before);
    });

    it('shows the saved value in every S3 control after Cancel, and the kind that was saved', async () => {
      const page = await openCloud(status('status-cloud-s3'));
      const ids = [
        'cloud-kind',
        'cloud-endpoint',
        'cloud-region',
        'cloud-bucket',
        'cloud-access-key',
        'cloud-folder',
        'cloud-keep',
      ];
      const before = Object.fromEntries(ids.map((id) => [id, shown(page, id)]));

      await type(page.q('cloud-endpoint'), 'https://other.example.test');
      await type(page.q('cloud-region'), 'xx-other-1');
      await type(page.q('cloud-bucket'), 'other-bucket');
      await type(page.q('cloud-access-key'), 'OTHERKEY');
      await type(page.q('cloud-folder'), 'elsewhere');
      await type(page.q('cloud-keep'), '5');

      page.q('cancel').click();
      await settled();

      expect(Object.fromEntries(ids.map((id) => [id, shown(page, id)]))).toEqual(before);

      await choose(page.q('cloud-kind'), 'webdav');
      page.q('cancel').click();
      await settled();

      expect(shown(page, 'cloud-kind')).toBe('s3');
      expect(page.has('cloud-endpoint')).toBe(true);
    });
  });
});

describe('leaving the page', () => {
  const dialog = (page: Mounted): HTMLElement => {
    const layer = page.fixture.overlay.openLayers[0];

    if (layer === undefined) {
      throw new Error('no dialog is open');
    }

    return layer.contentElement;
  };

  const inDialog = (page: Mounted, testId: string): HTMLElement => {
    const found = dialog(page).querySelector<HTMLElement>(`[data-testid="${testId}"]`);

    if (found === null) {
      throw new Error(`no element with data-testid="${testId}" in the dialog`);
    }

    return found;
  };

  const dialogText = (page: Mounted): string => (dialog(page).textContent ?? '').replace(/\s+/g, ' ').trim();

  /** Makes a change, asks to leave, and waits for the dialog; the returned promise is the guard's answer. */
  const askLeave = async (page: Mounted): Promise<{answer: Promise<boolean>}> => {
    const answer = page.fixture.requestLeave();

    await vi.waitFor(() => expect(page.fixture.overlay.openLayers).toHaveLength(1));
    await vi.waitFor(() => expect(dialog(page).querySelector('[data-testid="leave-save"]')).not.toBeNull());

    return {answer};
  };

  it('leaves a clean page without a dialog, and lets the tab close without a prompt', async () => {
    const page = open();

    await ready(page);

    await expect(page.fixture.requestLeave()).resolves.toBe(true);

    expect(page.fixture.overlay.openLayers).toHaveLength(0);
    expect(page.fixture.requestUnload()).toBe(true);
  });

  it('offers the three answers, and stays on the page with the changes when the user chooses Stay', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'nightly');

    const {answer} = await askLeave(page);

    expect(page.fixture.overlay.openLayers[0]?.options.title).toBe('Unsaved changes');
    expect(dialogText(page)).toContain('Save and leave');
    expect(dialogText(page)).toContain('Leave');
    expect(dialogText(page)).toContain('Stay');
    expect(dialog(page).querySelectorAll('mndw-button')).toHaveLength(3);

    inDialog(page, 'leave-stay').click();

    await expect(answer).resolves.toBe(false);
    expect(page.fixture.overlay.openLayers).toHaveLength(0);
    expect((page.q('subfolder') as MndwInput).value).toBe('nightly');
  });

  it('leaves without saving when the user chooses Leave', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'nightly');

    const {answer} = await askLeave(page);

    inDialog(page, 'leave-leave').click();

    await expect(answer).resolves.toBe(true);
    expect(page.count('settings')).toBe(0);
  });

  it('saves once and leaves when the user chooses Save and leave', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'nightly');

    const {answer} = await askLeave(page);

    inDialog(page, 'leave-save').click();

    await expect(answer).resolves.toBe(true);
    expect(page.count('settings')).toBe(1);
    expect(page.posted('settings')[0]).toMatchObject({subfolder: 'nightly'});
  });

  it('stays when Save and leave cannot save an invalid form, and saves nothing', async () => {
    const page = open();

    await ready(page);
    await type(page.q('keep'), '99');

    const {answer} = await askLeave(page);

    inDialog(page, 'leave-save').click();

    await expect(answer).resolves.toBe(false);
    expect(page.count('settings')).toBe(0);
  });

  it('stays with the changes when Save and leave is refused by the router', async () => {
    const page = open((backend) => {
      backend.settings = {status: 503, body: {ok: false, error: {code: 'no-access'}}};
    });

    await ready(page);
    await type(page.q('subfolder'), 'nightly');

    const {answer} = await askLeave(page);

    inDialog(page, 'leave-save').click();

    await expect(answer).resolves.toBe(false);
    expect(page.count('settings')).toBe(1);
    expect((page.q('subfolder') as MndwInput).value).toBe('nightly');
  });

  it('waits for a save that is already running when the user chooses Save and leave, and then leaves', async () => {
    let release = (): void => undefined;
    const page = open((backend) => {
      backend.cloudGate = new Promise((resolve) => {
        release = resolve;
      });
    });

    await ready(page);

    (page.q('cloud-switch') as MndwSwitch).checked = true;
    page.q('cloud-switch').dispatchEvent(new Event('change', {bubbles: true}));
    await settled();
    await type(page.q('cloud-url'), 'https://cloud.example.test/dav/');
    await type(page.q('cloud-user'), 'router');
    await type(page.q('cloud-password'), 'secret');

    page.q('save').click();
    await vi.waitFor(() => expect(page.q('settings-bar').textContent).toContain('Saving…'));

    const {answer} = await askLeave(page);

    inDialog(page, 'leave-save').click();
    await settled();

    let answered = false;

    void answer.then(() => {
      answered = true;
    });
    await settled();

    // The answer waits for the save that is already running; it does not start a second one.
    expect(answered).toBe(false);
    expect(page.count('cloud-settings')).toBe(1);

    release();

    await expect(answer).resolves.toBe(true);
    expect(page.count('cloud-settings')).toBe(1);
  });

  it('stays on the page when the dialog is dismissed with Escape', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'nightly');

    const {answer} = await askLeave(page);

    page.fixture.overlay.openLayers[0]?.cancel();

    await expect(answer).resolves.toBe(false);
    expect(page.fixture.overlay.openLayers).toHaveLength(0);
  });

  it('closes the dialog when a newer leave attempt drops the check, and asks again', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'nightly');

    const {answer} = await askLeave(page);
    const firstDialog = page.fixture.overlay.openLayers[0];

    const second = page.fixture.requestLeave();

    await vi.waitFor(() => expect(page.fixture.overlay.openLayers).toHaveLength(1));

    expect(page.fixture.overlay.openLayers).not.toContain(firstDialog);
    await expect(answer).resolves.toBe(false);

    inDialog(page, 'leave-stay').click();

    await expect(second).resolves.toBe(false);
  });

  it('asks the browser before the tab closes while changes are unsaved', async () => {
    const page = open();

    await ready(page);
    await type(page.q('subfolder'), 'nightly');

    expect(page.fixture.requestUnload()).toBe(false);
  });
});
