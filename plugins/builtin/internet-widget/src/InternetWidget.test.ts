import {afterEach, describe, expect, it, vi} from 'vitest';
import {MndwBeforeChangeEvent} from '@mndw/ui';
import {type InterfaceApplyResult, InterfaceWriteError, type RciQuery} from '@mndw/sdk';
import {SETTINGS_KEY} from './model/settings.js';
import {
  type Harness,
  type HarnessOptions,
  type Replies,
  cleanupHarnesses,
  createHarness,
  fixtureReplies,
  flush,
} from './fixtures/widget-harness.js';
import connectionCardSource from './components/ConnectionCard.svelte?raw';
import connectionChartSource from './components/ConnectionChart.svelte?raw';
import detailsGridSource from './components/DetailsGrid.svelte?raw';
import internetWidgetSource from './InternetWidget.svelte?raw';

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
  cleanupHarnesses();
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

  it('registers settings and fit-height tile actions with translated names', async () => {
    const harness = createHarness(fixtureReplies());

    harness.mount();
    await flush();

    expect(harness.fixture.tile.actions.map(({id, icon, label}) => ({id, icon, label}))).toEqual([
      {id: 'settings', icon: 'settings', label: 'Internet settings'},
      {id: 'fit-height', icon: 'unfold-vertical', label: 'Fit height to content'},
    ]);

    harness.i18n.setLocale(
      'ru',
      {
        'settings.open': 'Настройки интернета',
        'fit-height': 'Высота по содержимому',
      },
    );
    await flush();

    expect(harness.fixture.tile.actions.map(({label}) => label)).toEqual([
      'Настройки интернета',
      'Высота по содержимому',
    ]);

    harness.fixture.tile.click('fit-height');

    expect(harness.fixture.tile.fitHeightCalls).toBe(1);
  });

  it('keeps uptime on a monotonic worker clock across matching three-second replies', async () => {
    vi.useFakeTimers();

    const wallTime = new Date('2026-12-20T12:00:00Z').getTime();

    vi.setSystemTime(wallTime);

    let deviceUptime = 1712;
    const harness = createHarness(fixtureReplies(wallTime, {'WifiMaster0/WifiStation0': deviceUptime}));

    harness.setRefreshHandler(() => {
      const replies = fixtureReplies(Date.now(), {'WifiMaster0/WifiStation0': deviceUptime});

      harness.fixture.interfaces.setReplies(replies);

      return Promise.resolve(replies);
    });

    harness.mount();
    await flush();

    const uptime = (): string | undefined =>
      harness.target.querySelector('.connection-card .connection-card__uptime')?.textContent?.trim();

    expect(uptime())
      .toBe(harness.fixture.context.i18n.formatDuration(1712, {style: 'short'}));

    vi.setSystemTime(wallTime + 60 * 60 * 1000);

    for (const second of [1, 2, 3, 4, 5, 6]) {
      if (second % 3 === 0) {
        deviceUptime = 1712 + second;
      }

      vi.advanceTimersByTime(1000);
      harness.fixture.tick(second * 1000);
      await flush();

      expect(uptime()).toBe(harness.fixture.context.i18n.formatDuration(1712 + second, {style: 'short'}));
    }

    expect(harness.refresh).toHaveBeenCalledTimes(3);

    for (const call of harness.refresh.mock.calls) {
      expect(call[0]).toEqual({maxAgeMs: 2500, signal: expect.any(AbortSignal)});
    }
  });

  it('shows no uptime for a connected connection whose reply has none', async () => {
    vi.useFakeTimers();

    const harness = createHarness(fixtureReplies(0, {'WifiMaster0/WifiStation0': null}));

    harness.mount();
    await flush();

    vi.advanceTimersByTime(3000);
    harness.fixture.tick(3000);
    await flush();

    const card = harness.target.querySelector<HTMLElement>('[data-connection-id="WifiMaster0/WifiStation0"]');

    expect(card === null ? '' : cardText(card, '.connection-card__status')).toContain('Connected');
    expect(card?.querySelector('.connection-card__uptime')).toBeNull();
  });

  it('re-anchors uptime when a fresh reply resets the device counter', async () => {
    vi.useFakeTimers();

    let deviceUptime = 1712;
    const harness = createHarness(fixtureReplies(0, {'WifiMaster0/WifiStation0': deviceUptime}));

    harness.setRefreshHandler(() => {
      const replies = fixtureReplies(Date.now(), {'WifiMaster0/WifiStation0': deviceUptime});

      harness.fixture.interfaces.setReplies(replies);

      return Promise.resolve(replies);
    });

    harness.mount();
    await flush();

    vi.advanceTimersByTime(1000);
    harness.fixture.tick(1000);
    await flush();

    expect(harness.target.querySelector('.connection-card__uptime')?.textContent?.trim())
      .toBe(harness.fixture.context.i18n.formatDuration(1713, {style: 'short'}));

    deviceUptime = 4;

    vi.advanceTimersByTime(2000);
    harness.fixture.tick(3000);
    await flush();

    expect(harness.target.querySelector('.connection-card__uptime')?.textContent?.trim())
      .toBe(harness.fixture.context.i18n.formatDuration(4, {style: 'short'}));

    vi.advanceTimersByTime(1000);
    harness.fixture.tick(4000);
    await flush();

    expect(harness.target.querySelector('.connection-card__uptime')?.textContent?.trim())
      .toBe(harness.fixture.context.i18n.formatDuration(5, {style: 'short'}));
  });

  it('shows loading while first refresh is pending', async () => {
    const harness = createHarness();

    harness.setRefreshHandler(() => new Promise(() => {}));

    harness.mount();
    await flush();

    expect(
      harness.target.querySelector('mndw-spinner.internet-widget__loading')?.shadowRoot?.querySelector('[part="label"]')
        ?.textContent,
    ).toContain('Loading connections…');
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

    // The first read of the loop, the retry (a read that does not accept a cached snapshot), and the loop again
    // when the charts of the new connections need their first read.
    expect(harness.refresh.mock.calls.map((call) => call[0]?.maxAgeMs)).toEqual([2500, undefined, 2500]);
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

    vi.advanceTimersByTime(3000);
    await flush();
    vi.advanceTimersByTime(3000);
    await flush();

    expect(harness.target.querySelectorAll('.connection-card')).toHaveLength(3);
    expect(harness.target.querySelectorAll('mndw-status-notice.internet-widget__stale')).toHaveLength(1);
    expect(harness.target.querySelector('mndw-status-notice')?.textContent).toContain('Showing last known state');
  });

  it.each(['ap', 'extender'])('shows a calm empty state for the dev3811 fixture in %s mode', async (mode) => {
    const replies = {...fixtureReplies(), mode};
    const harness = createHarness(replies);

    harness.mount();
    await flush();

    expect(harness.target.querySelector('mndw-empty-state.internet-widget__empty')?.shadowRoot?.textContent?.trim())
      .toBe('No internet connections on this device');
    expect(harness.target.querySelector('.internet-widget__loading')).toBeNull();
    expect(harness.target.querySelector('.internet-widget__error')).toBeNull();
    expect(harness.target.querySelector('mndw-spinner')).toBeNull();
    expect(harness.target.querySelectorAll('.connection-card')).toHaveLength(0);
  });

  it('keeps card spacing and label layout responsive', () => {
    expect(internetWidgetSource).not.toMatch(/container-type:/u);
    expect(connectionCardSource).toMatch(/@container\s+mndw-tile\s*\(max-width:\s*22\.5rem\)/u);
    expect(connectionCardSource).toMatch(
      /grid-template-rows:\s*var\(--mndw-type-heading-3-line-height\)\s+auto;/u,
    );
    expect(connectionCardSource).toMatch(/\.connection-card__identity\s*\{[^}]*grid-row:\s*1\s*\/\s*span 2;/su);
    expect(connectionCardSource.slice(connectionCardSource.indexOf('@container'))).toMatch(
      /grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)\s+auto;/u,
    );
    expect(connectionCardSource).toMatch(
      /\.connection-card__actions\s*\{[^}]*gap:\s*var\(--mndw-space-1\);/su,
    );
    expect(connectionCardSource).toMatch(
      /\.connection-card__details\s*\{[^}]*margin-block-start:\s*var\(--mndw-space-3\);/su,
    );
    expect(connectionCardSource).toMatch(
      /\.connection-card__uptime\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/su,
    );
    expect(connectionCardSource.slice(connectionCardSource.indexOf('@container'))).not.toMatch(
      /connection-card__uptime\s*\{/u,
    );
    expect(connectionChartSource).toMatch(/\.connection-chart\s*\{[^}]*height:\s*10rem;/su);
    expect(connectionChartSource.slice(connectionChartSource.indexOf('@container'))).toMatch(/height:\s*7\.5rem;/u);
    expect(detailsGridSource).toMatch(
      /\.details-grid\s*\{[^}]*grid-template-columns:\s*fit-content\(50%\)\s+minmax\(0,\s*1fr\);/su,
    );
    expect(detailsGridSource).toMatch(/\.details-grid__item\s*\{[^}]*display:\s*contents;/su);
    expect(detailsGridSource).toMatch(
      /\.details-grid__label\s*\{[^}]*min-width:\s*min\(25ch,\s*50cqi\);[^}]*overflow-wrap:\s*anywhere;/su,
    );
    expect(detailsGridSource).toMatch(/class:details-grid--two-columns=\{columns === 2\}/u);
    expect(detailsGridSource).toMatch(
      /\.details-grid--two-columns\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*fit-content\(25%\)\s+minmax\(0,\s*1fr\)\);/su,
    );
    expect(detailsGridSource.slice(detailsGridSource.indexOf('@container'))).toMatch(
      /column-gap:\s*var\(--mndw-space-1\);/u,
    );
    expect(detailsGridSource.slice(detailsGridSource.indexOf('@container'))).toMatch(
      /\.details-grid--two-columns\s*\{[^}]*grid-template-columns:\s*fit-content\(50%\)\s+minmax\(0,\s*1fr\);/su,
    );
    expect(detailsGridSource.slice(detailsGridSource.indexOf('@container'))).toMatch(
      /\.details-grid--two-columns\s+\.details-grid__label\s*\{[^}]*min-width:\s*min\(25ch,\s*50cqi\);/su,
    );
  });

  it('overlays the busy spinner without widening the switch column', () => {
    expect(connectionCardSource).toMatch(
      /\.connection-card__switch\s*\{[^}]*position:\s*relative;/su,
    );
    expect(connectionCardSource).toMatch(
      /\.connection-card__spinner\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*margin:\s*auto;/su,
    );
  });

  it('reserves inline-end space for the drawn scrollbar', () => {
    expect(internetWidgetSource).toMatch(
      /padding-inline-end:\s*calc\(var\(--mndw-space-2\)\s*\+\s*var\(--mndw-scrollbar-gutter,\s*0px\)\);/u,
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
  const harness = createHarness(
    fixtureReplies(),
    {
      ...options,
      confirmToggle: options.confirmToggle ?? (() => Promise.resolve(true)),
    },
  );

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

  it('asks before turning a connection off by default and sends nothing when declined', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve<InterfaceApplyResult>({kind: 'unchanged', replies: null})
    );
    const harness = createHarness(fixtureReplies(), {apply});

    harness.mount();
    await flush();
    press(switches(harness)[1], false);
    await flush();

    const confirmation = harness.fixture.overlay.confirms[0];

    if (confirmation === undefined) {
      throw new Error('turn-off confirmation was not opened');
    }

    const ispCard = harness.target.querySelectorAll<HTMLElement>('.connection-card')[1];

    if (ispCard === undefined) {
      throw new Error('the fixture has no ISP card');
    }

    const name = cardText(ispCard, '.connection-card__name');

    expect(confirmation.options).toEqual({
      title: 'Turn the connection off?',
      message: `${name} stops working. If it is the only internet connection, the device is left without internet.`,
      confirmLabel: 'Turn off',
      danger: true,
    });
    expect(apply).not.toHaveBeenCalled();

    confirmation.answer(false);
    await flush();

    expect(apply).not.toHaveBeenCalled();
  });

  it('turns the connection off once when confirmation is accepted', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve<InterfaceApplyResult>({kind: 'unchanged', replies: null})
    );
    const harness = createHarness(fixtureReplies(), {apply});

    harness.mount();
    await flush();
    press(switches(harness)[1], false);
    await flush();

    const confirmation = harness.fixture.overlay.confirms[0];

    if (confirmation === undefined) {
      throw new Error('turn-off confirmation was not opened');
    }

    confirmation.answer(true);
    await flush();

    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledWith(ISP_OFF);
  });

  it('turns a connection off at once when confirmation is disabled in settings', async () => {
    const apply = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve<InterfaceApplyResult>({kind: 'unchanged', replies: null})
    );
    const harness = createHarness(fixtureReplies(), {apply});

    await harness.context.storage.instance.set(
      SETTINGS_KEY,
      JSON.stringify({detailsColumns: 1, askBeforeTurningOff: false}),
    );
    harness.mount();
    await flush();
    press(switches(harness)[1], false);
    await flush();

    expect(harness.fixture.overlay.confirms).toHaveLength(0);
    expect(apply).toHaveBeenCalledWith(ISP_OFF);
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
    expect(cards[1]?.querySelector('.connection-card__spinner')?.getAttribute('aria-hidden')).toBe('true');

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
