package state

import (
	"os"
	"strings"
	"testing"
)

// The mark of the removal script is on disk when Mutate returns, so a daemon that stops during the script, or right
// after it, reads the same mark at its next start.
func TestRemovalCleanupMarkIsOnDiskWhenMutateReturns(t *testing.T) {
	store, path := newStore(t)

	if err := store.Mutate(func(st *State) error {
		st.Plugins["demo"] = &Plugin{Name: "demo", Source: SourceUpload, Approval: ApprovalApproved, RemovalPending: true, RemovalCleanup: "started"}

		return nil
	}); err != nil {
		t.Fatalf("Mutate: %v", err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state file: %v", err)
	}

	if !strings.Contains(string(raw), `"removalCleanup": "started"`) && !strings.Contains(string(raw), `"removalCleanup":"started"`) {
		t.Fatalf("state file has no mark: %s", raw)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	record, ok := reopened.Get("demo")

	if !ok || record.RemovalCleanup != "started" || !record.RemovalPending {
		t.Fatalf("record after reopening = %+v, exists=%t, want the mark kept", record, ok)
	}
}

func TestRemovalCleanupIsOmittedFromARecordWithoutOne(t *testing.T) {
	store, path := newStore(t)

	if err := store.Mutate(func(st *State) error {
		st.Plugins["demo"] = &Plugin{Name: "demo", Source: SourceUpload, Approval: ApprovalApproved}

		return nil
	}); err != nil {
		t.Fatalf("Mutate: %v", err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state file: %v", err)
	}

	if strings.Contains(string(raw), "removalCleanup") {
		t.Fatalf("state file names the mark for a record without one: %s", raw)
	}
}
