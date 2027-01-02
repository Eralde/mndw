import {readFileSync} from 'node:fs';
import {signal} from '@angular/core';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import {BackendError} from '@mndw/sdk';
import {
  type TestI18n,
  type TestPluginContext,
  createTestI18n,
  createTestPluginContext,
  testBackendErrors,
} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {MwsDataService} from '../../services/mws-data.service';
import {ParentHistoryService} from '../../services/parent-history.service';
import {fakeBackend} from '../../test-support/fake-backend';
import {HOST_NAVIGATION, MWSD_BACKEND, PLUGIN_TIMERS, TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import {HISTORY_VISIBLE_EVENTS, NodeHistoryComponent} from './node-history.component';

const historyStyles = readFileSync('src/components/node-drawer/node-history.component.scss', 'utf8');
const CONTROLLER = '02:7d:4a:91:c3:10';
const HALL = '02:7d:4a:91:c3:21';
const KITCHEN = '02:7d:4a:91:c3:32';
const GONE = '02:7d:4a:91:c3:99';
const NOW = 1_790_100_000;
const MINUTE = 60;
const SINCE = NOW - 20 * 24 * 3600;

const node = (mac: string, name: string, overrides: Partial<MwsNode> = {}): MwsNode => ({
  id: mac,
  cid: null,
  name,
  model: null,
  ip: null,
  mac,
  isController: false,
  isOnline: true,
  fw: null,
  fwAvailable: null,
  system: null,
  backhaul: null,
  parent: null,
  children: [],
  clients: [],
  dualBand: true,
  hwId: null,
  ports: [],
  fwUpdateAvailable: false,
  fwUpdateSandboxes: [],
  wirelessBands: [],
  deviceErrors: [],
  deleted: false,
  capabilities: {},
  hasModem: false,
  ...overrides,
});

/** controller → Hall extender, controller → Kitchen extender. */
const tree = (): {roots: MwsNode[]; hall: MwsNode} => {
  const controller = node(CONTROLLER, 'Router', {isController: true});
  const hall = node(HALL, 'Hall extender');
  const kitchen = node(KITCHEN, 'Kitchen extender');

  controller.children = [{type: 'wireless', node: hall}, {type: 'wireless', node: kitchen}];

  return {roots: [controller], hall};
};

const link = (rssi?: number): object => ({type: rssi === undefined ? 'wired' : 'wireless', rssi});
const event = (minutesAgo: number, kind: string, to: string | null, rssi?: number): object => ({
  t: NOW - minutesAgo * MINUTE,
  mac: HALL,
  kind,
  from: null,
  to,
  link: kind === 'offline' ? {} : link(rssi),
});

interface HistoryOptions {
  state?: string;
  events?: object[];
  hall?: object;
}

const history = (options: HistoryOptions = {}): object => ({
  state: options.state ?? 'ok',
  since: SINCE,
  events: options.events ?? [],
  nodes: {
    [HALL]: {
      parent: CONTROLLER,
      linkType: 'wireless',
      since: NOW - 3 * 3600,
      recent: {rssiMedian: -60, txrateMedian: 300, samples: 10},
      parents: [{mac: CONTROLLER, minutes: 180, rssiMedian: -60, txrateMedian: 300, lastUsedAt: NOW}],
      ...options.hall,
    },
  },
});

describe('NodeHistoryComponent', () => {
  let testI18n: TestI18n;
  let pluginContext: TestPluginContext;
  let reads: number;
  let reply: () => object | BackendError | Promise<object | BackendError>;
  let navigate: ReturnType<typeof vi.fn>;
  let href: string | undefined;

  const settle = async (fixture: ComponentFixture<unknown>): Promise<void> => {
    for (let round = 0; round < 4; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    fixture.detectChanges();
  };
  const render = async (backendOn = true): Promise<ComponentFixture<NodeHistoryComponent>> => {
    const {roots, hall} = tree();

    await TestBed.configureTestingModule({
      imports: [NodeHistoryComponent],
      providers: [
        ParentHistoryService,
        {
          provide: TRANSLATOR,
          useValue: testI18n,
        },
        {
          provide: MWSD_BACKEND,
          useValue: backendOn
            ? fakeBackend(() => {
              reads += 1;

              return reply();
            })
            : null,
        },
        {
          provide: PLUGIN_TIMERS,
          useValue: pluginContext.context.timers,
        },
        {
          provide: MwsDataService,
          useValue: {roots: signal(roots), extraFeaturesSetupReasons: signal(['capability'])},
        },
        {
          provide: HOST_NAVIGATION,
          useValue: {href: () => href, navigate},
        },
      ],
    }).compileComponents();

    const fixture = TestBed.createComponent(NodeHistoryComponent);

    fixture.componentRef.setInput('node', hall);
    fixture.detectChanges();
    await settle(fixture);

    return fixture;
  };
  const root = (fixture: ComponentFixture<unknown>): HTMLElement => fixture.nativeElement as HTMLElement;
  const find = (fixture: ComponentFixture<unknown>, selector: string): HTMLElement | null => {
    return root(fixture).querySelector<HTMLElement>(selector);
  };
  const attribute = (fixture: ComponentFixture<unknown>, selector: string, name: string): string | null | undefined => {
    return find(fixture, selector)?.getAttribute(name);
  };
  const text = (fixture: ComponentFixture<unknown>, selector: string): string | undefined => {
    return root(fixture).querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
  };
  const eventTexts = (fixture: ComponentFixture<unknown>): string[] => {
    return [...root(fixture).querySelectorAll('.event-item')].map((item) => {
      return ['.event-text', '.event-detail']
        .map((selector) => item.querySelector(selector)?.textContent?.trim())
        .filter((part) => part !== undefined)
        .join(' | ');
    });
  };
  const setHidden = (hidden: boolean): void => {
    Object.defineProperty(document, 'hidden', {configurable: true, value: hidden});
    document.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(NOW * 1000));

    testI18n = createTestI18n(enCatalog);
    pluginContext = createTestPluginContext();
    reads = 0;
    reply = () => history();
    navigate = vi.fn(() => false);
    href = undefined;
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    pluginContext.unmount();
    setHidden(false);
    vi.useRealTimers();
  });

  describe('states', () => {
    it('says extra features are needed, and links to the settings, when there is no backend', async () => {
      href = '#/settings';

      const fixture = await render(false);
      const message = root(fixture).querySelector('[data-state="needs-extra"]');
      const anchor = message?.querySelector('a');

      expect(message?.getAttribute('role')).toBe('status');
      expect(message?.textContent).toContain('Connection history needs extra features.');
      expect(anchor?.textContent).toBe('Open settings.');
      expect(anchor?.getAttribute('href')).toBe('#/settings');
      expect(reads).toBe(0);
    });

    it('opens the settings through the host instead of a page load when it can', async () => {
      href = '#/settings';

      navigate.mockReturnValue(true);

      const fixture = await render(false);
      const click = new MouseEvent('click', {bubbles: true, cancelable: true});

      find(fixture, 'a')?.dispatchEvent(click);

      expect(navigate).toHaveBeenCalledWith({kind: 'settings', tab: 'plugins'});
      expect(click.defaultPrevented).toBe(true);
    });

    it('shows no link when the host has no settings address', async () => {
      const fixture = await render(false);

      expect(text(fixture, '[data-state="needs-extra"]')).toBe('Connection history needs extra features.');
      expect(root(fixture).querySelector('a')).toBeNull();
    });

    it('offers Retry, and no settings link, when extra features are on but mwsd has no history', async () => {
      reply = () => history({state: 'unavailable'});

      const fixture = await render();

      expect(root(fixture).querySelector('[data-state="needs-extra"]')).toBeNull();
      expect(text(fixture, '[data-state="failed"] .history-error')).toBe('Could not load connection history.');
      expect(find(fixture, '[data-action="retry-history"]')).not.toBeNull();
      expect(root(fixture).querySelector('a')).toBeNull();
    });

    it('says it is collecting while the first read is in flight and while mwsd has not polled yet', async () => {
      reply = () => new Promise(() => undefined);

      const loading = await render();

      expect(text(loading, '[data-state="starting"]')).toBe('Collecting connection history…');
      expect(attribute(loading, '[data-state="starting"]', 'role')).toBe('status');

      TestBed.resetTestingModule();

      reply = () => history({state: 'starting'});

      const starting = await render();

      expect(text(starting, '[data-state="starting"]')).toBe('Collecting connection history…');
    });

    it('says there are no changes, with the date it records since, when nothing was recorded', async () => {
      const fixture = await render();
      const since = testI18n.formatDate(new Date(SINCE * 1000), {dateStyle: 'medium'});

      expect(text(fixture, '[data-testid="history-empty"]')).toBe(`No changes since ${since}.`);
      expect(root(fixture).querySelector('[data-testid="history-events"]')).toBeNull();
    });

    it('ends the sentence with one dot when the date has its own', async () => {
      testI18n = createTestI18n(ruCatalog, 'ru');

      const fixture = await render();
      const sentence = text(fixture, '[data-testid="history-empty"]');

      expect(sentence).toMatch(/^Без изменений с .*г\.$/);
      expect(sentence).not.toContain('..');
    });

    it('says it could not load, and Retry reads again and shows the answer', async () => {
      reply = () => testBackendErrors.badGateway('history');

      const fixture = await render();

      expect(text(fixture, '[data-state="failed"] [role="alert"]')).toBe('Could not load connection history.');
      expect(reads).toBe(1);

      reply = () => history();

      find(fixture, '[data-action="retry-history"]')?.click();
      await settle(fixture);

      expect(reads).toBe(2);
      expect(root(fixture).querySelector('[data-state="failed"]')).toBeNull();
      expect(root(fixture).querySelector('[data-testid="history-empty"]')).not.toBeNull();
    });

    it('moves the focus to the heading when Retry works and its button goes away', async () => {
      reply = () => testBackendErrors.badGateway('history');

      const fixture = await render();

      document.body.append(root(fixture));
      find(fixture, '[data-action="retry-history"]')?.focus();

      reply = () => history();

      find(fixture, '[data-action="retry-history"]')?.click();
      await settle(fixture);

      expect(document.activeElement).toBe(find(fixture, 'h4'));

      root(fixture).remove();
    });

    it('leaves the focus alone when Retry works but the focus was elsewhere', async () => {
      reply = () => testBackendErrors.badGateway('history');

      const fixture = await render();
      const elsewhere = document.createElement('button');

      document.body.append(root(fixture), elsewhere);
      elsewhere.focus();

      reply = () => history();

      find(fixture, '[data-action="retry-history"]')?.click();
      await settle(fixture);

      expect(document.activeElement).toBe(elsewhere);

      root(fixture).remove();
      elsewhere.remove();
    });

    it('does not add a second "could not load" when mwsd has no history and a later read fails', async () => {
      reply = () => history({state: 'unavailable'});

      const fixture = await render();

      reply = () => testBackendErrors.badGateway('history');

      pluginContext.tick();
      await settle(fixture);

      expect(find(fixture, '[data-state="failed"]')).not.toBeNull();
      expect(find(fixture, '[data-state="stale"]')).toBeNull();
    });

    it('keeps the focused event when a new event arrives on the next poll', async () => {
      const older = Array.from({length: 13}, (_, index) => event(index + 1, 'reconnect', CONTROLLER, -60));

      reply = () => history({events: older});

      const fixture = await render();

      document.body.append(root(fixture));
      find(fixture, '[data-action="show-all-history"]')?.click();
      await settle(fixture);

      const focused = document.activeElement;

      reply = () => history({events: [...older, event(0, 'parent', KITCHEN, -60)]});

      pluginContext.tick();
      await settle(fixture);

      expect(eventTexts(fixture)).toHaveLength(14);
      expect(document.activeElement).toBe(focused);
      expect(root(fixture).contains(focused)).toBe(true);

      root(fixture).remove();
    });

    it('keeps showing the last history, with a Retry, when a later read fails', async () => {
      const fixture = await render();

      reply = () => testBackendErrors.badGateway('history');

      pluginContext.tick();
      await settle(fixture);

      expect(root(fixture).querySelector('[data-testid="history-empty"]')).not.toBeNull();
      expect(text(fixture, '[data-state="stale"] [role="alert"]')).toBe('Could not load connection history.');
      expect(text(fixture, '[data-state="stale"] [data-action="retry-history"]')).toBe('Retry');
    });
  });

  describe('events', () => {
    it('shows where the extender connects now and since when', async () => {
      const fixture = await render();
      const since = testI18n.formatDate(
        new Date((NOW - 3 * 3600) * 1000),
        {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        },
      );

      expect(text(fixture, '[data-testid="history-current"]')).toBe(`Connected via Router since ${since}`);
    });

    it('leaves the current line out while the extender is offline or the time is unknown', async () => {
      reply = () => history({hall: {parent: '', since: 0}});

      const fixture = await render();

      expect(root(fixture).querySelector('[data-testid="history-current"]')).toBeNull();
    });

    it('lists the extender\'s own events, newest first, with a reading or "cable", names from the live list', async () => {
      reply = () =>
        history({
          events: [
            {...event(300, 'online', KITCHEN), mac: KITCHEN},
            event(240, 'parent', KITCHEN, -71),
            event(120, 'offline', null),
            event(100, 'online', CONTROLLER),
            event(30, 'reconnect', GONE, -64),
            event(10, 'parent', CONTROLLER),
          ],
        });

      const fixture = await render();
      const times = [...root(fixture).querySelectorAll('time')].map((time) => time.getAttribute('datetime'));

      expect(eventTexts(fixture)).toEqual([
        'Connected via Router | cable',
        `Reconnected to ${GONE} | −64 dBm`,
        'Back online via Router | cable',
        'Went offline',
        'Connected via Kitchen extender | −71 dBm',
      ]);
      expect(times).toEqual([10, 30, 100, 120, 240].map((minutes) => {
        return new Date((NOW - minutes * MINUTE) * 1000).toISOString();
      }));
    });

    it('lists the last ten events, then Show all adds the rest, ends with the date, and moves the focus', async () => {
      reply = () =>
        history({events: Array.from({length: 13}, (_, index) => event(index + 1, 'reconnect', CONTROLLER, -60))});

      const fixture = await render();
      const showAll = root(fixture).querySelector<HTMLElement>('[data-action="show-all-history"]');

      expect(eventTexts(fixture)).toHaveLength(HISTORY_VISIBLE_EVENTS);
      expect(showAll?.textContent).toBe('Show all');
      expect(root(fixture).querySelector('[data-testid="history-since"]')).toBeNull();

      document.body.append(root(fixture));
      showAll?.click();
      await settle(fixture);

      const since = testI18n.formatDate(new Date(SINCE * 1000), {dateStyle: 'medium'});

      expect(eventTexts(fixture)).toHaveLength(13);
      expect(root(fixture).querySelector('[data-action="show-all-history"]')).toBeNull();
      expect(text(fixture, '[data-testid="history-since"]')).toBe(`Recorded since ${since}`);
      expect(document.activeElement).toBe(root(fixture).querySelectorAll('.event-item')[HISTORY_VISIBLE_EVENTS]);

      root(fixture).remove();
    });

    it('ends a short list with the date and offers no Show all', async () => {
      reply = () => history({events: [event(5, 'parent', CONTROLLER, -60)]});

      const fixture = await render();

      expect(root(fixture).querySelector('[data-action="show-all-history"]')).toBeNull();
      expect(root(fixture).querySelector('[data-testid="history-since"]')).not.toBeNull();
    });

    it('names the section by its heading and gives each time a machine-readable value', async () => {
      reply = () => history({events: [event(5, 'parent', CONTROLLER, -60)]});

      const fixture = await render();
      const section = root(fixture).querySelector('section');
      const heading = section?.querySelector('h4');

      expect(heading?.textContent).toBe('Connection history');
      expect(section?.getAttribute('aria-labelledby')).toBe(heading?.id);
      expect(root(fixture).querySelector('ol')?.tagName).toBe('OL');
      expect(attribute(fixture, 'time', 'datetime')).toBe(new Date((NOW - 5 * MINUTE) * 1000).toISOString());
    });
  });

  describe('folded list of changes', () => {
    type Item = HTMLElement & {open: boolean; updateComplete: Promise<boolean>};

    const item = (fixture: ComponentFixture<unknown>): Item => find(fixture, 'mndw-accordion-item') as Item;
    const trigger = (fixture: ComponentFixture<unknown>): HTMLButtonElement => {
      return item(fixture).shadowRoot?.querySelector('[part="trigger"]') as HTMLButtonElement;
    };
    const toggle = async (fixture: ComponentFixture<unknown>): Promise<void> => {
      await item(fixture).updateComplete;
      trigger(fixture).click();
      await settle(fixture);
    };
    const thirteen = Array.from({length: 13}, (_, index) => event(index + 1, 'reconnect', CONTROLLER, -60));
    const weakerHall = {
      recent: {rssiMedian: -78, txrateMedian: 300, samples: 10},
      parents: [
        {mac: CONTROLLER, minutes: 180, rssiMedian: -78, txrateMedian: 300, lastUsedAt: NOW},
        {mac: KITCHEN, minutes: 120, rssiMedian: -55, txrateMedian: 300, lastUsedAt: NOW - 3 * 3600},
      ],
    };

    it('starts closed, counts the changes in the title, and keeps the current connection and the hint outside', async () => {
      reply = () => history({events: thirteen, hall: weakerHall});

      const fixture = await render();
      const accordion = find(fixture, 'mndw-accordion');
      const heading = item(fixture).shadowRoot?.querySelector('[role="heading"]');

      expect(item(fixture).open).toBe(false);
      expect(trigger(fixture).getAttribute('aria-expanded')).toBe('false');
      expect(text(fixture, 'mndw-accordion-item [slot="title"]')).toBe('Changes (13)');
      expect(heading?.getAttribute('aria-level')).toBe('5');
      expect(heading?.contains(trigger(fixture))).toBe(true);
      expect(accordion?.contains(find(fixture, '[data-testid="history-current"]'))).toBe(false);
      expect(accordion?.contains(find(fixture, '[data-testid="history-hint"]'))).toBe(false);
      expect(accordion?.contains(find(fixture, '[data-testid="history-events"]'))).toBe(true);
      expect(accordion?.contains(find(fixture, '[data-action="show-all-history"]'))).toBe(true);
    });

    it('opens and closes with the title button', async () => {
      reply = () => history({events: thirteen});

      const fixture = await render();

      await toggle(fixture);

      expect(item(fixture).open).toBe(true);
      expect(trigger(fixture).getAttribute('aria-expanded')).toBe('true');

      await toggle(fixture);

      expect(item(fixture).open).toBe(false);
    });

    it('ends the folded part with the date the recording started when the whole list fits', async () => {
      reply = () => history({events: [event(5, 'parent', CONTROLLER, -60)]});

      const fixture = await render();

      expect(find(fixture, 'mndw-accordion')?.contains(find(fixture, '[data-testid="history-since"]'))).toBe(true);
    });

    it.each<[string, () => unknown, boolean]>([
      ['nothing is recorded yet', () => history(), false],
      ['mwsd has no history', () => history({state: 'unavailable'}), false],
      ['the history is still starting', () => history({state: 'starting'}), false],
      ['the read failed', () => testBackendErrors.badGateway('history'), false],
    ])('has nothing to open when %s', async (_name, answer) => {
      reply = answer as typeof reply;

      const fixture = await render();

      expect(find(fixture, 'mndw-accordion')).toBeNull();
    });

    it('has nothing to open without extra features', async () => {
      const fixture = await render(false);

      expect(find(fixture, 'mndw-accordion')).toBeNull();
      expect(find(fixture, '[data-state="needs-extra"]')).not.toBeNull();
    });

    it('stays as the user left it when the data is refreshed, Show all included', async () => {
      reply = () => history({events: thirteen});

      const fixture = await render();

      pluginContext.tick();
      await settle(fixture);

      expect(item(fixture).open).toBe(false);

      await toggle(fixture);
      find(fixture, '[data-action="show-all-history"]')?.click();
      await settle(fixture);

      reply = () => history({events: [...thirteen, event(0, 'parent', KITCHEN, -60)]});

      pluginContext.tick();
      await settle(fixture);

      expect(item(fixture).open).toBe(true);
      expect(eventTexts(fixture)).toHaveLength(14);
      expect(find(fixture, '[data-action="show-all-history"]')).toBeNull();
      expect(text(fixture, 'mndw-accordion-item [slot="title"]')).toBe('Changes (14)');
    });

    it('is as the user left it when it comes back after a read that gave no list', async () => {
      reply = () => history({events: thirteen});

      const fixture = await render();

      await toggle(fixture);
      find(fixture, '[data-action="show-all-history"]')?.click();
      await settle(fixture);

      reply = () => history({state: 'unavailable'});

      pluginContext.tick();
      await settle(fixture);

      expect(find(fixture, 'mndw-accordion')).toBeNull();

      reply = () => history({events: thirteen});

      pluginContext.tick();
      await settle(fixture);
      await item(fixture).updateComplete;

      expect(item(fixture).open).toBe(true);
      expect(eventTexts(fixture)).toHaveLength(13);
    });

    it('shows a reboot sent from mndw as a line of its own before the offline that follows', async () => {
      reply = () => ({
        ...history({events: [event(10, 'offline', null), event(20, 'parent', CONTROLLER, -60)]}),
        reboots: [{t: NOW - 10 * MINUTE, mac: HALL}],
      });

      const fixture = await render();

      expect(eventTexts(fixture)).toEqual([
        'Went offline',
        'Reboot requested from mndw',
        'Connected via Router | −60 dBm',
      ]);
    });
  });

  describe('hint box', () => {
    const weaker = {
      recent: {rssiMedian: -78, txrateMedian: 300, samples: 10},
      parents: [
        {mac: CONTROLLER, minutes: 180, rssiMedian: -78, txrateMedian: 300, lastUsedAt: NOW},
        {mac: KITCHEN, minutes: 120, rssiMedian: -55, txrateMedian: 300, lastUsedAt: NOW - 3 * 3600},
      ],
    };

    it('shows no box when there is no hint', async () => {
      const fixture = await render();

      expect(root(fixture).querySelector('[data-testid="history-hint"]')).toBeNull();
    });

    it('says the extender may have picked a weaker connection, names the readings, and says it is a guess', async () => {
      reply = () => history({hall: weaker});

      const fixture = await render();
      const box = root(fixture).querySelector('[data-testid="history-hint"]');

      expect(box?.querySelector('.hint-label')?.textContent).toBe('Hint');
      expect(box?.querySelector('li')?.textContent).toBe(
        'May have picked a weaker connection: via Kitchen extender it had −55 dBm, now −78 dBm via Router.',
      );
      expect(box?.querySelector('.hint-note')?.textContent).toBe(
        'The extender picks its connection by itself; this is a guess from past readings.',
      );
      expect(box?.querySelector('mndw-icon')?.getAttribute('aria-hidden')).toBe('true');
    });

    it('draws the box with the info border and background, not the warning ones', () => {
      expect(historyStyles).toMatch(/\.hint-box\s*\{[^}]*border: 1px solid var\(--mndw-info\);/s);
      expect(historyStyles).toMatch(/\.hint-box\s*\{[^}]*background: var\(--mndw-info-bg\);/s);
    });

    it('says slower, with the rates, when only the rate is worse', async () => {
      reply = () =>
        history({
          hall: {
            recent: {rssiMedian: -60, txrateMedian: 100, samples: 10},
            parents: [
              {mac: CONTROLLER, minutes: 180, rssiMedian: -60, txrateMedian: 100, lastUsedAt: NOW},
              {mac: KITCHEN, minutes: 120, rssiMedian: -62, txrateMedian: 400, lastUsedAt: NOW - 3 * 3600},
            ],
          },
        });

      const fixture = await render();

      expect(text(fixture, '[data-testid="history-hint"] li')).toBe(
        'May have picked a slower connection: via Kitchen extender it had 400 Mbit/s, now 100 Mbit/s via Router.',
      );
    });

    it('says how often it changed its connection', async () => {
      reply = () =>
        history({
          events: [
            event(50, 'parent', KITCHEN, -60),
            event(30, 'reconnect', KITCHEN, -60),
            event(5, 'parent', CONTROLLER, -60),
          ],
        });

      const fixture = await render();

      expect(text(fixture, '[data-testid="history-hint"] li')).toBe('Changed its connection 3 times in the last hour.');
    });

    it('never gives a wired extender a hint', async () => {
      reply = () => history({hall: {...weaker, linkType: 'wired'}});

      const fixture = await render();

      expect(root(fixture).querySelector('[data-testid="history-hint"]')).toBeNull();
    });

    it('speaks Russian when the host does', async () => {
      testI18n = createTestI18n(ruCatalog, 'ru');

      reply = () => history({hall: weaker});

      const fixture = await render();

      expect(text(fixture, '.hint-label')).toBe('Подсказка');
      expect(text(fixture, '[data-testid="history-hint"] li')).toContain('Возможно, выбрано более слабое подключение');
    });
  });

  describe('when the node changes on the page', () => {
    const rerender = async (fixture: ComponentFixture<unknown>, changed: Partial<MwsNode>): Promise<void> => {
      const {hall} = tree();

      fixture.componentRef.setInput('node', {...hall, ...changed});
      fixture.detectChanges();
      await settle(fixture);
    };

    it.each<[string, Partial<MwsNode>]>([
      ['it goes offline', {isOnline: false}],
      ['its connection state changes', {connectionState: 'rebooting'}],
      ['its parent changes', {parent: {type: 'wireless', node: node(KITCHEN, 'Kitchen extender')}}],
    ])('reads the history again when %s', async (_name, change) => {
      const fixture = await render();

      expect(reads).toBe(1);

      await rerender(fixture, change);

      expect(reads).toBe(2);
    });

    it('asks for no read of its own on the first render', async () => {
      const asked = vi.spyOn(ParentHistoryService.prototype, 'nodeChanged');

      await render();

      expect(asked).not.toHaveBeenCalled();

      asked.mockRestore();
    });

    it('does not read again for a new poll that shows the same state', async () => {
      const fixture = await render();

      await rerender(fixture, {name: 'Renamed', clients: []});
      await rerender(fixture, {});

      expect(reads).toBe(1);
    });
  });

  describe('polling', () => {
    it('reads when the section opens, then every minute, and stops when it closes', async () => {
      const fixture = await render();

      expect(reads).toBe(1);

      pluginContext.tick();
      await settle(fixture);

      expect(reads).toBe(2);

      fixture.destroy();
      pluginContext.tick();
      await settle(fixture);

      expect(reads).toBe(2);
    });

    it('does not read while the page is hidden', async () => {
      const fixture = await render();

      setHidden(true);
      pluginContext.tick();
      await settle(fixture);

      expect(reads).toBe(1);
    });
  });
});
