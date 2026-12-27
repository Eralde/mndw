package mgmt

import (
	"bytes"
	"context"
	"encoding/json"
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

func (*refusingRuntime) ExecuteDeleteLifecycle(string, bool, func(context.Context, backend.LifecycleControl) error) error {
	return backend.ErrLifecycleConflict
}

// removalPendingRuntime refuses the way a plugin with the remove intent does.
type removalPendingRuntime struct {
	lifecycleTestRuntime
}

func (*removalPendingRuntime) ExecuteLifecycle(string, backend.Operation, backend.Intent,
	func(context.Context, backend.LifecycleControl) error,
) error {
	return backend.ErrRemovalPending
}

func (*removalPendingRuntime) ExecuteDeleteLifecycle(string, bool, func(context.Context, backend.LifecycleControl) error) error {
	return backend.ErrRemovalPending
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

const serviceManifest = `{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"page","label":"%s","entry":"index.js",` +
	`"route":"/%s","backend":{"kind":"service","protocolVersion":1,"command":"backend/server",` +
	`"routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

func seedServicePlugins(store *state.Store) error {
	return store.Mutate(func(st *state.State) error {
		for name, enabled := range map[string]bool{"svc-on": true, "svc-off": false} {
			st.Plugins[name] = &state.Plugin{
				Name: name, Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: enabled,
				Manifest: []byte(strings.ReplaceAll(serviceManifest, "%s", name)),
			}
		}

		return nil
	})
}

// A 409 BACKEND_MAINTENANCE answer to a lifecycle request was not logged at all: the router log had no line for the
// refused enable. It is logged once per request, at WARN, with the plugin and the operation.
func TestLifecycleRefusalIsLoggedOncePerRequest(t *testing.T) {
	var logs lockedBuffer

	srv, store, _, _ := newLifecycleHarnessWith(t, &refusingRuntime{}, nil, func(cfg *Config) {
		cfg.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	})

	if err := seedServicePlugins(store); err != nil {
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

// A refusal caused by the remove intent is not a generic "operation already in progress": the answer says to delete the
// plugin again, and the WARN line names the remove intent.
func TestRemovalPendingRefusalNamesTheRemoveIntent(t *testing.T) {
	var logs lockedBuffer

	srv, store, _, _ := newLifecycleHarnessWith(t, &removalPendingRuntime{}, nil, func(cfg *Config) {
		cfg.Logger = slog.New(slog.NewTextHandler(&logs, nil))
	})

	if err := seedServicePlugins(store); err != nil {
		t.Fatal(err)
	}

	response := postName(t, srv, "/api/mgmt/enable", "svc-off")

	defer response.Body.Close()

	if response.StatusCode != http.StatusConflict {
		t.Fatalf("enable removal-pending plugin = %d, want 409", response.StatusCode)
	}

	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Detail  string `json:"detail"`
		} `json:"error"`
	}

	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatalf("decode refusal: %v", err)
	}

	if body.Error.Code != "BACKEND_MAINTENANCE" || !strings.Contains(body.Error.Detail, "delete the plugin again") {
		t.Fatalf("refusal body = %+v, want BACKEND_MAINTENANCE asking to delete again", body.Error)
	}

	line := logs.String()

	for _, want := range []string{
		`level=WARN msg="plugin lifecycle request refused"`,
		"plugin=svc-off",
		"operation=enable",
		"code=BACKEND_MAINTENANCE",
		"intent=remove",
	} {
		if !strings.Contains(line, want) {
			t.Fatalf("refusal line = %q, want it to contain %q", strings.TrimSpace(line), want)
		}
	}
}
