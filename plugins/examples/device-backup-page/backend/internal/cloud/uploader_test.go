package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/store"
)

func TestRunEndSendsOnlyNewestConfirmedCopyNotInSent(t *testing.T) {
	cases := []struct {
		name       string
		markNewest bool
		want       string
	}{
		{name: "newest copy", want: "newest"},
		{name: "newest already sent", markNewest: true},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
			newer := makeTestCopy(now.Add(time.Minute), "KN-3811")
			newer.Size = int64(len("new-data"))
			newestRead := make(chan struct{}, 1)
			h := newCloudHarnessWithOwed(t, now, nil, func(h *cloudHarness) {
				h.addCopy(newer, []byte("new-data"))

				h.newestFn = func(context.Context) (store.Copy, bool, error) {
					newestRead <- struct{}{}

					return newer, true, nil
				}

				if test.markNewest {
					if err := h.store.UpdateCloudState(func(state *store.CloudState) {
						state.Sent = []store.CloudSent{{Name: newer.Name, At: newer.Time}}
					}); err != nil {
						t.Fatal(err)
					}
				}
			})

			h.u.RunEnded()
			awaitSignal(t, newestRead)

			if test.want == "" {
				select {
				case name := <-h.remote.statCalls:
					t.Fatalf("already-sent newest caused an older upload: %s", name)
				case <-time.After(40 * time.Millisecond):
				}
			} else {
				awaitUploadLog(t, h)
			}

			h.stop(t)
			if got := h.u.Status(); got != (Status{}) {
				t.Fatalf("status after attempt end %+v, want zero status", got)
			}

			opened := h.openedNames()

			if test.want == "" {
				if len(opened) != 0 {
					t.Fatalf("opened copies %v, want none", opened)
				}

				return
			}

			if len(opened) != 1 || opened[0] != newer.Name {
				t.Fatalf("opened copies %v, want only %q", opened, newer.Name)
			}

			if state := h.store.CloudState(); state.Last == nil || !state.Last.OK || state.Last.Name != newer.Name {
				t.Fatalf("upload state %+v, want successful %q", state, newer.Name)
			}
		})
	}
}

func TestSaveCancelsAttemptBeforeUsingSavedSettings(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var newestCalls atomic.Int32
	folders := make(chan string, 2)
	var copy store.Copy
	h := newCloudHarnessWithOwed(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC), nil, func(h *cloudHarness) {
		copy = h.copies[h.newest]
		h.newestFn = func(context.Context) (store.Copy, bool, error) {
			if newestCalls.Add(1) == 1 {
				close(entered)
				<-release
			}

			return copy, true, nil
		}
		h.remoteFn = func(settings store.Cloud) (Remote, error) {
			folders <- settings.Folder

			return h.remote, nil
		}
	})

	h.u.RunEnded()
	awaitSignal(t, entered)

	settings := h.store.Cloud()
	settings.Folder = "new-backups"
	if err := h.u.Save(settings); err != nil {
		t.Fatal(err)
	}

	close(release)
	awaitUploadLog(t, h)
	h.stop(t)

	select {
	case folder := <-folders:
		if folder != "new-backups" {
			t.Fatalf("upload used folder %q, want the saved folder", folder)
		}
	default:
		t.Fatal("new destination was not used")
	}

	if state := h.store.CloudState(); state.Last == nil || !state.Last.OK || state.Last.Name != copy.Name {
		t.Fatalf("reconfigured upload state %+v", state.Last)
	}
}

func TestForgetCancelsRunningAttempt(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	releaseAttempt := func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}
	t.Cleanup(releaseAttempt)

	canceled := make(chan error, 1)
	var calls atomic.Int32
	h := newCloudHarnessWithOwed(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC), nil, func(h *cloudHarness) {
		copy := h.copies[h.newest]
		h.newestFn = func(ctx context.Context) (store.Copy, bool, error) {
			if calls.Add(1) == 1 {
				close(entered)
				<-release
				canceled <- ctx.Err()
			}

			return copy, true, nil
		}
	})

	h.u.RunEnded()
	awaitSignal(t, entered)

	if err := h.u.Forget(); err != nil {
		t.Fatal(err)
	}

	releaseAttempt()
	if err := <-canceled; !errors.Is(err, context.Canceled) {
		t.Fatalf("running attempt context error %v, want context.Canceled", err)
	}

	h.stop(t)
}

