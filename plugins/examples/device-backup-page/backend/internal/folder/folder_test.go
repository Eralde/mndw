package folder

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
)

// disk makes a mount with a backup folder, a file outside it, and a symlink,
// a directory and a plain file inside it.
type disk struct {
	mount, dir, outside string
}

func newDisk(t *testing.T) disk {
	t.Helper()

	d := disk{mount: t.TempDir(), outside: filepath.Join(t.TempDir(), "outside.txt")}

	d.dir = filepath.Join(d.mount, "backups")

	for path, content := range map[string]string{d.outside: "outside", filepath.Join(d.dir, "plain"): "plain"} {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if err := os.Mkdir(filepath.Join(d.dir, "subdir"), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(d.outside, filepath.Join(d.dir, "link")); err != nil {
		t.Fatal(err)
	}

	return d
}

func devOf(t *testing.T, mount string) string {
	t.Helper()

	dev, err := DeviceOf(mount)
	if err != nil {
		t.Fatal(err)
	}

	return dev
}

func (d disk) outsideIntact(t *testing.T) {
	t.Helper()

	if data, err := os.ReadFile(d.outside); err != nil || string(data) != "outside" {
		t.Fatalf("the file outside the folder was touched: %q, %v", data, err)
	}
}

func TestAFolderThatIsASymlinkIsRefused(t *testing.T) {
	d := newDisk(t)

	if err := os.Symlink(filepath.Dir(d.outside), filepath.Join(d.mount, "linked")); err != nil {
		t.Fatal(err)
	}

	for _, create := range []bool{false, true} {
		if _, err := Open(d.mount, devOf(t, d.mount), "linked", create); !errors.Is(err, ErrUnsafe) {
			t.Errorf("create=%v: got %v, want ErrUnsafe", create, err)
		}
	}

	if _, err := Open(d.mount, devOf(t, d.mount), "backups/../..", true); !errors.Is(err, ErrName) {
		t.Errorf("a path as a folder name: got %v", err)
	}
}

func TestAFolderIsCreatedPrivateOnlyWhenAsked(t *testing.T) {
	mount := t.TempDir()

	if _, err := Open(mount, devOf(t, mount), "new", false); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("got %v", err)
	}

	f, err := Open(mount, devOf(t, mount), "new", true)
	if err != nil {
		t.Fatal(err)
	}

	f.Close()

	if info, err := os.Stat(filepath.Join(mount, "new")); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("got %v, %v", info, err)
	}
}

func TestOnlyRegularFilesAreListedOpenedRenamedOrRemoved(t *testing.T) {
	d := newDisk(t)

	f, err := Open(d.mount, devOf(t, d.mount), "backups", false)
	if err != nil {
		t.Fatal(err)
	}

	defer f.Close()

	entries, err := f.List()
	if err != nil || len(entries) != 1 || entries[0].Name != "plain" || entries[0].Size != 5 {
		t.Fatalf("got %+v, %v: a symlink and a directory are not files of the folder", entries, err)
	}

	for _, name := range []string{"link", "subdir"} {
		if file, _, err := f.Open(name); !errors.Is(err, ErrUnsafe) {
			if file != nil {
				_ = file.Close()
			}

			t.Errorf("Open(%s): got %v", name, err)
		}

		if err := f.Remove(name); !errors.Is(err, ErrUnsafe) {
			t.Errorf("Remove(%s): got %v", name, err)
		}

		if err := f.Rename(name, "renamed"); !errors.Is(err, ErrUnsafe) {
			t.Errorf("Rename(%s): got %v", name, err)
		}
	}

	d.outsideIntact(t)

	for _, name := range []string{"link", "subdir"} {
		if _, err := os.Lstat(filepath.Join(d.dir, name)); err != nil {
			t.Errorf("%s was removed: %v", name, err)
		}
	}
}

func TestNamesThatAreNotOnePlainNameAreRefused(t *testing.T) {
	d := newDisk(t)

	f, _ := Open(d.mount, devOf(t, d.mount), "backups", false)

	defer f.Close()

	for _, name := range []string{"", ".", "..", "../outside.txt", "a/b", `a\b`, "/etc/passwd"} {
		if _, err := f.Regular(name); !errors.Is(err, ErrName) {
			t.Errorf("Regular(%q): got %v", name, err)
		}
	}

	if err := f.Rename("plain", "../moved"); !errors.Is(err, ErrName) {
		t.Errorf("Rename to a path: got %v", err)
	}
}

