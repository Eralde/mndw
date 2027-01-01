package clientlinks

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

var (
	t0         = time.Date(2026, time.December, 26, 12, 0, 0, 0, time.UTC)
	wiredLink  = Link{Kind: KindWired, Node: Node{Kind: NodeController}, Port: "2"}
	wifiLink   = Link{Kind: KindWiFi, Node: Node{Kind: NodeController}, Band: "5"}
	macOfIndex = func(index int) string { return fmt.Sprintf("02:00:00:00:%02x:%02x", index/256, index%256) }
)

func openTestStore(t *testing.T, at time.Time) (*Store, string) {
	t.Helper()

	path := filepath.Join(t.TempDir(), "client-links.json")

	return OpenStore(path, at, nil), path
}

func fileText(t *testing.T, path string) string {
	t.Helper()

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	return string(raw)
}

func TestStoreKeepsFiveHundredEntriesAndDropsTheOldestSeen(t *testing.T) {
	store, _ := openTestStore(t, t0)

	for index := 0; index <= MaxEntries; index++ {
		store.Observe(macOfIndex(index), wiredLink, t0.Add(time.Duration(index)*time.Second))
	}

	entries := store.Entries()
	seen := map[string]bool{}

	for _, entry := range entries {
		seen[entry.MAC] = true
	}

	if len(entries) != MaxEntries || seen[macOfIndex(0)] || !seen[macOfIndex(MaxEntries)] {
		t.Fatalf("entries = %d, oldest kept = %t, newest kept = %t; want %d, false, true",
			len(entries), seen[macOfIndex(0)], seen[macOfIndex(MaxEntries)], MaxEntries)
	}
}

func TestStoreDropsClientsNotSeenForNinetyDaysOnLoadAndOnPrune(t *testing.T) {
	store, path := openTestStore(t, t0)

	store.Observe("02:00:00:00:00:01", wiredLink, t0)
	store.Observe("02:00:00:00:00:02", wiredLink, t0.Add(24*time.Hour))

	if err := store.Flush(t0, true); err != nil {
		t.Fatal(err)
	}

	loadedAt := t0.Add(Retention + time.Hour)
	reloaded := OpenStore(path, loadedAt, nil)

	if got := reloaded.Entries(); len(got) != 1 || got[0].MAC != "02:00:00:00:00:02" {
		t.Fatalf("after load = %+v, want only the client seen a day later", got)
	}

	reloaded.Prune(t0.Add(Retention + 25*time.Hour))

	if got := reloaded.Entries(); len(got) != 0 {
		t.Fatalf("after prune = %+v, want none", got)
	}
}

func TestStoreWritesAMovedLastSeenOnlyAfterSixHours(t *testing.T) {
	store, path := openTestStore(t, t0)

	store.Observe("02:00:00:00:00:01", wiredLink, t0)

	if err := store.Flush(t0, false); err != nil {
		t.Fatal(err)
	}

	written := fileText(t, path)

	store.Observe("02:00:00:00:00:01", wiredLink, t0.Add(5*time.Hour))

	if err := store.Flush(t0.Add(5*time.Hour+59*time.Minute), false); err != nil {
		t.Fatal(err)
	}

	if got := fileText(t, path); got != written {
		t.Fatalf("file changed before six hours:\n%s", got)
	}

	if err := store.Flush(t0.Add(6*time.Hour), false); err != nil {
		t.Fatal(err)
	}

	if got := fileText(t, path); got == written {
		t.Fatal("file was not written after six hours")
	}
}

func TestStoreWritesALinkChangeOnceInTenMinutes(t *testing.T) {
	store, path := openTestStore(t, t0)

	store.Observe("02:00:00:00:00:01", wiredLink, t0)

	if err := store.Flush(t0, false); err != nil {
		t.Fatal(err)
	}

	written := fileText(t, path)

	store.Observe("02:00:00:00:00:01", wifiLink, t0.Add(time.Minute))
	store.Observe("02:00:00:00:00:01", wiredLink, t0.Add(2*time.Minute))
	store.Observe("02:00:00:00:00:01", wifiLink, t0.Add(3*time.Minute))

	if err := store.Flush(t0.Add(9*time.Minute), false); err != nil {
		t.Fatal(err)
	}

	if got := fileText(t, path); got != written {
		t.Fatalf("file changed before ten minutes:\n%s", got)
	}

	if err := store.Flush(t0.Add(10*time.Minute), false); err != nil {
		t.Fatal(err)
	}

	reloaded := OpenStore(path, t0.Add(10*time.Minute), nil).Entries()

	if len(reloaded) != 1 || reloaded[0].Kind != KindWiFi || reloaded[0].Band != "5" {
		t.Fatalf("reloaded = %+v, want the last link (Wi-Fi 5)", reloaded)
	}
}

