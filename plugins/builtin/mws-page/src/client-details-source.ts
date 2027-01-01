import {NEVER, Observable, type Observable as ObservableType, fromEvent, map, scan, takeUntil} from 'rxjs';
import type {MwsClient, MwsNode, MwsOfflineClient, MwsRememberedLink} from './domain/mws/mws.types';

export interface ClientDetails {
  client: MwsClient;
  /** Null for a client the device lists as not online: it is attached to no node. */
  node: MwsNode | null;
  connected: boolean;
  /** How a client that is not online was last connected, when the host remembers it. */
  remembered: MwsRememberedLink | null;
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

function findClientByMac(
  roots: MwsNode[],
  offline: readonly MwsOfflineClient[],
  clientMac: string,
): ClientDetails | null {
  const normalizedMac = clientMac.toLowerCase();
  const stack = [...roots];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node === undefined) {
      continue;
    }

    const client = node.clients.find((entry) => entry.mac.toLowerCase() === normalizedMac);

    if (client !== undefined) {
      return {client, node, connected: true, remembered: null};
    }

    for (const child of node.children) {
      stack.push(child.node);
    }
  }

  const known = offline.find((entry) => entry.mac.toLowerCase() === normalizedMac);

  return known === undefined ? null : {client: known, node: null, connected: false, remembered: known.remembered};
}

/** The source of the client window for the live page: the map, and the clients that are not online. */
export function clientDetailsOf(
  data: {snapshots$: ObservableType<MwsNode[]>; offlineClients: () => readonly MwsOfflineClient[]},
): ClientDetailsSource {
  return new LiveMapClientDetailsSource(data.snapshots$, Date.now, () => data.offlineClients());
}

export class LiveMapClientDetailsSource implements ClientDetailsSource {
  public constructor(
    private readonly snapshots$: ObservableType<MwsNode[]>,
    private readonly now: () => number = Date.now,
    private readonly offline: () => readonly MwsOfflineClient[] = () => [],
  ) {}

  public open(clientMac: string, signal: AbortSignal): ObservableType<ClientDetails | null> {
    if (signal.aborted) {
      return new Observable((subscriber) => subscriber.complete());
    }

    return this.snapshots$.pipe(
      map((roots) => findClientByMac(roots, this.offline(), clientMac)),
      scan(
        (state: ClientDetailsSnapshotState, current): ClientDetailsSnapshotState => {
          if (current !== null) {
            return {
              details: current,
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
