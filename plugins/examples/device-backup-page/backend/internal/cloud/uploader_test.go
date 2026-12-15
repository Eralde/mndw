package cloud

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"device-backup-page/internal/schedule"
	"device-backup-page/internal/store"
)

func TestUploadChecksRemoteSizeBeforeSending(t *testing.T) {
	cases := []struct {
		name        string
		stat        func(context.Context, string) (Entry, error)
		wantUploads int
		wantCode    string
		wantSent    bool
	}{
		{
			name:        "missing copy uploads",
			stat:        func(context.Context, string) (Entry, error) { return Entry{}, ErrNotFound },
			wantUploads: 1, wantSent: true,
		},
		{
			name: "same size marks sent without upload",
			stat: func(_ context.Context, name string) (Entry, error) {
				return Entry{Name: name, Size: int64(len("copy-data"))}, nil
			},
			wantSent: true,
		},
		{
			name: "different size is a conflict",
			stat: func(_ context.Context, name string) (Entry, error) {
				return Entry{Name: name, Size: 1}, nil
			},
			wantCode: CodeExists,
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
			h.remote.statFn = test.stat

			copy := h.copies[h.newest]
			h.u.Send(copy)
			waitDone(t, h.u)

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
			if uploads != test.wantUploads {
				t.Fatalf("uploads %d, want %d; calls %v", uploads, test.wantUploads, calls)
			}

			state := h.store.CloudState()
			if test.wantSent != isSent(state.Sent, copy.Name) {
				t.Fatalf("sent mark %v, want %v", isSent(state.Sent, copy.Name), test.wantSent)
			}
			if state.Last == nil || state.Last.Code != test.wantCode {
				t.Fatalf("last result %+v, want code %q", state.Last, test.wantCode)
			}
		})
	}
}

func TestRetryDelaysAndAttemptState(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	var attempts []int
	h.remote.statFn = func(context.Context, string) (Entry, error) {
		owed := h.store.CloudState().Owed
		if owed == nil {
			attempts = append(attempts, -1)
		} else {
			attempts = append(attempts, owed.Attempt)
		}

		return Entry{}, &Error{Code: CodeServer, RemoteStatus: 503, Step: "stat", Host: "dav.example.test"}
	}

	copy := h.copies[h.newest]
	h.u.Send(copy)
	wantDelays := []time.Duration{5 * time.Minute, 30 * time.Minute, 2 * time.Hour}
	for attempt, wantDelay := range wantDelays {
		timer := h.timers.next(t)
		if timer.delay != wantDelay {
			t.Fatalf("retry delay %v, want %v", timer.delay, wantDelay)
		}
		if !h.u.Status().RetryWaiting {
			t.Fatal("retry is not reported as waiting")
		}
		timer.ch <- h.clock.Now().Add(wantDelay)
		if attempt+1 < len(wantDelays) {
			<-h.remote.statCalls
		}
	}
	<-h.remote.statCalls
	waitDone(t, h.u)

	if len(attempts) != 4 {
		t.Fatalf("stat attempts %v, want four", attempts)
	}
	for index, attempt := range attempts {
		if attempt != index+1 {
			t.Fatalf("attempt at stat %d is %d", index, attempt)
		}
	}
	if h.store.CloudState().Owed != nil {
		t.Fatal("owed copy remains after final retry")
	}
	if len(h.timers.calls) != 0 {
		t.Fatal("retry scheduled after final attempt")
	}
}

func TestNonRetryableFailureDoesNotArmTimer(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.remote.statFn = func(context.Context, string) (Entry, error) {
		return Entry{}, &Error{Code: CodeAuth, RemoteStatus: 401, Step: "stat"}
	}

	h.u.Send(h.copies[h.newest])
	waitDone(t, h.u)

	if len(h.timers.calls) != 0 {
		t.Fatal("non-retryable failure armed a timer")
	}
	if got := h.store.CloudState().Last.Code; got != CodeAuth {
		t.Fatalf("last code %q, want %q", got, CodeAuth)
	}
}

