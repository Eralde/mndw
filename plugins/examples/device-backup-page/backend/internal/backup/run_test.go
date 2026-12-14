package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"device-backup-page/internal/disk"
	"device-backup-page/internal/router"
	"device-backup-page/internal/store"
)

func TestARunLeavesOneNamedAndIndexedCopy(t *testing.T) {
	h := newHarness(t)

	// A file of an earlier run and a stranger's file: only the leftover goes.
	if err := os.MkdirAll(h.dir, 0o700); err != nil {
		t.Fatal(err)
	}

	_ = writeFile(filepath.Join(h.dir, "mndw-incoming-zzzzzzzzzzzz"), 5)
	_ = writeFile(filepath.Join(h.dir, "notes.txt"), 5)

	run := h.run(Trigger{Kind: KindManual})

	if !run.OK || run.Name != firmwareRun || run.Size != copyBytes || run.Trigger != KindManual {
		t.Fatalf("got %+v", run)
	}

	if got := h.files(); !slices.Equal(got, []string{firmwareRun, "notes.txt"}) {
		t.Fatalf("files %v: the leftover must be gone and the copy renamed", got)
	}

	copies, err := h.runner.opt.Library.Copies(context.Background(), h.dest())

	if err != nil || len(copies) != 1 || copies[0].Name != firmwareRun || !copies[0].Time.Equal(runTime) {
		t.Fatalf("index %+v, %v", copies, err)
	}

	if h.router.incoming[0] != "mndw-incoming-abcdefghij12" {
		t.Fatalf("the router wrote %s", h.router.incoming[0])
	}
}

func TestARunThatCannotStartSendsNoCopyAndLeavesNothing(t *testing.T) {
	tests := []struct {
		name  string
		setup func(*harness)
		code  string
	}{
		{"no disk chosen", func(h *harness) {
			s := h.store.Settings()
			s.Disk = ""

			_ = h.store.SaveSettings(s)
		}, CodeNoDisk},
		{"no backup password", func(h *harness) { h.router.status.PasswordSet = false }, CodeNoPassword},
		{"firmware without a backup", func(h *harness) { h.router.statusEr = router.ErrUnsupported }, CodeUnsupported},
		{"router session missing", func(h *harness) { h.router.statusEr = router.ErrNoAccess }, CodeNoAccess},
		{"router does not answer", func(h *harness) { h.router.statusEr = router.ErrUnreachable }, CodeTimeout},
		{"disk not listed", func(h *harness) { h.disks.err = disk.ErrNotFound }, CodeDiskMissing},
		{"disk not mounted", func(h *harness) { h.disks.err = disk.ErrNotMounted }, CodeDiskMissing},
		{"disk on flash", func(h *harness) { h.disks.err = disk.ErrUnsupportedFS }, CodeDiskUnsupported},
		{"first run, under 64 MiB free", func(h *harness) {
			h.runner.opt.FirstRunFree = 100
			h.disks.free = 99
		}, CodeNoSpace},
		{"later run, under 1.5 times the last copy", func(h *harness) {
			_ = h.store.SaveState(storeState(2000))
			h.disks.free = 2999
		}, CodeNoSpace},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)

			test.setup(h)

			run := h.run(Trigger{Kind: KindManual})

			if run.OK || run.Code != test.code {
				t.Fatalf("got %+v, want code %s", run, test.code)
			}

			if h.router.copyCalls() != 0 || len(h.files()) != 0 {
				t.Fatalf("copy calls %d, files %v", h.router.copyCalls(), h.files())
			}
		})
	}
}

func TestARunWithEnoughRoomForOneAndAHalfCopiesGoesOn(t *testing.T) {
	h := newHarness(t)

	_ = h.store.SaveState(storeState(2000))
	h.disks.free = 3000

	if run := h.run(Trigger{Kind: KindManual}); !run.OK {
		t.Fatalf("got %+v", run)
	}
}

