package store

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func open(t *testing.T) (*Store, string) {
	t.Helper()

	dir := filepath.Join(t.TempDir(), "data")
	store, err := Open(dir)

	if err != nil {
		t.Fatal(err)
	}

	return store, dir
}

func TestSettingsStartAsTheOwnersDefaults(t *testing.T) {
	store, _ := open(t)

	want := Settings{Cron: "30 3 * * *", KeepLocal: 7, Subfolder: "mndw-backups"}

	if got := store.Settings(); got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestFilesRoundTripAndStayPrivate(t *testing.T) {
	store, dir := open(t)
	saved := Settings{Enabled: true, Cron: "0 4 * * 1", KeepLocal: 3, Disk: "u", Subfolder: "b", SavedAt: time.Unix(1_800_000_000, 0).UTC()}

	if err := store.SaveSettings(saved); err != nil {
		t.Fatal(err)
	}

	if got := store.Settings(); got != saved {
		t.Fatalf("got %+v", got)
	}

	if err := store.SaveIndex([]Copy{{Name: "a", Size: 5}}); err != nil {
		t.Fatal(err)
	}

	if copies, found := store.Index(); !found || len(copies) != 1 || copies[0].Name != "a" {
		t.Fatalf("got %+v, %v", copies, found)
	}

	entries, _ := os.ReadDir(dir)

	for _, entry := range entries {
		info, _ := entry.Info()

		if info.Mode().Perm() != 0o600 {
			t.Errorf("%s has mode %v, want 0600 and no temporary file left behind", entry.Name(), info.Mode())
		}
	}
}

func TestADamagedFileReadsAsAbsent(t *testing.T) {
	store, dir := open(t)

	for _, name := range []string{"settings.json", "index.json", "state.json"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(`{"cron": 5, oops`), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if got := store.Settings(); got.Cron != DefaultCron || got.KeepLocal != DefaultKeepLocal {
		t.Fatalf("settings %+v, want the defaults", got)
	}

	if copies, found := store.Index(); found || copies != nil {
		t.Fatalf("index %+v, %v, want it lost so that it is rebuilt", copies, found)
	}

	if state := store.State(); state.Last != nil {
		t.Fatalf("state %+v", state)
	}
}

func TestClearIndexForgetsIt(t *testing.T) {
	store, _ := open(t)

	if err := store.ClearIndex(); err != nil {
		t.Fatalf("clearing a missing index: %v", err)
	}

	_ = store.SaveIndex([]Copy{})

	if err := store.ClearIndex(); err != nil {
		t.Fatal(err)
	}

	if _, found := store.Index(); found {
		t.Fatal("the index must be gone")
	}
}

func TestStateUpdatesDoNotUndoEachOther(t *testing.T) {
	store, _ := open(t)
	inside, release := make(chan struct{}), make(chan struct{})
	missed := time.Unix(1_800_000_000, 0).UTC()
	done := make(chan error, 2)

	// The end of a run is in the middle of its update when a missed slot comes.
	go func() {
		done <- store.UpdateState(func(state *State) {
			close(inside)
			<-release

			state.Last = &Run{Code: "timeout"}
		})
	}()

	<-inside

	go func() {
		done <- store.UpdateState(func(state *State) { state.Missed = &missed })
	}()

	close(release)

	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}

	state := store.State()

	if state.Last == nil || state.Last.Code != "timeout" || state.Missed == nil || !state.Missed.Equal(missed) {
		t.Fatalf("got %+v: both changes must be there", state)
	}
}
