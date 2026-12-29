# Runtime route ownership

This document records route ownership. Paths are public protocol surface; implementation details stay
inside their owning runtime.

| Route | Production owner | Development owner | Responsibility |
| --- | --- | --- | --- |
| `/api/**` | `mndwd` | Vite proxy to `mndwd` | Management, diagnostics, palette, and plugin HTTP dispatch |
| `/api/plugins/<name>/**` | `mndwd` dispatch | `mndwd` through Vite proxy | Approved/enabled plugin backend endpoints |
| `/api/mgmt/**` | `mndwd` | `mndwd` through Vite proxy | Upload, approval, lifecycle, opkg, and management reads |
| `/api/mgmt/repository`, `/api/mgmt/repository/**` | `mndwd` | `mndwd` through Vite proxy | Repository status, settings, refresh, catalog, and install |
| `/api/mndw/**` | `mndwd` | `mndwd` through Vite proxy | Device access and persistent RCI-session APIs |
| `/ws/**` | `mndwd` | Vite proxy to `mndwd` | WebSocket plugin backend proxy |
| `/plugins/<name>/**` | `mndwd` static frontend | Vite plugin static middleware | Builtin plugin assets |
| `/user-plugins/<name>/**` | `mndwd` static alias | Vite plugin static middleware | Approved user-plugin assets |
| `/shared/<bundle>@<version>.js` | `mndwd` static frontend | Vite shared-bundle middleware | Host-provided shared JavaScript bundles and import-map targets |
| `/rci/**` | `mndwd` in-process device proxy | Vite device proxy | Network-device RCI API; transparent paths, headers, and responses; request bodies bounded |
| `/ci/**` | `mndwd` in-process device proxy | Not proxied or exposed by Vite | Network-device CI API; transparent paths, headers, and responses; request bodies bounded |
| `/auth/**` | `mndwd` in-process device proxy | Vite device proxy | Network-device authentication API and session validation upstream; request bodies bounded |

## Hosted backend routes

A hosted backend is a `service` backend whose `backend.runtime` is `embedded-lua` or `native-guest`. `mndwd`
owns the browser route and the plugin host owns dispatch inside the plugin. The two are joined by one private
Unix socket per plugin (`backend.sock`); the gateway opens it for each HTTP request and each WebSocket.

- `/api/plugins/<name>/<path>` becomes a request on that socket with the same path and method, and the query
  string unchanged.
- `/ws/plugins/<name>/<path>` becomes a WebSocket to the same path. `mndwd` chooses one subprotocol from the
  manifest route's list and the browser's offer, and sends only that one.
- The path must be a declared manifest route, exactly: there is no prefix matching and no extra segment.
  Empty, `.`, `..` and escaped segments, a backslash, `?` or `#` are refused before route lookup, and so is a
  first segment of `_mndw`, so a plugin cannot claim the host's own paths.
- The gateway forwards only these request headers: `Accept`, `Content-Type`, `Content-Length`,
  `If-None-Match`, `If-Modified-Since`, `Range`, `User-Agent`, plus `X-Mndw-Plugin-Id` and `X-Mndw-Route-Id`.
- A 3xx answer on an HTTP route goes to the browser as it is; the gateway does not follow redirects.

### Refusals from mndwd

The gateway answers these itself, with the JSON error body
(`{"error":{"code":...,"message":...}}` and `X-Mndw-Error: 1`):

| Status | Code | When |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | The path is not canonical (above); a WebSocket request carries a body; no offered subprotocol is allowed. |
| 401 | `UNAUTHORIZED` | A private route is called without a valid device session. |
| 403 | `UNAUTHORIZED` | A WebSocket request has an `Origin` that is malformed or does not match the request's `Host`. |
| 403 | `NOT_APPROVED`, `DISABLED` | The plugin is not approved, or is not enabled. |
| 403 | `CSRF_REQUIRED` | A private HTTP route, method other than `GET` or `HEAD`, without a CSRF header. |
| 404 | `ROUTE_NOT_FOUND` | No plugin, no backend, or no declared route matches. |
| 408 | `REQUEST_TIMEOUT` | The request body did not arrive within the body read timeout (15 seconds by default). |
| 413 | `BACKEND_BODY_TOO_LARGE` | The body is over the route or daemon limit (see below). |
| 502 | `BAD_GATEWAY` | The host socket cannot be reached, or its answer is not a usable HTTP response. |
| 503 | `BACKEND_MAINTENANCE` | Platform maintenance, or the plugin's traffic is gated. `Retry-After: 2`. |
| 503 | `BACKEND_BLOCKED` | An activation prerequisite is not met. |
| 503 | `BACKEND_INCOMPATIBLE` | The plugin's protocol version or host service version is not supported. |
| 503 | `BACKEND_STARTING` | The plugin host is starting or in backoff. `Retry-After`, when present, gives the seconds. |
| 503 | `BACKEND_UNAVAILABLE` | The plugin has no running host, or the host has no socket. |
| 503 | `SERVER_BUSY` | The daemon is already reading 16 request bodies. `Retry-After: 1`. |