func TestDiskAndReadFailuresAreRetried(t *testing.T) {
	cases := []struct {
		name string
		err  error
		code string
	}{
		{name: "disk away", err: ErrDiskAway, code: CodeDiskAway},
		{name: "read failed", err: errors.New("private local failure"), code: CodeReadFailed},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
			h.setOpenError(test.err)
			h.u.Send(h.copies[h.newest])

			timer := h.timers.next(t)
			if timer.delay != 5*time.Minute {
				t.Fatalf("retry delay %v, want 5m", timer.delay)
			}
			if got := h.store.CloudState().Last.Code; got != test.code {
				t.Fatalf("last code %q, want %q", got, test.code)
			}
			h.u.Cancel()
			waitDone(t, h.u)
		})
	}
}

func TestMissingCopyFallsBackToNewestConfirmedCopy(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	oldCopy := h.copies[h.newest]
	newCopy := makeTestCopy(oldCopy.Time.Add(time.Minute), "KN-3811")
	newCopy.Size = int64(len("new-data"))
	h.addCopy(newCopy, []byte("new-data"))

	var first atomic.Bool
	h.mu.Lock()
	h.openFn = func(_ context.Context, name string) (io.ReadSeekCloser, store.Copy, error) {
		if name == oldCopy.Name && first.CompareAndSwap(false, true) {
			return nil, store.Copy{}, ErrNoCopy
		}
		h.mu.Lock()
		copy := h.copies[name]
		content := append([]byte(nil), h.contents[name]...)
		h.mu.Unlock()
		if copy.Name == "" {
			return nil, store.Copy{}, ErrNoCopy
		}

		return readSeekCloser{Reader: bytes.NewReader(content)}, copy, nil
	}
	h.mu.Unlock()

	h.u.Send(oldCopy)
	waitDone(t, h.u)

	opened := h.openedNames()
	if len(opened) != 2 || opened[0] != oldCopy.Name || opened[1] != newCopy.Name {
		t.Fatalf("opened copies %v, want old then newest", opened)
	}
	state := h.store.CloudState()
	if state.Last == nil || !state.Last.OK || state.Last.Name != newCopy.Name || len(state.Sent) != 1 ||
		state.Sent[0].Name != newCopy.Name {
		t.Fatalf("state after fallback %+v", state)
	}
}

