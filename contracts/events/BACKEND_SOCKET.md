# Backend event socket

Service backends that declare one or more `events:` capabilities connect to the Unix socket in
`MNDW_EVENTS_SOCKET` and speak the `/ws/events` JSON text-frame protocol. The socket is private to one plugin. No browser
Origin or device login session is used on this Unix socket.

## Grants and subscriptions

The daemon intersects each requested topic filter with the plugin's declared event grants. A capability such as
`events:wan,wifi` grants both comma-separated topic roots. A topic prefix matches that topic and descendants at dot
boundaries. `*` requests all topics; the daemon narrows it to the granted prefixes.

```json
{"type":"subscribe","topics":["mws","auth"]}
```

An empty `topics` list unsubscribes. For the first accepted nonempty subscription, the daemon sends `hello` with
`ringSize`, the effective `topics`, and any requested prefixes with no overlap in `dropped`:

```json
{"type":"hello","ringSize":1024,"topics":["mws"],"dropped":["auth"]}
```

When no prefixes were dropped, `hello` omits `dropped`. Before the first `hello`, an empty `subscribe` or `unsubscribe`
gets no answer because no subscription has been accepted yet. After `hello`, `unsubscribe` is answered with a `subscribed`
frame whose `topics` and `dropped` fields are both empty lists.

If a nonempty request has no granted topics, the daemon sends the `TOPIC_NOT_GRANTED` error frame. The socket stays open
and an existing subscription stays in place. The error frame shape is pinned by
[`fixtures/error.golden.json`](fixtures/error.golden.json).

```json
{"type":"error","code":"TOPIC_NOT_GRANTED","message":"requested topics are not granted"}
```

Later accepted `subscribe` messages receive a `subscribed` frame with the same `topics` and `dropped` fields. `replay` and
`history` are always narrowed to the effective subscription, including after a partial grant.

Clients skip unknown frame types and fields. This lets the daemon add optional protocol details while older clients keep
reading known frames.

## Replay and delivery

The daemon keeps the newest 1024 events. Each subscriber has a 64-event live queue. When it fills, the daemon closes that
subscription with code `4102` (`SUBSCRIBER_OVERFLOW`); reconnect and replay after the last delivered event to recover
retained events. Replay uses pages of up to 500 events and returns `hasMore` while another page is available.

If the cursor is no longer in the ring, or the daemon restarted, replay answers `CURSOR_EXPIRED`. The backend should clear
its cursor, resume live delivery, and read current state again because events may be missing.

## Subscriber budget

Browser subscriptions retain their existing global limit of eight. Backend subscriptions use a separate pool, with at
most two connections per plugin. These pools do not consume slots from each other; eight supervised plugins can use all
16 backend slots at once. A browser over its limit or a plugin's third backend connection is closed with code `4100` and
reason `SUBSCRIBER_LIMIT`.

The event socket close codes are listed in [`routing.md`](../routing.md).