A method, path or transport that no declared route matches is 404 `ROUTE_NOT_FOUND`; the gateway does not
answer 405 for a declared path.

The ordering is deliberate: authentication runs before mndwd says a private route is missing, so an
unauthenticated caller is never told whether a route exists.

For a WebSocket request the same state refusals are close codes 4001-4008, with the error code as the
reason: 4001 not approved, 4002 disabled, 4003 starting, 4004 unavailable, 4005 incompatible, 4006
maintenance, 4007 blocked, 4008 bad gateway. 4009 `BACKEND_BUSY` is reserved and not sent yet. The upgrade is
accepted first and then closed, so the browser sees a close frame rather than an HTTP error.

### Refusals from the plugin host

Once the gateway has a connection, the plugin host can answer with its own status. The gateway copies that
status and body, and its response headers except the hop-by-hop, CORS, `Set-Cookie`, `Content-Length` and
error-marker headers it filters. These answers come from the host's HTTP server as plain text, not as the
JSON error body:

| Status | When |
| --- | --- |
| 400 | The body could not be read. |
| 404 | The host has no route for the path. |
| 405 | The path has a route for another method; `Allow` lists the allowed methods. |
| 413 | The body is over the route's `maxBodyBytes`, or over the host's 1 MiB default. |
| 503 | The host is stopping or not ready; its descriptor limit is reached; or the body does not fit in the plugin budget. |
| 504 | The plugin did not answer within the request timeout (30 seconds by default). |

A plugin can also refuse a WebSocket before the upgrade. The browser then gets an HTTP status and a short
JSON body (`{"error": "..."}`), not a close frame. The host allows 400, 401, 403, 404, 409, 429 and 503; any
other status becomes 503, and no decision within 5 seconds becomes 503. The gateway copies that status,
`Content-Type`, `Retry-After` and body. A dial that fails with no HTTP answer at all is accepted and closed
with 4008 `BAD_GATEWAY`.

### WebSocket close codes

A browser close frame can carry a code and a reason. The browser and the plugin both read the code. 1005 is
reported when a close frame arrives without a code, and 1006 when the connection ends without a close frame;
neither is sent in a close frame.

| Code | Sent by | When |
| --- | --- | --- |
| 1006 | nobody (reported) | A peer reports it when the connection ended without a close frame. |
| 1008 | the plugin only | The plugin chose a policy-violation close; the host passes the code and reason to the browser. |
| 1009 | `mndwd` | A browser message is over the route's `maxMessageBytes`; see below. |
| 1011 | `mndwd` or the plugin | The plugin failed: a `native-guest` process exited or crashed, a handler raised an error, or no handler was available. |
| 1012 | `mndwd` | A planned stop; see below. The reason is `mndw updating`. |
| 1013 | `mndwd` | The plugin's budget or a socket queue was exceeded; see below. |
| 4001-4008 | the gateway | An admission refusal before the plugin; the reason is the error code (above). |

The plugin may also close with a code of its own choosing; the host passes that code and reason to the
browser. The rows above give the codes `mndwd` sends on its own.

- 1009: `maxMessageBytes` defaults to 64 KiB and is at most 4,194,240 bytes (4 MiB less the 64-byte cost of
  one message). The close happens even while the browser is still sending.
- 1011: when the host connection drops without a close frame, the gateway sends 1011 to the browser.
- 1013: a browser message that does not fit the 4 MiB budget; a plugin message when its socket queue holds
  256 KiB or more, or when the budget is exhausted; a plugin message over the 4 MiB frame ceiling.

The host counts the two 1013 causes separately as `websocket_1013_queue` and `websocket_1013_budget` in its
`/_mndw/diagnostics` counters.

These paths end a browser socket with 1012:

- Any exclusive plugin operation: stop, restart, update, install or delete, including a reconcile removal.
  The daemon closes the plugin's browser sockets before the operation starts.
- Platform maintenance, including a package update, and daemon shutdown. Every plugin socket is closed.
- A connection that is admitted just as the plugin's traffic gate closes.
- The host's own stop, when something other than a supervised stop stops it: TERM sent to the host, or the
  end of a development run. The host closes its sockets with 1012 and refuses new openings with 503. In a
  supervised stop the daemon has already sent 1012.

A `native-guest` backend that exits on its own is not a planned stop. The host closes its sockets with 1011,
and the supervisor treats the exit as a failure and retries the plugin.

### Event socket close codes

`/ws/events` is the host's own event stream, not a plugin route. It has its own application close codes, outside
the 4001-4009 range above. The reason repeats the name. Its message protocol — the hello frame, `subscribe`, `replay` and
`history` requests — lives in `contracts/events/README.md`.

