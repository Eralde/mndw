# Network interfaces

The router describes its network interfaces (ports, bridges, VLANs, Wi-Fi, tunnels, uplinks) in several large replies.
The host reads them once and shares them with every plugin, and `@rci-tools/interfaces` turns them into typed objects:
one entity per interface, with its state, its saved configuration and the queries that change it.

Use this guide when your plugin lists interfaces, shows their state, or changes their settings. For anything else
(counters, one `show` command, other settings) keep using [`ctx.device.rci`](/guides/rci-api).

## Setup

Add the package to your plugin, next to `@rci-tools/core` and `rxjs`:

```sh
npm install @rci-tools/interfaces@^0.2.0
```

The host provides `@rci-tools/interfaces` 0.2 as a [shared dependency](/guides/validation-and-packaging), so `mndw pack`
leaves it out of your bundle. Import the helper from its own entry; the rest of `@mndw/sdk` does not load the package:

```ts
import {createInterfaces} from '@mndw/sdk/interfaces';

const interfaces = createInterfaces(ctx);
```

`createInterfaces(ctx)` returns three members:

| Member | What it is |
| --- | --- |
| `interfaces.collection` | An `InterfaceCollection` built from the last replies, or `null` before the first read. |
| `interfaces.collection$` | Observable of collections: the current one when it exists, then a new one for every newer set of replies. Completes when the context ends. |
| `interfaces.source` | `ctx.device.interfaces`: `refresh()`, `apply()`, and the raw `replies` and `replies$`. |

The collection belongs to your plugin context. It is a snapshot: entities never change, and a newer set of replies gives
a new collection with new entities. Do not keep an entity across a refresh; look it up again by name.

## Read

Subscribing does not read anything. Call `refresh()` once to get the first replies, then use the collection:

```ts
import {PortEntity} from '@rci-tools/interfaces';
import {createInterfaces} from '@mndw/sdk/interfaces';

const interfaces = createInterfaces(ctx);

export async function listPorts(): Promise<string[]> {
  await interfaces.source.refresh({signal: ctx.signal});

  const ports: string[] = [];

  for (const entity of interfaces.collection ?? []) {
    if (entity instanceof PortEntity) {
      ports.push(`${entity.name}: ${entity.description.readConfig() || '(no description)'}`);
    }
  }

  return ports;
}
```

