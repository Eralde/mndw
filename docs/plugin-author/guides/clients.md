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
current connection; it is `unknown` when the device reports no current link.

### Remembered connections

A client that is not online has no port and no access point, so its `link` is `unknown`. With the extra features on,
`mndwd` remembers for 90 days (500 clients at most) how each client was last connected, and the host puts that into
`lastLink` of a client that is not online. `lastLink` is `null` for a client that is online, for one the device has no
entry for, and whenever `memory` is not `on`. It is never mixed into `link`.

| `memory` | Meaning |
| --- | --- |
| `on` | The memory answered; `lastLink` is filled where there is an entry. |
| `off` | The extra features are off. The file stays on the device but is not current, so `lastLink` is `null`. |
| `unavailable` | `mndwd` has not answered yet, or failed to. The client list itself is not affected. |

The host reads the memory when a plugin first calls `watch()`, then every 5 minutes while any plugin watches and when
the tab comes back, and not with every client list read. After a read that failed it tries again after 30 seconds. The
memory is not read for `refresh()`: a `refresh()` gets what the last `watch()` read, and `unavailable` before the first
one. A change of the memory (an answer, or a deletion by the person in Settings) reaches the `watch()` streams and
`snapshot` at once, but not `snapshot$`, which emits with client list reads only.
`RememberedLink.node` says where the client was attached (`{kind: 'extender', cid}` matches `MwsExtender.cid`), `port`
is the cable port when the device named it, `band` the band of the access point for a Wi-Fi link, and `seenAt` is epoch
milliseconds.

```ts
import type {Client} from '@mndw/sdk';

export function lastConnection(client: Client): string | null {
  const last = client.lastLink;

  if (client.online || last === null) {
    return null;
  }

  const how = last.kind === 'wired' ? 'cable' : 'Wi-Fi';

  return `${how}, last seen ${new Date(last.seenAt).toISOString()}`;
}
```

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
a fixed address may use, how the client may use the internet (`access`, see the next section), its traffic
`priority` and `speedLimit` (see "Priority and speed limit"), and on an MWS
controller `wifi` with the nodes and bands the client may use. `wifi` is `null` on a device that is not an MWS
controller and for a client without a name. An empty `wifi.nodes` means every node. `wifi.bands` lists the segments
that have a 2.4 GHz and a 5 GHz network; the choice `other` is a 6 GHz pin that `apply()` cannot change.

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
| `{kind: 'name', name}` | Registers the client under `name`; `null` forgets the name. The device then drops the access, the priority and the speed limit, and `apply()` releases the fixed address too, in the same write, so a plugin does not send `fixed-ip` for it. A client that has no name keeps its address. |
| `{kind: 'fixed-ip', ip}` | Fixes the address; `null` releases it. Sent in the same call as a name removal, it decides the address instead of the release that the removal brings: a new address is set, `null` releases once. |
| `{kind: 'wifi-nodes', nodes}` | Limits the client to the node cids, or `'all'` for every node. |
| `{kind: 'wifi-band', segment, band}` | `'both'`, `'2.4'` or `'5'` for one segment. |
| `{kind: 'access', access}` | How the client may use the internet, see below. |
| `{kind: 'priority', priority}` | The traffic priority, 1 to 7, see "Priority and speed limit". |
| `{kind: 'speed-limit', limit}` | The speed limit: `{kind: 'none'}` or `{kind: 'limited', downloadKbps?, uploadKbps?, schedule?}`, see "Priority and speed limit". |

A refusal of the release is reported as a refusal of the name change (`failures` has its index). The name is removed then
and the address stays, which `ClientWriteError.settings` shows; a refusal of the name removal with an accepted release
shows the name kept and the address gone. Read `settings` of the error, not the changes you sent.

```ts
import type {ClientChange} from '@mndw/sdk';

export const forgetClient: readonly ClientChange[] = [{kind: 'name', name: null}];
```

`validate(mac, changes, settings)` returns the issues that make `apply()` reject with `INVALID`; call it to show
errors while the user types.