func TestNewSendCancelsUploadAndRetry(t *testing.T) {
	t.Run("active upload", func(t *testing.T) {
		h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
		first := h.copies[h.newest]
		second := makeTestCopy(first.Time.Add(time.Minute), "KN-3811")
		second.Size = int64(len("second"))
		h.addCopy(second, []byte("second"))
		entered := make(chan struct{})
		releaseFirst := make(chan struct{})
		var logs bytes.Buffer
		h.u.opt.Log = slog.New(slog.NewTextHandler(&logs, nil))
		var uploadCount atomic.Int32
		h.remote.uploadFn = func(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error {
			if uploadCount.Add(1) == 1 {
				close(entered)
				<-releaseFirst
				h.remote.mu.Lock()
				h.remote.entries[name] = Entry{Name: name, Size: size}
				h.remote.mu.Unlock()
				return nil
			}
			data, err := io.ReadAll(body)
			if err != nil {
				return err
			}
			if sent != nil {
				sent(int64(len(data)))
			}
			h.remote.mu.Lock()
			h.remote.entries[name] = Entry{Name: name, Size: size}
			h.remote.mu.Unlock()
			return nil
		}

		h.u.Send(first)
		awaitSignal(t, entered)
		h.u.Send(second)
		close(releaseFirst)
		waitDone(t, h.u)

		state := h.store.CloudState()
		if state.Last == nil || state.Last.Name != second.Name || len(state.Sent) != 1 || state.Sent[0].Name != second.Name {
			t.Fatalf("canceled upload changed state: %+v", state)
		}
		if strings.Contains(logs.String(), "msg=\"cloud upload finished\" name="+first.Name) {
			t.Fatalf("canceled upload logged like a completed upload: %s", logs.String())
		}
	})

	t.Run("waiting retry", func(t *testing.T) {
		h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
		first := h.copies[h.newest]
		second := makeTestCopy(first.Time.Add(time.Minute), "KN-3811")
		second.Size = int64(len("second"))
		h.addCopy(second, []byte("second"))
		var firstCalls atomic.Int32
		h.remote.statFn = func(_ context.Context, name string) (Entry, error) {
			if name == first.Name && firstCalls.Add(1) == 1 {
				return Entry{}, &Error{Code: CodeServer, RemoteStatus: 503, Step: "stat"}
			}
			return Entry{}, ErrNotFound
		}

		h.u.Send(first)
		timer := h.timers.next(t)
		h.u.Send(second)
		waitDone(t, h.u)
		timer.ch <- h.clock.Now().Add(timer.delay)

		if got := len(h.remote.callSnapshot()); got != 4 {
			t.Fatalf("remote calls %v; late retry made old attempt", h.remote.callSnapshot())
		}
		if got := h.store.CloudState().Last.Name; got != second.Name {
			t.Fatalf("last copy %q, want %q", got, second.Name)
		}
	})
}

type startRunOnUploadLog struct {
	u    *Uploader
	once sync.Once
}

func (h *startRunOnUploadLog) Enabled(context.Context, slog.Level) bool {
	return true
}

func (h *startRunOnUploadLog) Handle(_ context.Context, record slog.Record) error {
	if record.Message == "cloud upload finished" {
		h.once.Do(h.u.RunStarted)
	}

	return nil
}

func (h *startRunOnUploadLog) WithAttrs([]slog.Attr) slog.Handler {
	return h
}

func (h *startRunOnUploadLog) WithGroup(string) slog.Handler {
	return h
}

func TestRunStartInvalidatesFinishingFallback(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	oldCopy := h.copies[h.newest]
	newCopy := makeTestCopy(oldCopy.Time.Add(time.Minute), "KN-3811")
	h.addCopy(newCopy, []byte("newer"))
	h.setOpenError(ErrNoCopy)
	h.u.opt.Log = slog.New(&startRunOnUploadLog{u: h.u})

	h.u.Send(oldCopy)
	waitDone(t, h.u)

	opened := h.openedNames()
	if len(opened) != 1 || opened[0] != oldCopy.Name {
		t.Fatalf("fallback launched while run active; opened %v", opened)
	}
}

func TestRunCancelsThenResendsPreviousCopy(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	copy := h.copies[h.newest]
	entered := make(chan struct{})
	var uploadCount atomic.Int32
	h.remote.uploadFn = func(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error {
		if uploadCount.Add(1) == 1 {
			close(entered)
			<-ctx.Done()
			return ctx.Err()
		}
		data, err := io.ReadAll(body)
		if err != nil {
			return err
		}
		if sent != nil {
			sent(int64(len(data)))
		}
		h.remote.mu.Lock()
		h.remote.entries[name] = Entry{Name: name, Size: size}
		h.remote.mu.Unlock()
		return nil
	}

	h.u.Send(copy)
	awaitSignal(t, entered)
	h.u.RunStarted()
	h.u.RunEnded(nil)
	waitDone(t, h.u)

	if calls := uploadCount.Load(); calls != 2 {
		t.Fatalf("upload calls %d, want canceled then resent", calls)
	}
	state := h.store.CloudState()
	if state.Last == nil || !state.Last.OK || state.Last.Name != copy.Name || state.Owed != nil {
		t.Fatalf("state after run cancellation %+v", state)
	}
}

func TestResumeAdvancesAttemptAndStopsAfterLastAttempt(t *testing.T) {
	t.Run("retry owed copy", func(t *testing.T) {
		h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
		copy := h.copies[h.newest]
		setOwed(t, h.store, copy.Name, 2)
		h.remote.statFn = func(context.Context, string) (Entry, error) {
			if owed := h.store.CloudState().Owed; owed == nil || owed.Attempt != 3 {
				t.Errorf("resume owed state %+v, want attempt 3", owed)
			}
			return Entry{}, ErrNotFound
		}

		h.u.Resume()
		waitDone(t, h.u)
		if state := h.store.CloudState(); state.Last == nil || !state.Last.OK {
			t.Fatalf("resume result %+v", state.Last)
		}
	})

	t.Run("last attempt is not repeated", func(t *testing.T) {
		h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
		copy := h.copies[h.newest]
		setOwed(t, h.store, copy.Name, 4)

		h.u.Resume()
		waitDone(t, h.u)
		if len(h.remote.callSnapshot()) != 0 {
			t.Fatalf("remote called after final attempt: %v", h.remote.callSnapshot())
		}
		if h.store.CloudState().Owed != nil {
			t.Fatal("owed state remains after attempts are exhausted")
		}
	})
}

func TestResumeWaitsForPlausibleClockWithoutUsingAttempt(t *testing.T) {
	h := newCloudHarness(t, time.Date(1970, 1, 1, 0, 0, 0, 0, time.UTC))
	copy := h.copies[h.newest]
	setOwed(t, h.store, copy.Name, 2)
	h.remote.statFn = func(context.Context, string) (Entry, error) {
		if owed := h.store.CloudState().Owed; owed == nil || owed.Attempt != 3 {
			t.Errorf("clock resume owed %+v, want attempt 3", owed)
		}
		return Entry{}, ErrNotFound
	}

	h.u.Resume()
	timer := h.timers.next(t)
	if timer.delay != time.Minute {
		t.Fatalf("clock wait %v, want one minute", timer.delay)
	}
	state := h.store.CloudState()
	if state.Owed == nil || state.Owed.Attempt != 2 || state.Last == nil || state.Last.Code != CodeClockUnset {
		t.Fatalf("clock wait state %+v", state)
	}
	if len(h.remote.callSnapshot()) != 0 {
		t.Fatal("remote used while clock was unset")
	}

	h.clock.Set(schedule.PlausibleAfter.Add(time.Second))
	timer.ch <- h.clock.Now()
	waitDone(t, h.u)
}

func TestSendNewestRefusals(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	copy := h.copies[h.newest]

	h.u.RunStarted()
	if err := h.u.SendNewest(); errorCode(err) != CodeBusy {
		t.Fatalf("busy refusal %v", err)
	}
	h.u.RunEnded(nil)
	waitDone(t, h.u)

	if err := h.store.UpdateCloudState(func(state *store.CloudState) { state.Sent = nil }); err != nil {
		t.Fatal(err)
	}
	if err := h.store.SaveCloud(store.Cloud{Kind: "webdav", Folder: "mndw-backups", KeepCloud: 7}); err != nil {
		t.Fatal(err)
	}
	if err := h.u.SendNewest(); errorCode(err) != CodeOff {
		t.Fatalf("off refusal %v", err)
	}

	settings := h.store.Cloud()
	settings.Enabled = true
	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	h.newest = ""
	h.mu.Unlock()
	if err := h.u.SendNewest(); errorCode(err) != CodeNoCopy {
		t.Fatalf("empty disk refusal %v", err)
	}

	h.mu.Lock()
	h.newest = copy.Name
	h.mu.Unlock()
	if err := h.store.UpdateCloudState(func(state *store.CloudState) {
		state.Target = cloudTarget(settings)
		state.Sent = []store.CloudSent{{Name: copy.Name}}
	}); err != nil {
		t.Fatal(err)
	}
	if err := h.u.SendNewest(); errorCode(err) != CodeAlready {
		t.Fatalf("already sent refusal %v", err)
	}
}

func TestSendNewestRefusesActiveOrRetryingCopy(t *testing.T) {
	t.Run("active upload", func(t *testing.T) {
		h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
		copy := h.copies[h.newest]
		entered := make(chan struct{})
		release := make(chan struct{})
		var uploadCalls atomic.Int32
		h.remote.statFn = func(context.Context, string) (Entry, error) { return Entry{}, ErrNotFound }
		h.remote.uploadFn = func(_ context.Context, name string, _ io.ReadSeeker, size int64, _ func(int64)) error {
			if uploadCalls.Add(1) == 1 {
				close(entered)
				<-release
			}
			h.remote.mu.Lock()
			h.remote.entries[name] = Entry{Name: name, Size: size}
			h.remote.mu.Unlock()
			return nil
		}

		h.u.Send(copy)
		awaitSignal(t, entered)
		if err := h.u.SendNewest(); errorCode(err) != CodeAlready {
			t.Fatalf("active copy refusal %v, want %q", err, CodeAlready)
		}
		close(release)
		waitDone(t, h.u)
		if got := uploadCalls.Load(); got != 1 {
			t.Fatalf("active upload restarted %d times", got)
		}
	})

	t.Run("waiting retry", func(t *testing.T) {
		h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
		copy := h.copies[h.newest]
		var statCalls atomic.Int32
		h.remote.statFn = func(context.Context, string) (Entry, error) {
			statCalls.Add(1)
			return Entry{}, &Error{Code: CodeServer, RemoteStatus: 503, Step: "stat"}
		}

		h.u.Send(copy)
		h.timers.next(t)
		if err := h.u.SendNewest(); errorCode(err) != CodeAlready {
			t.Fatalf("retry copy refusal %v, want %q", err, CodeAlready)
		}
		h.u.Cancel()
		waitDone(t, h.u)
		if got := statCalls.Load(); got != 1 {
			t.Fatalf("waiting retry restarted %d times", got)
		}
	})
}

func TestUploadFailureLogsNeverContainLoginOrSecret(t *testing.T) {
	codes := []string{
		CodeAuth, CodeForbidden, CodeNotFound, CodeFull, CodeRegion, CodeMoved, CodeTLS, CodeNoRoots,
		CodeExists, CodeClock, CodeLocked, CodeServer, CodeDNS, CodeUnreachable, CodeStalled, CodeTimeout,
		CodeBadSize, CodeDiskAway, CodeReadFailed, CodeNoCopy, CodeListTooBig,
	}
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	var logs bytes.Buffer
	h.u.opt.Log = slog.New(slog.NewTextHandler(&logs, nil))
	var failureCode atomic.Value
	h.remote.statFn = func(_ context.Context, _ string) (Entry, error) {
		return Entry{}, fmt.Errorf("router-user secret-test-value: %w", &Error{
			Code: failureCode.Load().(string), RemoteStatus: 403, Step: "stat", Host: "router-user.example.test",
		})
	}
	copy := h.copies[h.newest]
	for _, code := range codes {
		failureCode.Store(code)
		h.u.Send(copy)
		if retryable(code) {
			h.timers.next(t)
			h.u.Cancel()
			waitDone(t, h.u)
		} else {
			waitDone(t, h.u)
		}
	}

	output := logs.String()
	if strings.Contains(output, "secret-test-value") || strings.Contains(output, "router-user") {
		t.Fatalf("cloud log contains a credential: %s", output)
	}
}

func errorCode(err error) string {
	var cloudErr *Error
	if errors.As(err, &cloudErr) {
		return cloudErr.Code
	}

	return ""
}

func TestTargetChangeClearsCloudState(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	copy := h.copies[h.newest]
	setOwed(t, h.store, copy.Name, 1)
	before := h.store.CloudState()
	settings := h.store.Cloud()
	settings.Folder = "another-folder"
	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}
	if err := h.u.reconcileTarget(settings); err != nil {
		t.Fatal(err)
	}
	after := h.store.CloudState()
	if before.Target == after.Target || after.Owed != nil || len(after.Sent) != 0 || after.Last != nil || after.Remote != nil {
		t.Fatalf("target change state before=%+v after=%+v", before, after)
	}
}

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) {
	return 0, errors.New("secret-test-value read failed")
}

