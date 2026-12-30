package mgmt

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// eventSocketSpy records what the store says each time management asks for a reconcile, so a test sees both that
// the call happened and that the new state was saved before it.
type eventSocketSpy struct {
	store  *state.Store
	seen   []string
	grants [][]string
	order  *[]string
}

func (s *eventSocketSpy) ReconcileEventSockets() {
	if s.order != nil {
		*s.order = append(*s.order, "socket reconcile")
	}

	record, exists := s.store.Get("svc")

	if exists {
		var storedManifest struct {
			Capabilities []string `json:"capabilities"`
		}

		if err := json.Unmarshal(record.Manifest, &storedManifest); err == nil {
			s.grants = append(s.grants, append([]string(nil), storedManifest.Capabilities...))
		}
	}

	switch {
	case !exists:
		s.seen = append(s.seen, "absent")
	case record.RemovalPending:
		s.seen = append(s.seen, "removal-pending")
	case record.Approval != state.ApprovalApproved:
		s.seen = append(s.seen, "pending")
	case !record.Enabled:
		s.seen = append(s.seen, "disabled "+record.Version)
	default:
		s.seen = append(s.seen, "enabled "+record.Version)
	}
}

func TestPluginRemovedPublishesAfterEventSocketReconcile(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	handler, spy, post := newEventSocketHarness(t, runtime)
	order := []string{}
	spy.order = &order
	handler.plugins.events.publisher = &failingManagementEventPublisher{
		onRemoved: func() { order = append(order, "plugin.removed") },
	}

	if status := post("/api/mgmt/delete"); status != http.StatusOK {
		t.Fatalf("delete status = %d, want %d", status, http.StatusOK)
	}

	if want := []string{"socket reconcile", "plugin.removed"}; !reflect.DeepEqual(order, want) {
		t.Fatalf("delete order = %v, want %v", order, want)
	}
}

// newEventSocketHarness builds a handler with no persistent RCI capability controller, the shape of a daemon whose
// session service could not be built, and attaches the spy once the plugin is set up.
func newEventSocketHarness(t *testing.T, runtime *lifecycleTestRuntime) (*Handler, *eventSocketSpy, func(path string) int) {
	t.Helper()

	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	installApprovedService(t, srv)

	spy := &eventSocketSpy{store: store}
	handler.plugins.eventSockets = spy

	return handler, spy, func(path string) int {
		response := postName(t, srv, path, "svc")

		defer closeTestBody(t, response.Body)

		return response.StatusCode
	}
}

func TestEventSocketsAreReconciledAfterEachStateChange(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	_, spy, post := newEventSocketHarness(t, runtime)

	for _, step := range []struct {
		name   string
		path   string
		status int
		want   []string
	}{
		{"disable", "/api/mgmt/disable", http.StatusOK, []string{"disabled 1.0.0"}},
		{"disable again changes nothing", "/api/mgmt/disable", http.StatusOK, nil},
		{"enable", "/api/mgmt/enable", http.StatusOK, []string{"enabled 1.0.0"}},
		{"enable again changes nothing", "/api/mgmt/enable", http.StatusOK, nil},
		{"approve of an approved plugin is refused", "/api/mgmt/approve", http.StatusConflict, nil},
		{"delete", "/api/mgmt/delete", http.StatusOK, []string{"absent"}},
	} {
		spy.seen = nil

		if status := post(step.path); status != step.status {
			t.Fatalf("%s: status = %d, want %d", step.name, status, step.status)
		}

		if !reflect.DeepEqual(spy.seen, step.want) {
			t.Errorf("%s: reconciles saw %v, want %v", step.name, spy.seen, step.want)
		}
	}
}

