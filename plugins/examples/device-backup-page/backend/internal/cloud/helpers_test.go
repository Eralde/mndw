package cloud

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/store"
)

type fakeRemote struct {
	mu sync.Mutex

	entries map[string]Entry
	calls   []string

	statFn   func(context.Context, string) (Entry, error)
	uploadFn func(context.Context, string, io.ReadSeeker, int64, func(int64)) error
	listFn   func(context.Context) ([]Entry, error)
	deleteFn func(context.Context, string) error

	statCalls chan string
}

func newFakeRemote() *fakeRemote {
	return &fakeRemote{entries: map[string]Entry{}, statCalls: make(chan string, 32)}
}

func (r *fakeRemote) Stat(ctx context.Context, name string) (Entry, error) {
	r.mu.Lock()

	r.calls = append(r.calls, "stat:"+name)
	fn := r.statFn
	entry, found := r.entries[name]

	r.mu.Unlock()

	select {
	case r.statCalls <- name:
	default:
	}

	if fn != nil {
		return fn(ctx, name)
	}

	if found {
		return entry, nil
	}

	return Entry{}, ErrNotFound
}

func (r *fakeRemote) Upload(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error {
	r.mu.Lock()

	r.calls = append(r.calls, "upload:"+name)
	fn := r.uploadFn

	r.mu.Unlock()

	if fn != nil {
		return fn(ctx, name, body, size, sent)
	}

	if _, err := body.Seek(0, io.SeekStart); err != nil {
		return err
	}

	content, err := io.ReadAll(body)
	if err != nil {
		return err
	}

	if int64(len(content)) != size {
		return &Error{Code: CodeBadSize, Step: "put"}
	}

	if sent != nil {
		sent(int64(len(content)))
	}

	r.mu.Lock()

	r.entries[name] = Entry{Name: name, Size: size}

	r.mu.Unlock()

	return nil
}

func (r *fakeRemote) List(ctx context.Context) ([]Entry, error) {
	r.mu.Lock()

	r.calls = append(r.calls, "list")
	fn := r.listFn
	entries := make([]Entry, 0, len(r.entries))

	for _, entry := range r.entries {
		entries = append(entries, entry)
	}

	r.mu.Unlock()

	if fn != nil {
		return fn(ctx)
	}

	return entries, nil
}

func (r *fakeRemote) Delete(ctx context.Context, name string) error {
	r.mu.Lock()

	r.calls = append(r.calls, "delete:"+name)
	fn := r.deleteFn

	r.mu.Unlock()

	if fn != nil {
		return fn(ctx, name)
	}

	r.mu.Lock()
	delete(r.entries, name)
	r.mu.Unlock()

	return nil
}

func (r *fakeRemote) callSnapshot() []string {
	r.mu.Lock()

	defer r.mu.Unlock()

	return append([]string(nil), r.calls...)
}

type readSeekCloser struct {
	*bytes.Reader
}

func (readSeekCloser) Close() error {
	return nil
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()

	defer c.mu.Unlock()

	return c.now
}

func (c *fakeClock) Set(now time.Time) {
	c.mu.Lock()

	c.now = now

	c.mu.Unlock()
}

type fakeTimer struct {
	delay time.Duration
	ch    chan time.Time
}

type fakeTimers struct {
	calls chan fakeTimer
}

func newFakeTimers() *fakeTimers {
	return &fakeTimers{calls: make(chan fakeTimer, 32)}
}

func (f *fakeTimers) After(delay time.Duration) <-chan time.Time {
	timer := fakeTimer{delay: delay, ch: make(chan time.Time, 1)}
	f.calls <- timer

	return timer.ch
}

func (f *fakeTimers) next(t *testing.T) fakeTimer {
	t.Helper()

	select {
	case timer := <-f.calls:
		return timer
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for an injected timer")

		return fakeTimer{}
	}
}

type testLogHandler struct {
	mu     sync.Mutex
	events chan string
	lines  []string
}

func (h *testLogHandler) Enabled(context.Context, slog.Level) bool {
	return true
}

func (h *testLogHandler) Handle(ctx context.Context, record slog.Record) error {
	var line bytes.Buffer

	if err := slog.NewTextHandler(&line, nil).Handle(ctx, record); err != nil {
		return err
	}

	h.mu.Lock()

	h.lines = append(h.lines, line.String())

	h.mu.Unlock()

	select {
	case h.events <- record.Message:
	default:
	}

	return nil
}

func (h *testLogHandler) WithAttrs([]slog.Attr) slog.Handler {
	return h
}

func (h *testLogHandler) WithGroup(string) slog.Handler {
	return h
}

func (h *testLogHandler) output() string {
	h.mu.Lock()

	defer h.mu.Unlock()

	return string(bytes.Join(func() [][]byte {
		lines := make([][]byte, len(h.lines))

		for index, line := range h.lines {
			lines[index] = []byte(line)
		}

		return lines
	}(), nil))
}

type cloudHarness struct {
	t        *testing.T
	store    *store.Store
	storeDir string
	remote   *fakeRemote
	clock    *fakeClock
	timers   *fakeTimers
	u        *Uploader
	logs     *testLogHandler
	ctx      context.Context
	cancel   context.CancelFunc

	mu            sync.Mutex
	copies        map[string]store.Copy
	contents      map[string][]byte
	openErr       error
	openFn        func(context.Context, string) (io.ReadSeekCloser, store.Copy, error)
	newestFn      func(context.Context) (store.Copy, bool, error)
	remoteFn      func(store.Cloud) (Remote, error)
	uploadTimeout time.Duration
	newest        string
	opened        []string
}

func newCloudHarness(t *testing.T, now time.Time) *cloudHarness {
	return newCloudHarnessWithOwed(t, now, nil)
}

func newCloudHarnessWithOwed(t *testing.T, now time.Time, owed *store.CloudOwed, setup ...func(*cloudHarness)) *cloudHarness {
	t.Helper()

	storeDir := t.TempDir()
	storage, err := store.Open(storeDir)
	if err != nil {
		t.Fatal(err)
	}

	settings := store.Cloud{
		Enabled: true, Kind: "webdav", Folder: "mndw-backups", KeepCloud: 7,
		WebDAV: &store.CloudWebDAV{URL: "https://dav.example.test/", User: "router-user", Password: "secret-test-value"},
	}

	if err := storage.SaveCloud(settings); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	h := &cloudHarness{
		t: t, store: storage, storeDir: storeDir, remote: newFakeRemote(), clock: &fakeClock{now: now}, timers: newFakeTimers(),
		logs: &testLogHandler{events: make(chan string, 64)}, ctx: ctx, cancel: cancel,
		copies: map[string]store.Copy{}, contents: map[string][]byte{}, uploadTimeout: time.Hour,
	}

	h.addCopy(makeTestCopy(now, "KN-3811"), []byte("copy-data"))

	if owed != nil {
		setOwed(t, storage, owed.Name, owed.Attempt)
	}

	if len(setup) > 0 {
		setup[0](h)
	}

	h.u = New(Options{
		Context: ctx, Store: storage,
		Open: func(ctx context.Context, name string) (io.ReadSeekCloser, store.Copy, error) {
			h.mu.Lock()

			h.opened = append(h.opened, name)
			fn, openErr := h.openFn, h.openErr
			copy, found := h.copies[name]
			content := append([]byte(nil), h.contents[name]...)

			h.mu.Unlock()

			if fn != nil {
				return fn(ctx, name)
			}

			if openErr != nil {
				return nil, store.Copy{}, openErr
			}

			if !found {
				return nil, store.Copy{}, ErrNoCopy
			}

			return readSeekCloser{Reader: bytes.NewReader(content)}, copy, nil
		},
		Newest: func(ctx context.Context) (store.Copy, bool, error) {
			h.mu.Lock()

			fn := h.newestFn
			copy, found := h.copies[h.newest]

			h.mu.Unlock()

			if fn != nil {
				return fn(ctx)
			}

			return copy, found, nil
		},
		NewRemote: func(settings store.Cloud) (Remote, error) {
			h.mu.Lock()

			fn := h.remoteFn

			h.mu.Unlock()

			if fn != nil {
				return fn(settings)
			}

			return h.remote, nil
		},
		Now: h.clock.Now, After: h.timers.After, Log: slog.New(h.logs),
		RetryDelays:        []time.Duration{5 * time.Minute, 30 * time.Minute, 2 * time.Hour},
		ClockCheckInterval: time.Minute, UploadTimeout: h.uploadTimeout,
	})

	t.Cleanup(func() { h.stop(t) })

	return h
}

func (h *cloudHarness) addCopy(copy store.Copy, content []byte) {
	h.mu.Lock()

	h.copies[copy.Name] = copy
	h.contents[copy.Name] = append([]byte(nil), content...)
	h.newest = copy.Name
	copies := make([]store.Copy, 0, len(h.copies))

	for _, value := range h.copies {
		copies = append(copies, value)
	}

	h.mu.Unlock()

	if err := h.store.SaveIndex(copies); err != nil {
		h.t.Fatal(err)
	}
}

func (h *cloudHarness) setOpenError(err error) {
	h.mu.Lock()

	h.openErr = err

	h.mu.Unlock()
}

func (h *cloudHarness) openedNames() []string {
	h.mu.Lock()

	defer h.mu.Unlock()

	return append([]string(nil), h.opened...)
}

func (h *cloudHarness) stop(t *testing.T) {
	t.Helper()
	h.cancel()
	waitDone(t, h.u)
}

func makeTestCopy(at time.Time, model string) store.Copy {
	return store.Copy{
		Name: naming.Build(naming.Fields{HWID: model, Sandbox: "sandbox", Release: "3.9", Mode: "stable"}, at),
		Size: int64(len("copy-data")), Time: at, Disk: "disk", Folder: "backups",
	}
}

func setOwed(t *testing.T, storage *store.Store, name string, attempt int) {
	t.Helper()

	if err := storage.UpdateCloudState(func(state *store.CloudState) {
		state.Owed = &store.CloudOwed{Name: name, Attempt: attempt}
	}); err != nil {
		t.Fatal(err)
	}
}

func waitDone(t *testing.T, u *Uploader) {
	t.Helper()

	done := make(chan struct{})

	go func() {
		u.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for cloud uploader")
	}
}

func awaitSignal(t *testing.T, signal <-chan struct{}) {
	t.Helper()

	select {
	case <-signal:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for a worker signal")
	}
}

func awaitUploadLog(t *testing.T, h *cloudHarness) {
	t.Helper()

	deadline := time.After(2 * time.Second)

	for {
		select {
		case message := <-h.logs.events:
			if message == "cloud upload finished" {
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for an upload result")
		}
	}
}

func awaitRetentionLog(t *testing.T, h *cloudHarness) {
	t.Helper()

	deadline := time.After(2 * time.Second)

	for {
		select {
		case message := <-h.logs.events:
			if message == "cloud retention finished" {
				return
			}
		case <-deadline:
			t.Fatal("timed out waiting for retention result")
		}
	}
}