| Code | Reason | When |
| --- | --- | --- |
| 4100 | `SUBSCRIBER_LIMIT` | The socket exceeded its subscriber pool: more than eight browser subscriptions globally, or more than two backend subscriptions for one plugin. The daemon closes it on the `subscribe` message that did not fit. The host shows that live updates are unavailable and retries with a growing delay (2 s, up to 30 s). |
| 4101 | `SESSION_ENDED` | The device session of the socket has ended. |
| 4102 | `SUBSCRIBER_OVERFLOW` | The subscriber's 64-event live queue filled. Backend clients and the host reconnect; replay recovers retained events after the last delivered event. |

The session is checked at the upgrade and then again about every 30 seconds with the cookie the socket was
opened with, through the same cached device check as every other request. When the device refuses it, the socket
closes with 4101. So a session that ended anywhere (it expired on the device, was ended in the device's own web
interface or by another client) closes its event sockets within about a minute: one interval, plus the time the
daemon trusts a positive answer. A logout through the daemon (`DELETE /auth` on the device proxy) closes them at
once and makes the daemon ask the device again. A device that cannot be reached does not end the session: the
socket stays and the next check asks again. With `--dev` the daemon accepts every session, so nothing closes
there.

### Request bodies and Content-Length

- The gateway reads the whole request body before the host sees it. A body with a known length over the
  limit is refused at once; a chunked body is read until the limit and refused then. Either answer is 413
  `BACKEND_BODY_TOO_LARGE` with `Connection: close`.
- The limit is the route's `maxBodyBytes` when it is lower than the daemon's `--max-request-bytes` (1 MiB by
  default). A route cannot declare more than 1 MiB.
- The gateway then sends the buffered body upstream with an exact `Content-Length`, so the host never sees
  chunked input. The host applies the same manifest limit itself, or 1 MiB when the route has none. When the
  daemon's limit is higher than 1 MiB, the host can refuse a body the gateway accepted; the browser then gets
  the host's plain 413.
- A request body is held against the plugin's 4 MiB budget while the plugin handles it. If it does not fit,
  the host answers 503 and the plugin never sees the request.
- On the way back, the gateway drops the host's `Content-Length`, `Transfer-Encoding`, `Connection`, CORS
  and `Set-Cookie` headers, writes the body, and lets the HTTP server choose the framing. It always sets
  `Cache-Control: no-store`. A failure after the host's response has started aborts the browser connection;
  the gateway does not write a JSON error over it.
- A WebSocket request must have no body. One with a non-zero `Content-Length` is refused with 400
  `BAD_REQUEST` and `Connection: close`.

## Listener and upstream targets

Production listener and upstream facts:

- `mndwd` owns one browser-facing LAN listener for static files, device proxy,
  API, and WebSocket routes. Front-door mode is enabled by `--frontend-dir`.
- The default front-door port is `1189`. `mndwd` attempts the persisted port first,
  then the migration seed, then `1189`, followed by the remaining ports in
  `1190..1289` ascending.
- The selected port is atomically persisted in
  `/opt/var/lib/mndw/frontend-port`. During one upgrade handoff,
  `/opt/var/lib/mndw/lighttpd-port` is a migration seed and is removed after a
  successful front-door start. `lighttpd-port-policy` is retired.
- `--frontend-listen` defaults to `0.0.0.0`, intentionally binding IPv4 only
  for parity with the former device listener. IPv6 serving is out of scope.
- `S70mndwd` discovers the network device's HTTP `/auth` listener from local TCP
  listeners and its `WWW-Authenticate: x-ndw2-interactive` /
  `x-ndw4-interactive` challenge; it passes the matching URL to mndwd for
  session validation and device proxying.
- `MNDW_DEVICE_PORT` in `/opt/etc/mndw.conf` overrides discovery when a device
  exposes multiple matching listeners. Discovery fails closed when no matching
  listener or more than one matching listener is found.
- Standalone mndwd's device session-validation upstream still defaults to
  `http://127.0.0.1:80`; the package init script supplies the discovered device URL.

The mndw package no longer depends on or configures lighttpd. On upgrade,
`postinst` removes stale mndw-owned lighttpd runtime artifacts, prints the
one-time removal notice only for the old `mndw` ownership marker, and starts
the new front door. A failed restart retains `lighttpd-port` for retry.

Development proxy targets are configured by `frontend/host/vite.config.ts`:
`/api` and `/ws` use `MNDW_DAEMON` (default `http://127.0.0.1:9090`), while
`/rci` and `/auth` use `MNDW_HOST_DEVICE`. Set `MNDW_HOST_DEVICE` to a full
device URL, for example `http://192.168.1.1`, not a bare IP address.

Ownership rules:

- `mndwd` owns every production browser-facing route, including static files,
  device proxy, `/api`, and `/ws`; it does not define plugin capability state
  outside its manifest-derived registry.
- The host owns browser loading and development proxies; it does not become an
  authority for daemon state.
- Plugin packages own their declared backend payloads and static assets, not
  generic route or approval policy.
- Shared bundle URLs use `/shared/<bundle>@<version>.js`; the bundle and version
  table comes from `frontend/sdk-internal/src/shared-dependencies.ts` and is mirrored to
  `contracts/protocol/shared-deps.json`.