func TestNewCopyCancelsUploadAndWins(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	oldCopy := h.copies[h.newest]
	newCopy := makeTestCopy(oldCopy.Time.Add(time.Minute), "KN-3811")
	newCopy.Size = int64(len("new-data"))
	entered, canceled := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	h.remote.uploadFn = func(ctx context.Context, name string, _ io.ReadSeeker, size int64, sent func(int64)) error {
		if calls.Add(1) == 1 {
			close(entered)
			<-ctx.Done()
			close(canceled)

			return nil
		}

		return finishFakeUpload(h.remote, name, size, sent)
	}

	h.u.RunEnded()
	awaitSignal(t, entered)
	h.addCopy(newCopy, []byte("new-data"))
	h.u.RunEnded()
	awaitSignal(t, canceled)
	awaitUploadLog(t, h)
	h.stop(t)

	state := h.store.CloudState()

	oldSent := false

	for _, entry := range state.Sent {
		if entry.Name == oldCopy.Name {
			oldSent = true
		}
	}

	if state.Last == nil || !state.Last.OK || state.Last.Name != newCopy.Name || oldSent {
		t.Fatalf("new copy did not win: %+v", state)
	}

	if calls.Load() != 2 {
		t.Fatalf("upload calls %d, want canceled old copy and one new copy", calls.Load())
	}
}

