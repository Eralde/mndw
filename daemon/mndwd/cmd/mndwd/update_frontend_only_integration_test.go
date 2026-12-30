package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/registry"
)

// A service plugin updated to a version without a backend becomes an ordinary frontend-only plugin. Its old service
// record is dropped by the update, so a later reconcile does not read the plugin as removed: disable, enable and a
// second update keep working instead of answering 409.
func TestServicePluginUpdateToFrontendOnlyKeepsLifecycleUsable(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	const updated, other = "service-to-static", "other-service"

	fixture := newToggleFixture(t, integrationPlugin{name: updated}, integrationPlugin{name: other})

	if status, body := fixture.update(t, frontendOnlyManifest(updated, "2.0.0")); status != http.StatusOK {
		t.Fatalf("update service plugin to frontend-only = %d %s, want 200", status, body)
	}

	before := fixture.pokes.Load()

	fixture.mustPost(t, "disable", other)
	fixture.mustPost(t, "enable", other)

	if fixture.pokes.Load() == before {
		t.Fatal("the other plugin's toggle did not poke the backend reconcile")
	}

	fixture.mustPost(t, "disable", updated)
	fixture.mustPost(t, "enable", updated)

	if status, body := fixture.update(t, frontendOnlyManifest(updated, "3.0.0")); status != http.StatusOK {
		t.Fatalf("second update of the frontend-only plugin = %d %s, want 200", status, body)
	}

	for _, event := range fixture.eventsOf(updated) {
		if event.Reason == backend.LifecycleReasonRemoved {
			t.Fatalf("frontend-only plugin was reported %#v", event)
		}
	}
}

// A reconcile list read before a frontend-only update must not restore the retired service record after the update
// commits. The list reader blocks after taking its snapshot so the test fixes the ordering without retries.
func TestStaleReconcileListCannotReviveRetiredServiceRecord(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	const pluginName = "service-to-static"

	fixture := newToggleFixture(t, integrationPlugin{name: pluginName})
	listRead := make(chan []*registry.Plugin, 1)
	reconcileAfterCommit := make(chan struct{})
	reconcileDone := make(chan struct{})

	go func() {
		readCount := 0

		fixture.runtime.ReconcileCurrent(context.Background(), func() []*registry.Plugin {
			plugins := fixture.reg.ReconcileBackendPlugins()

			if readCount == 0 {
				readCount++
				listRead <- plugins

				<-reconcileAfterCommit
			}

			return plugins
		})
		close(reconcileDone)
	}()

	staleList := <-listRead

	if len(staleList) != 1 || staleList[0].Name != pluginName {
		close(reconcileAfterCommit)
		<-reconcileDone
		t.Fatalf("pre-update reconcile list = %#v, want service %q", staleList, pluginName)
	}

	if !staleList[0].Enabled || staleList[0].Manifest.Backend.Command == "" {
		close(reconcileAfterCommit)
		<-reconcileDone
		t.Fatalf("pre-update service plugin = %#v, want enabled service backend", staleList[0])
	}

	status, body := fixture.update(t, frontendOnlyManifest(pluginName, "2.0.0"))
	freshList := fixture.reg.ReconcileBackendPlugins()

	close(reconcileAfterCommit)
	<-reconcileDone

	if status != http.StatusOK {
		t.Fatalf("update service plugin to frontend-only = %d %s, want 200", status, body)
	}

	if len(freshList) != 0 {
		t.Fatalf("post-update reconcile list = %#v, want no backend plugin", freshList)
	}

	if got := fixture.runtime.Limits().ReservedServices; got != 0 {
		t.Fatalf("service slots after stale reconcile = %d, want 0", got)
	}
}