| Issue code | Meaning |
| --- | --- |
| `NAME_INVALID` | The trimmed name is empty or longer than 64 characters. |
| `IP_INVALID` | Not a dotted IPv4 address. |
| `IP_OUTSIDE_SEGMENTS` | The address is in none of `settings.lanNetworks` (or is a network, broadcast or device address); the issue carries `networks`. An empty `networks` means the device's networks could not be read. |
| `NOT_REGISTERED` | A Wi-Fi limit, an access choice, a priority or a speed limit needs a name, or a `name` change in the same apply. |
| `NO_NODES` | A node list with no node. |
| `UNKNOWN_NODE` | A cid is not in `settings.wifi.availableNodes`. |
| `UNKNOWN_SEGMENT` | The segment has no band choice. |
| `BAND_LOCKED` | The client is pinned to a band `apply()` cannot write. |
| `UNKNOWN_SCHEDULE` | A schedule id (of the access or of the speed limit) is not in `settings.schedules`. |
| `UNKNOWN_POLICY` | A policy id is not in `settings.policyIds`. |
| `PRIORITY_INVALID` | The priority is not a whole number from 1 to 7. |
| `SPEED_INVALID` | A rate is not a whole number of kbit/s from 64 to 2500000 (the issue says which in `part`), or no download rate is left to write. |
| `SPEED_UNREADABLE` | A speed limit member is left out, and `settings.speedLimit` is `null`: there is nothing to keep. |
| `UNKNOWN_CHANGE` | A change kind or value this host does not know. |

`apply(mac, changes)` validates, writes all changes and the configuration save in one batch, and reads the client list
again. The host runs one apply at a time for every plugin. The reply of each write decides whether it worked. The
result is one of:

- `{kind: 'unchanged'}`: nothing needed writing; nothing was sent.
- `{kind: 'written', settings, unconfirmed}`: `settings` are the settings read before the write with the changes
  applied. `unconfirmed` lists the changes the client list does not show yet (a `name`, a `priority`, or an `access`
  whose allowed or denied state, policy or schedule the list disagrees with); it is not an error. A speed limit is
  never listed: the reply of the write confirms it.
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

### Internet access

`settings.access` is how the client may use the internet, the one choice the native client dialog offers:

| `access` | Meaning |
| --- | --- |
| `{kind: 'permit'}` | The default policy. |
| `{kind: 'policy', id}` | A user policy (`Policy0`, listed in `settings.policyIds`). |
| `{kind: 'conform'}` | As the client's segment. |
| `{kind: 'schedule', id}` | Internet by a schedule (`schedule0`, listed in `settings.schedules`), with the default policy inside it. |
| `{kind: 'deny'}` | No internet. |

`access` is read from the device's current client list and from the saved configuration, which can lag behind a write
by about a minute (the 120 second memory covers a write made by this page or by `domain.policies`). A client without
a registered name always reads as "as the segment": it follows its segment. A scheduled client that the device lists
as denied outside the hours of its schedule reads as what the saved configuration says it is, "by schedule" or "as the
segment". `access` is `null` when the device reports the client in a form this host does not know, when it has no row
for the client, and when the saved configuration cannot be read and the client list alone cannot tell the choices
apart. `null` never means the default policy: show the choice as unknown and do not guess. A refused write also gives
the access the list shows after it, or `null`. `settings.storedSchedule` is a schedule the device keeps next to a
choice that does not use it. Every choice except "as the segment" removes it.

An `access` change writes the whole choice, and it clears what the other choices use: a policy, the default policy, a
schedule or no internet remove the schedule or policy the client had, as the native dialog does. "As the segment"
leaves a stored schedule alone. The change is written every time it is sent, except for no internet and the same user
policy when the client list already shows them with nothing else left in the row: the client list cannot tell "as the
segment" from "by schedule", so those are always written. Send an `access` change only when the user picks a choice.
A client needs a registered name first; send a `name` change in the same call for a client that has none (the name is
written first). When one call holds two `access` changes, both are written in order and the last one counts.

`accessOptions(settings, {policies, segmentPolicyLabel})` lists the choices in the order the native dialog uses: as the
segment, default policy, by schedule, no internet, then each user policy of the device. Both parts of the second
argument are optional. It returns data only; each entry has the `access` to send, a `label` that says which choice it
is (`segment`, `default`, `schedule`, `deny` or `policy`, with the policy label as `text`) and `disabled`. Word the
labels yourself, and use a default branch: later hosts may add kinds. `policies` is the snapshot of `domain.policies`,
for the policy labels, and `segmentPolicyLabel` the label of the policy the client's segment uses. Every entry is
disabled when the client's access is unknown or `domain.policies` cannot write the client hosts; "by schedule" is
disabled, with a `null` access, when the device has no schedule. The schedule it offers is the client's own, else the
stored one, else the first, so send the option's `access` as it is.

```ts
import type {
  ClientAccessOption,
  ClientChange,
  ClientSettings,
  PluginClients,
  PolicySnapshot,
} from '@mndw/sdk';

export function accessChoices(
  clients: PluginClients,
  settings: ClientSettings,
  policies: PolicySnapshot | null,
): readonly ClientAccessOption[] {
  return clients.accessOptions(settings, {policies}).filter((option) => !option.disabled);
}

export function bySchedule(clients: PluginClients, settings: ClientSettings): readonly ClientChange[] {
  const option = clients.accessOptions(settings).find(({label}) => label.kind === 'schedule');

  return option?.access == null ? [] : [{kind: 'access', access: option.access}];
}

export function noInternet(): readonly ClientChange[] {
  return [{kind: 'access', access: {kind: 'deny'}}];
}
```

