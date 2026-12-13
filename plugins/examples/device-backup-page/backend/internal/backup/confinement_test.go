package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"device-backup-page/internal/folder"
	"device-backup-page/internal/store"
)

// outsideFile is a firmware-named file outside the backup folder that a
// symlink points at: it must never be listed, served or deleted.
func outsideFile(t *testing.T, h *harness) (dir, name string) {
	t.Helper()

	dir = t.TempDir()
	name = nameAt("KN-3811", runTime.Add(-time.Hour))

	if err := writeFile(filepath.Join(dir, name), 7); err != nil {
		t.Fatal(err)
	}

	return dir, name
}

func TestASymlinkedFolderIsNeverUsed(t *testing.T) {
	h := newHarness(t)
	outside, name := outsideFile(t, h)

	if err := os.Symlink(outside, h.dir); err != nil {
		t.Fatal(err)
	}

	run := h.run(Trigger{Kind: KindManual})

	if run.OK || run.Code != CodeUnsafeFolder || h.router.copyCalls() != 0 {
		t.Fatalf("got %+v after %d copies", run, h.router.copyCalls())
	}

	library, ctx := NewLibrary(h.store, h.router, nil), context.Background()

	_ = h.store.SaveIndex([]store.Copy{{Name: name, Disk: diskUUID, Folder: subfolder, Time: runTime}})

	if _, err := library.Copies(ctx, h.dest()); !errors.Is(err, folder.ErrUnsafe) {
		t.Errorf("Copies: got %v", err)
	}

	if err := library.Delete(ctx, h.dest(), name); !errors.Is(err, folder.ErrUnsafe) {
		t.Errorf("Delete: got %v", err)
	}

	if err := library.Retain(ctx, h.dest(), 1); !errors.Is(err, folder.ErrUnsafe) {
		t.Errorf("Retain: got %v", err)
	}

	// A lost index is not rebuilt from the folder the link leads to.
	_ = h.store.ClearIndex()

	if _, err := library.Copies(ctx, h.dest()); !errors.Is(err, folder.ErrUnsafe) {
		t.Errorf("Copies after a lost index: got %v", err)
	}

	if _, err := os.Stat(filepath.Join(outside, name)); err != nil {
		t.Fatalf("the file behind the link was removed: %v", err)
	}
}