// A deleted service plugin leaves a supervisor tombstone. A frontend-only upload under the same name must not inherit
// it: the install drops the old service record, so a later poke cannot give the new plugin the remove intent.
func TestStaticUploadOverServiceTombstoneKeepsLifecycleUsable(t *testing.T) {
	if !unixSocketAvailable(t) {
		return
	}

	const reused, other = "reused-name", "other-service"

	fixture := newToggleFixture(t, integrationPlugin{name: reused}, integrationPlugin{name: other})

	fixture.mustPost(t, "delete", reused)

	// The delete handler pokes the reconcile, which re-issues a remove run for the tombstone. An upload that arrives
	// while that run is in flight answers 409 BACKEND_MAINTENANCE before any work, so retry; this is the pre-existing
	// re-issued remove run, not a stuck plugin.
	deadline := time.Now().Add(5 * time.Second)

	var installDigest string

	for {
		status, body := fixture.upload(t, frontendOnlyManifest(reused, "1.0.0"))

		if status == http.StatusAccepted {
			var entry struct {
				InstallDigest string `json:"installDigest"`
			}

			if err := json.Unmarshal([]byte(body), &entry); err != nil || entry.InstallDigest == "" {
				t.Fatalf("first-install response = %s, want digest: %v", body, err)
			}

			installDigest = entry.InstallDigest

			break
		}

		if status != http.StatusConflict || time.Now().After(deadline) {
			t.Fatalf("static upload under a deleted service name = %d %s, want 202", status, body)
		}

		time.Sleep(10 * time.Millisecond)
	}

	// A new plugin waits for the person; the toggles below need it approved.
	requestBody, err := json.Marshal(map[string]string{"name": reused, "install": installDigest})
	if err != nil {
		t.Fatal(err)
	}

	fixture.mustPostBody(t, "approve", string(requestBody))

	before := fixture.pokes.Load()

	fixture.mustPost(t, "disable", other)
	fixture.mustPost(t, "enable", other)

	if fixture.pokes.Load() == before {
		t.Fatal("the other plugin's toggle did not poke the backend reconcile")
	}

	fixture.mustPost(t, "disable", reused)
	fixture.mustPost(t, "enable", reused)
}

func (f *toggleFixture) update(t *testing.T, manifestJSON string) (int, string) {
	t.Helper()

	status, body := f.postArchive(t, "upload", manifestJSON)

	if status != http.StatusAccepted {
		return status, body
	}

	var staged struct {
		Name          string `json:"name"`
		PendingUpdate *struct {
			Digest string `json:"digest"`
		} `json:"pendingUpdate"`
	}

	if err := json.Unmarshal([]byte(body), &staged); err != nil {
		t.Fatalf("decode staged update: %v", err)
	}

	if staged.Name == "" || staged.PendingUpdate == nil || staged.PendingUpdate.Digest == "" {
		t.Fatalf("upload response has no staged update identity: %s", body)
	}

	requestBody, err := json.Marshal(map[string]string{"name": staged.Name, "update": staged.PendingUpdate.Digest})
	if err != nil {
		t.Fatalf("encode update approval: %v", err)
	}

	request := httptest.NewRequest(http.MethodPost, "/api/mgmt/approve", bytes.NewReader(requestBody))

	request.Header.Set("Content-Type", "application/json")

	response := httptest.NewRecorder()

	f.mgmtMux.ServeHTTP(response, request)

	return response.Code, response.Body.String()
}

func (f *toggleFixture) upload(t *testing.T, manifestJSON string) (int, string) {
	t.Helper()

	return f.postArchive(t, "upload", manifestJSON)
}

func (f *toggleFixture) postArchive(t *testing.T, action, manifestJSON string) (int, string) {
	t.Helper()

	request := httptest.NewRequest(http.MethodPost, "/api/mgmt/"+action, bytes.NewReader(archiveOf(t, map[string]string{
		"manifest.json": manifestJSON,
		"index.js":      "x",
	})))

	request.Header.Set("Content-Type", "application/zip")

	response := httptest.NewRecorder()

	f.mgmtMux.ServeHTTP(response, request)

	return response.Code, response.Body.String()
}

func frontendOnlyManifest(name, version string) string {
	return `{"manifestVersion":1,"name":"` + name + `","version":"` + version + `","type":"widget","label":"` + name +
		`","entry":"index.js","size":{"w":6,"h":4}}`
}

func archiveOf(t *testing.T, files map[string]string) []byte {
	t.Helper()

	var buffer bytes.Buffer

	writer := zip.NewWriter(&buffer)

	for name, contents := range files {
		entry, err := writer.Create(name)
		if err != nil {
			t.Fatalf("create archive entry %s: %v", name, err)
		}

		if _, err := entry.Write([]byte(contents)); err != nil {
			t.Fatalf("write archive entry %s: %v", name, err)
		}
	}

	if err := writer.Close(); err != nil {
		t.Fatalf("close archive: %v", err)
	}

	return buffer.Bytes()
}