func TestRunStartPausesCloudAndRunEndSendsNewest(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	oldCopy := h.copies[h.newest]
	newCopy := makeTestCopy(oldCopy.Time.Add(time.Minute), "KN-3811")
	newCopy.Size = int64(len("new-data"))
	entered, canceled := make(chan struct{}), make(chan struct{})
	var inRun atomic.Bool
	var newDuringRun atomic.Bool
	var calls atomic.Int32
	h.remote.uploadFn = func(ctx context.Context, name string, _ io.ReadSeeker, size int64, sent func(int64)) error {
		if name == newCopy.Name && inRun.Load() {
			newDuringRun.Store(true)
		}

		if calls.Add(1) == 1 {
			close(entered)
			<-ctx.Done()
			close(canceled)

			return ctx.Err()
		}

		return finishFakeUpload(h.remote, name, size, sent)
	}

	h.u.RunEnded()
	awaitSignal(t, entered)

	select {
	case got := <-h.remote.statCalls:
		if got != oldCopy.Name {
			t.Fatalf("first Stat name %q, want %q", got, oldCopy.Name)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for the first Stat")
	}

	inRun.Store(true)
	h.addCopy(newCopy, []byte("new-data"))
	h.u.RunStarted()
	awaitSignal(t, canceled)

	select {
	case name := <-h.remote.statCalls:
		if name == newCopy.Name {
			t.Fatalf("new copy was sent during the run: %s", name)
		}
	case <-time.After(40 * time.Millisecond):
	}

	inRun.Store(false)
	h.u.RunEnded()
	awaitUploadLog(t, h)
	awaitRetentionLog(t, h)
	h.stop(t)

	state := h.store.CloudState()

	if newDuringRun.Load() || state.Last == nil || !state.Last.OK || state.Last.Name != newCopy.Name {
		t.Fatalf("run pause/resume state %+v, uploaded during run=%v", state, newDuringRun.Load())
	}
}

func TestCanceledAttemptWritesNoCompletionState(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	copy := h.copies[h.newest]
	entered, canceled, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	h.remote.uploadFn = func(ctx context.Context, _ string, _ io.ReadSeeker, _ int64, _ func(int64)) error {
		close(entered)
		<-ctx.Done()
		close(canceled)
		<-release

		return &Error{Code: CodeServer, Step: "put"}
	}

	h.u.RunEnded()
	awaitSignal(t, entered)

	before := h.store.CloudState()

	if before.Owed == nil || before.Owed.Name != copy.Name || before.Owed.Attempt != 1 {
		t.Fatalf("attempt counter before cancel %+v", before.Owed)
	}

	h.u.RunStarted()
	awaitSignal(t, canceled)
	close(release)
	awaitUploaderStopped(t, h)
	h.stop(t)

	after := h.store.CloudState()

	if after.Owed == nil || *after.Owed != *before.Owed || len(after.Sent) != 0 || after.Last != nil {
		t.Fatalf("canceled attempt wrote completion state: before=%+v after=%+v", before, after)
	}
}

func TestCanceledRetentionDoesNotRewriteSentState(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	listStarted, release := make(chan struct{}), make(chan struct{})
	h.remote.listFn = func(context.Context) ([]Entry, error) {
		close(listStarted)
		<-release

		return nil, nil
	}

	h.u.RunEnded()
	awaitUploadLog(t, h)
	awaitSignal(t, listStarted)

	before := h.store.CloudState()

	if len(before.Sent) != 1 {
		t.Fatalf("upload sent state before cancel %+v", before.Sent)
	}

	h.u.RunStarted()
	close(release)
	awaitUploaderStopped(t, h)

	after := h.store.CloudState()

	h.stop(t)

	if len(after.Sent) != 1 || after.Sent[0] != before.Sent[0] {
		t.Fatalf("canceled retention rewrote sent marks: before=%+v after=%+v", before.Sent, after.Sent)
	}
}

func TestRetryDelaysThenStops(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.remote.statFn = func(context.Context, string) (Entry, error) {
		return Entry{}, &Error{Code: CodeServer, RemoteStatus: 503, Step: "stat"}
	}
	wantDelays := []time.Duration{5 * time.Minute, 30 * time.Minute, 2 * time.Hour}

	h.u.RunEnded()

	for attempt := 1; attempt <= len(wantDelays)+1; attempt++ {
		awaitUploadLog(t, h)

		if attempt > len(wantDelays) {
			break
		}

		timer := h.timers.next(t)

		if timer.delay != wantDelays[attempt-1] {
			t.Fatalf("retry %d delay %v, want %v", attempt, timer.delay, wantDelays[attempt-1])
		}

		status := h.u.Status()

		if !status.RetryAt.Equal(h.clock.Now().Add(timer.delay)) {
			t.Fatalf("retry status %+v", status)
		}

		timer.ch <- h.clock.Now().Add(timer.delay)
	}

	h.stop(t)

	state := h.store.CloudState()

	if state.Last == nil || state.Last.Code != CodeServer || state.Last.Host != "dav.example.test" || state.Owed != nil {
		t.Fatalf("state after final retry %+v", state)
	}

	if !strings.Contains(h.logs.output(), "host=dav.example.test") {
		t.Fatalf("failure log missing destination host: %s", h.logs.output())
	}

	if len(h.timers.calls) != 0 {
		t.Fatal("retry scheduled after fourth attempt")
	}
}

func TestRunEndResetsRetryAttempt(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.remote.statFn = func(context.Context, string) (Entry, error) {
		return Entry{}, &Error{Code: CodeServer, RemoteStatus: 503, Step: "stat", Host: "dav.example.test"}
	}

	h.u.RunEnded()
	awaitUploadLog(t, h)

	first := h.timers.next(t)

	if first.delay != 5*time.Minute {
		t.Fatalf("first retry delay %v, want five minutes", first.delay)
	}

	first.ch <- h.clock.Now().Add(first.delay)

	awaitUploadLog(t, h)

	second := h.timers.next(t)

	if second.delay != 30*time.Minute {
		t.Fatalf("second retry delay %v, want thirty minutes", second.delay)
	}

	h.u.RunEnded()
	awaitUploadLog(t, h)

	third := h.timers.next(t)

	h.stop(t)

	if third.delay != 5*time.Minute {
		t.Fatalf("retry after run end %v, want five minutes", third.delay)
	}
}

func TestUploadTimeoutMapsToCloudTimeout(t *testing.T) {
	h := newCloudHarnessWithOwed(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC), nil, func(h *cloudHarness) {
		h.uploadTimeout = 25 * time.Millisecond
		h.remote.uploadFn = func(ctx context.Context, _ string, _ io.ReadSeeker, _ int64, _ func(int64)) error {
			<-ctx.Done()

			return &Error{Code: CodeUnreachable, Step: "put"}
		}
	})

	h.u.RunEnded()
	awaitUploadLog(t, h)

	timer := h.timers.next(t)
	state := h.store.CloudState()

	h.stop(t)

	if timer.delay != 5*time.Minute {
		t.Fatalf("timeout retry delay %v, want five minutes", timer.delay)
	}

	if state.Last == nil || state.Last.Code != CodeTimeout {
		t.Fatalf("upload deadline state %+v, want cloud-timeout", state.Last)
	}
}