- `collection.get(name)` returns the entity of that interface name, or `null`.
- A collection is iterable; `collection.entities` and `collection.deviceEntities` are arrays (they differ only when
  drafts exist, see [Drafts](#drafts)).
- Check what an entity is with `instanceof` (`PortEntity`, `VlanEntity`, `SegmentEntity`, ...), and what it can do with
  `has(entity, Ipv4)`. The [package README](https://github.com/Eralde/rci-tools/tree/master/packages/interfaces)
  lists the entity classes, capabilities and fields.
- `has(entity, Isp)` checks for ISP settings. An unmodelled `CommonEntity` has this capability when the device reports
  the `Ip` trait; for example, `MwsMobile` and `Wireguard` can read and write `ip.global` and use `getPriority()` and
  `isDefaultGateway()`. The `isp.global` and `isp.standby` fields require router mode, and `isp.global` also requires
  the device's `global` key.
- Live state (`status`, `link`, `getCurrentMac()`) comes from the live reply. Settings (`description.readConfig()`,
  `ip.address.readConfig()`) come from the **saved** configuration.
- The host freezes the replies deeply. Do not change them.

To react to newer replies, subscribe to `collection$`. A `refresh()` that reads live data and a change of the saved
configuration both produce a new set of replies:

```ts
import {createInterfaces} from '@mndw/sdk/interfaces';

const interfaces = createInterfaces(ctx);

export function watchNames(show: (names: string[]) => void): () => void {
  const subscription = interfaces.collection$.subscribe((collection) => {
    show(collection.entities.map((entity) => entity.name));
  });

  void interfaces.source.refresh({signal: ctx.signal});

  return () => subscription.unsubscribe();
}
```

The context completes `collection$` when it ends. You still unsubscribe your own subscription when your view goes away
(see [RxJS for plugin authors](/guides/rxjs)).

If you need the raw device replies, read `interfaces.source.replies`: `show` (live state), `sc` (saved configuration),
`ipoe`, `ipvc` (DSL devices only), `mode`, and the host-clock times `readAt` and `configReadAt`. Outside router mode
(for example in extender mode) the device has no IPoE or IPVC interfaces, so `ipoe` and `ipvc` are `{}`.

## Freshness

The two halves of the data are refreshed in different ways.

- **Live data** (`show interface`: link, status, addresses in use) is read when you call `refresh()`. With
  `refresh({maxAgeMs})` the host skips the read when the live data is younger than `maxAgeMs` milliseconds on the host
  clock. Without `maxAgeMs` every call reads. Calls that arrive while a read is running share it.
- **Saved configuration** (`show sc interface`, the description, the settings) is cached. A `refresh()` also asks the
  router for `show last-change`, and reads the configuration again only when that answer says the saved
  configuration changed.
- **Changes saved elsewhere** (the router's web page, another plugin, a command line) are noticed without a call of
  yours, as long as the host's data is in good shape: while at least one plugin subscribes to `collection$` or
  `source.replies$`, the host asks `show last-change` about every 5 seconds, and a changed answer makes it reread the
  configuration and emit new replies. The router updates that answer a few seconds after the save, so a change arrives
  about that long plus up to 5 seconds later. The poll never reads live data: call `refresh()` for that.
- **Polling starts after the first `refresh()`, and pauses after a failed read** (a failed poll, a failed
  configuration read, or an `apply()` that could not reach the router) until the next `refresh()` or `apply()`
  succeeds in reading everything. One network blip can therefore stop the changes arriving. A view that stays open for
  a long time should call `refresh()` from time to time, for example with `maxAgeMs` as described below.
- **Nothing is polled while no plugin subscribes.** When the last subscriber leaves, the host stops polling and the
  next `refresh()` reads everything again.
- Firmware that has no `show last-change` checksum cannot tell a changed configuration from an unchanged one. The host
  then reads everything on every `refresh()` and does not poll; changes saved elsewhere show up on your next
  `refresh()`.

A failed read rejects the `refresh()` call and keeps the last good replies. Pass `ctx.signal` (or your own signal) so
a call stops waiting when your view goes away: a read that was already sent is not cancelled for other callers.

For a widget that polls, set `maxAgeMs` a little below the poll period. A second widget that refreshes within that
time reuses the read instead of sending another one.

## Write

Change interfaces only through `source.apply()`. Build the queries with the entity's fields, and let the host do the
rest:

1. The host sends your queries and one `system configuration save` in a single request.
2. It checks every answer, the save included.
3. It reads everything again and publishes the new replies, so `collection` and `collection$` already show the result
   when `apply()` settles.

Writes without a save are not supported. The collection shows the **saved** configuration, so an unsaved write stays
invisible until a save, and `field.writeConfig(value)` compares `value` with the saved value: writing the saved value
back returns no queries, even if the running configuration differs. Do not send interface writes through
`ctx.device.rci`: the collection would not show them before a save, and nothing would check their answers. Drop any
`system configuration save` from the queries you pass; `apply()` adds its own.

```ts
import {InterfaceWriteError} from '@mndw/sdk';
import {createInterfaces} from '@mndw/sdk/interfaces';

const interfaces = createInterfaces(ctx);

export async function setDescription(name: string, description: string): Promise<string> {
  const entity = interfaces.collection?.get(name);

  if (entity === null || entity === undefined) {
    return 'There is no such interface.';
  }

  try {
    const result = await interfaces.source.apply(entity.description.writeConfig(description), {signal: ctx.signal});

    switch (result.kind) {
      case 'unchanged':
        return 'Nothing to change.';
      case 'written':
        return 'Saved.';
      case 'written-not-reread':
        return 'Saved. The new values could not be read back yet.';
    }
  } catch (error: unknown) {
    if (error instanceof InterfaceWriteError) {
      const paths = error.errors.map((failure) => failure.query.path).join(', ');

      return `The router refused: ${paths}.`;
    }

    throw error;
  }
}
```

`apply()` settles in one of the ways below. The first three are the ones every plugin must handle.

| Outcome | What happened | What your plugin does |
| --- | --- | --- |
| Resolves `{kind: 'written', replies}` | Writes and save succeeded, and the replies were read again. | Show the result. `collection` is already new. |
| Resolves `{kind: 'written-not-reread', error}` | Writes and save succeeded, but reading afterwards failed. | **Do not write again.** Show the change as saved and call `refresh()`, which reads everything. |
| Rejects with `InterfaceWriteError` | The router answered a write, or the save, with an error. It may have applied part of the request, even a change that is not saved. | Show `error.errors`: each entry has the failed `query` and the router's `errors` by path. `error.replies` holds the state read afterwards (the previous replies if that read failed; `null` if there are none). |
| Resolves `{kind: 'unchanged'}` | The queries were empty (for example the value equals the saved one). Nothing was sent. | Tell the user there was nothing to change. |
| Rejects with another error | The request did not reach the router, or the call was aborted. The outcome is unknown. | Call `refresh()` before you decide anything; the host reads everything on the next call. |

**Reread before retrying.** After any failure, take the entity from the new collection and build the queries again, and
never send the old array a second time. A repeated creation query can create a second interface, and a value that is
now already saved produces no query at all. Do not offer "undo" as a write of the old value either: if a change was
applied but not saved, the saved value has not changed, so that write is empty.

An `AbortSignal` passed to `apply()` only stops waiting; a request that was already sent is not rolled back.

## Drafts

To create an interface that the router does not have yet, add a draft to the collection with
`collection.create(EntityClass, {parent, index})` (for example a VLAN). The creation queries do not carry field values: build them with
`draft.lifecycle.makeCreationQueries()`, add the writes of the fields you want to set (`draft.description.writeConfig(...)`
and so on; a draft has no saved values, so any non-default value produces queries), and send everything in one
`apply()`, creation queries first. A draft has `isDraft === true`, appears in `collection.entities` and in iteration, but not in
`collection.get()` or `collection.deviceEntities`.

```ts
import {VlanEntity} from '@rci-tools/interfaces';
import {createInterfaces} from '@mndw/sdk/interfaces';

const interfaces = createInterfaces(ctx);

export async function addVlan(parentName: string, index: number, description: string): Promise<void> {
  const collection = interfaces.collection;
  const parent = collection?.get(parentName);

  if (collection === null || parent === null || parent === undefined) {
    return;
  }

  const draft = collection.create(VlanEntity, {parent, index});

  try {
    await interfaces.source.apply(
      [...draft.lifecycle.makeCreationQueries(), ...draft.description.writeConfig(description)],
      {signal: ctx.signal},
    );
  } finally {
    // After the request the collection has been replaced; the draft is of no use any more.
    if (interfaces.collection === collection) {
      collection.discard(draft);
    }
  }
}
```

Never use a draft after you sent its queries: the new interface appears as a normal entity in the next collection. If
the request was not sent or was rejected and the collection is still the current one, remove the draft with
`collection.discard(draft)`; it throws for an entity that was read from the router. See the package README for the
parameters each class takes.

## Test

`createTestPluginContext` from `@mndw/sdk/testing` fakes `ctx.device.interfaces`. Give it replies, and read the calls
your plugin made:

```ts
import {createInterfaces} from '@mndw/sdk/interfaces';
import {type TestPluginContext, createTestInterfaceReplies, createTestPluginContext} from '@mndw/sdk/testing';

const replies = createTestInterfaceReplies({
  show: {'GigabitEthernet1/0': {id: 'GigabitEthernet1/0', label: '0', type: 'Port'}},
  sc: {'GigabitEthernet1/0': {description: 'Office'}},
});
const fixture: TestPluginContext = createTestPluginContext({
  device: {
    interfaces: {
      replies,
      // Plays the router: the write succeeded and the re-read came back with the new description.
      apply: () => {
        const next = createTestInterfaceReplies({
          show: replies.show,
          sc: {'GigabitEthernet1/0': {description: 'Lab'}},
        });

        fixture.interfaces.setReplies(next);

        return {kind: 'written', replies: next};
      },
    },
  },
});
const {collection, source} = createInterfaces(fixture.context);

await source.refresh({maxAgeMs: 1_000});

const port = collection?.get('GigabitEthernet1/0');

if (port !== null && port !== undefined) {
  await source.apply(port.description.writeConfig('Lab'));
}

fixture.interfaces.applyCalls; // one entry: the queries your plugin sent
fixture.interfaces.refreshCalls; // [{maxAgeMs: 1000}]
fixture.unmount();
```

- `createTestInterfaceReplies({show, sc, ...})` freezes the replies like the host does, so a plugin that changes them
  fails in the test too. `mode` defaults to `router`.
- `fixture.interfaces.setReplies(...)` makes new replies current and emits them on `collection$`, like a read of the
  host.
- Without `replies`, `refresh()` rejects until you call `setReplies()`. Without `apply`, a non-empty `apply()` rejects
  with an error; an empty one resolves `unchanged` and is not recorded in `applyCalls`.
- The fake answers `refresh()` with the current replies and only records `maxAgeMs`; it has no clock.
- To test a refusal, make the `apply` option throw `new InterfaceWriteError(failures, replies)`.

## Older hosts

`@mndw/sdk/interfaces` and `ctx.device.interfaces` need a host that provides `@rci-tools/interfaces`. An older host does
not, and the plugin does not run there:

- The host's version check never blocks a plugin. At install time and at load time it only warns when the plugin was
  built for a different SDK or shared-dependency version; the plugin still loads.
- The failure comes from the missing package. A plugin that imports `@mndw/sdk/interfaces` also imports
  `@rci-tools/interfaces`, which an older host cannot resolve, so the plugin fails to load and the host reports it as a
  plugin that failed to load.
- A plugin that does not import `@mndw/sdk/interfaces` is not affected. If it reads `ctx.device.interfaces` anyway, the
  member is missing on an older host.

Install such a plugin only on a host that is at least as new as the SDK it was built with.
