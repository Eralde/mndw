import {TestBed} from '@angular/core/testing';
import {ClientsReadError, type ClientsSnapshot} from '@mndw/sdk';
import {createTestPluginContext} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clientHosts} from '../api/client-hosts';
import {MwsApiService, type MwsMemberResult} from '../api/mws-api.service';
import {normalizeMembers} from '../api/normalize';
import {loadFixture} from '../fixtures/load';
import {
  connectionFixtureClientsSnapshot,
  fixtureClientsSnapshot,
  recordingClients,
} from '../test-support/mws-data-test-support';
import {DEVICE_CLIENTS} from '../tokens';
import {
  MWS_WIDGET_HAS_COMPONENT,
  MWS_WIDGET_POLL_INTERVAL_MS,
  MwsSummaryWidgetService,
} from './mws-summary-widget.service';

const members = normalizeMembers(loadFixture('show-mws-member.json'));

interface TestCard {
  readonly service: MwsSummaryWidgetService;
  readonly api: {readonly showMwsMember: ReturnType<typeof vi.fn>; readonly showDeviceList: ReturnType<typeof vi.fn>};
  readonly watch: ReturnType<typeof vi.fn>;
  readonly activeWatches: () => number;
  readonly clients: ReturnType<typeof createTestPluginContext>['clients'];
  unmount(): void;
}

function setup(options: {hasComponent?: boolean; snapshot?: ClientsSnapshot} = {}): TestCard {
  const fixture = createTestPluginContext({
    device: {
      domain: {
        clients: options.snapshot === undefined ? {} : {snapshot: options.snapshot},
      },
    },
  });
  const clients = fixture.clients;

  if (clients === undefined) {
    throw new Error('expected the test clients fixture');
  }

  const recorded = recordingClients(clients.source);
  const api = {
    showMwsMember: vi.fn(() => of<MwsMemberResult>({kind: 'ok', members})),
    showDeviceList: vi.fn(() => clientHosts(recorded.source.snapshot)),
  };

  TestBed.configureTestingModule({
    providers: [
      MwsSummaryWidgetService,
      {provide: MwsApiService, useValue: api as unknown as MwsApiService},
      {provide: DEVICE_CLIENTS, useValue: recorded.source},
      {provide: MWS_WIDGET_HAS_COMPONENT, useValue: options.hasComponent ?? true},
    ],
  });

  return {
    service: TestBed.inject(MwsSummaryWidgetService),
    api,
    watch: recorded.watch,
    activeWatches: recorded.activeWatches,
    clients,
    unmount: () => fixture.unmount(),
  };
}

describe('MwsSummaryWidgetService', () => {
  let hiddenDescriptor: PropertyDescriptor | undefined;
  let card: TestCard | undefined;

  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();

    hiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden');
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
    card?.unmount();

    card = undefined;

    if (hiddenDescriptor !== undefined) {
      Object.defineProperty(document, 'hidden', hiddenDescriptor);
    } else {
      Reflect.deleteProperty(document, 'hidden');
    }
  });

  it('watches clients at the fifteen second pace and polls members at it', async () => {
    card = setup({snapshot: fixtureClientsSnapshot()});

    card.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(card.watch).toHaveBeenCalledWith({intervalMs: MWS_WIDGET_POLL_INTERVAL_MS});
    expect(MWS_WIDGET_POLL_INTERVAL_MS).toBe(15_000);
    expect(card.api.showMwsMember).toHaveBeenCalledOnce();
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 1}});

    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    await vi.advanceTimersByTimeAsync(MWS_WIDGET_POLL_INTERVAL_MS * 3);
    expect(card.api.showMwsMember).toHaveBeenCalledOnce();

    Object.defineProperty(document, 'hidden', {configurable: true, value: false});
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(card.api.showMwsMember).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(MWS_WIDGET_POLL_INTERVAL_MS);
    expect(card.api.showMwsMember).toHaveBeenCalledTimes(3);
  });

  it('follows TestClients snapshots and errors, mapping them through the client-host adapter', async () => {
    card = setup();

    card.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(card.service.state()).toEqual({kind: 'loading'});

    card.clients?.setSnapshot(fixtureClientsSnapshot());
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 1}});
    expect(card.api.showDeviceList).toHaveBeenCalled();

    card.clients?.setSnapshot(connectionFixtureClientsSnapshot());
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 7}});

    const error = new ClientsReadError('NO_ANSWER', 'The device did not answer.');

    card.clients?.setState({error});
    expect(card.service.state()).toEqual({kind: 'error'});

    card.clients?.setState({error: null});
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 7}});
  });

  it('does not watch clients or request RCI without the MWS component', async () => {
    card = setup({hasComponent: false});

    card.service.start();
    await vi.advanceTimersByTimeAsync(MWS_WIDGET_POLL_INTERVAL_MS * 2);

    expect(card.service.state()).toEqual({kind: 'empty'});
    expect(card.watch).not.toHaveBeenCalled();
    expect(card.api.showMwsMember).not.toHaveBeenCalled();
    expect(card.api.showDeviceList).not.toHaveBeenCalled();
  });

  it('stops watching clients when destroyed', () => {
    card = setup({snapshot: fixtureClientsSnapshot()});

    card.service.start();
    expect(card.activeWatches()).toBe(1);

    TestBed.resetTestingModule();
    expect(card.activeWatches()).toBe(0);
  });
});
