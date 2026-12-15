package service

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/cloud"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/folder"
	"device-backup-page/internal/router"
	"device-backup-page/internal/store"
)

const (
	DiskUUID = "d4d01d6d-bba0-45dd-adcd-16c9ea80c1d0"
	brussels = "CET-1CEST,M3.5.0,M10.5.0/3"
)

// fakeRouter is the router: a backup writes a file where the test says.
type fakeRouter struct {
	mu      sync.Mutex
	clock   router.Clock
	dir     string
	copies  int
	copyErr error

	// clockErrs is how many reads of the clock fail before one works.
	clockErrs int
	reads     int
}

func (f *fakeRouter) BackupStatus(context.Context) (router.BackupStatus, error) {
	return router.BackupStatus{PasswordSet: true}, nil
}

func (f *fakeRouter) Identity(context.Context) (router.Identity, error) {
	return router.Identity{HWID: "KN-3811", Sandbox: "nightly", Release: "6.00.A.0.0-0", Mode: "router"}, nil
}

func (f *fakeRouter) Clock(context.Context) (router.Clock, error) {
	f.mu.Lock()

	defer f.mu.Unlock()

	f.reads++

	if f.reads <= f.clockErrs {
		return router.Clock{}, router.ErrUnreachable
	}

	return f.clock, nil
}

func (f *fakeRouter) setClock(clock router.Clock) {
	f.mu.Lock()

	f.clock = clock

	f.mu.Unlock()
}

func (f *fakeRouter) Copy(_ context.Context, _, folder, incoming string) error {
	f.mu.Lock()

	f.copies++

	f.mu.Unlock()

	if err := os.WriteFile(filepath.Join(f.dir, folder, incoming), make([]byte, 2<<20), 0o600); err != nil {
		return err
	}

	return f.copyErr
}

type fakeCloudRemote struct {
	upload func(context.Context, string, io.ReadSeeker, int64, func(int64)) error
	list   func(context.Context) ([]cloud.Entry, error)
}

func (f *fakeCloudRemote) Upload(ctx context.Context, name string, body io.ReadSeeker, size int64, sent func(int64)) error {
	if f.upload != nil {
		return f.upload(ctx, name, body, size, sent)
	}

	return nil
}

func (*fakeCloudRemote) Stat(context.Context, string) (cloud.Entry, error) {
	return cloud.Entry{}, cloud.ErrNotFound
}

func (f *fakeCloudRemote) List(ctx context.Context) ([]cloud.Entry, error) {
	if f.list != nil {
		return f.list(ctx)
	}

	return []cloud.Entry{}, nil
}

func (*fakeCloudRemote) Delete(context.Context, string) error { return nil }

// fakeDisks lists one disk, mounted in the test's temp dir, or none.
type fakeDisks struct {
	mu    sync.Mutex
	mount string
	err   error
}

func (f *fakeDisks) setErr(err error) {
	f.mu.Lock()

	f.err = err

	f.mu.Unlock()
}

func (f *fakeDisks) Resolve(_ context.Context, uuid string) (disk.Disk, error) {
	f.mu.Lock()

	defer f.mu.Unlock()

	if f.err != nil {
		return disk.Disk{}, f.err
	}

	if uuid != DiskUUID {
		return disk.Disk{}, disk.ErrNotFound
	}

	return disk.Disk{UUID: uuid, Mount: f.mount, Dev: devOf(f.mount), FreeBytes: 1 << 40, Usable: true}, nil
}

func (f *fakeDisks) List(context.Context) ([]disk.Disk, error) {
	return []disk.Disk{{UUID: DiskUUID, Mount: f.mount, Dev: devOf(f.mount), Usable: true}}, nil
}

type rig struct {
	service *Service
	store   *store.Store
	router  *fakeRouter
	disks   *fakeDisks
	mount   string
	now     time.Time
	ctx     context.Context
	stop    context.CancelFunc
	// opened holds the cloud settings each remote was made for, so a test sees which secret a check used.
	opened []store.Cloud
}

// newRig builds a service that has not started: the tests drive it directly.
func newRig(t *testing.T, saved store.Settings) *rig {
	return newRigWithRemote(t, saved, nil)
}

func newRigWithRemote(t *testing.T, saved store.Settings, remote cloud.Remote, backupOptions ...backup.Options) *rig {
	t.Helper()

	storage, err := store.Open(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}

	mount := t.TempDir()
	ctx, stop := context.WithCancel(context.Background())
	r := &rig{
		store: storage, mount: mount, now: time.Date(2026, time.December, 13, 12, 0, 0, 0, time.UTC),
		ctx: ctx, stop: stop,
	}
	r.router = &fakeRouter{dir: mount}
	r.disks = &fakeDisks{mount: mount}

	if err := os.MkdirAll(filepath.Join(mount, store.DefaultSubfolder), 0o700); err != nil {
		t.Fatal(err)
	}

	if saved.Cron != "" {
		if err := storage.SaveSettings(saved); err != nil {
			t.Fatal(err)
		}
	}

	runOptions := backup.Options{MinCopyBytes: 1 << 20}

	if len(backupOptions) > 0 {
		runOptions = backupOptions[0]
	}

	options := Options{
		Router: r.router, Disks: r.disks, Store: storage, Now: func() time.Time { return r.now },
		Backup: runOptions,
	}

	if remote != nil {
		options.NewCloudRemote = func(settings store.Cloud) (cloud.Remote, error) {
			r.opened = append(r.opened, settings)

			return remote, nil
		}
	}

	r.service = New(ctx, options)

	t.Cleanup(func() {
		stop()
		r.service.Wait()
	})

	return r
}

func settingsFor(enabled bool, savedAt time.Time) store.Settings {
	return store.Settings{
		Enabled: enabled, Cron: "30 3 * * *", KeepLocal: 7, Disk: DiskUUID, Subfolder: store.DefaultSubfolder, SavedAt: savedAt,
	}
}

func inputFor(settings store.Settings) SettingsInput {
	return SettingsInput{
		Enabled: settings.Enabled, Cron: settings.Cron, KeepLocal: settings.KeepLocal, Disk: settings.Disk,
		Subfolder: settings.Subfolder,
	}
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
