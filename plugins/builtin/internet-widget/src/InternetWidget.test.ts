import {flushSync, mount, unmount} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {MndwBeforeChangeEvent} from '@mndw/ui';
import {type InterfaceApplyResult, InterfaceWriteError, type PluginContext, type RciQuery} from '@mndw/sdk';
import {
  type TestPluginContext,
  createTestI18n,
  createTestInterfaceReplies,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import dev3811Ipoe from './fixtures/dev3811.ipoe.json';
import dev3811Sc from './fixtures/dev3811.sc.json';
import dev3811Show from './fixtures/dev3811.show.json';
import messages from '../i18n/en.json';
import connectionCardSource from './components/ConnectionCard.svelte?raw';
import InternetWidget from './InternetWidget.svelte';
import internetWidgetSource from './InternetWidget.svelte?raw';

type Replies = ReturnType<typeof createTestInterfaceReplies>;
type RefreshFunction = TestPluginContext['context']['device']['interfaces']['refresh'];

interface Harness {
  readonly context: PluginContext;
  readonly fixture: TestPluginContext;
  readonly target: HTMLElement;
  readonly refresh: ReturnType<typeof vi.fn>;
  setRefreshHandler(handler: RefreshFunction): void;
  mount(): void;
}

const cleanups: Array<() => void> = [];

function fixtureReplies(
  readAt: number = Date.now(),
  uptimeOverrides: Readonly<Record<string, number>> = {},
  savedUp: Readonly<Record<string, boolean>> = {},
): Replies {
  const sc = structuredClone(dev3811Sc) as Record<string, Record<string, unknown>>;

  for (const [name, up] of Object.entries(savedUp)) {
    const entry = sc[name];

    if (entry !== undefined) {
      entry.up = up;
    }
  }

  const show = structuredClone(dev3811Show) as Record<string, Record<string, unknown>>;

  for (const [name, uptime] of Object.entries(uptimeOverrides)) {
    const entry = show[name];

    if (entry !== undefined) {
      entry.uptime = uptime;
    }
  }

  return createTestInterfaceReplies({
    show,
    sc,
    ipoe: structuredClone(dev3811Ipoe) as Record<string, unknown>,
    readAt,
  });
}

interface HarnessOptions {
  readonly apply?: (queries: readonly RciQuery[]) => InterfaceApplyResult | Promise<InterfaceApplyResult>;
  readonly confirmToggle?: (...args: never[]) => Promise<boolean>;
}

function createHarness(initialReplies: Replies | null = null, harnessOptions: HarnessOptions = {}): Harness {
  const fixture = createTestPluginContext({
    i18n: createTestI18n(messages),
    ...(initialReplies === null ? {} : {
      device: {
        interfaces: {
          replies: initialReplies,
          ...(harnessOptions.apply === undefined ? {} : {apply: harnessOptions.apply}),
        },
      },
    }),
  });
  const baseInterfaces = fixture.context.device.interfaces;
  let refreshHandler: RefreshFunction = () => {
    const replies = fixture.interfaces.replies;

    if (replies === null) {
      return Promise.reject(new Error('test replies are not available'));
    }

    return Promise.resolve(replies);
  };
  const refresh = vi.fn((options?: Parameters<RefreshFunction>[0]) => refreshHandler(options));
  const interfaces = Object.freeze({
    get replies() {
      return baseInterfaces.replies;
    },
    replies$: baseInterfaces.replies$,
    refresh,
    apply: (queries, options) => baseInterfaces.apply(queries, options),
  });
  const context = {
    ...fixture.context,
    device: {...fixture.context.device, interfaces},
  } as PluginContext;
  const target = document.createElement('div');

  document.body.append(target);

  const harness: Harness = {
    context,
    fixture,
    target,
    refresh,
    setRefreshHandler(handler: RefreshFunction): void {
      refreshHandler = handler;
    },
    mount(): void {
      const app = mount(InternetWidget, {
        target,
        props: {
          context,
          ...(harnessOptions.confirmToggle === undefined ? {} : {confirmToggle: harnessOptions.confirmToggle}),
        },
      });

      cleanups.push(() => {
        void unmount(app);
        fixture.unmount();
        target.remove();
      });
    },
  };

  return harness;
}

async function flush(): Promise<void> {
  for (let index = 0; index < 10; index++) {
    await Promise.resolve();
  }

  flushSync();
  await Promise.resolve();
  flushSync();
}

function cardText(card: HTMLElement, selector: string): string {
  return card.querySelector(selector)?.textContent?.trim() ?? '';
}

function badgeTone(card: HTMLElement): string | null {
  const badge = card.querySelector('.connection-card__status');

  if (badge?.classList.contains('mndw-badge--success')) {
    return 'success';
  }

  if (badge?.classList.contains('mndw-badge--danger')) {
    return 'danger';
  }

  if (badge === null) {
    return null;
  }

  return 'neutral';
}

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }

  vi.useRealTimers();
});

