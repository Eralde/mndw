// @vitest-environment happy-dom
import {flushSync, mount, settled, unmount} from 'svelte';
import {afterEach, describe, expect, it} from 'vitest';
import type {BackendClient, PluginContext} from '@mndw/sdk';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import enCatalog from '../i18n/en.json';
import TracerouteWidget from './TracerouteWidget.svelte';

class FakeSocket {
  public readyState = 1;
  public sent: string[] = [];
  public closeCalls = 0;
  public onopen: ((event: Event) => void) | null = null;
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;
  public onclose: ((event: CloseEvent) => void) | null = null;

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
  }

  public emit(message: unknown): void {
    this.onmessage?.({data: JSON.stringify(message)} as MessageEvent);
    flushSync();
  }

  public drop(): void {
    this.readyState = 3;

    this.onclose?.({} as CloseEvent);
    flushSync();
  }
}

interface MountedWidget {
  app: ReturnType<typeof mount>;
  socket: FakeSocket;
  target: HTMLElement;
  tileTitles: string[];
  teardown(): void;
  appUnmounted: boolean;
}

const HOP_1 = {ttl: 1, probes: [{address: '192.168.1.1', rttMs: 0.4}, {address: '192.168.1.1', rttMs: 0.3}]};
const HOP_2 = {ttl: 2, probes: [{address: '10.20.0.1', rttMs: 1.2}, {timeout: true}]};
const HOP_3 = {ttl: 3, probes: [{timeout: true}, {timeout: true}]};
const HOP_4 = {
  ttl: 4,
  probes: [{address: '203.0.113.7', rttMs: 8.1}, {address: '203.0.113.9', rttMs: 8.0}],
};
const STATE_SAMPLE = {
  uptimeSeconds: 123,
  activeRuns: 0,
  totalRuns: 4,
  rssKb: 1840,
  last: {host: 'example.com', status: 'completed', durationMs: 6200, hops: [HOP_1, HOP_2, HOP_3, HOP_4]},
};

const mounted: MountedWidget[] = [];

function createWidget(options: {state?: unknown} = {}): MountedWidget {
  const socket = new FakeSocket();
  const call = options.state === undefined
    ? () => Promise.reject(new Error('state failed'))
    : () => Promise.resolve(options.state);
  const backend = {socket: () => socket as unknown as WebSocket, call} as unknown as BackendClient;
  const fixture = createTestPluginContext({i18n: createTestI18n(enCatalog, 'en')});
  const context = {...fixture.context, backend} as PluginContext;
  const target = document.createElement('div');

  document.body.append(target);

  const entry: MountedWidget = {
    app: mount(TracerouteWidget, {target, props: {context}}),
    socket,
    target,
    tileTitles: fixture.tileTitles,
    teardown: () => fixture.unmount(),
    appUnmounted: false,
  };

  mounted.push(entry);

  return entry;
}

async function ready(): Promise<void> {
  flushSync();
  await settled();
  flushSync();
  await settled();
}

function hostInput(widget: MountedWidget): HTMLElement & {value: string; disabled: boolean} {
  const input = widget.target.querySelector<HTMLElement & {value: string; disabled: boolean}>(
    'mndw-input[name="host"]',
  );

  expect(input).not.toBeNull();

  return input as HTMLElement & {value: string; disabled: boolean};
}

function actionButton(widget: MountedWidget): HTMLElement & {disabled: boolean} {
  const button = widget.target.querySelector<HTMLElement & {disabled: boolean}>('[data-testid="action"]');

  expect(button).not.toBeNull();

  return button as HTMLElement & {disabled: boolean};
}

function typeHost(widget: MountedWidget, value: string): void {
  const input = hostInput(widget);

  input.value = value;

  input.dispatchEvent(new Event('input', {bubbles: true}));
  flushSync();
}

function press(widget: MountedWidget): void {
  actionButton(widget).click();
  flushSync();
}

function status(widget: MountedWidget): string {
  return widget.target.querySelector('[data-testid="status"]')?.textContent?.trim() ?? '';
}

function rowCount(widget: MountedWidget): number {
  return widget.target.querySelectorAll('.row').length;
}

