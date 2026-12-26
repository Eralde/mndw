import {describe, expect, it, vi} from 'vitest';
import type {BackendClient} from '@mndw/sdk';
import {TraceClient} from './trace-client.js';
import type {ServerMessage} from '../model/trace.js';

class FakeSocket {
  public readyState = 1;
  public sent: string[] = [];
  public onopen: ((event: Event) => void) | null = null;
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: Event) => void) | null = null;
  public onclose: ((event: CloseEvent) => void) | null = null;

  public send(data: string): void {
    this.sent.push(data);
  }

  public close(): void {
    this.readyState = 3;
  }

  public emit(value: unknown): void {
    this.onmessage?.({data: JSON.stringify(value)} as MessageEvent);
  }

  public emitRaw(data: string): void {
    this.onmessage?.({data} as MessageEvent);
  }

  public emitClose(): void {
    this.readyState = 3;

    this.onclose?.({} as CloseEvent);
  }
}

function createBackend(
  sockets: FakeSocket[],
  call: ReturnType<typeof vi.fn> = vi.fn(),
  readyState = 1,
): BackendClient {
  return {
    socket: vi.fn(() => {
      const socket = new FakeSocket();

      socket.readyState = readyState;

      sockets.push(socket);

      return socket as unknown as WebSocket;
    }),
    call,
  } as unknown as BackendClient;
}

describe('TraceClient', () => {
  it('sends start and stop as JSON', () => {
    const sockets: FakeSocket[] = [];
    const client = new TraceClient(createBackend(sockets));

    client.subscribe(() => {}, () => {});
    expect(sockets).toHaveLength(0);

    client.start('example.com');
    client.stop();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]?.sent).toEqual([
      JSON.stringify({type: 'start', host: 'example.com'}),
      JSON.stringify({type: 'stop'}),
    ]);
    client.close();
  });

  it('queues a start until the socket opens', () => {
    const sockets: FakeSocket[] = [];
    const backend = createBackend(sockets, vi.fn(), 0);
    const client = new TraceClient(backend);

    client.subscribe(() => {}, () => {});
    expect(sockets).toHaveLength(0);

    client.start('example.com');

    const socket = sockets[0];

    expect(sockets).toHaveLength(1);
    expect(socket?.sent).toEqual([]);

    if (socket !== undefined) {
      socket.readyState = 1;

      socket.onopen?.(new Event('open'));
    }

    expect(socket?.sent).toEqual([JSON.stringify({type: 'start', host: 'example.com'})]);
    client.close();
  });

  it('delivers parsed messages and drops unknown ones', () => {
    const sockets: FakeSocket[] = [];
    const client = new TraceClient(createBackend(sockets));
    const messages: ServerMessage[] = [];

    client.subscribe((message) => messages.push(message), () => {});
    client.start('example.com');

    sockets[0]?.emit({type: 'hop', ttl: 1, probes: [{timeout: true}]});
    sockets[0]?.emit({type: 'progress'});
    sockets[0]?.emitRaw('not json');

    expect(messages).toEqual([{type: 'hop', ttl: 1, probes: [{timeout: true}]}]);
    client.close();
  });

  it('reports a close once', () => {
    const sockets: FakeSocket[] = [];
    const client = new TraceClient(createBackend(sockets));
    const onDisconnect = vi.fn();

    client.subscribe(() => {}, onDisconnect);
    client.start('example.com');

    sockets[0]?.emitClose();
    sockets[0]?.emitClose();

    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it('opens a new socket after a close', () => {
    const sockets: FakeSocket[] = [];
    const client = new TraceClient(createBackend(sockets));

    client.subscribe(() => {}, () => {});
    client.start('example.com');
    sockets[0]?.emitClose();

    client.start('example.com');

    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.sent).toEqual([JSON.stringify({type: 'start', host: 'example.com'})]);
    client.close();
  });

  it('ignores a stale close after reconnecting', () => {
    const sockets: FakeSocket[] = [];
    const onDisconnect = vi.fn(() => expect(sockets).toHaveLength(1));
    const client = new TraceClient(createBackend(sockets));

    client.subscribe(() => {}, onDisconnect);
    client.start('example.com');

    const oldSocket = sockets[0];

    if (oldSocket !== undefined) {
      oldSocket.readyState = 3;
    }

    client.start('new.example');

    expect(onDisconnect).toHaveBeenCalledTimes(1);
    oldSocket?.emitClose();

    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]?.sent).toEqual([JSON.stringify({type: 'start', host: 'new.example'})]);
    client.close();
  });

  it('close does not report a disconnect', () => {
    const sockets: FakeSocket[] = [];
    const client = new TraceClient(createBackend(sockets));
    const onDisconnect = vi.fn();

    client.subscribe(() => {}, onDisconnect);
    client.start('example.com');

    client.close();
    sockets[0]?.emitClose();

    expect(onDisconnect).not.toHaveBeenCalled();
  });

  it('loadLast', async () => {
    const sockets: FakeSocket[] = [];
    const last = {
      host: 'example.com',
      status: 'completed',
      durationMs: 6_200,
      hops: [{ttl: 1, probes: [{address: '192.168.1.1', rttMs: 0.4}]}],
    };
    const call = vi.fn().mockResolvedValue({last});
    const client = new TraceClient(createBackend(sockets, call));
    const signal = new AbortController().signal;

    await expect(client.loadLast(signal)).resolves.toEqual(last);
    expect(call).toHaveBeenCalledWith('state', {as: 'json', signal});

    call.mockRejectedValueOnce(new Error('unavailable'));
    await expect(client.loadLast()).resolves.toBeNull();
    client.close();
  });
});