func TestEventSocketsAreReconciledAfterApprove(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, handler, _ := newLifecycleHarness(t, runtime, nil)
	runtime.store = store

	spy := &eventSocketSpy{store: store}
	handler.plugins.eventSockets = spy

	response := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  serviceBackendManifest,
		"index.js":       "x",
		"backend/run.sh": "#!/bin/sh\n",
	}))

	closeTestBody(t, response.Body)

	if len(spy.seen) != 0 {
		t.Fatalf("a pending upload reconciled the sockets: %v", spy.seen)
	}

	runtime.startErr = errors.New("service did not start")

	failed := postName(t, srv, "/api/mgmt/approve", "svc")

	closeTestBody(t, failed.Body)

	if failed.StatusCode != http.StatusBadGateway || len(spy.seen) != 0 {
		t.Fatalf("failed approve: status = %d, reconciles = %v; want 502 and none", failed.StatusCode, spy.seen)
	}

	runtime.startErr = nil

	approved := postName(t, srv, "/api/mgmt/approve", "svc")

	closeTestBody(t, approved.Body)

	if approved.StatusCode != http.StatusOK || !reflect.DeepEqual(spy.seen, []string{"enabled 1.0.0"}) {
		t.Fatalf("approve: status = %d, reconciles = %v; want 200 after the approval was saved", approved.StatusCode, spy.seen)
	}
}

func TestEventSocketsCloseWhenDeleteLeavesTheRemovalMarker(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	handler, spy, post := newEventSocketHarness(t, runtime)
	handler.plugins.removeAll = func(string) error { return errors.New("plugin files unavailable") }

	if status := post("/api/mgmt/delete"); status == http.StatusOK {
		t.Fatalf("delete status = %d, want a file-removal failure", status)
	}

	if !reflect.DeepEqual(spy.seen, []string{"removal-pending"}) {
		t.Fatalf("reconciles after a failed delete = %v, want one that sees the removal marker", spy.seen)
	}
}

func TestEventSocketsAreReconciledAfterUpdateAndRollback(t *testing.T) {
	grant := []string{"events:wan"}
	previousGrant := []string{"events:old"}

	t.Run("update", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		handler, spy, _ := newEventSocketHarness(t, runtime)

		setInstalledEventGrant(t, handler, previousGrant)

		var grantsAtStart [][]string
		runtime.startHook = func(*registry.Plugin) {
			if len(spy.grants) == 0 {
				grantsAtStart = append(grantsAtStart, nil)

				return
			}

			grantsAtStart = append(grantsAtStart, append([]string(nil), spy.grants[len(spy.grants)-1]...))
		}
		plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, grant, "new")

		if apiErr := handler.plugins.applyUpdate(plan); apiErr != nil {
			t.Fatalf("apply update: %v", apiErr)
		}

		if want := []string{"enabled 2.0.0", "enabled 2.0.0"}; !reflect.DeepEqual(spy.seen, want) {
			t.Fatalf("reconciles after update = %v, want %v", spy.seen, want)
		}

		if want := [][]string{grant}; !reflect.DeepEqual(grantsAtStart, want) {
			t.Fatalf("grants observed at new version start = %v, want %v", grantsAtStart, want)
		}
	})

	t.Run("rollback", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		handler, spy, _ := newEventSocketHarness(t, runtime)

		setInstalledEventGrant(t, handler, previousGrant)

		var grantsAtStart [][]string
		runtime.startHook = func(*registry.Plugin) {
			if len(spy.grants) == 0 {
				grantsAtStart = append(grantsAtStart, nil)

				return
			}

			grantsAtStart = append(grantsAtStart, append([]string(nil), spy.grants[len(spy.grants)-1]...))
		}
		plan, _ := stageServiceUpdate(t, handler, "2.0.0", 1, nil, grant, "new")
		runtime.startErrors = []error{errors.New("new readiness failed")}

		if apiErr := handler.plugins.applyUpdate(plan); apiErr == nil {
			t.Fatal("apply update succeeded, want the failed start to roll it back")
		}

		if want := []string{"enabled 2.0.0", "enabled 1.0.0", "enabled 1.0.0"}; !reflect.DeepEqual(spy.seen, want) {
			t.Fatalf("reconciles after rollback = %v, want %v", spy.seen, want)
		}

		if want := [][]string{grant, previousGrant}; !reflect.DeepEqual(grantsAtStart, want) {
			t.Fatalf("grants observed at version starts = %v, want %v", grantsAtStart, want)
		}
	})

	t.Run("refused before any change", func(t *testing.T) {
		runtime := &lifecycleTestRuntime{}
		handler, spy, _ := newEventSocketHarness(t, runtime)
		plan, _ := stageServiceUpdate(t, handler, "2.0.0", 9, nil, grant, "new")

		if apiErr := handler.plugins.applyUpdate(plan); apiErr == nil {
			t.Fatal("apply update with an unsupported protocol succeeded")
		}

		if len(spy.seen) != 0 {
			t.Fatalf("a refused update reconciled the sockets: %v", spy.seen)
		}
	})
}

