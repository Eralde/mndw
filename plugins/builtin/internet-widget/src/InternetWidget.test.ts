import {flushSync, mount, unmount} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {PluginContext} from '@mndw/sdk';
import {
  type TestPluginContext,
  createTestI18n,
  createTestInterfaceReplies,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import dev3811Ipoe from './fixtures/dev3811.ipoe.json';
import dev3811Sc from './fixtures/dev3811.sc.reconstructed.json';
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
): Replies {
  const show = structuredClone(dev3811Show) as Record<string, Record<string, unknown>>;

  for (const [name, uptime] of Object.entries(uptimeOverrides)) {
    const entry = show[name];

    if (entry !== undefined) {
      entry.uptime = uptime;
    }
  }

  return createTestInterfaceReplies({
    show,
    sc: structuredClone(dev3811Sc) as Record<string, unknown>,
    ipoe: structuredClone(dev3811Ipoe) as Record<string, unknown>,
    readAt,
  });
}

function createHarness(initialReplies: Replies | null = null): Harness {
  const fixture = createTestPluginContext({
    i18n: createTestI18n(messages),
    ...(initialReplies === null ? {} : {device: {interfaces: {replies: initialReplies}}}),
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
        props: {context},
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
      'Wi-Fi 2.4 GHz',
      'Broadband connection',
      'Mobile connection',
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
    expect(connectionCardSource).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/u);
  });
});
