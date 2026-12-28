# Shell backend

Use an `exec` backend for short, request-scoped work: one declared command handles one HTTP request
and exits. For long-running processes, retained in-memory state, WebSockets, and other languages, see
[Choose a backend](/guides/backends).

On Windows, run backend development commands from WSL. See the [Windows setup guide](/guides/windows)
before continuing.

## Declare a route

Each exec route maps a unique UI-facing `id` to an HTTP method, a relative route `path`, and a
command file relative to the plugin root:

```json
{
  "backend": {
    "kind": "exec",
    "routes": [
      {
        "id": "hello",
        "transport": "http",
        "method": "GET",
        "path": "hello",
        "command": "backend/main.sh"
      }
    ]
  }
}
```

The daemon invokes the command for each request and expects a CGI-style response on stdout: headers,
a blank line, then the response body. Send JSON with a content type and valid JSON encoding. Prefer a
JSON serializer over string concatenation when values can contain quotes, backslashes, or newlines.
Write diagnostics to stderr, not stdout, and exit non-zero on command failure. The
[backend logs guide](/guides/backend-logs#exec-routes) says what happens to that text. Keep the script
executable in the source tree; the packer stages declared commands as executable files.

An exec command must not leave a background process holding stdout or stderr open: after the command exits,
the daemon waits up to 2 seconds for the rest of the output, sends what it has, and writes a warning to the
daemon log. Start background work with `>/dev/null 2>&1 &` to answer at once.

```sh
#!/bin/sh
printf 'Content-Type: application/json\r\n\r\n'
printf '{"message":"hello from hello-widget"}\n'
```

That is the actual endpoint in the [Hello widget](https://github.com/Eralde/mndw/blob/master/plugins/examples/hello-widget/backend/main.sh).
Its UI uses the route id with the typed client:

```ts
const payload = await ctx.backend.call<{message: string}>('hello', {as: 'json', signal: ctx.signal});
console.info(payload.message);
```

`call()` decodes JSON and turns platform errors and non-OK plugin responses into `BackendError`; its
`message`, `code`, `id`, `status`, `retryable`, and `details` fields describe the failure. `fetch()` also
throws `BackendError` for platform errors, but returns the plugin's raw response, including its own
non-OK responses. The daemon marks platform errors with `X-Mndw-Error: 1`; plugin backends may return any
JSON, including an `error.code` object, without being mistaken for a platform error. A declared ID can
still become unavailable after the UI loads. Use `fetch()` when the plugin needs raw headers, exact
status/body handling, or a streaming body; otherwise prefer `call()`. Session access is the default;
public HTTP routes are limited to `GET` and `HEAD`, and public access does not bypass backend approval.
GET and HEAD requests that include a body are rejected with `400 BAD_REQUEST`.

## Undo changes on deletion

An `exec` backend has no shutdown hook. To undo device settings that the plugin made, declare `backend.removeCommand`: a
script that mndw runs once when the plugin is deleted. See [Removal script](/guides/removal-script).

## Troubleshooting

- A `BACKEND_NOT_DECLARED` error means the manifest has no `backend` field; route ID errors usually mean the UI ID and manifest `id` differ, so call the ID, not the URL path.
- Approval/disabled errors are daemon state, not malformed JSON. Check plugin approval and whether
  the route is enabled.
- Invalid JSON or a response with headers in its body usually means stdout contains a debug line,
  the CGI header separator is missing, or JSON was assembled without escaping.
- A command that works from an interactive shell may still fail if it is missing from the package,
  has the wrong relative path, or is not executable. Its `PATH` holds Entware's directories only
  (`/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin`): a bare program name is an Entware program, and a
  firmware-only tool such as `ndmc` needs its absolute path. Run `npx mndw validate hello-widget` then
  `npx mndw pack hello-widget`.

For a hands-on walkthrough, follow the [Hello widget tutorial](/tutorials/hello-widget). RCI calls
use `ctx.device.rci` and go through the host rather than a plugin backend. See the
[RCI API guide](/guides/rci-api).

From the plugins project, pass the plugin folder to validate and package the backend:

```bash
npx mndw validate hello-widget
npx mndw pack hello-widget
```