func TestSentMarksFollowUploadOrderAcrossClockJump(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	var current, future store.Copy
	h := newCloudHarnessWithOwed(t, now, nil, func(h *cloudHarness) {
		current = h.copies[h.newest]
		future = makeTestCopy(now.Add(time.Hour), "KN-3811")
		h.remote.entries[future.Name] = Entry{Name: future.Name, Size: future.Size}

		if err := h.store.UpdateCloudState(func(state *store.CloudState) {
			state.Sent = []store.CloudSent{{Name: future.Name, At: future.Time}}
		}); err != nil {
			t.Fatal(err)
		}
	})

	h.u.RunEnded()
	awaitUploadLog(t, h)
	awaitRetentionLog(t, h)
	h.stop(t)

	state := h.store.CloudState()

	if len(state.Sent) != 2 || state.Sent[0].Name != future.Name || state.Sent[1].Name != current.Name {
		t.Fatalf("sent marks %v, want upload order [%q %q]", state.Sent, future.Name, current.Name)
	}

	if _, newest := SentSummary(state.Sent); newest != current.Name {
		t.Fatalf("sent summary newest %q, want latest upload %q", newest, current.Name)
	}
}

func TestListingFailureKeepsNewestInSentSummary(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newCloudHarness(t, now)
	current := h.copies[h.newest]
	prior := makeTestCopy(now.Add(-time.Hour), "KN-3811")
	if err := h.store.UpdateCloudState(func(state *store.CloudState) {
		state.Sent = []store.CloudSent{{Name: prior.Name, At: prior.Time}}
	}); err != nil {
		t.Fatal(err)
	}
	h.remote.listFn = func(context.Context) ([]Entry, error) {
		return nil, &Error{Code: CodeAuth, Step: "list"}
	}

	h.u.RunEnded()
	awaitUploadLog(t, h)
	awaitRetentionLog(t, h)
	h.stop(t)

	state := h.store.CloudState()
	count, newest := SentSummary(state.Sent)
	if count != 2 || newest != current.Name || state.Warning != CodeAuth {
		t.Fatalf("failed listing state %+v, summary=(%d, %q)", state, count, newest)
	}
}

func TestRestartResumesFromCrashCounter(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	copy := makeTestCopy(now, "KN-3811")
	h := newCloudHarnessWithOwed(t, now, &store.CloudOwed{Name: copy.Name, Attempt: 3}, func(h *cloudHarness) {
		h.remote.statFn = func(context.Context, string) (Entry, error) {
			if owed := h.store.CloudState().Owed; owed == nil || owed.Attempt != 4 {
				t.Errorf("resumed attempt state %+v, want attempt 4", owed)
			}

			return Entry{}, ErrNotFound
		}
	})

	awaitUploadLog(t, h)
	h.stop(t)

	if state := h.store.CloudState(); state.Last == nil || !state.Last.OK || state.Owed != nil {
		t.Fatalf("restart result %+v", state)
	}
}

func TestRestartLimitClearsOwedAtAttemptFour(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	copy := makeTestCopy(now, "KN-3811")
	h := newCloudHarnessWithOwed(t, now, &store.CloudOwed{Name: copy.Name, Attempt: 4})

	h.stop(t)

	state := h.store.CloudState()

	if state.Owed != nil {
		t.Fatalf("restart limit left owed attempt: %+v", state.Owed)
	}

	if calls := h.remote.callSnapshot(); len(calls) != 0 {
		t.Fatalf("restart limit made remote calls: %v", calls)
	}

	if state.Last != nil || len(state.Sent) != 0 {
		t.Fatalf("restart limit changed upload state: %+v", state)
	}
}