// Band steering must not keep a write due all day: a band-only change waits for the six-hour write.
func TestStoreWritesABandOnlyChangeOnlyAfterSixHours(t *testing.T) {
	store, path := openTestStore(t, t0)

	store.Observe("02:00:00:00:00:01", wifiLink, t0)

	if err := store.Flush(t0, false); err != nil {
		t.Fatal(err)
	}

	written := fileText(t, path)
	otherBand := wifiLink
	otherBand.Band = "2"

	store.Observe("02:00:00:00:00:01", otherBand, t0.Add(time.Minute))

	if err := store.Flush(t0.Add(time.Hour), false); err != nil {
		t.Fatal(err)
	}

	if got := fileText(t, path); got != written {
		t.Fatalf("file changed an hour after a band-only change:\n%s", got)
	}

	if err := store.Flush(t0.Add(6*time.Hour), false); err != nil {
		t.Fatal(err)
	}

	if got := OpenStore(path, t0.Add(6*time.Hour), nil).Entries(); len(got) != 1 || got[0].Band != "2" {
		t.Fatalf("reloaded = %+v, want the new band", got)
	}
}

// A full or read-only disk must not turn every read into a write attempt and a warning.
func TestStoreWaitsForTheNextIntervalAfterAFailedWrite(t *testing.T) {
	base := t.TempDir()
	blocker := filepath.Join(base, "blocked")
	path := filepath.Join(blocker, "client-links.json")

	if err := os.WriteFile(blocker, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	store := OpenStore(path, t0, nil)

	store.Observe("02:00:00:00:00:01", wiredLink, t0)

	if err := store.Flush(t0, false); err == nil {
		t.Fatal("write into a path below a file succeeded")
	}

	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}

	if err := store.Flush(t0.Add(time.Minute), false); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(path); err == nil {
		t.Fatal("the store retried a minute after a failed write")
	}

	if err := store.Flush(t0.Add(changeFlushInterval), false); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(path); err != nil {
		t.Fatalf("the store did not retry at the next interval: %v", err)
	}
}

func TestStoreClearForgetsMemoryAndFile(t *testing.T) {
	store, path := openTestStore(t, t0)

	store.Observe("02:00:00:00:00:01", wiredLink, t0)

	if err := store.Flush(t0, false); err != nil {
		t.Fatal(err)
	}

	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(path); !os.IsNotExist(err) || len(store.Entries()) != 0 {
		t.Fatalf("after clear: stat error = %v, entries = %d; want no file and no entries", err, len(store.Entries()))
	}
}

func TestStoreClearKeepsTheMemoryWhenTheFileCannotBeRemoved(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can remove a file from a folder that is not writable")
	}

	store, path := openTestStore(t, t0)

	store.Observe("02:00:00:00:00:01", wiredLink, t0)

	if err := store.Flush(t0, false); err != nil {
		t.Fatal(err)
	}

	dir := filepath.Dir(path)

	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() {
		_ = os.Chmod(dir, 0o700)
	})

	if err := store.Clear(); err == nil {
		t.Fatal("Clear succeeded although the file could not be removed")
	}

	if got := len(store.Entries()); got != 1 {
		t.Fatalf("entries after a failed Clear = %d, want the 1 it had", got)
	}

	if got := len(OpenStore(path, t0, nil).Entries()); got != 1 {
		t.Fatalf("entries of a store opened again = %d, want the 1 the file holds", got)
	}

	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(path); !os.IsNotExist(err) || len(store.Entries()) != 0 {
		t.Fatalf("after the retry: stat error = %v, entries = %d; want no file and no entries", err, len(store.Entries()))
	}
}
