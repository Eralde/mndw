# Backend event socket

Every enabled service backend receives the Unix socket in `MNDW_EVENTS_SOCKET` and speaks the `/ws/events` JSON
text-frame protocol in mndw 0.9. The socket is private to one plugin. The `events:` capability grants subscription
access to its declared topics; it is not required to publish. This applies to every service runtime, including hosted
Lua, Nim, C, and C++ services, whose plugin host receives the socket path. Page-only plugins and `exec` backends have
no service process or event socket. No browser Origin or device login session is used on this Unix socket.

## Publish a notice (mndw 0.9)

An enabled service backend may publish a human-readable notice through this socket, with or without an `events:`
capability. The daemon associates the socket with one plugin and supplies both `plugin` and `label`; clients must not
send either field.
The `label` is the plugin's localized manifest label for `i18n.defaultLocale`, falling back to manifest `label`, so
event identity is stable across readers with different languages. mndwd removes characters refused by the text rules,
truncates the remainder to 160 whole Unicode code points, and uses the plugin ID, truncated to 160 code points, if
nothing remains. A subscription without an `events:` grant gets `not_permitted`. Host-runtime plugins can also
publish through the host service `events`.
Page-only plugins and `exec` backends cannot publish.

```json
{"type":"publish","notice":{"key":"backup.failed","level":"error","text":"Backup failed: disk not found","texts":{"en":"Backup failed: disk not found","ru":"Копия не сохранена: диск не найден"}}}
```

`key` is 1–64 lowercase ASCII characters: it starts with a letter, then contains lowercase letters or digits, with
optional single `.`, `_`, or `-` separators between nonempty alphanumeric segments. `level` is `info`, `warning`, or
`error`. `texts` keys are lowercase tags made from a 2–8-letter language subtag and optional hyphen-separated 1–8
character alphanumeric subtags; unknown keys are accepted and ignored by readers without a matching locale.

**Author limit:** `text` and each translation: up to 240 characters; the whole notice: up to 4 KiB.

Optional `texts` maps language tags such as `en`, `ru`, and `pt-br` to translations; readers ignore unknown tags and
show `text` when they have no translation. TypeScript counts spread string code points and Go counts UTF-8 runes, so
both count a supplementary character such as an emoji as one. `text`, `label`, and each translation reject C0/C1
controls, line separators (U+2028, U+2029), and bidi embeddings, overrides, and isolates (U+202A–U+202E,
U+2066–U+2069); CR and LF are refused. ZWJ, ZWNJ, LRM, and RLM remain allowed.
Invalid UTF-8 bytes and JSON lone-surrogate escapes become U+FFFD before validation; stored event text is valid UTF-8.

An accepted notice is answered with:

```json
{"type":"published"}
```

At first start, the backend may start before its event socket is ready; retry the connection.

mndwd accepts at most 10 notices per plugin per minute. A request over that limit gets `limit`; a malformed message,
invalid notice, or client-supplied `plugin` or `label` gets `bad_request`. Both use the existing error frame shape.
An invalid notice gets a short message naming the field and rule; malformed frames and other message types keep their
existing error messages.
The socket answers an in-flight publish with `closed` when shutdown has started; the notice was not published. The
error shape is pinned by [`fixtures/error-closed.golden.json`](fixtures/error-closed.golden.json).
The error fixtures are [error-publish-limit.golden.json](fixtures/error-publish-limit.golden.json),
[error-publish-invalid-message.golden.json](fixtures/error-publish-invalid-message.golden.json),
[error-closed.golden.json](fixtures/error-closed.golden.json), and
[error-cursor-expired.golden.json](fixtures/error-cursor-expired.golden.json).

A daemon that has the socket but predates publish answers with
`{"type":"error","code":"bad_request","message":"unsupported message type \"publish\""}` and keeps the
socket open. mndw 0.9 includes publish; no host-runtime service is excluded by its runtime.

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

If a nonempty request has no granted topics, the daemon sends the `not_permitted` error frame. The socket stays open
and an existing subscription stays in place. The error frame shape is pinned by
[`fixtures/error.golden.json`](fixtures/error.golden.json).

```json
{"type":"error","code":"not_permitted","message":"requested topics are not granted"}
```

Later accepted `subscribe` messages receive a `subscribed` frame with the same `topics` and `dropped` fields. `replay` and
`history` are always narrowed to the effective subscription, including after a partial grant.

Clients skip unknown frame types and fields. This lets the daemon add optional protocol details while older clients keep
reading known frames.

## Replay and delivery

The daemon keeps the newest 1024 events. Each subscriber has a 64-event live queue. When it fills, the daemon closes that
subscription with code `4102` (`SUBSCRIBER_OVERFLOW`); reconnect and replay after the last delivered event to recover
retained events. Replay uses pages of up to 500 events and returns `hasMore` while another page is available.
A replay with an empty `after` returns the complete retained ring, oldest first; the event service of the plugin host relies on it.

If the cursor is no longer in the ring, or the daemon restarted, replay answers `cursor_expired`. The backend should clear
its cursor, resume live delivery, and read current state again because events may be missing. The response is pinned by
[`fixtures/error-cursor-expired.golden.json`](fixtures/error-cursor-expired.golden.json).

## Subscriber budget

Browser subscriptions retain their existing global limit of eight. Backend subscriptions use a separate pool, with at
most two subscribed connections per plugin. Each plugin may hold at most eight open event socket connections, including
connections without a subscription. These pools do not consume slots from each other; eight supervised plugins can use
all 16 backend subscription slots at once. A browser over its limit, a plugin's third subscribed connection, or its ninth
open event socket connection is closed with code `4100` and reason `SUBSCRIBER_LIMIT`.

The event socket close codes are listed in [`routing.md`](../routing.md).