func TestRenameNeverReplacesAFile(t *testing.T) {
	d := newDisk(t)

	if err := os.WriteFile(filepath.Join(d.dir, "taken"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}

	f, _ := Open(d.mount, devOf(t, d.mount), "backups", false)

	defer f.Close()

	if err := f.Rename("plain", "taken"); !errors.Is(err, ErrExists) {
		t.Fatalf("got %v", err)
	}

	if data, _ := os.ReadFile(filepath.Join(d.dir, "taken")); string(data) != "old" {
		t.Fatalf("the existing file was replaced: %q", data)
	}

	if err := f.Rename("plain", "free"); err != nil {
		t.Fatal(err)
	}

	if names := listNames(t, f); !slices.Contains(names, "free") || slices.Contains(names, "plain") {
		t.Fatalf("got %v", names)
	}
}

func TestAFileSwappedForASymlinkAfterTheCheckIsNotOpenedOrRemoved(t *testing.T) {
	d := newDisk(t)

	f, _ := Open(d.mount, devOf(t, d.mount), "backups", false)

	defer f.Close()

	swapFor := func(target string) func() {
		return func() {
			_ = os.Remove(filepath.Join(d.dir, "plain"))
			_ = os.Symlink(target, filepath.Join(d.dir, "plain"))
		}
	}

	restore := func() {
		_ = os.Remove(filepath.Join(d.dir, "plain"))
		_ = os.WriteFile(filepath.Join(d.dir, "plain"), []byte("plain"), 0o600)
	}

	// A link out of the folder is stopped by the folder itself; a link to another
	// file inside it by the check that the file opened is the file looked at.
	for name, target := range map[string]string{"out of the folder": d.outside, "inside the folder": "sibling"} {
		_ = os.WriteFile(filepath.Join(d.dir, "sibling"), []byte("sibling"), 0o600)

		restore()

		f.afterCheck = swapFor(target)

		if file, _, err := f.Open("plain"); err == nil {
			_ = file.Close()

			t.Errorf("%s: the swapped file was opened", name)
		} else if name == "inside the folder" && !errors.Is(err, ErrUnsafe) {
			t.Errorf("%s: got %v, want ErrUnsafe", name, err)
		}
	}

	// Remove unlinks the name and never follows it.
	restore()

	f.afterCheck = swapFor(d.outside)

	_ = f.Remove("plain")

	d.outsideIntact(t)
}

func TestAFolderSwappedForASymlinkAfterTheCheckIsNotEntered(t *testing.T) {
	d := newDisk(t)
	other := filepath.Join(t.TempDir(), "other")

	if err := os.Mkdir(other, 0o700); err != nil {
		t.Fatal(err)
	}

	// The folder opened is the one that was checked: a folder renamed away and a
	// symlink put in its place leaves the held directory the original.
	f, err := Open(d.mount, devOf(t, d.mount), "backups", false)
	if err != nil {
		t.Fatal(err)
	}

	defer f.Close()

	if err := os.Rename(d.dir, d.dir+".moved"); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(other, d.dir); err != nil {
		t.Fatal(err)
	}

	if names := listNames(t, f); !slices.Equal(names, []string{"plain"}) {
		t.Fatalf("got %v: the held folder must stay the original one", names)
	}
}

func listNames(t *testing.T, f *Folder) []string {
	t.Helper()

	entries, err := f.List()
	if err != nil {
		t.Fatal(err)
	}

	names := make([]string, len(entries))

	for index, entry := range entries {
		names[index] = entry.Name
	}

	slices.Sort(names)

	return names
}

func TestADirectoryOnAnotherFileSystemIsNotTheDisk(t *testing.T) {
	d := newDisk(t)

	dev := devOf(t, d.mount)

	if dev == "" {
		t.Skip("no device numbers on this platform")
	}

	for _, wrong := range []string{"", "0:0", "8:0x"} {
		if _, err := Open(d.mount, wrong, "backups", false); !errors.Is(err, ErrUnsafe) {
			t.Errorf("dev %q: got %v, want ErrUnsafe", wrong, err)
		}
	}

	if f, err := Open(d.mount, dev, "backups", false); err != nil {
		t.Fatalf("the right device: %v", err)
	} else {
		f.Close()
	}

	// The same rule when the path is looked at again after the router's write.
	f, _ := Open(d.mount, dev, "backups", false)

	defer f.Close()

	f.dev = "0:0"

	if err := f.Verify(); !errors.Is(err, ErrUnsafe) {
		t.Fatalf("Verify with another device: got %v", err)
	}
}

func TestVerifyTellsWhetherThePathStillLeadsToTheHeldFolder(t *testing.T) {
	d := newDisk(t)
	other := filepath.Join(t.TempDir(), "other")

	if err := os.Mkdir(other, 0o700); err != nil {
		t.Fatal(err)
	}

	f, err := Open(d.mount, devOf(t, d.mount), "backups", false)
	if err != nil {
		t.Fatal(err)
	}

	defer f.Close()

	if err := f.Verify(); err != nil {
		t.Fatalf("untouched: %v", err)
	}

	moved := d.dir + ".moved"

	if err := os.Rename(d.dir, moved); err != nil {
		t.Fatal(err)
	}

	if err := f.Verify(); !errors.Is(err, ErrUnsafe) {
		t.Errorf("the folder is gone: got %v", err)
	}

	if err := os.Symlink(other, d.dir); err != nil {
		t.Fatal(err)
	}

	if err := f.Verify(); !errors.Is(err, ErrUnsafe) {
		t.Errorf("a symlink took its place: got %v", err)
	}

	_ = os.Remove(d.dir)

	if err := os.Mkdir(d.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := f.Verify(); !errors.Is(err, ErrUnsafe) {
		t.Errorf("another directory took its place: got %v", err)
	}

	_ = os.Remove(d.dir)

	if err := os.Rename(moved, d.dir); err != nil {
		t.Fatal(err)
	}

	if err := f.Verify(); err != nil {
		t.Errorf("the same directory is back: %v", err)
	}
}

func TestRenameIsRefusedWhenTheNameAppearsAfterTheCheck(t *testing.T) {
	linkless := func(string, string) error { return syscall.EPERM }

	for name, link := range map[string]func(string, string) error{"hard link": nil, "claim (no hard links)": linkless} {
		t.Run(name, func(t *testing.T) {
			d := newDisk(t)

			f, _ := Open(d.mount, devOf(t, d.mount), "backups", false)

			defer f.Close()

			f.link = link

			// Another writer creates the final name after the plugin looked.
			f.afterCheck = func() { _ = os.WriteFile(filepath.Join(d.dir, "taken"), []byte("theirs"), 0o600) }

			if err := f.Rename("plain", "taken"); !errors.Is(err, ErrExists) {
				t.Fatalf("got %v", err)
			}

			if data, _ := os.ReadFile(filepath.Join(d.dir, "taken")); string(data) != "theirs" {
				t.Fatalf("the file that appeared was replaced: %q", data)
			}

			if data, _ := os.ReadFile(filepath.Join(d.dir, "plain")); string(data) != "plain" {
				t.Fatalf("the file to rename was lost: %q", data)
			}
		})
	}
}

func TestRenameWithoutHardLinksLeavesOneFileUnderTheNewName(t *testing.T) {
	d := newDisk(t)

	f, _ := Open(d.mount, devOf(t, d.mount), "backups", false)

	defer f.Close()

	f.link = func(string, string) error { return syscall.EMLINK }

	if err := f.Rename("plain", "free"); err != nil {
		t.Fatal(err)
	}

	if names := listNames(t, f); !slices.Equal(names, []string{"free"}) {
		t.Fatalf("got %v", names)
	}

	if data, _ := os.ReadFile(filepath.Join(d.dir, "free")); string(data) != "plain" {
		t.Fatalf("got %q: the content must move, not the empty claim", data)
	}
}

func TestRenameWithHardLinksLeavesOneFileUnderTheNewName(t *testing.T) {
	d := newDisk(t)

	f, _ := Open(d.mount, devOf(t, d.mount), "backups", false)

	defer f.Close()

	if err := f.Rename("plain", "free"); err != nil {
		t.Fatal(err)
	}

	if names := listNames(t, f); !slices.Equal(names, []string{"free"}) {
		t.Fatalf("got %v: the old name must be gone", names)
	}
}