describe('InternetWidget', () => {
  it('renders the fixture connections in saved order with translated labels and badge tones', async () => {
    const harness = createHarness(fixtureReplies());

    harness.mount();
    await flush();

    const cards = [...harness.target.querySelectorAll<HTMLElement>('.connection-card')];

    expect(cards.map((card) => cardText(card, '.connection-card__name'))).toEqual([
      'dev',
      'Broadband connection',
      'MwsMobile10',
    ]);
    expect(cards.map((card) => cardText(card, '.connection-card__type'))).toEqual([
      'Wi-Fi 2.4 GHz',
      'Ethernet',
      'Mobile connection',
    ]);
    expect(cards.map(badgeTone)).toEqual(['success', 'danger', 'danger']);
  });

  it('uses wall time for uptime and polls the shared snapshot after five seconds', async () => {
    vi.useFakeTimers();

    const readAt = new Date('2026-12-20T12:00:00Z').getTime();

    vi.setSystemTime(readAt);

    const harness = createHarness(fixtureReplies(readAt, {
      GigabitEthernet1: 500,
      MwsMobile10: 600,
    }));

    harness.mount();
    await flush();

    const cards = [...harness.target.querySelectorAll<HTMLElement>('.connection-card')];

    expect(cards[0]?.querySelector('.connection-card__uptime')?.textContent?.trim())
      .toBe(harness.fixture.context.i18n.formatDuration(1712, {style: 'short'}));
    expect(cards[1]?.querySelector('.connection-card__uptime')).toBeNull();
    expect(cards[2]?.querySelector('.connection-card__uptime')).toBeNull();

    vi.setSystemTime(readAt + 1000);
    harness.fixture.tick(1000);
    await flush();

    expect(cards[0]?.querySelector('.connection-card__uptime')?.textContent?.trim())
      .toBe(harness.fixture.context.i18n.formatDuration(1713, {style: 'short'}));

    vi.setSystemTime(readAt + 5000);
    harness.fixture.tick(5000);
    await flush();

    expect(harness.refresh).toHaveBeenCalledTimes(2);
    expect(harness.refresh.mock.calls[0]?.[0]).toEqual({signal: harness.context.signal});
    expect(harness.refresh.mock.calls[1]?.[0]).toEqual({maxAgeMs: 4500, signal: harness.context.signal});
  });

  it('shows loading while first refresh is pending', async () => {
    const harness = createHarness();

    harness.setRefreshHandler(() => new Promise(() => {}));

    harness.mount();
    await flush();

    expect(harness.target.querySelector('.internet-widget__loading')?.textContent).toContain('Loading connections…');
  });

  it('shows first-read error and retries into the latest collection', async () => {
    const harness = createHarness();
    let attempts = 0;

    harness.setRefreshHandler(() => {
      attempts += 1;

      if (attempts === 1) {
        return Promise.reject(new Error('device is unavailable'));
      }

      const replies = fixtureReplies();

      harness.fixture.interfaces.setReplies(replies);

      return Promise.resolve(replies);
    });

    harness.mount();
    await flush();

    expect(harness.target.querySelector('.internet-widget__error')?.textContent)
      .toContain('Could not read connections from device');
    expect(harness.target.querySelector('.internet-widget__error.mndw-alert--danger')).not.toBeNull();

    const retry = harness.target.querySelector('mndw-button');

    expect(retry).not.toBeNull();
    retry?.click();
    await flush();

    expect(harness.refresh).toHaveBeenCalledTimes(2);
    expect(harness.target.querySelector('.internet-widget__error')).toBeNull();
    expect(harness.target.querySelectorAll('.connection-card')).toHaveLength(3);
  });

  it('keeps the last connections and one warning after later read failures', async () => {
    vi.useFakeTimers();

    const readAt = new Date('2026-12-20T12:00:00Z').getTime();

    vi.setSystemTime(readAt);

    const harness = createHarness(fixtureReplies(readAt));
    let fail = false;

    harness.setRefreshHandler(() => {
      if (fail) {
        return Promise.reject(new Error('device is unavailable'));
      }

      const replies = harness.fixture.interfaces.replies;

      if (replies === null) {
        return Promise.reject(new Error('test replies are not available'));
      }

      return Promise.resolve(replies);
    });

    harness.mount();
    await flush();
    fail = true;

    vi.setSystemTime(readAt + 5000);
    harness.fixture.tick(1000);
    await flush();
    vi.setSystemTime(readAt + 10_000);
    harness.fixture.tick(2000);
    await flush();

    expect(harness.target.querySelectorAll('.connection-card')).toHaveLength(3);
    expect(harness.target.querySelectorAll('mndw-status-notice.internet-widget__stale')).toHaveLength(1);
    expect(harness.target.querySelector('mndw-status-notice')?.textContent).toContain('Showing last known state');
  });

  it('shows the empty state when the collection has no connections', async () => {
    const replies = createTestInterfaceReplies({show: {}, sc: {}, readAt: Date.now()});
    const harness = createHarness(replies);

    harness.mount();
    await flush();

    expect(harness.target.querySelector('.internet-widget__empty.mndw-empty')?.textContent?.trim())
      .toBe('No internet connections on this device');
    expect(harness.target.querySelectorAll('.connection-card')).toHaveLength(0);
  });

  it('uses an inline-size container query for narrow tiles', () => {
    expect(internetWidgetSource).toMatch(/container-type:\s*inline-size/u);
    expect(connectionCardSource).toMatch(/@container\s*\(max-width:\s*22\.5rem\)/u);
    expect(connectionCardSource.slice(connectionCardSource.indexOf('@container'))).toMatch(
      /grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\);/u,
    );
  });
});

