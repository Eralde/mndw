import {NEVER, Observable, type Observable as ObservableType, fromEvent, map, scan, takeUntil} from 'rxjs';
import type {MwsClient, MwsNode} from './domain/mws/mws.types';

export interface ClientDetails {
  client: MwsClient;
  node: MwsNode;
  connected: boolean;
}

export interface ClientDetailsSource {
  open(clientMac: string, signal: AbortSignal): ObservableType<ClientDetails | null>;
}

interface ClientDetailsSnapshotState {
  details: ClientDetails | null;
  lastPresentAt: number | null;
  baseLastSeen: number | null;
}

function abortedSignal(signal: AbortSignal): ObservableType<unknown> {
  if (signal.aborted) {
    return NEVER;
  }

  return fromEvent(signal, 'abort');
}

function findClientByMac(roots: MwsNode[], clientMac: string): Omit<ClientDetails, 'connected'> | null {
  const normalizedMac = clientMac.toLowerCase();
  const stack = [...roots];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node === undefined) {
      continue;
    }

    const client = node.clients.find((entry) => entry.mac.toLowerCase() === normalizedMac);

    if (client !== undefined) {
      return {client, node};
    }

    for (const child of node.children) {
      stack.push(child.node);
    }
  }

  return null;
}

export class LiveMapClientDetailsSource implements ClientDetailsSource {
  public constructor(
    private readonly snapshots$: ObservableType<MwsNode[]>,
    private readonly now: () => number = Date.now,
  ) {}

  public open(clientMac: string, signal: AbortSignal): ObservableType<ClientDetails | null> {
    if (signal.aborted) {
      return new Observable((subscriber) => subscriber.complete());
    }

    return this.snapshots$.pipe(
      map((roots) => findClientByMac(roots, clientMac)),
      scan(
        (state: ClientDetailsSnapshotState, current): ClientDetailsSnapshotState => {
          if (current !== null) {
            return {
              details: {...current, connected: true},
              lastPresentAt: this.now(),
              baseLastSeen: current.client.lastSeen,
            };
          }

          if (state.details !== null && state.lastPresentAt !== null) {
            const elapsedSeconds = Math.max(0, Math.floor((this.now() - state.lastPresentAt) / 1000));
            const lastSeen = state.baseLastSeen === null ? null : state.baseLastSeen + elapsedSeconds;

            return {
              details: {
                ...state.details,
                connected: false,
                client: {...state.details.client, lastSeen},
              },
              lastPresentAt: state.lastPresentAt,
              baseLastSeen: state.baseLastSeen,
            };
          }

          return state;
        },
        {details: null, lastPresentAt: null, baseLastSeen: null},
      ),
      map((state) => state.details),
      takeUntil(abortedSignal(signal)),
    );
  }
}