func (failingReader) Seek(int64, int) (int64, error) {
	return 0, nil
}

func (failingReader) Close() error {
	return nil
}

func TestMidUploadReadFailureIsRecordedAsReadFailed(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.mu.Lock()
	h.openFn = func(context.Context, string) (io.ReadSeekCloser, store.Copy, error) {
		return failingReader{}, h.copies[h.newest], nil
	}
	h.mu.Unlock()
	h.remote.statFn = func(context.Context, string) (Entry, error) { return Entry{}, ErrNotFound }
	h.remote.uploadFn = func(_ context.Context, _ string, body io.ReadSeeker, _ int64, _ func(int64)) error {
		_, err := io.ReadAll(body)
		return err
	}

	h.u.Send(h.copies[h.newest])
	timer := h.timers.next(t)
	if timer.delay != 5*time.Minute {
		t.Fatalf("read retry delay %v", timer.delay)
	}
	if got := h.store.CloudState().Last.Code; got != CodeReadFailed {
		t.Fatalf("last code %q, want %q", got, CodeReadFailed)
	}
	h.u.Cancel()
	waitDone(t, h.u)
}

func TestUploadTimeoutIsRetried(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.u.opt.UploadTimeout = 10 * time.Millisecond
	h.remote.statFn = func(context.Context, string) (Entry, error) { return Entry{}, ErrNotFound }
	h.remote.uploadFn = func(ctx context.Context, _ string, _ io.ReadSeeker, _ int64, _ func(int64)) error {
		<-ctx.Done()
		return ctx.Err()
	}

	h.u.Send(h.copies[h.newest])
	timer := h.timers.next(t)
	if got := h.store.CloudState().Last.Code; got != CodeTimeout {
		t.Fatalf("last code %q, want %q", got, CodeTimeout)
	}
	if timer.delay != 5*time.Minute {
		t.Fatalf("timeout retry delay %v, want 5m", timer.delay)
	}
	h.u.Cancel()
	waitDone(t, h.u)
}