const ISP_OFF: readonly RciQuery[] = [
  {path: 'interface', data: {up: false, name: 'GigabitEthernet1'}, extractData: false},
];
const ISP_ON: readonly RciQuery[] = [
  {path: 'interface', data: {up: true, name: 'GigabitEthernet1'}, extractData: false},
];

function switches(harness: Harness): HTMLElement[] {
  return [...harness.target.querySelectorAll<HTMLElement>('mndw-switch')];
}

// A user toggle: the event is dispatched before the switch would flip; returns it to see whether it was canceled.
function press(element: HTMLElement | undefined, next: boolean): MndwBeforeChangeEvent {
  const event = new MndwBeforeChangeEvent(next);

  element?.dispatchEvent(event);

  return event;
}

function noticeOf(harness: Harness, index: number): HTMLElement | null {
  return harness.target.querySelectorAll<HTMLElement>('.connection-card')[index]
    ?.querySelector<HTMLElement>('mndw-status-notice') ?? null;
}

function writeFailure(message: string): InterfaceWriteError {
  return new InterfaceWriteError([{query: ISP_OFF[0], errors: {interface: {code: '1', message}}}], null);
}

async function mountWith(options: HarnessOptions): Promise<Harness> {
  const harness = createHarness(fixtureReplies(), options);

  harness.mount();
  await flush();

  return harness;
}

