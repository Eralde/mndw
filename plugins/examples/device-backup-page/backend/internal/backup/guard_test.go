package backup

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/router"
)

// The router writes the file by the folder's path, so a folder swapped for a
// symlink during the copy may send the file elsewhere. Nothing of the result is
// touched then.
func TestAFolderSwappedDuringTheCopyFailsTheRunAndLeavesTheFilesAlone(t *testing.T) {
	for name, outcome := range map[string]func(path string) error{
		"the copy worked":        func(string) error { return nil },
		"the copy was refused":   func(string) error { return &router.CopyError{Code: "1", Message: "stop here"} },
		"the answer was late":    func(string) error { return router.ErrUnreachable },
		"the file was too small": func(string) error { return nil },
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			other := t.TempDir()
			older := nameAt("KN-3811", runTime.Add(-24*time.Hour))

			if err := os.MkdirAll(h.dir, 0o700); err != nil {
				t.Fatal(err)
			}

			_ = writeFile(filepath.Join(h.dir, older), 500)

			h.router.copyFn = func(_ int, _, _, incoming string) error {
				size := 300

				if strings.Contains(name, "small") {
					size = minCopy - 1
				}

				_ = writeFile(filepath.Join(h.dir, incoming), size)

				if err := os.Rename(h.dir, h.dir+".real"); err != nil {
					t.Error(err)
				}

				if err := os.Symlink(other, h.dir); err != nil {
					t.Error(err)
				}

				return outcome(incoming)
			}

			run := h.run(Trigger{Kind: KindManual})

			if run.OK || run.Code != CodeUnsafeFolder || run.Name != "" {
				t.Fatalf("got %+v", run)
			}

			held, _ := os.ReadDir(h.dir + ".real")
			names := make([]string, len(held))

			for index, entry := range held {
				names[index] = entry.Name()
			}

			if want := []string{older, "mndw-incoming-abcdefghij12"}; !slices.Equal(names, want) {
				t.Fatalf("files %v, want %v: nothing may be renamed, deleted or indexed", names, want)
			}

			if left, _ := os.ReadDir(other); len(left) != 0 {
				t.Fatalf("the plugin wrote into the folder behind the link: %v", left)
			}

			if _, found := h.store.Index(); found {
				copies, _ := h.store.Index()

				for _, entry := range copies {
					if strings.HasSuffix(entry.Name, naming.UnconfirmedSuffix) {
						t.Fatalf("an unconfirmed copy was indexed: %+v", entry)
					}
				}
			}
		})
	}
}

func TestADiskOnAnotherFileSystemThanTheOneResolvedIsNotUsed(t *testing.T) {
	h := newHarness(t)

	h.disks.dev = "0:0"

	run := h.run(Trigger{Kind: KindManual})

	if run.OK || run.Code != CodeUnsafeFolder || h.router.copyCalls() != 0 {
		t.Fatalf("got %+v after %d copies", run, h.router.copyCalls())
	}
}

// growing makes the leftover bigger at each look, the way a copy still going does.
func (h *harness) growing(path string) {
	size := 100

	h.runner.opt.After = func(d time.Duration) <-chan time.Time {
		ready := make(chan time.Time)

		if d == watchPoll {
			size += 100

			_ = writeFile(path, size)
		}

		close(ready)

		return ready
	}
}

func TestACopyThatMayStillBeWritingBlocksTheNextRun(t *testing.T) {
	h := newHarness(t)
	leftover := filepath.Join(h.dir, "mndw-incoming-zzzzzzzzzzzz")

	if err := os.MkdirAll(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	_ = writeFile(leftover, 100)

	h.growing(leftover)

	run := h.run(Trigger{Kind: KindManual})

	if run.OK || run.Code != CodePreviousCopyActive || h.router.copyCalls() != 0 {
		t.Fatalf("got %+v after %d copies", run, h.router.copyCalls())
	}

	if _, err := os.Stat(leftover); err != nil || len(h.files()) != 1 {
		t.Fatalf("the file still being written must stay: %v, %v", err, h.files())
	}
}

func TestAStableLeftoverIsKeptAsUnconfirmedWhenBigAndDeletedWhenSmall(t *testing.T) {
	h := newHarness(t)
	big, small := filepath.Join(h.dir, "mndw-incoming-bbbbbbbbbbbb"), filepath.Join(h.dir, "mndw-incoming-ssssssssssss")
	wrote := runTime.Add(-5 * time.Hour)

	if err := os.MkdirAll(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	_ = writeFile(big, 300)
	_ = writeFile(small, minCopy-1)

	if err := os.Chtimes(big, wrote, wrote); err != nil {
		t.Fatal(err)
	}

	// The copy that follows fails, so no confirmed copy supersedes the kept one.
	h.router.copyFn = func(int, string, string, string) error { return &router.CopyError{Code: "1", Message: "stop here"} }

	run := h.run(Trigger{Kind: KindManual})
	adopted := naming.Unconfirmed(naming.Build(naming.Fields(identity), wrote))

	if run.Code != CodeCopyFailed || run.Unconfirmed {
		t.Fatalf("got %+v", run)
	}

	if want := []string{adopted}; !slices.Equal(h.files(), want) {
		t.Fatalf("files %v, want %v: the big file is kept under the firmware's name, the small one is gone", h.files(), want)
	}

	copies, _ := h.runner.opt.Library.Copies(context.Background(), h.dest())

	if len(copies) != 1 || copies[0].Name != adopted || !copies[0].Unconfirmed || copies[0].Size != 300 ||
		!copies[0].Time.Equal(wrote) {
		t.Fatalf("index %+v", copies)
	}
}

func TestACopyKeptAfterATimeoutKeepsItsRecordWhenTheIndexCannotBeWritten(t *testing.T) {
	h := newHarness(t)

	// Execute asks for the identity once; the index rebuild inside Add asks again.
	h.router.identityFrom = 2
	h.router.copyFn = func(_ int, _, _, incoming string) error {
		_ = writeFile(filepath.Join(h.dir, incoming), 300)

		return router.ErrUnreachable
	}

	run := h.run(Trigger{Kind: KindManual})

	if run.OK || run.Code != CodeTimeout || !run.Unconfirmed || run.Size != 300 || run.Name == "" ||
		!strings.HasSuffix(run.Name, naming.UnconfirmedSuffix) || !strings.Contains(run.Message, "does not answer") {
		t.Fatalf("got %+v: the record must say where the file is", run)
	}

	if want := []string{run.Name}; !slices.Equal(h.files(), want) {
		t.Fatalf("files %v", h.files())
	}
}