func TestSendNowRefusals(t *testing.T) {
	cases := []struct {
		name string
		code string
		set  func(*testing.T, *cloudHarness)
	}{
		{name: "busy", code: CodeBusy, set: func(_ *testing.T, h *cloudHarness) { h.u.RunStarted() }},
		{name: "off", code: CodeOff, set: func(t *testing.T, h *cloudHarness) {
			settings := h.store.Cloud()
			settings.Enabled = false

			if err := h.store.SaveCloud(settings); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "no copy", code: CodeNoCopy, set: func(_ *testing.T, h *cloudHarness) {
			h.mu.Lock()

			h.newest = ""

			h.mu.Unlock()
		}},
		{name: "already sent", code: CodeAlready, set: func(t *testing.T, h *cloudHarness) {
			copy := h.copies[h.newest]

			if err := h.store.UpdateCloudState(func(state *store.CloudState) {
				state.Sent = []store.CloudSent{{Name: copy.Name, At: copy.Time}}
			}); err != nil {
				t.Fatal(err)
			}
		}},
		{name: "waiting retry", code: CodeAlready, set: func(t *testing.T, h *cloudHarness) {
			h.remote.statFn = func(context.Context, string) (Entry, error) {
				return Entry{}, &Error{Code: CodeServer}
			}

			h.u.RunEnded()
			awaitUploadLog(t, h)

			_ = h.timers.next(t)
		}},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))

			test.set(t, h)

			if err := h.u.SendNow(); errorCode(err) != test.code {
				t.Fatalf("SendNow error %v, want %q", err, test.code)
			}
		})
	}
}

func TestSendNowDoesNotRestartActiveUpload(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	entered, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	h.remote.uploadFn = func(_ context.Context, name string, _ io.ReadSeeker, size int64, sent func(int64)) error {
		calls.Add(1)
		close(entered)
		<-release

		return finishFakeUpload(h.remote, name, size, sent)
	}

	h.u.RunEnded()
	awaitSignal(t, entered)
	status := h.u.Status()
	if status.Name != h.copies[h.newest].Name || status.Size != h.copies[h.newest].Size || !status.RetryAt.IsZero() {
		t.Fatalf("active upload status %+v", status)
	}

	if err := h.u.SendNow(); errorCode(err) != CodeAlready {
		t.Fatalf("active SendNow error %v, want %q", err, CodeAlready)
	}

	if calls.Load() != 1 {
		t.Fatalf("active upload restarted %d times", calls.Load())
	}

	close(release)
	awaitUploadLog(t, h)
	h.stop(t)
}

func TestStatPrecedesUploadAndRejectsDifferentSize(t *testing.T) {
	cases := []struct {
		name       string
		stat       func(*fakeRemote, store.Copy) func(context.Context, string) (Entry, error)
		wantUpload bool
		wantCode   string
	}{
		{name: "missing uploads", wantUpload: true},
		{name: "same size marks sent", stat: func(remote *fakeRemote, copy store.Copy) func(context.Context, string) (Entry, error) {
			return func(_ context.Context, name string) (Entry, error) {
				remote.mu.Lock()

				remote.entries[name] = Entry{Name: name, Size: copy.Size}

				remote.mu.Unlock()

				return Entry{Name: name, Size: copy.Size}, nil
			}
		}},
		{name: "different size is a conflict", stat: func(_ *fakeRemote, _ store.Copy) func(context.Context, string) (Entry, error) {
			return func(_ context.Context, name string) (Entry, error) { return Entry{Name: name, Size: 1}, nil }
		}, wantCode: CodeExists},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
			copy := h.copies[h.newest]

			if test.stat != nil {
				h.remote.statFn = test.stat(h.remote, copy)
			}

			h.u.RunEnded()
			awaitUploadLog(t, h)
			h.stop(t)

			calls := h.remote.callSnapshot()

			if len(calls) == 0 || !strings.HasPrefix(calls[0], "stat:") {
				t.Fatalf("first remote operation %v, want Stat", calls)
			}

			uploads := 0

			for _, call := range calls {
				if strings.HasPrefix(call, "upload:") {
					uploads++
				}
			}

			if (uploads > 0) != test.wantUpload {
				t.Fatalf("remote calls %v, want upload=%v", calls, test.wantUpload)
			}

			state := h.store.CloudState()

			if state.Last == nil || state.Last.Code != test.wantCode {
				t.Fatalf("last result %+v, want code %q", state.Last, test.wantCode)
			}
		})
	}
}

