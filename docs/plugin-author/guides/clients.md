# Read clients and send Wake on LAN

`ctx.device.domain.clients` gives plugins one typed view of clients and mesh extenders. The host reads device RCI and
shares each read across plugins, so a plugin does not need its own device-list poller.

## Check that the host provides the service

An SDK 0.9 plugin can run on an older mndw host. Call `domainService` once when the plugin mounts and show an update
message when the service is missing:

```ts
import {domainService, type PluginContext, type PluginClients} from '@mndw/sdk';

export function getClients(ctx: PluginContext, showUpdateMndw: () => void): PluginClients | undefined {
  const clients = domainService(ctx, 'clients');

  if (clients === undefined) {
    showUpdateMndw();

    return undefined;
  }

  return clients;
}
```

## Watch for changes

`watch()` polls while subscribed. The default interval is 10 seconds; `intervalMs` is clamped from 3 seconds to 5
minutes. When several plugins watch, the host reads once at the fastest interval any watcher requested. The next read
is timed from the start of the last read, so a watcher that joins or leaves does not restart the interval. The first
watcher starts a read immediately while the tab is visible; a watcher that joins later gets the current state at once
and reads at once when the shared interval has already passed. Polling pauses while the browser tab is hidden and reads
once when the tab becomes visible again. Unsubscribing stops polling when no plugin watches.

```ts
import type {ClientsState, PluginClients} from '@mndw/sdk';

export function watchClients(clients: PluginClients, show: (state: ClientsState) => void): () => void {
  const subscription = clients.watch().subscribe(show);

  return () => subscription.unsubscribe();
}
```

Each value is a `ClientsState`: `snapshot` is the latest good result or `null` before the first successful read,
`refreshing` marks an active read, and `error` holds the most recent `ClientsReadError`. A failed read keeps the last
snapshot; the next successful read clears the error. `snapshot$` emits future good snapshots without starting polling
and completes when the plugin context ends.

## Read once

Call `refresh()` when a view needs a fresh result without starting a poll loop. Concurrent callers share a read. Pass
`ctx.signal` or another `AbortSignal` to stop waiting when your view closes; this does not cancel a read another plugin
is using.

`refresh()` rejects with `ClientsReadError`; its `code` is:

| Code | Meaning |
| --- | --- |
| `NO_ANSWER` | The request failed or the device gave no reply. |
| `UNAVAILABLE` | Neither `show device-list` nor `show ip hotspot` answered with a client list. |
| `SHAPE` | The reply was not `{host: [...]}`. |

An aborted request and calls after the plugin context ends reject with `AbortError` instead.

```ts
import {ClientsReadError, type PluginClients, type PluginContext} from '@mndw/sdk';

export async function refreshClients(
  ctx: PluginContext,
  clients: PluginClients,
  show: (count: number) => void,
  showError: (error: ClientsReadError) => void,
): Promise<void> {
  try {
    const snapshot = await clients.refresh({signal: ctx.signal});

    show(snapshot.clients.length);
  } catch (error) {
    if (error instanceof ClientsReadError) {
      showError(error);
    }
  }
}
```

`ClientsSnapshot.clients` contains regular clients and `extenders` contains mesh nodes. Device order is preserved.
`uptime` is seconds since the connection started. `firstSeen` and `lastSeen` are seconds ago counted at `readAt`;
`traffic.rx` and `traffic.tx` are byte counts. `readAt` is epoch milliseconds. A wired or Wi-Fi `link` describes the
current connection; it is `unknown` when the device reports no current link. `lastLink` comes from optional connection
memory and can be `null`; `memory` says whether that data is on, off, or unavailable.

## Wake a client

`wake()` sends `ip hotspot wake` for a six-octet, colon-separated MAC address. The action does not save configuration
and resolving means the device accepted the request; it does not confirm that the client came online.

```ts
import {ClientActionError, type PluginClients} from '@mndw/sdk';

export async function wakeClient(clients: PluginClients, mac: string): Promise<string | null> {
  try {
    await clients.wake(mac);

    return null;
  } catch (error) {
    if (error instanceof ClientActionError) {
      return error.code === 'REFUSED' ? error.reason : error.code;
    }

    return 'Unexpected wake failure';
  }
}
```

`INVALID_MAC` means the address did not match the required format. `REFUSED` includes device error text in `reason`
when the device sent it. `NO_ANSWER` means the device reply was missing or the request failed. Calls reject with an
`AbortError` after the plugin context ends.
