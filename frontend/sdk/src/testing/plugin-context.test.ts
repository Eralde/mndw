// @vitest-environment happy-dom
import {Subject, of} from 'rxjs';
import {describe, expect, expectTypeOf, it, vi} from 'vitest';
import type {PageHeaderPlacement} from '../page.js';
import type {WidgetPluginContext} from '../context.js';
import type {TileSize} from '../tile.js';
import type {MndwEvent} from '../event-schema.js';
import {createTestI18n} from './i18n.js';
import {createTestPluginContext} from './plugin-context.js';

describe('createTestPluginContext', () => {
  it('records toast calls and handle dismissals', () => {
    const fixture = createTestPluginContext();
    const handle = fixture.context.toast.error('failed', {key: 'request'});

    handle.dismiss();
    fixture.context.toast.dismiss('request');

    expect(fixture.toastCalls).toMatchObject([
      {type: 'error', message: 'failed', options: {key: 'request'}, handleId: 1},
      {type: 'handle.dismiss', handleId: 1},
      {type: 'dismiss', key: 'request'},
    ]);
  });

  it('aborts its signal when the fixture unmounts', () => {
    const fixture = createTestPluginContext();

    expect(fixture.context.signal).toBeInstanceOf(AbortSignal);
    expect(fixture.context.signal.aborted).toBe(false);

    fixture.unmount();

    expect(fixture.context.signal.aborted).toBe(true);
    expect(fixture.context.signal.reason).toBeInstanceOf(DOMException);
    expect(fixture.context.signal.reason).toMatchObject({name: 'AbortError'});
  });

  it('implements query from a queue-only RCI override', async () => {
    const response = {version: '1'};
    const fixture = createTestPluginContext({device: {rci: {queue: () => of(response) as never}}});

    await expect(fixture.context.device.rci.query({path: 'show.version'})).resolves.toBe(response);
  });

  it('updates theme getters and streams', () => {
    const fixture = createTestPluginContext();
    const seen: string[] = [];

    fixture.context.appearance.theme$.subscribe((theme) => seen.push(theme));
    fixture.setTheme('dark');

    expect(fixture.context.appearance.theme).toBe('dark');
    expect(seen).toEqual(['light', 'dark']);
  });

  it('updates fixture i18n when setLocale changes the default i18n', () => {
    const fixture = createTestPluginContext();
    const seen: string[] = [];

    fixture.context.i18n.locale$.subscribe((locale) => seen.push(locale));
    fixture.setLocale('ru');

    expect(fixture.context.i18n.locale).toBe('ru');
    expect(seen).toEqual(['en', 'ru']);
  });

  it('formats durations and sizes in the fixture locale', () => {
    const fixture = createTestPluginContext();
    const {i18n} = fixture.context;

    expect(i18n.formatDuration(61, {style: 'short'})).toBe('1m 1s');
    expect(i18n.formatBytes(2_500_000)).toBe('2.5 MB');
    expect(i18n.formatSpeed(2_500_000)).toBe('2.5 Mb/s');

    fixture.setLocale('ru');

    expect(i18n.formatDuration(61, {style: 'short'})).toBe('1 мин 1 с');
    expect(i18n.formatBytes(2_500_000)).toBe('2,5 МБ');
    expect(i18n.formatSpeed(2_500_000)).toBe('2,5 Мбит/с');
  });

  it('leaves caller-supplied i18n under caller control', () => {
    const i18n = createTestI18n({}, 'en');
    const fixture = createTestPluginContext({i18n});

    fixture.setLocale('ru');

    expect('locale' in fixture.context).toBe(false);
    expect(fixture.context.i18n.locale).toBe('en');
  });

  it('uses a preset answer for overlay confirmations', async () => {
    const confirm = vi.fn(() => Promise.resolve(true));
    const fixture = createTestPluginContext({overlay: {confirm}});
    const options = {title: 'Remove package?', danger: true};

    await expect(fixture.context.overlay.confirm(options)).resolves.toBe(true);
    expect(confirm).toHaveBeenCalledWith(options);
  });

  it('exposes a mounting overlay on the fixture and closes its layers on unmount', async () => {
    const fixture = createTestPluginContext({overlay: {confirm: () => Promise.resolve(false)}});

    await expect(fixture.context.overlay.confirm({title: 'Continue?'})).resolves.toBe(false);

    const session = fixture.context.overlay.open({kind: 'modal', title: 'Edit', mount: () => {}});

    expect(fixture.overlay.openLayers).toHaveLength(1);
    expect(Object.keys(fixture.context.overlay).sort()).toEqual(['closeAll', 'confirm', 'createLayer', 'open']);

    fixture.unmount();

    await expect(session.closed).resolves.toMatchObject({reason: 'plugin-unmount'});
    expect(() => fixture.context.overlay.open({kind: 'modal', mount: () => {}})).toThrow('disposed');
  });

  it('completes streams on unmount', () => {
    const fixture = createTestPluginContext();
    let completeCount = 0;

    fixture.context.appearance.theme$.subscribe({complete: () => completeCount += 1});
    fixture.unmount();

    expect(completeCount).toBe(1);
  });

  it('drives telemetry.gathering$ from the telemetry test option and completes on unmount', () => {
    const gathering = new Subject<{enabled: boolean}>();
    const fixture = createTestPluginContext({telemetry: {gathering$: gathering.asObservable()}});
    const values: boolean[] = [];
    let completeCount = 0;

    fixture.context.telemetry.gathering$.subscribe({
      next: ({enabled}) => values.push(enabled),
      complete: () => completeCount += 1,
    });
    gathering.next({enabled: true});

    expect(values).toEqual([true]);
    fixture.unmount();

    expect(completeCount).toBe(1);
  });

  it('does not emit telemetry gathering state by default', () => {
    const fixture = createTestPluginContext();
    const values: boolean[] = [];

    fixture.context.telemetry.gathering$.subscribe(({enabled}) => values.push(enabled));
    fixture.unmount();

    expect(values).toEqual([]);
  });

  it('always exposes event streams and controls them through the fixture', () => {
    const withoutEvents = createTestPluginContext();
    const fixture = createTestPluginContext({events: true});
    const receivedTopics: string[] = [];
    const denied = [] as unknown[];
    let noCapabilityResyncComplete = 0;
    let resyncCount = 0;
    let eventsComplete = 0;
    let resyncComplete = 0;

    expect(withoutEvents.context.events).toBeDefined();
    expect(withoutEvents.context.events.select$('plugin').subscribe({error: (error) => denied.push(error)}))
      .toBeDefined();
    expect(denied).toHaveLength(1);
    withoutEvents.context.events.resync$.subscribe({complete: () => noCapabilityResyncComplete += 1});
    expect(noCapabilityResyncComplete).toBe(1);
    fixture.context.events.select$('plugin').subscribe({
      next: (event) => receivedTopics.push(event.topic),
      complete: () => eventsComplete += 1,
    });
    fixture.context.events.resync$.subscribe({
      next: () => resyncCount += 1,
      complete: () => resyncComplete += 1,
    });
    fixture.emitEvent({
      id: '01J5KZ00000000000000000000',
      ts: 1725552000123,
      topic: 'plugin.started',
      source: 'internal',
      payload: {name: 'demo'},
    });
    fixture.emitEvent({
      id: '01J5KZ00000000000000000001',
      ts: 1725552000123,
      topic: 'wan.disconnected',
      source: 'hook',
      payload: {interface: 'wan0'},
    });
    fixture.resync();

    expect(receivedTopics).toEqual(['plugin.started']);
    expect(resyncCount).toBe(1);

    fixture.unmount();

    expect(eventsComplete).toBe(1);
    expect(resyncComplete).toBe(1);
  });

  it('deep-freezes events emitted through the test fixture', () => {
    const fixture = createTestPluginContext({events: true});
    const mutationErrors: unknown[] = [];
    const event: MndwEvent = {
      id: '01J5KZ00000000000000000000',
      ts: 1725552000123,
      topic: 'net.dns_changed',
      source: 'log',
      payload: {resolvers: ['1.1.1.1']},
    };

    fixture.context.events.select$('net').subscribe((received) => {
      const mutable = received as unknown as {topic: string; payload: {resolvers: string[]}};

      try {
        mutable.payload.resolvers[0] = '9.9.9.9';
      } catch (error) {
        mutationErrors.push(error);
      }

      try {
        mutable.topic = 'plugin.started';
      } catch (error) {
        mutationErrors.push(error);
      }
    });

    fixture.emitEvent(event);

    expect(mutationErrors).toHaveLength(2);
    expect(mutationErrors.every((error) => error instanceof TypeError)).toBe(true);
    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.payload)).toBe(true);

    if (event.topic === 'net.dns_changed') {
      expect(event.payload.resolvers).toEqual(['1.1.1.1']);
      expect(Object.isFrozen(event.payload.resolvers)).toBe(true);
    }
  });

  it('provides a widget title recorder by default and omits it from page contexts', () => {
    const widget = createTestPluginContext();
    const page = createTestPluginContext({kind: 'page'});

    widget.context.tile.setTitle('Tile API title');
    widget.context.setTileTitle('Demo title');

    expect(widget.tileTitles).toEqual(['Tile API title', 'Demo title']);
    expect('setTileTitle' in page.context).toBe(false);
    expect('tile' in page.context).toBe(false);
    expect('page' in widget.context).toBe(false);
    expect('page' in page.context).toBe(true);
    expectTypeOf<WidgetPluginContext['page']>().toEqualTypeOf<undefined>();
  });

  it('records tile actions, runs enabled actions and counts fit requests', () => {
    const fixture = createTestPluginContext();
    const onClick = vi.fn();

    fixture.context.tile.setActions([
      {id: 'settings', icon: 'settings', label: 'Settings', onClick},
      {id: 'disabled', icon: 'x', label: 'Disabled', disabled: true, onClick},
    ]);
    fixture.context.tile.fitHeight();

    fixture.tile.click('settings');

    expect(fixture.tile.actions.map(({id}) => id)).toEqual(['settings', 'disabled']);
    expect(onClick).toHaveBeenCalledWith({anchor: expect.any(HTMLButtonElement)});
    expect(fixture.tile.fitHeightCalls).toBe(1);
    expect(() => fixture.tile.click('disabled')).toThrow(/missing or disabled/u);
    expect(() => fixture.tile.click('missing')).toThrow(/missing or disabled/u);

    fixture.unmount();

    expect(fixture.tile.actions).toEqual([]);
  });

  it('accepts a text-only tile action and rejects a hidden label without an icon', () => {
    const fixture = createTestPluginContext();

    fixture.context.tile.setActions([{id: 'text', label: 'Text', danger: true, onClick: vi.fn()}]);

    expect(fixture.tile.actions[0]?.icon).toBeUndefined();
    expect(() => fixture.context.tile.setActions([{id: 'x', label: 'X', showLabel: false, onClick: vi.fn()}]))
      .toThrow(/needs an icon or a visible label/u);

    fixture.unmount();
  });

  it('copies action objects when recording the tile header set', () => {
    const fixture = createTestPluginContext();
    const action = {id: 'settings', icon: 'settings', label: 'Settings', onClick: vi.fn()};

    fixture.context.tile.setActions([action]);

    action.label = 'Changed';

    expect(fixture.tile.actions[0]?.label).toBe('Settings');

    fixture.unmount();
  });

  it('uses the tile slot or actions for one mount and removes its slot on unmount', () => {
    const fixture = createTestPluginContext();
    const slot = fixture.context.tile.useHeaderSlot();

    expect(slot).toBe(fixture.context.tile.useHeaderSlot());
    expect(slot.parentElement).toBe(document.body);
    expect(() => fixture.context.tile.setActions([])).toThrow(/useHeaderSlot/u);

    fixture.unmount();

    expect(slot.isConnected).toBe(false);
    expect(fixture.context.tile.useHeaderSlot()).toBe(slot);
  });

  it('keeps setActions mode after an empty set and ignores calls after unmount', () => {
    const fixture = createTestPluginContext();

    fixture.context.tile.setActions([]);

    expect(() => fixture.context.tile.useHeaderSlot()).toThrow(/setActions/u);

    fixture.unmount();
    expect(() => fixture.context.tile.setActions([{id: '', icon: '', label: '', onClick: () => {}}])).not.toThrow();
    expect(fixture.tile.fitHeightCalls).toBe(0);
  });

  it('records page titles and copied actions, runs enabled actions and ignores calls after unmount', () => {
    const fixture = createTestPluginContext({kind: 'page'});
    const onClick = vi.fn();
    const action = {id: 'download', icon: 'download', label: 'Download', onClick};

    expect(fixture.context.page.frame).toBe(true);
    fixture.context.page.setTitle('Log details');
    fixture.context.page.setActions([action]);

    action.label = 'Changed';

    fixture.page.click('download');

    expect(fixture.page.titles).toEqual(['Log details']);
    expect(fixture.page.actions[0]?.label).toBe('Download');
    expect(onClick).toHaveBeenCalledWith({anchor: expect.any(HTMLButtonElement)});

    fixture.unmount();
    fixture.context.page.setTitle('Ignored');
    fixture.context.page.setActions([{...action, id: 'later'}]);

    expect(fixture.page.titles).toEqual(['Log details']);
    expect(fixture.page.actions).toEqual([]);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(() => fixture.page.click('download')).toThrow(/missing or disabled/u);
  });

  it('attaches both page slots, returns each slot again and detaches them on unmount', () => {
    const fixture = createTestPluginContext({kind: 'page'});
    const end = fixture.context.page.useHeaderSlot();
    const afterTitle = fixture.context.page.useHeaderSlot('after-title');

    expect(fixture.context.page.useHeaderSlot('end')).toBe(end);
    expect(fixture.context.page.useHeaderSlot('after-title')).toBe(afterTitle);
    expect(end.className).toBe('mndw-page-frame__slot mndw-page-frame__slot--end');
    expect(afterTitle.className).toBe('mndw-page-frame__slot mndw-page-frame__slot--after-title');
    expect(fixture.page.slots).toEqual({end, afterTitle});
    expect(end.parentElement).toBe(document.body);
    expect(afterTitle.parentElement).toBe(document.body);

    fixture.unmount();

    expect(end.isConnected).toBe(false);
    expect(afterTitle.isConnected).toBe(false);
    expect(fixture.context.page.useHeaderSlot('end')).toBe(end);
    expect(fixture.context.page.useHeaderSlot('after-title')).toBe(afterTitle);
  });

  it('allows the after-title slot alongside actions or the end slot', () => {
    const actionsFixture = createTestPluginContext({kind: 'page'});

    actionsFixture.context.page.setActions([]);
    expect(actionsFixture.context.page.useHeaderSlot('after-title')).toBe(actionsFixture.page.slots.afterTitle);
    expect(() => actionsFixture.context.page.useHeaderSlot('end')).toThrow(/after setActions\(\)/u);
    actionsFixture.unmount();

    const slotFixture = createTestPluginContext({kind: 'page'});

    slotFixture.context.page.useHeaderSlot('end');
    expect(slotFixture.context.page.useHeaderSlot('after-title')).toBe(slotFixture.page.slots.afterTitle);
    expect(() => slotFixture.context.page.setActions([])).toThrow(/useHeaderSlot\('end'\)/u);
    slotFixture.unmount();
  });

  it('rejects invalid page slot placements with the host message', () => {
    const fixture = createTestPluginContext({kind: 'page'});
    const invalidPlacement = 'middle' as unknown as PageHeaderPlacement;

    expect(() => fixture.context.page.useHeaderSlot(invalidPlacement)).toThrow(
      'page.useHeaderSlot() placement must be "end" or "after-title".',
    );

    fixture.unmount();

    expect(fixture.context.page.useHeaderSlot(invalidPlacement).isConnected).toBe(false);
  });

  it('rejects page actions and slots when the page frame is disabled', () => {
    const fixture = createTestPluginContext({kind: 'page', frame: false});

    expect(fixture.context.page.frame).toBe(false);
    expect(() => fixture.context.page.setActions([])).toThrow('Plugin "test" has no page frame ("frame": false).');
    expect(() => fixture.context.page.useHeaderSlot()).toThrow('Plugin "test" has no page frame ("frame": false).');

    fixture.unmount();

    expect(() => fixture.context.page.setActions([])).not.toThrow();
    expect(fixture.context.page.useHeaderSlot().isConnected).toBe(false);
  });

  it('provides manual tickers and destroys them when the fixture unmounts', () => {
    const fixture = createTestPluginContext();
    const ticks: number[] = [];
    let completeCount = 0;
    const ticker = fixture.context.timers.createTicker();

    ticker.tick$.subscribe({
      next: (tick) => ticks.push(tick.timestamp),
      complete: () => completeCount += 1,
    });
    fixture.tick(100);
    ticker.start(1000);
    fixture.tick(200);
    ticker.stop();
    fixture.tick(300);
    ticker.start(500);
    fixture.tick(400);

    expect(ticks).toEqual([200, 400]);

    fixture.unmount();
    fixture.tick(500);
    ticker.start(250);

    expect(completeCount).toBe(1);
    expect(ticks).toEqual([200, 400]);
  });

  it('aborts refresh loads and prevents restarting loops when the fixture unmounts', async () => {
    const fixture = createTestPluginContext();
    let loadSignal: AbortSignal | undefined;
    let release: (value: string) => void = () => {};
    let loadCount = 0;
    let successCount = 0;
    const loop = fixture.context.timers.createRefreshLoop({
      load: (signal) => {
        loadCount += 1;
        loadSignal = signal;

        return new Promise<string>((resolve) => {
          release = resolve;
        });
      },
      intervalMs: 1000,
      onSuccess: () => successCount += 1,
      onError: () => {},
    });

    loop.start();
    fixture.unmount();

    expect(loadSignal?.aborted).toBe(true);
    release('late');
    await Promise.resolve();
    await Promise.resolve();
    loop.start();
    await Promise.resolve();

    expect(loadCount).toBe(1);
    expect(successCount).toBe(0);
  });

  it('gives shared storage the device limits and instance storage none', async () => {
    const {context} = createTestPluginContext();
    const tooLarge = 'a'.repeat(65_537);

    await expect(context.storage.shared.set('k', tooLarge)).rejects.toMatchObject({code: 'QUOTA'});
    await expect(context.storage.instance.set('k', tooLarge)).resolves.toBeUndefined();
  });

  it('freezes the grouped context objects and omits replaced top-level members', () => {
    const fixture = createTestPluginContext();
    const {context} = fixture;

    expect(Object.getPrototypeOf(context)).toBeNull();
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.isFrozen(context.storage)).toBe(true);
    expect(Object.isFrozen(context.appearance)).toBe(true);
    expect(Object.isFrozen(context.device)).toBe(true);
    expect(Object.isFrozen(context.timers)).toBe(true);
    expect('sharedStorage' in context).toBe(false);
    expect('deviceInfo' in context).toBe(false);
    expect('rciManager' in context).toBe(false);
    expect('createTicker' in context).toBe(false);
    expect('theme' in context).toBe(false);
    expect('palette' in context).toBe(false);
    expect('locale' in context).toBe(false);
  });

  it('provides a page route for page contexts', () => {
    const fixture = createTestPluginContext({kind: 'page'});

    expect(fixture.context.kind).toBe('page');
    expect(fixture.context.pageRoute).toBeDefined();
  });

  it('provides a navigation test double that records calls and accepts navigation', () => {
    const fixture = createTestPluginContext();
    const target = {kind: 'settings', tab: 'general'} as const;

    expect(fixture.context.navigation.navigate(target)).toBe(true);
    expect(fixture.navigationCalls).toEqual([target]);
  });

  it('offers navigation.guard on page contexts only', () => {
    const page = createTestPluginContext({kind: 'page'});
    const widget = createTestPluginContext();

    expect('guard' in page.context.navigation).toBe(true);
    expect('guard' in widget.context.navigation).toBe(false);
  });

  it('removes a guard when it is unregistered', async () => {
    const fixture = createTestPluginContext({kind: 'page'});
    const unregister = fixture.context.navigation.guard({canLeave: () => false, canUnload: () => false});

    await expect(fixture.requestLeave()).resolves.toBe(false);
    expect(fixture.requestUnload()).toBe(false);

    unregister();

    await expect(fixture.requestLeave()).resolves.toBe(true);
    expect(fixture.requestUnload()).toBe(true);
  });

  it('refuses a guard with neither canLeave nor canUnload', () => {
    const fixture = createTestPluginContext({kind: 'page'});

    expect(() => fixture.context.navigation.guard({})).toThrow(TypeError);
  });

  it('plays the user leaving: guards run in order, and an error rejects with the plugin error', async () => {
    const fixture = createTestPluginContext({kind: 'page'});
    const failure = new Error('failed');
    const calls: string[] = [];

    fixture.context.navigation.guard({canLeave: () => (calls.push('first'), true)});
    fixture.context.navigation.guard({canLeave: () => Promise.reject(failure)});
    fixture.context.navigation.guard({canLeave: () => (calls.push('third'), true)});

    await expect(fixture.requestLeave()).rejects.toBe(failure);
    expect(calls).toEqual(['first']);
  });

  it('aborts the signal of a pending check when another leave starts', async () => {
    const fixture = createTestPluginContext({kind: 'page'});
    const signals: AbortSignal[] = [];

    fixture.context.navigation.guard({
      canLeave: (check) => {
        signals.push(check.signal);

        return signals.length === 1 ? new Subject<boolean>() : true;
      },
    });

    const first = fixture.requestLeave();
    const second = fixture.requestLeave();

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(true);
  });

  it('drops the guards and aborts a pending check on unmount', async () => {
    const fixture = createTestPluginContext({kind: 'page'});
    let signal: AbortSignal | undefined;

    fixture.context.navigation.guard({
      canLeave: (check) => {
        signal = check.signal;

        return new Subject<boolean>();
      },
      canUnload: () => false,
    });

    const pending = fixture.requestLeave();

    fixture.unmount();

    expect(signal?.aborted).toBe(true);
    await expect(pending).resolves.toBe(false);
    expect(fixture.requestUnload()).toBe(true);
  });
});