func setInstalledEventGrant(t *testing.T, handler *Handler, capabilities []string) {
	t.Helper()

	manifestData := serviceUpdateManifest(t, "1.0.0", 1, nil, capabilities)

	if err := handler.plugins.store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].Manifest = json.RawMessage(manifestData)

		return nil
	}); err != nil {
		t.Fatalf("set installed event grant: %v", err)
	}
}

// leaveFailedRollback puts the installed plugin in the state a failed update and failed rollback leave: the
// previous version sits in its backup directory, a broken one is active, and the record is in phase applying.
func leaveFailedRollback(t *testing.T, handler *Handler) {
	t.Helper()

	activeDir := filepath.Join(handler.plugins.userPluginsDir, "svc")

	if err := os.Rename(activeDir, activeDir+".previous-1.0.0"); err != nil {
		t.Fatalf("move prior plugin to its backup: %v", err)
	}

	if err := os.MkdirAll(activeDir, 0o755); err != nil {
		t.Fatalf("create failed active version: %v", err)
	}

	if err := handler.plugins.store.Mutate(func(st *state.State) error {
		st.Plugins["svc"].PendingUpdate = &state.PendingUpdate{
			Digest:  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			Version: "2.0.0", Manifest: json.RawMessage(serviceUpdateManifest(t, "2.0.0", 1, nil, nil)),
			Phase: state.PendingUpdatePhaseApplying,
		}

		return nil
	}); err != nil {
		t.Fatalf("mark update applying: %v", err)
	}
}

// The failed rollback closed the socket (an applying record keeps the plugin out of the backend list); the repair
// that a restart or a new upload runs brings the plugin back, and its socket with it.
func TestEventSocketsAreReconciledAfterAnInterruptedUpdateIsRepaired(t *testing.T) {
	t.Run("restart", func(t *testing.T) {
		handler, spy, post := newEventSocketHarness(t, &lifecycleTestRuntime{})

		leaveFailedRollback(t, handler)

		if status := post("/api/mgmt/restart"); status != http.StatusOK {
			t.Fatalf("restart status = %d, want 200", status)
		}

		if want := []string{"enabled 1.0.0", "enabled 1.0.0"}; !reflect.DeepEqual(spy.seen, want) {
			t.Fatalf("reconciles after the repair = %v, want %v", spy.seen, want)
		}
	})

	t.Run("upload", func(t *testing.T) {
		handler, spy, _ := newEventSocketHarness(t, &lifecycleTestRuntime{})

		leaveFailedRollback(t, handler)

		data := serviceUpdateArchive(t, serviceUpdateManifest(t, "3.0.0", 1, nil, nil), "third")

		if _, apiErr := handler.plugins.stageUpdate(parseServiceUpdate(t, data), installOrigin{source: state.SourceUpload}); apiErr != nil {
			t.Fatalf("stage update: %v", apiErr)
		}

		if want := []string{"enabled 1.0.0"}; !reflect.DeepEqual(spy.seen, want) {
			t.Fatalf("reconciles after the repair = %v, want %v", spy.seen, want)
		}
	})
}

func TestEventSocketsAreReconciledBeforeRestartStartsService(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	handler, spy, post := newEventSocketHarness(t, runtime)
	grant := []string{"events:restart"}

	setInstalledEventGrant(t, handler, grant)

	var grantsAtStart [][]string
	runtime.startHook = func(*registry.Plugin) {
		if len(spy.grants) == 0 {
			grantsAtStart = append(grantsAtStart, nil)

			return
		}

		grantsAtStart = append(grantsAtStart, append([]string(nil), spy.grants[len(spy.grants)-1]...))
	}

	if status := post("/api/mgmt/restart"); status != http.StatusOK {
		t.Fatalf("restart status = %d, want 200", status)
	}

	if want := []string{"enabled 1.0.0"}; !reflect.DeepEqual(spy.seen, want) {
		t.Fatalf("reconciles before restart = %v, want %v", spy.seen, want)
	}

	if want := [][]string{grant}; !reflect.DeepEqual(grantsAtStart, want) {
		t.Fatalf("grants observed at restart start = %v, want %v", grantsAtStart, want)
	}
}
