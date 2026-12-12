# Service backends

The service backend guide is on the documentation site:
[Service backend (Go)](https://eralde.github.io/mndw/guides/service-backend).

For the daemon side of the contract, the focused backend test builds and runs the tested helper:

```bash
GOCACHE="$PWD/.cache/go-build" go test ./daemon/mndwd/internal/backend
```
