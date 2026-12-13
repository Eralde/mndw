package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"device-backup-page/internal/disk"
	"device-backup-page/internal/folder"
	"device-backup-page/internal/router"
	"device-backup-page/internal/store"
)

const (
	diskUUID    = "d4d01d6d-bba0-45dd-adcd-16c9ea80c1d0"
	subfolder   = "mndw-backups"
	minCopy     = 10
	copyBytes   = 1000
	retryDelay  = 30 * time.Minute
	watchPoll   = time.Millisecond
	watchLimit  = time.Hour
	firmwareRun = "KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.813Z"
)

var (
	runTime  = time.Date(2026, time.December, 12, 20, 23, 6, 813_000_000, time.UTC)
	identity = router.Identity{HWID: "KN-3811", Sandbox: "nightly", Release: "6.00.A.0.0-0", Mode: "router"}
)

// fakeRouter answers a run's questions; copyFn stands in for the router writing
// the file.
type fakeRouter struct {
	mu       sync.Mutex
	status   router.BackupStatus
	statusEr error
	identity router.Identity
	copyFn   func(call int, uuid, folder, incoming string) error
	calls    int
	incoming []string

	// identityFrom: the Identity call with this number (from 1) and every later
	// one fails; zero means none does.
	identityFrom  int
	identityCalls int
}

func (f *fakeRouter) BackupStatus(context.Context) (router.BackupStatus, error) {
	return f.status, f.statusEr
}

func (f *fakeRouter) Identity(context.Context) (router.Identity, error) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.identityCalls++

	if f.identityFrom > 0 && f.identityCalls >= f.identityFrom {
		return router.Identity{}, errors.New("the router does not answer")
	}

	return f.identity, nil
}

func (f *fakeRouter) Copy(_ context.Context, uuid, folder, incoming string) error {
	f.mu.Lock()

	f.calls++
	call := f.calls
	f.incoming = append(f.incoming, incoming)

	f.mu.Unlock()

	return f.copyFn(call, uuid, folder, incoming)
}

func (f *fakeRouter) copyCalls() int {
	f.mu.Lock()

	defer f.mu.Unlock()

	return f.calls
}

// fakeDisks resolves the UUID to a folder in the test's temp dir.
type fakeDisks struct {
	mu       sync.Mutex
	mount    string
	free     uint64
	err      error
	resolves int
	// dev replaces the device number of the mount.
	dev string
}

func (f *fakeDisks) Resolve(_ context.Context, uuid string) (disk.Disk, error) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.resolves++

	if f.err != nil {
		return disk.Disk{}, f.err
	}

	dev := devOf(f.mount)

	if f.dev != "" {
		dev = f.dev
	}

	return disk.Disk{UUID: uuid, Mount: f.mount, Dev: dev, FreeBytes: f.free, Usable: true}, nil
}

type harness struct {
	t       *testing.T
	mount   string
	dir     string // the backup folder
	store   *store.Store
	router  *fakeRouter
	disks   *fakeDisks
	runner  *Runner
	started chan time.Time
	retry   chan time.Time
	next    time.Time
	now     time.Time
}

// writeFile stands in for the router writing its backup.
func writeFile(path string, size int) error {
	return os.WriteFile(path, make([]byte, size), 0o600)
}

func newHarness(t *testing.T) *harness {
	t.Helper()

	storage, err := store.Open(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	harness := &harness{
		t: t, mount: t.TempDir(), store: storage, now: runTime,
		started: make(chan time.Time, 16), retry: make(chan time.Time, 1),
	}

	harness.dir = filepath.Join(harness.mount, subfolder)
	harness.disks = &fakeDisks{mount: harness.mount, free: 1 << 30}
	harness.router = &fakeRouter{status: router.BackupStatus{PasswordSet: true}, identity: identity}
	harness.router.copyFn = func(_ int, _, folder, incoming string) error {
		return writeFile(filepath.Join(harness.dir, incoming), copyBytes)
	}

	if err := storage.SaveSettings(store.Settings{
		Enabled: true, Cron: store.DefaultCron, KeepLocal: 7, Disk: diskUUID, Subfolder: subfolder,
	}); err != nil {
		t.Fatal(err)
	}

	harness.build(context.Background())

	return harness
}

// build makes the runner. After is a fake: polling is instant, the limit never
// comes, and the retry waits for the test.
func (h *harness) build(ctx context.Context) {
	h.runner = New(ctx, Options{
		Router: h.router, Disks: h.disks, Store: h.store,
		Now:        func() time.Time { return h.now },
		NewID:      func() string { return "abcdefghij12" },
		RetryDelay: retryDelay, MaxRetries: 3, WatchPoll: watchPoll, WatchLimit: watchLimit,
		MinCopyBytes: minCopy, FirstRunFree: 100,
		OnStart:  func(at time.Time) { h.started <- at },
		NextSlot: func(time.Time) time.Time { return h.next },
		After: func(d time.Duration) <-chan time.Time {
			switch d {
			case watchPoll:
				ready := make(chan time.Time)

				close(ready)

				return ready
			case retryDelay:
				return h.retry
			}

			return nil
		},
	})
}

// run starts a run and waits for it to finish.
func (h *harness) run(trigger Trigger) store.Run {
	h.t.Helper()

	if err := h.runner.Start(trigger); err != nil {
		h.t.Fatal(err)
	}

	<-h.started
	h.runner.Wait()

	last := h.store.State().Last

	if last == nil {
		h.t.Fatal("the run left no record")
	}

	return *last
}

func (h *harness) files() []string {
	h.t.Helper()

	entries, err := os.ReadDir(h.dir)
	if err != nil && !os.IsNotExist(err) {
		h.t.Fatal(err)
	}

	names := make([]string, len(entries))

	for index, entry := range entries {
		names[index] = entry.Name()
	}

	return names
}

// storeState is a record of a successful run of the given size.
func storeState(size int64) store.State {
	return store.State{Last: &store.Run{OK: true, Size: size}}
}

func (h *harness) dest() Dest {
	return Dest{UUID: diskUUID, Subfolder: subfolder, Mount: h.mount, Dev: devOf(h.mount)}
}

// devOf is the device number of the file system that holds the test's directory:
// the mount list is not read in tests, so the fake disk reports this one.
func devOf(path string) string {
	dev, err := folder.DeviceOf(path)
	if err != nil {
		panic(err)
	}

	return dev
}