func TestAMissingFolderIsCheckedAgainAndTheCommandSentOnce(t *testing.T) {
	t.Run("the disk is back", func(t *testing.T) {
		h := newHarness(t)

		h.router.copyFn = func(call int, _, _, incoming string) error {
			if call == 1 {
				return &router.CopyError{Code: "3867624", Message: "no such file"}
			}

			return writeFile(filepath.Join(h.dir, incoming), copyBytes)
		}

		if run := h.run(Trigger{Kind: KindManual}); !run.OK || h.router.copyCalls() != 2 || h.disks.resolves != 2 {
			t.Fatalf("%+v, %d copies, %d disk checks", run, h.router.copyCalls(), h.disks.resolves)
		}
	})

	t.Run("a second refusal means the disk is missing", func(t *testing.T) {
		h := newHarness(t)

		h.router.copyFn = func(int, string, string, string) error {
			return &router.CopyError{Code: "3867624", Message: "no such file"}
		}

		if run := h.run(Trigger{Kind: KindManual}); run.Code != CodeDiskMissing || h.router.copyCalls() != 2 {
			t.Fatalf("%+v, %d copies", run, h.router.copyCalls())
		}
	})

	t.Run("an unknown disk is not tried again", func(t *testing.T) {
		h := newHarness(t)

		h.router.copyFn = func(int, string, string, string) error {
			return &router.CopyError{Code: "3867684", Message: "unknown filesystem"}
		}

		if run := h.run(Trigger{Kind: KindManual}); run.Code != CodeDiskMissing || h.router.copyCalls() != 1 {
			t.Fatalf("%+v, %d copies", run, h.router.copyCalls())
		}
	})
}

func TestACopyThatFailsIsNamedAndNothingIsKept(t *testing.T) {
	tests := []struct {
		name string
		err  error
		code string
		keep bool
	}{
		{"the router refuses", &router.CopyError{Code: "1", Message: "no space left on device"}, CodeCopyFailed, false},
		{"no write access", router.ErrNoAccess, CodeNoAccess, false},
		{"a broken connection", errors.New("closed"), CodeCopyFailed, false},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)

			h.router.copyFn = func(_ int, _, _, incoming string) error {
				_ = writeFile(filepath.Join(h.dir, incoming), 3)

				return test.err
			}

			run := h.run(Trigger{Kind: KindManual})

			if run.OK || run.Code != test.code || run.Message == "" && test.code == CodeCopyFailed {
				t.Fatalf("got %+v", run)
			}

			if got := h.files(); len(got) != 0 && test.code == CodeCopyFailed {
				t.Fatalf("files %v", got)
			}
		})
	}
}

func TestATimeoutDeletesASmallFileThatStoppedGrowing(t *testing.T) {
	h := newHarness(t)

	h.router.copyFn = func(_ int, _, _, incoming string) error {
		_ = writeFile(filepath.Join(h.dir, incoming), minCopy-1)

		return router.ErrUnreachable
	}

	run := h.run(Trigger{Kind: KindManual})

	if run.Code != CodeTimeout || run.Unconfirmed || run.Name != "" || len(h.files()) != 0 {
		t.Fatalf("got %+v, files %v", run, h.files())
	}
}

func TestATimeoutKeepsABigFileThatStoppedGrowingAsUnconfirmed(t *testing.T) {
	h := newHarness(t)

	// A confirmed copy is already there; the timed-out run must not cost it.
	h.run(Trigger{Kind: KindManual})

	h.now = runTime.Add(time.Hour)
	h.router.copyFn = func(_ int, _, _, incoming string) error {
		_ = writeFile(filepath.Join(h.dir, incoming), 300)

		return router.ErrUnreachable
	}

	settings := h.store.Settings()
	settings.KeepLocal = 1

	_ = h.store.SaveSettings(settings)

	run := h.run(Trigger{Kind: KindManual})

	if run.OK || run.Code != CodeTimeout || !run.Unconfirmed || run.Name == "" || run.Size != 300 {
		t.Fatalf("got %+v", run)
	}

	if got := h.files(); !slices.Equal(got, []string{firmwareRun, run.Name}) {
		t.Fatalf("files %v: the kept file is renamed, and the confirmed copy stays although keep is 1", got)
	}

	copies, _ := h.runner.opt.Library.Copies(context.Background(), h.dest())

	if len(copies) != 2 || !copies[0].Unconfirmed || copies[1].Unconfirmed {
		t.Fatalf("index %+v", copies)
	}
}

