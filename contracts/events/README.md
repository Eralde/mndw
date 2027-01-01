# Event socket contract

`GET /ws/events` is the daemon's unified event stream for the host. The socket is session-authenticated and
Origin-checked by the route owner; messages are JSON text frames. Application close codes are 4100
`SUBSCRIBER_LIMIT`, 4101 `SESSION_ENDED`, and 4102 `SUBSCRIBER_OVERFLOW`, documented in [`routing.md`](../routing.md).

Backend topic grants, subscription negotiation, and subscriber budgets are documented in
[`BACKEND_SOCKET.md`](BACKEND_SOCKET.md).

## Server messages

### hello

```json
{"type": "hello", "ringSize": 1024}
```

Sent once, after the first `subscribe` the daemon keeps, and before any other frame of an accepted socket. A
socket refused at the subscriber limit gets the 4100 close and no hello, so a client may take the hello as proof
that the daemon holds its subscription. The exact shape is pinned by
[`fixtures/hello.golden.json`](fixtures/hello.golden.json).

| Field | Meaning |
| --- | --- |
| `ringSize` | How many events the daemon retains; no history answer is longer. |

### event

```json
{"type": "event", "event": {"id": "…", "ts": 0, "topic": "…", "source": "…", "payload": {…}}}
```

The event envelope matches [`events.schema.json`](events.schema.json). The daemon sends only events matching
the socket's current subscription after the `subscribe` message that installed it.

### replay

```json
{"type": "replay", "events": [ … ], "hasMore": false}
```

The answer to a `replay` request. `events` are retained events after the requested cursor that match the
current subscription, in publication order, at most `limit` per answer. `hasMore` is true when the retained
history continues past the last returned event.

### history

```json
{"type": "history", "id": 7, "events": [ … ]}
```

The answer to the `history` request with the same `id`: the newest retained events of the requested topics that
the socket is subscribed to, oldest first. Live events already queued for the socket when the answer was cut are
written before it, so a client that holds live events while a request is outstanding can drop the ones the
answer repeats and has neither a hole nor a duplicate.

### error

```json
{"type": "error", "code": "cursor_expired", "message": "replay cursor is no longer retained"}
```

`cursor_expired` means the requested cursor fell out of the ring; the client cannot catch up and should resync.
A message that cannot be used gets `bad_request`. A `not_permitted` response means no requested topic is granted;
`limit` means the per-plugin notice rate was reached, and `closed` means the socket began shutting down before a publish
was accepted. An error answering a `history` request carries
that request's `id`.

## Client messages

### subscribe

```json
{"type": "subscribe", "topics": ["net", "wan"]}
```

Replaces the socket's subscription. A topic is `*` or dot-separated `[a-z][a-z0-9_]*` parts; a prefix such as `mws`
matches every topic under it. An empty list unsubscribes. A `subscribe` alone delivers live events
only: the daemon never sends history unless the client asks for it.

### replay

```json
{"type": "replay", "after": "", "limit": 100}
```

Asks for retained events after `after` (an event id; empty means from the oldest retained event). `limit` is
optional; the daemon clamps it and answers with `replay` pages. The host uses it for reconnect catch-up by cursor.

### history

```json
{"type": "history", "id": 7, "topics": ["net"], "last": 200}
```

Asks for the newest `last` retained events of `topics`, answered in one `history` frame: there is no cursor and
no paging. `id` is chosen by the client and echoed in the answer, so several requests may be in flight. The
daemon serves only events the socket's own subscription covers (the intersection of `topics` and the current
`subscribe`), never more than live delivery would, and never more than the ring holds. A missing `id`, missing
or invalid `topics`, or a `last` below 1 is a `bad_request` error. A daemon that predates `history` answers
`unsupported message type "history"`; clients then treat the subscription as live-only.
