package mgmt

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"

	"mndwd/internal/backend"
	"mndwd/internal/state"
)

// refusingRuntime refuses every lifecycle operation the way the supervisor refuses one its state does not admit.
type refusingRuntime struct {
	lifecycleTestRuntime
}

func (*refusingRuntime) ExecuteLifecycle(string, backend.Operation, backend.Intent,
	func(context.Context, backend.LifecycleControl) error,
) error {
	return backend.ErrLifecycleConflict
}

type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()

	defer b.mu.Unlock()

	return b.buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()

	defer b.mu.Unlock()

	return b.buffer.String()
}

// A 409 BACKEND_MAINTENANCE answer to a lifecycle request was not logged at all: the router log had no line for the
// refused enable. It is logged once per request, at WARN, with the plugin and the operation.
func TestLifecycleRefusalIsLoggedOncePerRequest(t *testing.T) {
	const serviceManifest = `{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"page","label":"%s","entry":"index.js",` +
		`"route":"/%s","backend":{"kind":"service","protocolVersion":1,"command":"backend/server",` +
		`"routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

	var logs lockedBuffer

	srv, store, _, _ := newLifecycleHarnessWith(t, &refusingRuntime{}, nil, func(cfg *Config) {
		cfg.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	})

	if err := store.Mutate(func(st *state.State) error {
		for name, enabled := range map[string]bool{"svc-on": true, "svc-off": false} {
			st.Plugins[name] = &state.Plugin{
				Name: name, Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: enabled,
				Manifest: []byte(strings.ReplaceAll(serviceManifest, "%s", name)),
			}
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	for _, request := range []struct{ operation, plugin string }{
		{"enable", "svc-off"},
		{"disable", "svc-on"},
		{"restart", "svc-on"},
		{"delete", "svc-on"},
	} {
		t.Run(request.operation, func(t *testing.T) {
			before := strings.Count(logs.String(), "\n")
			response := postName(t, srv, "/api/mgmt/"+request.operation, request.plugin)

			response.Body.Close()

			if response.StatusCode != http.StatusConflict {
				t.Fatalf("%s status = %d, want 409", request.operation, response.StatusCode)
			}

			lines := strings.Split(strings.TrimSpace(logs.String()), "\n")[before:]
			want := `level=WARN msg="plugin lifecycle request refused" plugin=` + request.plugin + ` operation=` + request.operation +
				` code=BACKEND_MAINTENANCE`
			found := 0

			for _, line := range lines {
				if strings.Contains(line, "plugin lifecycle request refused") {
					found++

					if !strings.Contains(line, want) {
						t.Errorf("refusal line = %q, want it to contain %q", line, want)
					}
				}
			}

			if found != 1 {
				t.Fatalf("refusal lines = %d, want 1; log:\n%s", found, strings.Join(lines, "\n"))
			}
		})
	}
}