func TestATimeoutLeavesAFileThatKeepsGrowing(t *testing.T) {
	h := newHarness(t)

	h.router.copyFn = func(_ int, _, _, incoming string) error {
		_ = writeFile(filepath.Join(h.dir, incoming), 300)

		return router.ErrUnreachable
	}

	// Each poll finds the file bigger. After the third the limit comes.
	limit := make(chan time.Time)
	polls := 0

	h.runner.opt.After = func(d time.Duration) <-chan time.Time {
		switch d {
		case watchLimit:
			return limit
		case watchPoll:
			polls++

			if polls > 3 {
				close(limit)

				return nil
			}

			_ = writeFile(filepath.Join(h.dir, "mndw-incoming-abcdefghij12"), 300+100*polls)

			ready := make(chan time.Time)

			close(ready)

			return ready
		}

		return nil
	}

	run := h.run(Trigger{Kind: KindManual})

	if run.Code != CodeTimeout || run.Unconfirmed || len(h.files()) != 1 || h.files()[0] != "mndw-incoming-abcdefghij12" {
		t.Fatalf("got %+v, files %v: a file still being written is left for the next run", run, h.files())
	}
}

func TestACopyThatIsMissingOrTooSmallIsNotABackup(t *testing.T) {
	for name, size := range map[string]int{"missing": -1, "too small": minCopy - 1} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)

			h.router.copyFn = func(_ int, _, _, incoming string) error {
				if size < 0 {
					return nil
				}

				return writeFile(filepath.Join(h.dir, incoming), size)
			}

			run := h.run(Trigger{Kind: KindManual})

			copies, _ := h.runner.opt.Library.Copies(context.Background(), h.dest())

			if run.Code != CodeBadCopy || len(h.files()) != 0 || len(copies) != 0 {
				t.Fatalf("got %+v, files %v, index %v", run, h.files(), copies)
			}
		})
	}
}

func TestOnlyOneRunGoesAtATime(t *testing.T) {
	h := newHarness(t)
	release, inCopy := make(chan struct{}), make(chan struct{})

	h.router.copyFn = func(_ int, _, _, incoming string) error {
		close(inCopy)

		<-release

		return writeFile(filepath.Join(h.dir, incoming), copyBytes)
	}

	if err := h.runner.Start(Trigger{Kind: KindManual}); err != nil {
		t.Fatal(err)
	}

	<-h.started

	if err := h.runner.Start(Trigger{Kind: KindManual}); !errors.Is(err, ErrBusy) {
		t.Fatalf("got %v", err)
	}

	<-inCopy

	if status := h.runner.Status(); !status.Running || status.Phase != PhaseCopying || !status.StartedAt.Equal(runTime) {
		t.Fatalf("got %+v", status)
	}

	close(release)
	h.runner.Wait()

	if status := h.runner.Status(); status.Running || status.Last == nil || !status.Last.OK {
		t.Fatalf("got %+v", status)
	}
}

func TestStoppingThePluginIsNotAFailedRun(t *testing.T) {
	h := newHarness(t)
	ctx, stop := context.WithCancel(context.Background())

	h.build(ctx)

	h.router.copyFn = func(int, string, string, string) error {
		stop()

		return context.Canceled
	}

	if err := h.runner.Start(Trigger{Kind: KindScheduled}); err != nil {
		t.Fatal(err)
	}

	<-h.started
	h.runner.Wait()

	if status := h.runner.Status(); status.Last != nil || !status.RetryAt.IsZero() {
		t.Fatalf("got %+v: nothing to record and no retry", status)
	}
}