describe('createTestPluginContext tile size', () => {
  it('starts at 480×240 in the desktop grid and emits the current size on subscribe', () => {
    const fixture = createTestPluginContext();
    const seen: TileSize[] = [];

    fixture.context.tile.size$.subscribe((size) => seen.push(size));

    expect(fixture.context.tile.size).toEqual({
      layout: 'grid',
      width: 480,
      height: 240,
      widthClass: 'medium',
      heightClass: 'medium',
      grid: {w: 4, h: 4},
    });
    expect(seen).toEqual([fixture.context.tile.size]);
  });

  it('takes an initial size and derives its classes', () => {
    const fixture = createTestPluginContext({tile: {size: {width: 300, height: 150, grid: {w: 3, h: 2}}}});

    expect(fixture.context.tile.size).toMatchObject({
      width: 300,
      height: 150,
      widthClass: 'narrow',
      heightClass: 'short',
      grid: {w: 3, h: 2},
    });
  });

  it('derives the classes in setTileSize and emits once per real change', () => {
    const fixture = createTestPluginContext();
    const seen: TileSize[] = [];

    fixture.context.tile.size$.subscribe((size) => seen.push(size));
    fixture.setTileSize({width: 700});
    fixture.setTileSize({width: 700});
    fixture.setTileSize({height: 420});

    expect(seen.map(({widthClass, heightClass}) => [widthClass, heightClass])).toEqual([
      ['medium', 'medium'],
      ['wide', 'medium'],
      ['wide', 'tall'],
    ]);
    expect(fixture.context.tile.size).toBe(seen[2]);
  });

  it('has no height and no grid in the mobile layout and restores them going back', () => {
    const fixture = createTestPluginContext();

    fixture.setTileSize({layout: 'mobile', width: 340, height: 500});

    expect(fixture.context.tile.size).toEqual({
      layout: 'mobile',
      width: 340,
      height: null,
      widthClass: 'narrow',
      heightClass: 'auto',
      grid: null,
    });

    fixture.setTileSize({layout: 'grid'});

    expect(fixture.context.tile.size).toMatchObject({layout: 'grid', height: 240, heightClass: 'medium'});
    expect(fixture.context.tile.size.grid).toEqual({w: 4, h: 4});
  });

  it('keeps an explicit null grid in the grid layout', () => {
    const fixture = createTestPluginContext({tile: {size: {grid: null}}});

    fixture.setTileSize({width: 300});

    expect(fixture.context.tile.size).toMatchObject({layout: 'grid', width: 300, grid: null});
  });

  it('rejects a width or height that is not a finite length', () => {
    const fixture = createTestPluginContext();

    expect(() => fixture.setTileSize({width: Number.NaN})).toThrow(TypeError);
    expect(() => fixture.setTileSize({height: -1})).toThrow(TypeError);
  });

  it('completes size$ on unmount and freezes the size', () => {
    const fixture = createTestPluginContext();
    const complete = vi.fn();
    const last = fixture.context.tile.size;

    fixture.context.tile.size$.subscribe({complete});
    fixture.unmount();
    fixture.setTileSize({width: 900});

    expect(complete).toHaveBeenCalledTimes(1);
    expect(fixture.context.tile.size).toBe(last);
  });

  it('is a widget-only fixture feature', () => {
    const page = createTestPluginContext({kind: 'page'});

    expect(() => page.setTileSize({width: 300})).toThrow(/widget fixture/u);
  });
});
