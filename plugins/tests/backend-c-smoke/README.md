# C backend smoke

Test-only native guest plugin; it exercises HTTP, WebSocket, and scoped process calls through `mndwd backend host --test`.
It is a workspace package outside example discovery.

From the repository root, build the daemon and run the real-host check:

```sh
tmp="$PWD/.cache/t8"
mkdir -p "$tmp"
(cd daemon/mndwd && GOCACHE="$PWD/../../.cache/go-build" go build -o "$tmp/mndwd" ./cmd/mndwd)
MNDW_DAEMON_BINARY="$tmp/mndwd" pnpm --filter @mndw/test-backend-c-smoke run check-backend
```

`mndw test-backend` uses the check command's exit code and does not report the guest's exit status when the host sends
SHUTDOWN or END. This check covers route behavior and the immediate process-output race; it does not prove the guest's
exit code on either host exit path.
