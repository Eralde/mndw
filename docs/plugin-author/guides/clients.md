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

## Read and change client settings

`settings(mac)` reads what the native client dialog edits: the registered `name`, the `fixedIp`, the `lanNetworks`
a fixed address may use, and on an MWS controller `wifi` with the nodes and bands the client may use. `wifi` is `null`
on a device that is not an MWS controller and for a client without a name. An empty `wifi.nodes` means every node.
`wifi.bands` lists the segments that have a 2.4 GHz and a 5 GHz network; the choice `other` is a 6 GHz pin that
`apply()` cannot change.

`settings()` rejects with `ClientsReadError`: `NO_ANSWER` when the device did not answer, `UNAVAILABLE` when it refused
a read and `SHAPE` when a reply was unusable. An invalid MAC rejects with `ClientActionError` `INVALID_MAC`.

The device's saved configuration can lag behind a write by about a minute. For 120 seconds after an `apply()` the
values it wrote are shown over a stale read; a reload of the page loses that memory.

```ts
import type {ClientChange, ClientSettings, PluginClients} from '@mndw/sdk';

export async function readSettings(clients: PluginClients, mac: string): Promise<ClientSettings | null> {
  try {
    return await clients.settings(mac);
  } catch {
    return null;
  }
}

export function renameAndFix(name: string, ip: string): readonly ClientChange[] {
  return [{kind: 'name', name}, {kind: 'fixed-ip', ip}];
}
```

| Change | Meaning |
| --- | --- |
| `{kind: 'name', name}` | Registers the client under `name`; `null` forgets the name. |
| `{kind: 'fixed-ip', ip}` | Fixes the address; `null` releases it. |
| `{kind: 'wifi-nodes', nodes}` | Limits the client to the node cids, or `'all'` for every node. |
| `{kind: 'wifi-band', segment, band}` | `'both'`, `'2.4'` or `'5'` for one segment. |

`validate(mac, changes, settings)` returns the issues that make `apply()` reject with `INVALID`; call it to show
errors while the user types.

| Issue code | Meaning |
| --- | --- |
| `NAME_INVALID` | The trimmed name is empty or longer than 64 characters. |
| `IP_INVALID` | Not a dotted IPv4 address. |
| `IP_OUTSIDE_SEGMENTS` | The address is in none of `settings.lanNetworks` (or is a network, broadcast or device address); the issue carries `networks`. An empty `networks` means the device's networks could not be read. |
| `NOT_REGISTERED` | A Wi-Fi limit needs a name, or a `name` change in the same apply. |
| `NO_NODES` | A node list with no node. |
| `UNKNOWN_NODE` | A cid is not in `settings.wifi.availableNodes`. |
| `UNKNOWN_SEGMENT` | The segment has no band choice. |
| `BAND_LOCKED` | The client is pinned to a band `apply()` cannot write. |
| `UNKNOWN_CHANGE` | A change kind or value this host does not know. |

`apply(mac, changes)` validates, writes all changes and the configuration save in one batch, and reads the client list
again. The host runs one apply at a time for every plugin. The reply of each write decides whether it worked. The
result is one of:

- `{kind: 'unchanged'}`: nothing needed writing; nothing was sent.
- `{kind: 'written', settings, unconfirmed}`: `settings` are the settings read before the write with the changes
  applied. `unconfirmed` lists the changes the client list does not show yet (today only a `name`); it is not an error.
- `{kind: 'written-not-reread', settings, error}`: the write and save went through, the client list read failed.

`apply()` rejects with `ClientWriteError`. Its `code` is `INVALID` (with `issues`; nothing was sent), `UNSUPPORTED`
(the device cannot take the write, for example a Wi-Fi limit on a device that is not an MWS controller; nothing was
sent), `REFUSED` (the device refused some changes; `failures` lists them by change index and the others were written
and saved), `NOT_SAVED` (written but the save was refused: call `save()` again, or the changes are lost on restart)
or `NO_ANSWER` (unknown whether anything was written). `ClientWriteError.settings` holds the settings with the changes
the device accepted. An abort and the end of the plugin reject with `AbortError`.

```ts
import {ClientWriteError, type PluginClients} from '@mndw/sdk';

export async function saveName(clients: PluginClients, mac: string, name: string): Promise<string | null> {
  try {
    const result = await clients.apply(mac, [{kind: 'name', name}]);

    return result.kind === 'written' && result.unconfirmed.length > 0 ? 'UNCONFIRMED' : null;
  } catch (error) {
    if (error instanceof ClientWriteError && error.code === 'NOT_SAVED') {
      await clients.save();

      return null;
    }

    return error instanceof ClientWriteError ? error.code : 'FAILED';
  }
}
```

In tests, `createTestPluginContext` gives `settings`, `apply` and `validate` answers through the `domain.clients`
options (`settings`, `apply`, `validate`), and records the calls in `settingsCalls`, `applyCalls` and `saveCalls`. The
fake does not know the host's rules: without a `validate` answer it returns no issues.