func TestFailureMappingAndRetry(t *testing.T) {
	cases := []struct {
		name          string
		setup         func(*testing.T, *cloudHarness)
		code          string
		step          string
		final         bool
		retrySucceeds bool
	}{
		{
			name: "disk not mounted while finding newest",
			setup: func(t *testing.T, h *cloudHarness) {
				var calls atomic.Int32
				copy := h.copies[h.newest]
				h.newestFn = func(context.Context) (store.Copy, bool, error) {
					if calls.Add(1) == 1 {
						return store.Copy{}, false, disk.ErrNotMounted
					}

					return copy, true, nil
				}
			},
			code: CodeDiskAway, step: "open", retrySucceeds: true,
		},
		{
			name: "copy gone from the index ends the attempt",
			setup: func(_ *testing.T, h *cloudHarness) {
				h.setOpenError(fmt.Errorf("index: %w", backup.ErrNoCopy))
			},
			code: CodeNoCopy, step: "open", final: true,
		},
		{
			name: "unknown local listing error",
			setup: func(_ *testing.T, h *cloudHarness) {
				h.newestFn = func(context.Context) (store.Copy, bool, error) {
					return store.Copy{}, false, errors.New("private router path")
				}
			},
			code: CodeReadFailed, step: "open",
		},
		{
			name: "unknown remote error",
			setup: func(_ *testing.T, h *cloudHarness) {
				h.remote.statFn = func(context.Context, string) (Entry, error) {
					return Entry{}, errors.New("router-user secret-test-value")
				}
			},
			code: CodeServer,
		},
		{
			name: "local open error",
			setup: func(_ *testing.T, h *cloudHarness) {
				h.setOpenError(errors.New("router-user secret-test-value"))
			},
			code: CodeReadFailed, step: "open",
		},
		{
			name: "mid-read error overrides remote error",
			setup: func(t *testing.T, h *cloudHarness) {
				copy := h.copies[h.newest]
				h.openFn = func(context.Context, string) (io.ReadSeekCloser, store.Copy, error) {
					return &midReadFailure{}, copy, nil
				}
				h.remote.uploadFn = func(_ context.Context, _ string, body io.ReadSeeker, _ int64, _ func(int64)) error {
					if _, err := body.Seek(0, io.SeekStart); err != nil {
						return err
					}

					_, _ = io.Copy(io.Discard, body)

					return &Error{Code: CodeAuth, Step: "put"}
				}
			},
			code: CodeReadFailed, step: "put",
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
			test.setup(t, h)
			h.u.RunEnded()
			awaitUploadLog(t, h)
			if test.final {
				h.stop(t)
				state := h.store.CloudState()
				if state.Last == nil || state.Last.Code != test.code || state.Last.Step != test.step ||
					state.Owed != nil || !h.u.Status().RetryAt.IsZero() {
					t.Fatalf("final failure state %+v and status %+v", state, h.u.Status())
				}

				return
			}

			timer := h.timers.next(t)
			state := h.store.CloudState()
			if timer.delay != firstRetryDelay || state.Last == nil || state.Last.Code != test.code ||
				state.Last.Step != test.step {
				t.Fatalf("failure timer %v and state %+v, want code %q step %q", timer.delay, state.Last, test.code, test.step)
			}

			encoded, err := json.Marshal(state.Last)
			if err != nil {
				t.Fatal(err)
			}

			for _, value := range []string{"router-user", "secret-test-value", "private router path"} {
				if strings.Contains(h.logs.output(), value) || strings.Contains(string(encoded), value) {
					t.Fatalf("private text %q appeared in logs or stored error", value)
				}
			}

			if test.retrySucceeds {
				timer.ch <- h.clock.Now().Add(timer.delay)
				awaitUploadLog(t, h)
				if !h.u.Status().RetryAt.IsZero() {
					t.Fatalf("retry time %v, want cleared after successful retry", h.u.Status().RetryAt)
				}

				state = h.store.CloudState()
				if state.Last == nil || !state.Last.OK {
					t.Fatalf("retry did not complete successfully: %+v", state.Last)
				}
			}

			h.stop(t)
		})
	}
}

