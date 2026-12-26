import type {BackendClient} from '@mndw/sdk';
import {type LastResult, type ServerMessage, parseLastResult, parseServerMessage} from '../model/trace.js';

type ClientMessage = {type: 'start'; host: string} | {type: 'stop'};

export class TraceClient {
  private readonly messageListeners = new Set<(message: ServerMessage) => void>();
  private readonly disconnectListeners = new Set<() => void>();
  private pending: string[] = [];
  private socket: WebSocket | null = null;
  private closed = false;

  public constructor(private readonly backend: BackendClient) {}

  public subscribe(onMessage: (message: ServerMessage) => void, onDisconnect: () => void): () => void {
    if (this.closed) {
      return () => {};
    }

    this.messageListeners.add(onMessage);
    this.disconnectListeners.add(onDisconnect);

    return () => {
      this.messageListeners.delete(onMessage);
      this.disconnectListeners.delete(onDisconnect);
    };
  }

  public start(host: string): void {
    this.send({type: 'start', host});
  }

  public stop(): void {
    this.send({type: 'stop'});
  }

  public close(): void {
    this.closed = true;
    this.pending = [];

    this.messageListeners.clear();
    this.disconnectListeners.clear();

    const socket = this.socket;

    this.socket = null;

    socket?.close();
  }

  public async loadLast(signal?: AbortSignal): Promise<LastResult | null> {
    try {
      const payload = await this.backend.call<unknown>('state', {as: 'json', signal});

      return parseLastResult(payload);
    } catch {
      return null;
    }
  }

  private send(message: ClientMessage): void {
    if (this.closed) {
      return;
    }

    const socket = this.ensureSocket();

    if (socket === null) {
      return;
    }

    const encoded = JSON.stringify(message);

    if (socket.readyState === 1) {
      socket.send(encoded);
    } else if (socket.readyState === 0) {
      this.pending.push(encoded);
    }
  }

  private ensureSocket(): WebSocket | null {
    if (this.closed) {
      return null;
    }

    if (this.socket !== null) {
      const previousSocket = this.socket;

      if (previousSocket.readyState === 0 || previousSocket.readyState === 1) {
        return previousSocket;
      }

      this.socket = null;
      this.pending = [];
      previousSocket.onopen = null;
      previousSocket.onmessage = null;
      previousSocket.onerror = null;
      previousSocket.onclose = null;

      for (const listener of this.disconnectListeners) {
        listener();
      }

      if (this.closed) {
        return null;
      }

      if (this.socket !== null) {
        return this.socket;
      }
    }

    this.pending = [];

    const socket = this.backend.socket('trace');

    this.socket = socket;

    socket.onopen = () => {
      if (this.closed || this.socket !== socket || socket.readyState !== 1) {
        return;
      }

      for (const pending of this.pending.splice(0)) {
        socket.send(pending);
      }
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.closed || this.socket !== socket || typeof event.data !== 'string') {
        return;
      }

      let value: unknown;

      try {
        value = JSON.parse(event.data) as unknown;
      } catch {
        return;
      }

      const message = parseServerMessage(value);

      if (message === null) {
        return;
      }

      for (const listener of this.messageListeners) {
        listener(message);
      }
    };

    socket.onclose = () => {
      if (this.socket !== socket) {
        return;
      }

      this.socket = null;
      this.pending = [];

      if (!this.closed) {
        for (const listener of this.disconnectListeners) {
          listener();
        }
      }
    };

    return socket;
  }
}