### Priority and speed limit

`settings.priority` is the traffic priority from 1 (highest) to 7; 6 is the device's default. `clients.priorities`
lists the seven levels in the native order, with `isDefault` set on 6, so a dialog can offer them without its own
list; the names are yours to write. `settings.priority` is `null` when the device does not report it (firmware that
has no `show device-list`) or reports a number outside 1 to 7: show it as unknown, never as 6.

`settings.speedLimit` is the limit as the device holds it, read from its running configuration, which is current right
after a write: `{kind: 'none'}`, or `{kind: 'limited', downloadKbps, uploadKbps, schedule}`. The two rates are whole
kbit/s and equal for a plain limit; `schedule` is the id of the schedule the limit works by (the limit applies inside
its hours only, outside them the client is not limited), or `null` when it always applies. It is `null` when the
device's row cannot be read in a form this host knows: that is not "none". `clients.speedLimitRange` is the range of
both rates, 64 to 2500000. A field in Mbit/s converts by 1000. A plugin handles a limit kind it does not know with a
default branch: later hosts may add kinds.

A `{kind: 'speed-limit', limit}` change is written whole, because the device drops an upload rate or a schedule that a
write leaves out. So a member that the change leaves out stays as the device holds it right before the write; `schedule:
null` removes the schedule. `{kind: 'limited', downloadKbps: 8000}` over a limit of 10000 down and 5000 up writes 8000
down and 5000 up. Where the device holds no limit there is nothing to keep: the upload rate follows the download rate,
and there is no schedule. A dialog with one rate field therefore sends both rates when the limit is plain, and only the
download rate when the two differ. What `settings()` read can be sent back as it is:
`{kind: 'speed-limit', limit: settings.speedLimit}`, unless it is `null`; with `null` a change must name all three
members (or be `{kind: 'none'}`), or `validate()` reports `SPEED_UNREADABLE`.

`validate()` reports `SPEED_INVALID` for a rate outside the range (with `part`, `'download'` or `'upload'`), and for a
`limited` change that leaves the download rate out where the device holds no limit. A schedule must be in
`settings.schedules` (`UNKNOWN_SCHEDULE`), unless the change keeps the one the limit has: a limit can name a schedule
that is not in the list, and it is shown as it is.

```ts
import type {ClientChange, ClientSettings} from '@mndw/sdk';

// One field in Mbit/s: with a plain limit both directions follow it, with two rates only the download rate changes.
export function limitTo(megabits: number | null, settings: ClientSettings): ClientChange {
  if (megabits === null) {
    return {kind: 'speed-limit', limit: {kind: 'none'}};
  }

  const downloadKbps = Math.round(megabits * 1000);
  const current = settings.speedLimit;
  const own = current?.kind === 'limited' && current.uploadKbps !== current.downloadKbps;

  return {
    kind: 'speed-limit',
    limit: own ? {kind: 'limited', downloadKbps} : {kind: 'limited', downloadKbps, uploadKbps: downloadKbps},
  };
}

export function removeSchedule(): ClientChange {
  return {kind: 'speed-limit', limit: {kind: 'limited', schedule: null}};
}

export function isLimited(settings: ClientSettings): boolean | null {
  return settings.speedLimit === null ? null : settings.speedLimit.kind === 'limited';
}

export function setPriority(settings: ClientSettings, priority: number): readonly ClientChange[] {
  return settings.priority === priority ? [] : [{kind: 'priority', priority}];
}
```

A priority and a speed limit are each written as a row of their own, after the access: a change of one never touches
the access, the access schedule or the other one. A priority is not sent when the list shows it, and a limit is not sent
when the device already holds it. Both need a registered name, like the access. After the write the client list is read
again and the priority is checked in it (`unconfirmed` lists `priority` when the list shows another one or none). The
speed limit is not: the reply of the write confirms it. The device can refuse a limit and still keep part of it (a
schedule that the device does not have is refused, and the rate is written all the same), so after a refused limit
`ClientWriteError.settings.speedLimit` is read from the device again (from the client list when `show rc` is refused); it is `null` when neither can be read.

In tests, `createTestPluginContext` gives `settings`, `apply`, `validate` and `accessOptions` answers through the
`domain.clients` options of the same names, and records the calls in `settingsCalls`, `applyCalls` and `saveCalls`.
The fake does not know the host's rules: without a `validate` answer it returns no issues, and without an
`accessOptions` answer it lists no choice. `priorities` and `speedLimitRange` are the host's constants.
