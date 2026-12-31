package mgmt

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// approveName confirms a pending plugin, as the page does once the person agrees, and fails the test when the daemon
// refuses.
func approveName(t *testing.T, srv *httptest.Server, name string) {
	t.Helper()

	resp := postName(t, srv, "/api/mgmt/approve", name)

	defer closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("approve %s status = %d, want 200", name, resp.StatusCode)
	}
}

// uploadPending uploads an archive that must wait for the confirmation: the answer is 202 and the plugin is pending
// and not enabled.
func uploadPending(t *testing.T, srv *httptest.Server, archive []byte, name string) {
	t.Helper()

	resp := upload(t, srv, archive)

	defer closeTestBody(t, resp.Body)

	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("upload of %s status = %d, want 202", name, resp.StatusCode)
	}
}

// uploadAndApprove installs a plugin the way a person does: the upload waits for the confirmation, then the approval
// lets it run.
func uploadAndApprove(t *testing.T, srv *httptest.Server, archive []byte, name string) {
	t.Helper()

	uploadPending(t, srv, archive, name)
	approveName(t, srv, name)
}

func confirmStagePath(t *testing.T, h *confirmHarness) string {
	t.Helper()

	record, exists := h.store.Get("hello")

	if !exists {
		t.Fatal("plugin hello has no stored record")
	}

	return installStagePath(h.cfg.StagingDir, record)
}