// The property is the truth: the UI element reflects it to the attribute only on its next update.
function isDisabled(element: HTMLElement & {disabled: boolean}): boolean {
  return element.disabled;
}

afterEach(async () => {
  for (const widget of mounted.splice(0)) {
    if (!widget.appUnmounted) {
      await unmount(widget.app);
    }

    widget.teardown();
    widget.target.remove();
  }
});

describe('TracerouteWidget', () => {
  it('sets the tile title', async () => {
    const widget = createWidget();

    await ready();

    expect(widget.tileTitles).toContain('Traceroute');
  });

  it('shows the last result on open', async () => {
    const widget = createWidget({state: STATE_SAMPLE});

    await ready();

    expect(rowCount(widget)).toBe(5);
    expect(hostInput(widget).value).toBe('example.com');
    expect(status(widget)).toBe('Done. Hops: 4, time: 6.2 s');
  });

  it('stays empty when the state call fails', async () => {
    const widget = createWidget();

    await ready();

    expect(rowCount(widget)).toBe(0);
    expect(status(widget)).toBe('');

    typeHost(widget, '   ');

    expect(isDisabled(actionButton(widget))).toBe(true);
  });

  it('trims the host', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, ' example.com ');
    press(widget);

    expect(widget.socket.sent).toEqual([JSON.stringify({type: 'start', host: 'example.com'})]);
  });

  it('starts on Enter', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'example.com');
    hostInput(widget).dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
    flushSync();

    expect(widget.socket.sent).toEqual([JSON.stringify({type: 'start', host: 'example.com'})]);
  });

  it('shows a run', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'example.com');
    press(widget);
    widget.socket.emit({type: 'started', host: 'example.com', maxHops: 30});

    expect(actionButton(widget).textContent?.trim()).toBe('Stop');
    expect(isDisabled(hostInput(widget))).toBe(true);

    widget.socket.emit({type: 'tick', elapsedMs: 2400});

    expect(status(widget)).toBe('Running, 2 s');

    widget.socket.emit({type: 'hop', ...HOP_1});

    expect(rowCount(widget)).toBe(1);
  });

  it('stops a run', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'example.com');
    press(widget);
    widget.socket.emit({type: 'started', host: 'example.com', maxHops: 30});
    widget.socket.emit({type: 'hop', ...HOP_1});
    press(widget);

    expect(widget.socket.sent.at(-1)).toBe(JSON.stringify({type: 'stop'}));

    widget.socket.emit({type: 'done', status: 'stopped', hops: 1, durationMs: 900});

    expect(status(widget)).toBe('Stopped. Hops: 1');
    expect(actionButton(widget).textContent?.trim()).toBe('Start');
  });

  it('shows a refusal', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'example.com');
    press(widget);
    widget.socket.emit({type: 'error', code: 'BUSY', message: 'busy'});

    expect(status(widget)).toBe('Two traces are already running. Try again later.');
    expect(actionButton(widget).textContent?.trim()).toBe('Start');
  });

  it('shows a failure', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'fail.test');
    press(widget);
    widget.socket.emit({type: 'started', host: 'fail.test', maxHops: 30});
    widget.socket.emit({
      type: 'done',
      status: 'failed',
      hops: 1,
      durationMs: 300,
      message: 'traceroute: bad address \'fail.test\'',
    });

    expect(status(widget)).toBe('Failed: traceroute: bad address \'fail.test\'');
  });

  it('shows a lost connection', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'example.com');
    press(widget);
    widget.socket.emit({type: 'started', host: 'example.com', maxHops: 30});
    widget.socket.drop();

    expect(status(widget)).toBe('The connection to the backend was lost.');
    expect(actionButton(widget).textContent?.trim()).toBe('Start');
    expect(isDisabled(hostInput(widget))).toBe(false);
  });

  it('shows a lost connection when the socket closes before started', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'example.com');
    press(widget);
    widget.socket.drop();

    expect(status(widget)).toBe('The connection to the backend was lost.');
  });

  it('closes the socket on unmount', async () => {
    const widget = createWidget();

    await ready();
    typeHost(widget, 'example.com');
    press(widget);
    await unmount(widget.app);

    widget.appUnmounted = true;

    expect(widget.socket.closeCalls).toBe(1);
  });
});