describe('InternetWidget switch', () => {
  it('shows the saved state and cancels the change at once, before the device answers', async () => {
    const apply = vi.fn(() => new Promise<InterfaceApplyResult>(() => {}));
    const harness = await mountWith({apply});
    const ispSwitch = switches(harness)[1] as HTMLElement & {checked: boolean};

    expect(switches(harness).map((element) => (element as HTMLElement & {checked: boolean}).checked))
      .toEqual([true, true, true]);

    const event = press(ispSwitch, false);

    expect(event.defaultPrevented).toBe(true);
    expect(ispSwitch.checked).toBe(true);
  });

  it('writes the up flag of the root only when a connection is turned off, then shows the new state', async () => {
    let setReplies: (replies: Replies) => void = () => {};
    const apply = vi.fn((_queries: readonly RciQuery[]) => {
      const replies = fixtureReplies(Date.now(), {}, {GigabitEthernet1: false});

      setReplies(replies);

      return Promise.resolve<InterfaceApplyResult>({kind: 'written', replies});
    });
    const harness = await mountWith({apply});

    setReplies = (replies) => harness.fixture.interfaces.setReplies(replies);

    press(switches(harness)[1], false);
    await flush();

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(ISP_OFF);
    expect(switches(harness).map((element) => (element as HTMLElement & {checked: boolean}).checked))
      .toEqual([true, false, true]);
    expect(harness.fixture.toastCalls).toEqual([]);
    expect(noticeOf(harness, 1)).toBeNull();
  });

  it('turns a connection on without asking anything', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve<InterfaceApplyResult>({kind: 'unchanged', replies: null})
    );
    const harness = createHarness(fixtureReplies(Date.now(), {}, {GigabitEthernet1: false}), {apply});

    harness.mount();
    await flush();
    press(switches(harness)[1], true);
    await flush();

    expect(apply).toHaveBeenCalledWith(ISP_ON);
    expect(harness.fixture.overlay.confirms).toHaveLength(0);
    expect(harness.fixture.overlay.layers).toHaveLength(0);
  });

  it('asks the confirmation step with the connection and the wanted state, and sends nothing when declined', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve<InterfaceApplyResult>({kind: 'unchanged', replies: null})
    );
    const confirmToggle = vi.fn((_connection: unknown, _next: boolean) => Promise.resolve(false));
    const harness = await mountWith({apply, confirmToggle});

    press(switches(harness)[1], false);
    await flush();

    expect(confirmToggle).toHaveBeenCalledTimes(1);
    expect(confirmToggle.mock.calls[0]?.[0]).toMatchObject({id: 'GigabitEthernet1'});
    expect(confirmToggle.mock.calls[0]?.[1]).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(switches(harness).every((element) => !(element as HTMLButtonElement).hasAttribute('disabled')))
      .toBe(true);
  });

  it('says saved and reads again without a second write when the state could not be read after the write', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve<InterfaceApplyResult>({kind: 'written-not-reread', replies: null, error: new Error('offline')})
    );
    const harness = await mountWith({apply});
    const refreshesBefore = harness.refresh.mock.calls.length;

    press(switches(harness)[1], false);
    await flush();

    expect(apply).toHaveBeenCalledTimes(1);
    expect(harness.fixture.toastCalls).toMatchObject([{type: 'success', message: 'Saved'}]);
    expect(harness.refresh.mock.calls.length).toBe(refreshesBefore + 1);
    expect(harness.refresh.mock.calls.at(-1)?.[0]).toEqual({signal: harness.context.signal});
  });

  it('shows the message of the device in the card when the device refuses the change', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.reject(writeFailure('Unable to disable the last uplink.'))
    );
    const harness = await mountWith({apply});
    const ispSwitch = switches(harness)[1] as HTMLElement & {checked: boolean};

    press(ispSwitch, false);
    await flush();

    expect(noticeOf(harness, 1)?.textContent?.trim()).toBe('Unable to disable the last uplink.');
    expect(noticeOf(harness, 1)?.getAttribute('tone')).toBe('error');
    expect(noticeOf(harness, 0)).toBeNull();
    expect(ispSwitch.checked).toBe(true);
    expect(harness.fixture.toastCalls).toEqual([]);
  });

  it('shows a general refusal text when the device gives no message', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) => Promise.reject(writeFailure('')));
    const harness = await mountWith({apply});

    press(switches(harness)[1], false);
    await flush();

    expect(noticeOf(harness, 1)?.textContent?.trim()).toBe('The device rejected the change');
  });

  it('reads again and says the state is unknown when the answer did not arrive', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) => Promise.reject(new TypeError('Failed to fetch')));
    const harness = await mountWith({apply});
    const refreshesBefore = harness.refresh.mock.calls.length;

    press(switches(harness)[1], false);
    await flush();

    expect(harness.refresh.mock.calls.length).toBe(refreshesBefore + 1);
    expect(harness.refresh.mock.calls.at(-1)?.[0]).toEqual({signal: harness.context.signal});
    expect(noticeOf(harness, 1)?.textContent?.trim())
      .toBe('Could not reach the device. Check the connection state.');
    expect(noticeOf(harness, 1)?.getAttribute('tone')).toBe('warning');
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('disables every switch and shows one spinner while a write runs, and enables them after', async () => {
    let finish: (result: InterfaceApplyResult) => void = () => {};
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      new Promise<InterfaceApplyResult>((resolve) => {
        finish = resolve;
      })
    );
    const harness = await mountWith({apply});
    const cards = [...harness.target.querySelectorAll<HTMLElement>('.connection-card')];

    expect(switches(harness).some((element) => element.hasAttribute('disabled'))).toBe(false);

    press(switches(harness)[1], false);
    await flush();

    expect(switches(harness).map((element) => element.hasAttribute('disabled'))).toEqual([true, true, true]);
    expect(cards.map((card) => card.querySelector('.connection-card__spinner') !== null))
      .toEqual([false, true, false]);

    press(switches(harness)[0], false);
    await flush();

    expect(apply).toHaveBeenCalledTimes(1);

    finish({kind: 'unchanged', replies: null});
    await flush();

    expect(switches(harness).some((element) => element.hasAttribute('disabled'))).toBe(false);
    expect(harness.target.querySelector('.connection-card__spinner')).toBeNull();
  });

  it('writes against the entity that is current when the switch is pressed', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve<InterfaceApplyResult>({kind: 'unchanged', replies: null})
    );
    const harness = await mountWith({apply});

    // The card is rendered as "on"; the newer replies say "off" and arrive before the card is drawn again.
    harness.fixture.interfaces.setReplies(fixtureReplies(Date.now(), {}, {GigabitEthernet1: false}));
    press(switches(harness)[1], true);
    await flush();

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(ISP_ON);
  });
});
