package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/store"
)

func nameAt(hwID string, at time.Time) string {
	return naming.Build(naming.Fields{HWID: hwID, Sandbox: "nightly", Release: "6.0", Mode: "router"}, at)
}

// libraryOf returns a library over a folder holding files of the given sizes.
func libraryOf(t *testing.T, names ...string) (*Library, Dest, *harness) {
	t.Helper()

	h := newHarness(t)

	if err := os.MkdirAll(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	for _, name := range names {
		if err := writeFile(filepath.Join(h.dir, name), 7); err != nil {
			t.Fatal(err)
		}
	}

	return NewLibrary(h.store, h.router, nil), h.dest(), h
}

func TestALostIndexIsRebuiltFromThisRoutersFilesOnly(t *testing.T) {
	older, newer := nameAt("KN-3811", runTime.Add(-time.Hour)), nameAt("KN-3811", runTime)
	library, dest, _ := libraryOf(t, older, newer, nameAt("KN-1010", runTime), "notes.txt", "mndw-incoming-abcdefghij12")

	copies, err := library.Copies(context.Background(), dest)
	if err != nil {
		t.Fatal(err)
	}

	if len(copies) != 2 || copies[0].Name != newer || copies[1].Name != older || !copies[0].Time.Equal(runTime) || copies[0].Size != 7 {
		t.Fatalf("got %+v, want this router's two files, newest first", copies)
	}
}

func TestRetentionDeletesOnlyIndexedFilesBeyondTheNewest(t *testing.T) {
	names := []string{nameAt("KN-3811", runTime), nameAt("KN-3811", runTime.Add(-time.Hour)), nameAt("KN-3811", runTime.Add(-2*time.Hour))}
	stranger := nameAt("KN-3811", runTime.Add(-3*time.Hour))
	library, dest, h := libraryOf(t, append(names, stranger)...)

	// The index knows three of the four files, as if the fourth was put there
	// by hand after the index was made.
	indexed := make([]store.Copy, len(names))

	for index, name := range names {
		parsed, _ := naming.Parse(name)
		indexed[index] = store.Copy{Name: name, Time: parsed.Time, Disk: diskUUID, Folder: subfolder}
	}

	if err := h.store.SaveIndex(indexed); err != nil {
		t.Fatal(err)
	}

	if err := library.Retain(context.Background(), dest, 2); err != nil {
		t.Fatal(err)
	}

	if got := h.files(); !slices.Equal(got, []string{stranger, names[1], names[0]}) {
		t.Fatalf("files %v: only the oldest indexed file goes", got)
	}

	copies, _ := library.Copies(context.Background(), dest)

	if len(copies) != 2 || copies[0].Name != names[0] || copies[1].Name != names[1] {
		t.Fatalf("index %+v, want the two newest", copies)
	}

	if _, err := os.Stat(filepath.Join(h.dir, stranger)); err != nil {
		t.Fatalf("a file the index does not list must stay: %v", err)
	}
}

func TestRetentionKeepsWhatItCannotDelete(t *testing.T) {
	names := []string{nameAt("KN-3811", runTime), nameAt("KN-3811", runTime.Add(-time.Hour))}
	library, dest, h := libraryOf(t, names...)

	if err := h.store.SaveIndex([]store.Copy{
		{Name: names[0], Time: runTime, Disk: diskUUID, Folder: subfolder},
		{Name: names[1], Time: runTime.Add(-time.Hour), Disk: diskUUID, Folder: subfolder},
	}); err != nil {
		t.Fatal(err)
	}

	// A folder that cannot be written to makes every delete fail.
	if os.Geteuid() == 0 {
		t.Skip("root can delete in a read-only folder")
	}

	_ = os.Chmod(h.dir, 0o500)

	t.Cleanup(func() { _ = os.Chmod(h.dir, 0o700) })

	if err := library.Retain(context.Background(), dest, 1); err != nil {
		t.Fatal(err)
	}

	if index, _ := h.store.Index(); len(index) != 2 {
		t.Fatalf("index %+v: the entry of a file that stayed must stay, to be tried again", index)
	}
}

func TestACopyIsOnlyDeletedOrServedWhenTheIndexListsIt(t *testing.T) {
	listed, unlisted := nameAt("KN-3811", runTime), nameAt("KN-3811", runTime.Add(-time.Hour))
	library, dest, h := libraryOf(t, listed, unlisted)

	if err := h.store.SaveIndex([]store.Copy{{Name: listed, Time: runTime, Disk: diskUUID, Folder: subfolder}}); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()

	for _, name := range []string{unlisted, "../" + listed, "", "notes.txt"} {
		if _, _, err := library.Open(ctx, dest, name); !errors.Is(err, ErrNoCopy) {
			t.Errorf("Open(%q): got %v", name, err)
		}

		if err := library.Delete(ctx, dest, name); !errors.Is(err, ErrNoCopy) {
			t.Errorf("Delete(%q): got %v", name, err)
		}
	}

	file, entry, err := library.Open(ctx, dest, listed)
	if err != nil || entry.Name != listed {
		t.Fatalf("got %+v, %v", entry, err)
	}

	_ = file.Close()

	if err := library.Delete(ctx, dest, listed); err != nil {
		t.Fatal(err)
	}

	if got := h.files(); len(got) != 1 || got[0] != unlisted {
		t.Fatalf("files %v", got)
	}
}

func TestACopyDeletedByHandLeavesTheListAndTheIndex(t *testing.T) {
	name := nameAt("KN-3811", runTime)
	library, dest, h := libraryOf(t, name)

	_ = h.store.SaveIndex([]store.Copy{{Name: name, Time: runTime, Disk: diskUUID, Folder: subfolder}})
	_ = os.Remove(filepath.Join(h.dir, name))

	if copies, err := library.Copies(context.Background(), dest); err != nil || len(copies) != 0 {
		t.Fatalf("got %+v, %v", copies, err)
	}

	if index, _ := h.store.Index(); len(index) != 0 {
		t.Fatalf("index %+v", index)
	}
}

func TestWithTheDiskAwayTheIndexIsListedAsItIs(t *testing.T) {
	library, _, h := libraryOf(t)

	_ = h.store.SaveIndex([]store.Copy{{Name: "a", Disk: diskUUID, Folder: subfolder}})

	copies, err := library.Copies(context.Background(), Dest{UUID: diskUUID, Subfolder: subfolder})

	if err != nil || len(copies) != 1 {
		t.Fatalf("got %+v, %v: an away disk must not wipe the index", copies, err)
	}
}

func TestRetentionCountsOnlyConfirmedCopiesAndKeepsTheNewestUnconfirmedOne(t *testing.T) {
	at := func(hours int) time.Time { return runTime.Add(time.Duration(hours) * time.Hour) }
	names := map[int]string{}

	var files []string

	for _, hours := range []int{0, -1, -2, -3, -4} {
		names[hours] = nameAt("KN-3811", at(hours))

		// The mark is in the name, so it is the same after a rebuild.
		if hours == 0 || hours == -3 {
			names[hours] = naming.Unconfirmed(names[hours])
		}

		files = append(files, names[hours])
	}

	library, dest, h := libraryOf(t, files...)

	entry := func(hours int, unconfirmed bool) store.Copy {
		return store.Copy{Name: names[hours], Time: at(hours), Disk: diskUUID, Folder: subfolder, Unconfirmed: unconfirmed}
	}

	// Newest first: an unconfirmed copy, two confirmed ones, an unconfirmed copy
	// that the confirmed one before it replaced, and an older confirmed one.
	if err := h.store.SaveIndex([]store.Copy{entry(0, true), entry(-1, false), entry(-2, false), entry(-3, true), entry(-4, false)}); err != nil {
		t.Fatal(err)
	}

	if err := library.Retain(context.Background(), dest, 2); err != nil {
		t.Fatal(err)
	}

	want := []string{names[-2], names[-1], names[0]}

	if got := h.files(); !slices.Equal(got, want) {
		t.Fatalf("files %v, want %v: the newest unconfirmed copy and the two newest confirmed ones stay", got, want)
	}
}

func TestTheUnconfirmedMarkSurvivesALostIndex(t *testing.T) {
	newest := naming.Unconfirmed(nameAt("KN-3811", runTime))
	middle, oldest := nameAt("KN-3811", runTime.Add(-time.Hour)), nameAt("KN-3811", runTime.Add(-2*time.Hour))
	library, dest, h := libraryOf(t, newest, middle, oldest)
	ctx := context.Background()

	copies, err := library.Copies(ctx, dest)
	if err != nil || len(copies) != 3 || !copies[0].Unconfirmed || copies[1].Unconfirmed || copies[2].Unconfirmed {
		t.Fatalf("got %+v, %v", copies, err)
	}

	// With the mark lost the newest file would count as a confirmed copy and push
	// out the one confirmed copy that keep = 1 allows.
	_ = h.store.ClearIndex()

	if err := library.Retain(ctx, dest, 1); err != nil {
		t.Fatal(err)
	}

	if want := []string{middle, newest}; !slices.Equal(h.files(), sortedNames(want)) {
		t.Fatalf("files %v, want %v", h.files(), want)
	}
}

func sortedNames(names []string) []string {
	out := slices.Clone(names)

	slices.Sort(out)

	return out
}

func TestAFolderThatIsAbsentKeepsItsIndexEntries(t *testing.T) {
	first, second := nameAt("KN-3811", runTime), nameAt("KN-3811", runTime.Add(-time.Hour))
	library, dest, h := libraryOf(t, first, second)
	ctx := context.Background()

	if copies, _ := library.Copies(ctx, dest); len(copies) != 2 {
		t.Fatalf("got %+v", copies)
	}

	// The disk goes away between looking it up and opening the folder.
	moved := h.dir + ".away"

	if err := os.Rename(h.dir, moved); err != nil {
		t.Fatal(err)
	}

	copies, err := library.Copies(ctx, dest)
	if err != nil || len(copies) != 2 {
		t.Fatalf("got %+v, %v: an absent folder says nothing about the files", copies, err)
	}

	if err := library.Retain(ctx, dest, 1); err != nil {
		t.Fatal(err)
	}

	if err := library.Delete(ctx, dest, first); !errors.Is(err, ErrNoCopy) {
		t.Fatalf("got %v: nothing can be deleted from a folder that is not there", err)
	}

	if err := os.Rename(moved, h.dir); err != nil {
		t.Fatal(err)
	}

	if copies, _ := library.Copies(ctx, dest); len(copies) != 2 {
		t.Fatalf("got %+v after the disk came back", copies)
	}
}

func TestALostIndexIsNotRebuiltFromAFolderThatIsAbsent(t *testing.T) {
	name := nameAt("KN-3811", runTime)
	library, dest, h := libraryOf(t, name)
	ctx := context.Background()
	moved := h.dir + ".away"

	if err := os.Rename(h.dir, moved); err != nil {
		t.Fatal(err)
	}

	if copies, err := library.Copies(ctx, dest); err != nil || len(copies) != 0 {
		t.Fatalf("got %+v, %v", copies, err)
	}

	if _, found := h.store.Index(); found {
		t.Fatal("an empty index was saved, and would hide the files when the folder is back")
	}

	if err := os.Rename(moved, h.dir); err != nil {
		t.Fatal(err)
	}

	if copies, _ := library.Copies(ctx, dest); len(copies) != 1 || copies[0].Name != name {
		t.Fatalf("got %+v", copies)
	}
}

func TestAnEntryIsPrunedOnlyWhenTheOpenFolderLacksItsFile(t *testing.T) {
	first, second := nameAt("KN-3811", runTime), nameAt("KN-3811", runTime.Add(-time.Hour))
	library, dest, h := libraryOf(t, first, second)
	ctx := context.Background()

	if copies, _ := library.Copies(ctx, dest); len(copies) != 2 {
		t.Fatalf("got %+v", copies)
	}

	if err := os.Remove(filepath.Join(h.dir, second)); err != nil {
		t.Fatal(err)
	}

	if copies, _ := library.Copies(ctx, dest); len(copies) != 1 || copies[0].Name != first {
		t.Fatalf("got %+v", copies)
	}

	if saved, _ := h.store.Index(); len(saved) != 1 {
		t.Fatalf("the index on disk still lists it: %+v", saved)
	}
}
