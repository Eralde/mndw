# Read mesh nodes

`ctx.device.domain.mws` gives plugins one typed view of an MWS controller and its mesh nodes. The host shares each
device read across plugins, so a second plugin does not send its own member-list command. The quickest active watcher
sets the shared pace.

## Check that the host provides the service

An SDK 0.9 plugin can run on an older mndw host. Call `domainService` once when the plugin mounts and show an update
message when the service is missing:

```ts
import {domainService, type PluginContext, type PluginMws} from '@mndw/sdk';

export function getMws(ctx: PluginContext, showUpdateMndw: () => void): PluginMws | undefined {
  const mws = domainService(ctx, 'mws');

  if (mws === undefined) {
    showUpdateMndw();

    return undefined;
  }

  return mws;
}
```

## Watch for changes

`watch()` polls while subscribed. The default interval is 10 seconds; `intervalMs` is clamped from 3 seconds to 5
minutes. When several plugins watch, the host reads once at the fastest interval any watcher requested. Polling pauses
while the browser tab is hidden and reads once when it becomes visible again. Unsubscribing stops polling when no
plugin watches.

The host also reads the nodes for `ctx.device.domain.clients`, so updates can come more often than you asked.

```ts
import type {MwsState, PluginMws} from '@mndw/sdk';

export function watchMws(mws: PluginMws, render: (online: number, total: number, hasError: boolean) => void): () => void {
  const subscription = mws.watch({intervalMs: 15_000}).subscribe((state: MwsState) => {
    const nodes = state.support.kind === 'controller' ? state.snapshot?.extenders ?? [] : [];

    render(nodes.filter((node) => node.online).length, nodes.length, state.error !== null);
  });

  return () => subscription.unsubscribe();
}
```

`support` says whether the device can act as an MWS controller. `controller` means router mode with the MWS firmware
component. `not-controller` gives `no-mws-component` or `not-router-mode`; `snapshot` is `null`, and the host does not
ask for the member list. `unknown` means nothing has been read yet, or mode or firmware components could not be read;
`error` tells those cases apart. The host tries again on the next read, including after a failed firmware-version read.

An MWS controller with no nodes returns `extenders: []`. The controller row itself is in `snapshot.controller`, not in
`snapshot.extenders`. On a device that is not a controller, or while support is unknown, the example renders an empty
list.

The host reads the controller's facts in `snapshot.controller` (name, address, firmware, ID) on the first read, on
`refresh()`, after a new login, and on a watched tick only while they are unknown (`null`). A name or address changed
elsewhere shows after the next `refresh()`, not on every tick.

Each watch value has `support`, `snapshot`, `refreshing`, and `error`. A failed read keeps the last snapshot and sets
`error`; a later successful read clears it. `watch()` does not error. `snapshot$` emits future successful snapshots and
does not start a read.

## Read once

Call `refresh()` when a view needs a fresh result without starting a polling loop. Concurrent callers share one read.
It resolves to `null` when the device is not an MWS controller. Pass an optional `signal` to cancel your call; it
rejects with `AbortError` if that signal aborts or the plugin ends.

```ts
import {MwsReadError, type PluginMws} from '@mndw/sdk';

export async function refreshMws(mws: PluginMws): Promise<string | null> {
  try {
    const snapshot = await mws.refresh();

    return snapshot === null ? null : `${snapshot.extenders.length} mesh nodes`;
  } catch (error) {
    if (error instanceof MwsReadError) {
      return error.code;
    }

    if (error instanceof Error && error.name === 'AbortError') {
      return null;
    }

    throw error;
  }
}
```

`MwsReadError` has these codes:

| Code | Meaning |
| --- | --- |
| `NO_ANSWER` | The device or transport did not answer a read. |
| `UNSUPPORTED` | The device rejected the MWS member-list command. |
| `SHAPE` | The member-list reply did not have a supported shape, or the device answered with an error. |

`MwsExtender.link` is `null` when the node is offline. Wi-Fi `rssi` is in dBm and `txRateMbps` is in Mb/s. Wired
`speedMbps` is in Mb/s. Load memory values are in kB and `uptimeSec` is in seconds. `ipv4` is `null` when the device
reports no address.

`domain.mws` is a convenience and a shared read, not a protection. A plugin that can run in the host can still send
device commands through other APIs.