func TestDisabledUploadDoesNotWriteCloudState(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	settings := h.store.Cloud()
	settings.Enabled = false
	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}
	want := store.CloudState{Target: "previous-target", Last: &store.CloudLast{Name: "previous-result", Code: CodeAuth}}
	if err := h.store.UpdateCloudState(func(state *store.CloudState) { *state = want }); err != nil {
		t.Fatal(err)
	}

	h.u.Send(h.copies[h.newest])
	waitDone(t, h.u)

	if got := h.store.CloudState(); got.Target != want.Target || got.Last == nil || got.Last.Name != want.Last.Name || got.Last.Code != want.Last.Code {
		t.Fatalf("disabled upload wrote cloud state: got %+v, want %+v", got, want)
	}
}

func TestUploadSuccessAfterDeadlineIsStillMarkedSent(t *testing.T) {
	cases := []struct {
		name  string
		setup func(*cloudHarness, store.Copy)
	}{
		{
			name: "same-size Stat",
			setup: func(h *cloudHarness, copy store.Copy) {
				h.remote.statFn = func(ctx context.Context, name string) (Entry, error) {
					<-ctx.Done()
					return Entry{Name: name, Size: copy.Size}, nil
				}
			},
		},
		{
			name: "Upload",
			setup: func(h *cloudHarness, _ store.Copy) {
				h.remote.statFn = func(context.Context, string) (Entry, error) { return Entry{}, ErrNotFound }
				h.remote.uploadFn = func(ctx context.Context, name string, _ io.ReadSeeker, size int64, _ func(int64)) error {
					<-ctx.Done()
					h.remote.mu.Lock()
					h.remote.entries[name] = Entry{Name: name, Size: size}
					h.remote.mu.Unlock()
					return nil
				}
			},
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
			h.u.opt.UploadTimeout = 10 * time.Millisecond
			copy := h.copies[h.newest]
			test.setup(h, copy)

			h.u.Send(copy)
			waitDone(t, h.u)
			state := h.store.CloudState()
			if state.Last == nil || !state.Last.OK || !isSent(state.Sent, copy.Name) {
				t.Fatalf("successful remote result after deadline was not sent: %+v", state)
			}
		})
	}
}