func TestIndexEntriesThatAreNotPlainBackupsAreDroppedAndTheirFilesLeftAlone(t *testing.T) {
	good := nameAt("KN-3811", runTime)
	asDir := nameAt("KN-3811", runTime.Add(-1*time.Hour))
	asLink := nameAt("KN-3811", runTime.Add(-2*time.Hour))
	library, dest, h := libraryOf(t, good)
	outside, outsideName := outsideFile(t, h)

	// The index may hold anything: it is a file on the disk's neighbor, the data dir,
	// but its names are checked all the same.
	if err := os.Mkdir(filepath.Join(h.dir, asDir), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(filepath.Join(outside, outsideName), filepath.Join(h.dir, asLink)); err != nil {
		t.Fatal(err)
	}

	if err := writeFile(filepath.Join(h.mount, "target"), 7); err != nil {
		t.Fatal(err)
	}

	bad := []string{"../target", "notes.txt", asDir, asLink, "", "a/b"}
	entries := []store.Copy{{Name: good, Time: runTime, Disk: diskUUID, Folder: subfolder}}

	for _, name := range bad {
		entries = append(entries, store.Copy{Name: name, Time: runTime, Disk: diskUUID, Folder: subfolder})
	}

	_ = os.WriteFile(filepath.Join(h.dir, "notes.txt"), []byte("mine"), 0o600)

	if err := h.store.SaveIndex(entries); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()

	for _, name := range bad {
		if _, _, err := library.Open(ctx, dest, name); !errors.Is(err, ErrNoCopy) {
			t.Errorf("Open(%q): got %v", name, err)
		}

		if err := library.Delete(ctx, dest, name); !errors.Is(err, ErrNoCopy) {
			t.Errorf("Delete(%q): got %v", name, err)
		}
	}

	if err := library.Retain(ctx, dest, 1); err != nil {
		t.Fatal(err)
	}

	copies, _ := library.Copies(ctx, dest)

	if len(copies) != 1 || copies[0].Name != good {
		t.Fatalf("got %+v, want only the plain backup", copies)
	}

	for _, path := range []string{
		filepath.Join(h.mount, "target"), filepath.Join(outside, outsideName), filepath.Join(h.dir, asDir),
		filepath.Join(h.dir, "notes.txt"),
	} {
		if _, err := os.Lstat(path); err != nil {
			t.Errorf("%s was touched: %v", path, err)
		}
	}

	if got := h.files(); !slices.Contains(got, asLink) {
		t.Errorf("the link was deleted: %v", got)
	}
}

func TestARebuildSkipsLinksAndDirectories(t *testing.T) {
	good := nameAt("KN-3811", runTime)
	library, dest, h := libraryOf(t, good)
	outside, outsideName := outsideFile(t, h)

	_ = os.Symlink(filepath.Join(outside, outsideName), filepath.Join(h.dir, nameAt("KN-3811", runTime.Add(-time.Hour))))
	_ = os.Mkdir(filepath.Join(h.dir, nameAt("KN-3811", runTime.Add(-2*time.Hour))), 0o700)

	copies, err := library.Copies(context.Background(), dest)

	if err != nil || len(copies) != 1 || copies[0].Name != good {
		t.Fatalf("got %+v, %v", copies, err)
	}
}

func TestOnlyTheTemporaryFilesOfThePluginAreRemovedBeforeARun(t *testing.T) {
	h := newHarness(t)
	outside, outsideName := outsideFile(t, h)

	if err := os.MkdirAll(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	mine := "mndw-incoming-zzzzzzzzzzzz"
	kept := []string{
		"mndw-incoming-notes.txt", "mndw-incoming-ABCDEFGHIJ12", "mndw-incoming-abcdefghij1", "mndw-incoming-abcdefghij123",
		"mndw-incoming-dddddddddddd", "mndw-incoming-llllllllllll",
	}

	_ = writeFile(filepath.Join(h.dir, mine), 5)

	for _, name := range kept[:4] {
		_ = writeFile(filepath.Join(h.dir, name), 5)
	}

	_ = os.Mkdir(filepath.Join(h.dir, "mndw-incoming-dddddddddddd"), 0o700)
	_ = os.Symlink(filepath.Join(outside, outsideName), filepath.Join(h.dir, "mndw-incoming-llllllllllll"))

	if run := h.run(Trigger{Kind: KindManual}); !run.OK {
		t.Fatalf("got %+v", run)
	}

	want := append(slices.Clone(kept), firmwareRun)

	slices.Sort(want)

	if got := h.files(); !slices.Equal(got, want) {
		t.Fatalf("files %v, want %v: the plugin's own leftover goes, nothing else", got, want)
	}

	if _, err := os.Stat(filepath.Join(outside, outsideName)); err != nil {
		t.Fatalf("the file behind a link was removed: %v", err)
	}
}

func TestAFinalNameThatExistsIsNeverReplaced(t *testing.T) {
	h := newHarness(t)

	if err := os.MkdirAll(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	existing := filepath.Join(h.dir, firmwareRun)

	if err := os.WriteFile(existing, []byte("older backup"), 0o600); err != nil {
		t.Fatal(err)
	}

	run := h.run(Trigger{Kind: KindManual})

	if run.OK || run.Code != CodeCollision {
		t.Fatalf("got %+v", run)
	}

	if data, _ := os.ReadFile(existing); string(data) != "older backup" {
		t.Fatalf("the older backup was replaced: %q", data)
	}

	if got := h.files(); !slices.Equal(got, []string{firmwareRun}) {
		t.Fatalf("files %v: the new file must not stay as a leftover", got)
	}
}