func TestSentMarksKeepLast64(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newCloudHarness(t, now)
	current := h.copies[h.newest]
	settings := h.store.Cloud()
	settings.NoDelete = true

	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}

	prior := make([]store.CloudSent, 0, 70)

	for index := 0; index < 70; index++ {
		copy := makeTestCopy(now.Add(time.Duration(index-70)*time.Minute), "KN-3811")
		prior = append(prior, store.CloudSent{Name: copy.Name, At: copy.Time})
		h.remote.entries[copy.Name] = Entry{Name: copy.Name, Size: copy.Size}
	}

	if err := h.store.UpdateCloudState(func(state *store.CloudState) { state.Sent = prior }); err != nil {
		t.Fatal(err)
	}

	h.u.RunEnded()
	awaitUploadLog(t, h)
	h.stop(t)

	sent := h.store.CloudState().Sent

	currentSent := false

	for _, entry := range sent {
		if entry.Name == current.Name {
			currentSent = true
		}
	}

	if len(sent) != 64 || !currentSent {
		t.Fatalf("sent marks have %d entries and current=%v, want 64 and current", len(sent), currentSent)
	}
}

func TestRetentionPrunesDeletedAndVanishedMarks(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newCloudHarness(t, now)
	current := h.copies[h.newest]
	old := makeTestCopy(now.Add(-time.Hour), "KN-3811")
	vanished := makeTestCopy(now.Add(-2*time.Hour), "KN-3811")
	settings := h.store.Cloud()
	settings.KeepCloud = 1

	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}

	h.remote.entries[old.Name] = Entry{Name: old.Name, Size: old.Size}

	if err := h.store.UpdateCloudState(func(state *store.CloudState) {
		state.Sent = []store.CloudSent{{Name: old.Name}, {Name: vanished.Name}}
	}); err != nil {
		t.Fatal(err)
	}

	h.u.RunEnded()
	awaitUploadLog(t, h)
	awaitRetentionLog(t, h)
	h.stop(t)

	state := h.store.CloudState()

	count, newest := SentSummary(state.Sent)
	if len(state.Sent) != 1 || state.Sent[0].Name != current.Name || count != 1 || newest != current.Name {
		t.Fatalf("retention state %+v", state)
	}

	if calls := h.remote.callSnapshot(); !containsCall(calls, "delete:"+old.Name) {
		t.Fatalf("sent old copy was not deleted: %v", calls)
	}
}

func TestRetentionDeleteFailureWarns(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	old := makeTestCopy(time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC), "KN-3811")
	settings := h.store.Cloud()
	settings.KeepCloud = 1

	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}

	h.remote.entries[old.Name] = Entry{Name: old.Name, Size: old.Size}

	if err := h.store.UpdateCloudState(func(state *store.CloudState) {
		state.Sent = []store.CloudSent{{Name: old.Name, At: old.Time}}
	}); err != nil {
		t.Fatal(err)
	}

	h.remote.deleteFn = func(context.Context, string) error { return &Error{Code: CodeForbidden, Step: "delete"} }

	h.u.RunEnded()
	awaitRetentionLog(t, h)
	h.stop(t)

	if warning := h.store.CloudState().Warning; warning != CodeDeleteFailed {
		t.Fatalf("retention warning %q, want %q", warning, CodeDeleteFailed)
	}
}

func finishFakeUpload(remote *fakeRemote, name string, size int64, sent func(int64)) error {
	if sent != nil {
		sent(size)
	}

	remote.mu.Lock()

	remote.entries[name] = Entry{Name: name, Size: size}

	remote.mu.Unlock()

	return nil
}

func errorCode(err error) string {
	var cloudErr *Error

	if errors.As(err, &cloudErr) {
		return cloudErr.Code
	}

	return ""
}

func containsCall(calls []string, want string) bool {
	for _, call := range calls {
		if call == want {
			return true
		}
	}

	return false
}

type midReadFailure struct {
	returned bool
}

func (r *midReadFailure) Read(buffer []byte) (int, error) {
	if r.returned {
		return 0, errors.New("disk read failed")
	}

	r.returned = true

	return copy(buffer, []byte("x")), nil
}

func (r *midReadFailure) Seek(int64, int) (int64, error) {
	r.returned = false

	return 0, nil
}

func (*midReadFailure) Close() error {
	return nil
}

func awaitUploaderStopped(t *testing.T, h *cloudHarness) {
	t.Helper()

	deadline := time.NewTimer(time.Second)
	ticker := time.NewTicker(time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for h.u.Status().Name != "" {
		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatal("uploader did not finish canceled retention")
		}
	}
}