func TestRunEndedWithCopySendsNewCopy(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	oldCopy := h.copies[h.newest]
	newCopy := makeTestCopy(oldCopy.Time.Add(time.Minute), "KN-3811")
	newCopy.Size = int64(len("new-data"))
	h.addCopy(newCopy, []byte("new-data"))

	h.u.RunStarted()
	h.u.RunEnded(&newCopy)
	waitDone(t, h.u)

	if last := h.store.CloudState().Last; last == nil || !last.OK || last.Name != newCopy.Name {
		t.Fatalf("run end result %+v", last)
	}
}

func TestProgressAndCloudStatus(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	copy := h.copies[h.newest]
	h.u.Send(copy)
	waitDone(t, h.u)

	status := h.u.Status()
	if status.Uploading || status.BytesSent != copy.Size || status.Size != copy.Size {
		t.Fatalf("completed status %+v", status)
	}
	if status.RemoteCount != 1 || status.Warning != "" {
		t.Fatalf("remote summary %+v", status)
	}
}

func TestRetentionFailuresWarnAfterSuccessfulUpload(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(*cloudHarness, store.Copy, store.Copy)
		warning string
	}{
		{
			name: "oversized listing",
			setup: func(h *cloudHarness, _, _ store.Copy) {
				h.remote.listFn = func(context.Context) ([]Entry, error) {
					return nil, &Error{Code: CodeListTooBig, Step: "list"}
				}
			},
			warning: CodeListTooBig,
		},
		{
			name: "delete refusal",
			setup: func(h *cloudHarness, old, current store.Copy) {
				if err := h.store.SaveIndex([]store.Copy{old, current}); err != nil {
					t.Fatal(err)
				}
				h.remote.mu.Lock()
				h.remote.entries[old.Name] = Entry{Name: old.Name, Size: old.Size}
				h.remote.mu.Unlock()
				settings := h.store.Cloud()
				settings.KeepCloud = 1
				if err := h.store.SaveCloud(settings); err != nil {
					t.Fatal(err)
				}
				if err := h.store.UpdateCloudState(func(state *store.CloudState) {
					state.Target = cloudTarget(settings)
					state.Sent = []store.CloudSent{{Name: old.Name, At: old.Time}}
				}); err != nil {
					t.Fatal(err)
				}
				h.remote.deleteFn = func(context.Context, string) error {
					return &Error{Code: CodeForbidden, RemoteStatus: 403, Step: "delete"}
				}
			},
			warning: CodeDeleteFailed,
		},
	}

	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
			h := newCloudHarness(t, now)
			oldCopy := makeTestCopy(now.Add(-time.Hour), "KN-3811")
			currentCopy := h.copies[h.newest]
			test.setup(h, oldCopy, currentCopy)

			h.u.Send(currentCopy)
			waitDone(t, h.u)

			state := h.store.CloudState()
			if state.Last == nil || !state.Last.OK || state.Remote == nil || state.Remote.Warning != test.warning {
				t.Fatalf("upload/retention state %+v", state)
			}
			if len(h.timers.calls) != 0 {
				t.Fatal("retention warning retried the successful upload")
			}
		})
	}
}

