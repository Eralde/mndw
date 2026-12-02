package services

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func newTestStorage(t *testing.T) (*Storage, string) {
	t.Helper()

	dir := filepath.Join(t.TempDir(), "data")
	storage, err := NewStorage(dir)
	if err != nil {
		t.Fatal(err)
	}

	return storage, dir
}

func TestStorageRoundTrip(t *testing.T) {
	storage, _ := newTestStorage(t)

	if _, err := storage.Get("config.json"); CodeOf(err) != CodeNotFound {
		t.Fatalf("Get of a missing document: %v, want not_found", err)
	}

	if names, err := storage.List(); err != nil || len(names) != 0 {
		t.Fatalf("List of a missing directory = %v, %v", names, err)
	}

	for name, body := range map[string]string{"b.json": "two", "a.json": "one"} {
		if err := storage.Put(name, []byte(body)); err != nil {
			t.Fatal(err)
		}
	}

	if got, err := storage.Get("a.json"); err != nil || string(got) != "one" {
		t.Fatalf("Get = %q, %v", got, err)
	}

	if names, _ := storage.List(); strings.Join(names, ",") != "a.json,b.json" {
		t.Fatalf("List = %v", names)
	}

	if err := storage.Remove("a.json"); err != nil {
		t.Fatal(err)
	}

	if err := storage.Remove("a.json"); err != nil {
		t.Fatalf("Remove of a removed document: %v", err)
	}

	if err := storage.Put("big", make([]byte, MaxDocumentBytes+1)); CodeOf(err) != CodeLimit {
		t.Fatalf("Put over the cap: %v, want limit", err)
	}

	if err := storage.Put("exact", make([]byte, MaxDocumentBytes)); err != nil {
		t.Fatalf("Put at the cap: %v", err)
	}
}

func TestStoragePutIsAtomic(t *testing.T) {
	storage, dir := newTestStorage(t)

	first := bytes.Repeat([]byte("a"), 512<<10)
	second := bytes.Repeat([]byte("b"), 512<<10)

	if err := storage.Put("doc", first); err != nil {
		t.Fatal(err)
	}

	var group sync.WaitGroup

	for _, body := range [][]byte{first, second, first, second} {
		group.Add(1)

		go func() {
			defer group.Done()

			for range 20 {
				if err := storage.Put("doc", body); err != nil {
					t.Error(err)

					return
				}

				got, err := storage.Get("doc")
				if err != nil {
					t.Error(err)

					return
				}

				if !bytes.Equal(got, first) && !bytes.Equal(got, second) {
					t.Error("read a document that is neither version")

					return
				}
			}
		}()
	}

	group.Wait()

	// A write that fails after its temporary file exists (the rename onto a directory) leaves no temporary
	// file behind.
	if err := os.Mkdir(filepath.Join(dir, "occupied"), 0o700); err != nil {
		t.Fatal(err)
	}

	if err := storage.Put("occupied", []byte("x")); err == nil {
		t.Fatal("Put over a directory succeeded")
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}

	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), tempPrefix) {
			t.Fatalf("temporary file %q left behind", entry.Name())
		}
	}
}

func TestStorageFailedPutKeepsOldDocument(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can write into a read-only directory")
	}

	storage, dir := newTestStorage(t)

	if err := storage.Put("doc", []byte("old")); err != nil {
		t.Fatal(err)
	}

	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

	if err := storage.Put("doc", []byte("new")); CodeOf(err) != CodePermission {
		t.Fatalf("Put into a read-only directory = %v, want permission", err)
	}

	if got, err := storage.Get("doc"); err != nil || string(got) != "old" {
		t.Fatalf("Get after the failed Put = %q, %v, want the old document", got, err)
	}
}

func TestStorageRefusesNameOutsideDataDir(t *testing.T) {
	storage, dir := newTestStorage(t)

	outside := filepath.Join(t.TempDir(), "secret")

	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := os.Symlink(outside, filepath.Join(dir, "link")); err != nil {
		t.Skipf("cannot create a symbolic link: %v", err)
	}

	for _, name := range []string{"", "../secret", "a/b", "/etc/passwd", ".hidden", ".put-1.tmp", "a b", strings.Repeat("n", 129)} {
		if err := storage.Put(name, []byte("x")); CodeOf(err) != CodeBadRequest {
			t.Errorf("Put(%q) = %v, want bad_request", name, err)
		}

		if _, err := storage.Get(name); CodeOf(err) != CodeBadRequest {
			t.Errorf("Get(%q) = %v, want bad_request", name, err)
		}

		if err := storage.Remove(name); CodeOf(err) != CodeBadRequest {
			t.Errorf("Remove(%q) = %v, want bad_request", name, err)
		}
	}

	if _, err := storage.Get("link"); CodeOf(err) != CodeNotPermitted {
		t.Errorf("Get through a link = %v, want not_permitted", err)
	}

	if names, _ := storage.List(); len(names) != 0 {
		t.Errorf("List shows a link: %v", names)
	}

	// A name that Get refuses is not listed either, whoever wrote the file.
	if err := os.WriteFile(filepath.Join(dir, strings.Repeat("n", 200)), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	if names, _ := storage.List(); len(names) != 0 {
		t.Errorf("List shows a name that Get refuses: %v", names)
	}
}