func TestAFailedScheduledRunIsTriedAgainThreeTimes(t *testing.T) {
	h := newHarness(t)

	h.router.copyFn = func(int, string, string, string) error { return errors.New("boom") }

	run := h.run(Trigger{Kind: KindScheduled})

	if run.OK || h.runner.Status().RetryAt.IsZero() {
		t.Fatalf("got %+v", run)
	}

	for attempt := 1; attempt <= 3; attempt++ {
		h.retry <- time.Time{}

		<-h.started
		h.runner.Wait()

		last := h.store.State().Last

		if last.Trigger != KindRetry || last.Attempt != attempt {
			t.Fatalf("got %+v, want retry %d", last, attempt)
		}
	}

	if h.runner.Status().RetryAt.After(time.Time{}) || h.router.copyCalls() != 4 {
		t.Fatalf("after the third retry nothing waits any more: %+v, %d copies", h.runner.Status(), h.router.copyCalls())
	}
}

func TestARetryIsNotArmedWhenItCannotHelp(t *testing.T) {
	tests := []struct {
		name    string
		trigger Trigger
		next    time.Duration
	}{
		{"a manual run does not retry", Trigger{Kind: KindManual}, 0},
		{"the next scheduled run comes first", Trigger{Kind: KindScheduled}, 10 * time.Minute},
		{"the next scheduled run comes at the same time", Trigger{Kind: KindScheduled}, retryDelay},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			h := newHarness(t)

			h.router.copyFn = func(int, string, string, string) error { return errors.New("boom") }

			if test.next > 0 {
				h.next = runTime.Add(test.next)
			}

			h.run(test.trigger)

			if !h.runner.Status().RetryAt.IsZero() {
				t.Fatalf("a retry waits at %v", h.runner.Status().RetryAt)
			}
		})
	}
}

func TestAnyRunStartedWhileARetryWaitsTakesItsPlace(t *testing.T) {
	h := newHarness(t)
	fail := true

	h.router.copyFn = func(_ int, _, _, incoming string) error {
		if fail {
			return errors.New("boom")
		}

		return writeFile(filepath.Join(h.dir, incoming), copyBytes)
	}

	h.run(Trigger{Kind: KindScheduled})

	if h.runner.Status().RetryAt.IsZero() {
		t.Fatal("no retry waits")
	}

	fail = false

	if run := h.run(Trigger{Kind: KindManual}); !run.OK {
		t.Fatalf("got %+v", run)
	}

	if got := h.router.copyCalls(); got != 2 || !h.runner.Status().RetryAt.IsZero() {
		t.Fatalf("%d copies, status %+v: the retry must not wait after the manual backup", got, h.runner.Status())
	}
}

func TestAMissedSlotIsShownUntilARunSucceeds(t *testing.T) {
	h := newHarness(t)
	slot := runTime.Add(-30 * time.Hour)

	h.runner.NoteMissed(slot)

	if missed := h.runner.Status().Missed; missed == nil || !missed.Equal(slot) {
		t.Fatalf("got %v", missed)
	}

	h.run(Trigger{Kind: KindScheduled})

	if h.runner.Status().Missed != nil {
		t.Fatal("a successful run must clear the missed mark")
	}
}

func TestNeededForIsTheRunsOwnRule(t *testing.T) {
	const firstRun = 100

	newest := []store.Copy{{Size: 1000}, {Size: 9000}}
	confirmed := &store.Run{OK: true, Size: 400}

	for _, tc := range []struct {
		name   string
		copies []store.Copy
		last   *store.Run
		want   uint64
	}{
		{"the newest copy, 1.5 times", newest, confirmed, 1500},
		{"no copy: the last confirmed run", nil, confirmed, 600},
		{"no copy: a failed run says nothing", nil, &store.Run{OK: false, Size: 400}, firstRun},
		{"no copy: a run without a size says nothing", nil, &store.Run{OK: true}, firstRun},
		{"nothing known: the first-run limit", nil, nil, firstRun},
	} {
		if got := NeededFor(tc.copies, tc.last, firstRun); got != tc.want {
			t.Errorf("%s: got %d, want %d", tc.name, got, tc.want)
		}
	}
}