func TestRetentionDeleteNotFoundCountsAsRemoved(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newCloudHarness(t, now)
	oldCopy := makeTestCopy(now.Add(-time.Hour), "KN-3811")
	currentCopy := h.copies[h.newest]
	settings := h.store.Cloud()
	settings.KeepCloud = 1
	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}
	if err := h.store.SaveIndex([]store.Copy{oldCopy, currentCopy}); err != nil {
		t.Fatal(err)
	}
	h.remote.mu.Lock()
	h.remote.entries[oldCopy.Name] = Entry{Name: oldCopy.Name, Size: oldCopy.Size}
	h.remote.mu.Unlock()
	h.remote.deleteFn = func(context.Context, string) error { return &Error{Code: CodeNotFound, Step: "delete"} }
	if err := h.store.UpdateCloudState(func(state *store.CloudState) {
		state.Target = cloudTarget(settings)
		state.Sent = []store.CloudSent{{Name: oldCopy.Name, At: oldCopy.Time}}
	}); err != nil {
		t.Fatal(err)
	}

	h.u.Send(currentCopy)
	waitDone(t, h.u)

	state := h.store.CloudState()
	if state.Remote == nil || state.Remote.Warning != "" || state.Remote.Count != 1 {
		t.Fatalf("not-found deletion was not counted as removed: %+v", state.Remote)
	}
}

func TestRetentionDeadlineWarnsDeleteFailedAfterSuccessfulUpload(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newCloudHarness(t, now)
	h.u.opt.UploadTimeout = 80 * time.Millisecond
	oldCopy := makeTestCopy(now.Add(-time.Hour), "KN-3811")
	currentCopy := h.copies[h.newest]
	settings := h.store.Cloud()
	settings.KeepCloud = 1
	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}
	if err := h.store.SaveIndex([]store.Copy{oldCopy, currentCopy}); err != nil {
		t.Fatal(err)
	}
	h.remote.mu.Lock()
	h.remote.entries[oldCopy.Name] = Entry{Name: oldCopy.Name, Size: oldCopy.Size}
	h.remote.mu.Unlock()
	h.remote.deleteFn = func(ctx context.Context, _ string) error {
		<-ctx.Done()
		return ctx.Err()
	}
	if err := h.store.UpdateCloudState(func(state *store.CloudState) {
		state.Target = cloudTarget(settings)
		state.Sent = []store.CloudSent{{Name: oldCopy.Name, At: oldCopy.Time}}
	}); err != nil {
		t.Fatal(err)
	}

	h.u.Send(currentCopy)
	waitDone(t, h.u)

	state := h.store.CloudState()
	if state.Last == nil || !state.Last.OK || state.Remote == nil || state.Remote.Warning != CodeDeleteFailed {
		t.Fatalf("retention deadline state %+v", state)
	}
}

