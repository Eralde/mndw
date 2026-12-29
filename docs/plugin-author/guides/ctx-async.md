# Async shapes in the plugin context

The plugin context hands you three kinds of asynchronous things, and one rule decides which one you get. Read this
page when you wonder why `theme$` is an Observable, `storage.get()` is a Promise, and a callback you give the host may
return either.

## The rule

1. **A value that changes, or events: an Observable.** It is named `x$`, the host completes it on unmount, and when a
   current value exists there is a synchronous getter `x` next to it (`theme` and `theme$`, `locale` and `locale$`).
2. **One request and one result: a Promise.** Where the host can cancel the work, the call takes an optional
   `{signal}`.
3. **Lifetime: an `AbortSignal`.** `ctx.signal` aborts when the context ends.
4. **The result of a function the host calls: a `MaybeAsync<T>`.** Return the value, a Promise of it, or an
   Observable whose first value is the answer. You never convert a shape to satisfy mndw.
5. **Passed through as they are:** `ctx.device.rci.execute()`, `queue()` and the background-process handles keep the
   shapes and names of rci-tools, and the host does not end them on unmount. `query()` is the same read in the shape
   of clause 2. Browser objects such as `Response` and `WebSocket` are passed through the same way.
6. **Never two shapes for one host member.** There is no `get$()` next to `get()`.

Clauses 1 to 3 and 5 are about what the host gives you. Clause 4 is about what you give back, and it is the only place
where one position accepts more than one shape.

## Which shape is it

| Member | Shape | Ends with the context |
| --- | --- | --- |
| `ctx.signal` | `AbortSignal` | it is the lifetime |
| `ctx.appearance.theme$`, `palette$`; `ctx.i18n.locale$` | Observable, current value on subscribe; getters `theme`, `palette`, `locale` | yes, completes |
| `ctx.pageRoute.childPath$` | Observable, current value on subscribe | yes, completes |
| `ctx.pageRoute.navigate()` | `Promise<void>` | rejects after the context ends |
| `ctx.navigation.href()`, `navigate()` | synchronous value (`string \| undefined`, `boolean`) | no-op afterwards |
| `ctx.navigation.guard()` (pages only) | synchronous; returns a function that removes the guard | removed |
| `ctx.telemetry.gathering$`; `ctx.events.select$()`, `resync$` | Observable | yes, completes |
| `ctx.telemetry.fetchProjected()` | Promise, optional `{signal}` | no: pass a signal |
| `ctx.storage.instance` and `shared`: `get`, `set`, `delete`, `keys` | Promise; `get` can reject too; `shared` rejects with `PluginStorageError`, `instance` can reject with the browser's error | no |
| `ctx.device.rci.query()` | Promise, optional `{signal}` | no: pass a signal |
| `ctx.device.rci.queue()`, `execute()` | cold Observable with one value | no: you unsubscribe |
| `ctx.device.rci.initBackgroundProcess()`, `queueBackgroundProcess()` | handle with `data$`, `result$`, `done$`, `state$`, `start()`, `abort()`, `destroy()` | no: you own it |
| `ctx.device.interfaces.replies`; `replies$` | getter (`InterfaceReplies \| null`); Observable, current value on subscribe, never errors | `replies$` completes; `replies` keeps its last value |
| `ctx.device.interfaces.refresh()`, `apply()` | Promise, optional `{signal}`; both reject after the context ends | no: pass a signal |
| `ctx.backend.fetch()`, `call()`, `status()` | Promise, optional `{signal}` | no: pass a signal |
| `ctx.backend.socket()` | a browser `WebSocket` | no: you close it |
| `ctx.overlay.confirm()` | `Promise<boolean>` | resolves `false` when the context ends |
| `ctx.overlay.open()`, `createLayer()` | synchronous handle; `layer.closed` is a Promise, `layer.signal` an `AbortSignal` | closed by the host |
| `ctx.toast.show()` and shortcuts | synchronous handle with `dismiss()` | action toasts are dismissed |
| `ctx.timers.createTicker()` | handle with a `tick$` Observable | yes, destroyed |
| `ctx.timers.createRefreshLoop()` | handle; callbacks `load(signal)`, `onSuccess`, `onError` | yes, stopped |

## Functions you give to the host

When the host calls a function of yours and needs an answer, the answer is a `MaybeAsync<T>`:

| You return | The host does |
| --- | --- |
| a plain value | uses it at once |
| something with a `then` method | waits for it; a rejection is an error |
| something with a `subscribe` method | takes the first value as the answer, then unsubscribes; an error is an error; completing without a value means "no answer" |
| nothing, because the function throws | treats it as an error |

Leave guards are the first such function: `canLeave` of `ctx.navigation.guard()` returns a `MaybeAsync<boolean>`. See
[Asking before the user leaves a page](/guides/leaving-a-page).

When the host drops the question, for example because the user chose another destination, it aborts the `signal` it
gave you, unsubscribes from your Observable and ignores a later answer. A cold pipe is torn down without any code of
yours.

Both of these are valid answers to a question that expects a boolean:

```ts
import {map} from 'rxjs';
import type {MaybeAsync} from '@mndw/sdk';

export function askWithPromise(): MaybeAsync<boolean> {
  return ctx.overlay.confirm({title: 'Discard the changes?'});
}

export function askWithObservable(): MaybeAsync<boolean> {
  return ctx.device.rci.queue({path: 'show.version'}).pipe(map(() => true));
}
```

`MaybeAsync<T>` is meant for answers where `T` itself is not a Promise or an Observable.

## Two notes for RxJS code

RxJS operators take a Promise wherever they take an Observable, so a backend call inside a pipe needs no `from()`:

```ts
import {switchMap} from 'rxjs';

export const nodes$ = ctx.i18n.locale$.pipe(switchMap(() => ctx.backend.call('nodes')));
```

Starting time differs. `defer(() => ctx.backend.call('nodes'))` makes the request when someone subscribes, and again
for each new subscriber. `from(ctx.backend.call('nodes'))` has already made the request when it is built, and every
subscriber shares that one Promise. Pick `defer` when the work should start with the subscription.

See [RxJS for plugin authors](/guides/rxjs) for subscribing, unsubscribing and choosing operators.