func TestSentMarksKeepLocalIndexAndNewestCloudLimit(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	base := h.clock.Now()
	var sent []store.CloudSent
	for index := 0; index < 4; index++ {
		copy := makeTestCopy(base.Add(time.Duration(index)*time.Hour), "KN-3811")
		sent = append(sent, store.CloudSent{Name: copy.Name, At: copy.Time})
	}
	local := store.Copy{Name: sent[0].Name}
	if err := h.store.SaveIndex([]store.Copy{local}); err != nil {
		t.Fatal(err)
	}

	trimmed := trimSent(sent, []store.Copy{local}, 2)
	if len(trimmed) != 3 || trimmed[0].Name != sent[0].Name || trimmed[1].Name != sent[2].Name ||
		trimmed[2].Name != sent[3].Name {
		t.Fatalf("trimmed sent marks %+v", trimmed)
	}
}

func TestUploadTrimsPersistedSentMarks(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	h := newCloudHarness(t, now)
	current := h.copies[h.newest]
	var prior []store.CloudSent
	var local store.Copy
	for index := 0; index < 3; index++ {
		copy := makeTestCopy(now.Add(time.Duration(index-3)*time.Hour), "KN-3811")
		prior = append(prior, store.CloudSent{Name: copy.Name, At: copy.Time})
		if index == 0 {
			local = copy
		}
	}
	if err := h.store.SaveIndex([]store.Copy{local}); err != nil {
		t.Fatal(err)
	}
	settings := h.store.Cloud()
	settings.KeepCloud = 1
	if err := h.store.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}
	if err := h.store.UpdateCloudState(func(state *store.CloudState) {
		state.Target = cloudTarget(settings)
		state.Sent = prior
	}); err != nil {
		t.Fatal(err)
	}

	h.u.Send(current)
	waitDone(t, h.u)

	sent := h.store.CloudState().Sent
	if len(sent) != 2 || sent[0].Name != local.Name || sent[1].Name != current.Name {
		t.Fatalf("persisted sent marks %+v, want local %q and newest %q", sent, local.Name, current.Name)
	}
}

func TestCloudTargetUsesDestinationIdentity(t *testing.T) {
	left := store.Cloud{
		Kind: "webdav", Folder: "mndw-backups",
		WebDAV: &store.CloudWebDAV{URL: "https://dav.example.test/", User: "one", Password: "secret-a"},
	}
	right := left
	right.WebDAV = &store.CloudWebDAV{URL: "https://dav.example.test/", User: "two", Password: "secret-b"}
	if cloudTarget(left) == cloudTarget(right) {
		t.Fatal("different users share cloud target")
	}

	right = left
	right.WebDAV = &store.CloudWebDAV{URL: "https://other.example.test/", User: "one", Password: "secret-a"}
	if cloudTarget(left) == cloudTarget(right) {
		t.Fatal("different hosts share cloud target")
	}
}

func TestUnknownCopyNameIsNotSent(t *testing.T) {
	h := newCloudHarness(t, time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC))
	h.u.Send(store.Copy{Name: "router-user-secret", Size: 1})
	waitDone(t, h.u)

	if calls := h.remote.callSnapshot(); len(calls) != 0 {
		t.Fatalf("remote called for invalid copy name: %v", calls)
	}
	if got := h.store.CloudState().Last.Code; got != CodeNoCopy {
		t.Fatalf("last code %q, want %q", got, CodeNoCopy)
	}
	if got := h.store.CloudState().Last.Name; got != "" {
		t.Fatalf("invalid copy name persisted as %q, want empty", got)
	}
}
