package service

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/cloud"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/router"
	"device-backup-page/internal/schedule"
	"device-backup-page/internal/store"
)

func enabledCloudInput() cloud.Input {
	return cloud.Input{
		Enabled: true, Kind: "webdav", Folder: "mndw-backups", KeepCloud: 7,
		WebDAV: store.CloudWebDAV{URL: "https://cloud.example.test/dav/", User: "router", Password: "test-password"},
	}
}

func saveCloudForTest(t *testing.T, r *rig) {
	t.Helper()

	input := enabledCloudInput()
	input.Force = true

	if _, _, err := r.service.SaveCloud(r.ctx, input); err != nil {
		t.Fatal(err)
	}
}

func TestACloudCheckWritesNothingAndUsesTheStoredSecretForTheSameAddress(t *testing.T) {
	r := newRigWithRemote(t, settingsFor(false, time.Time{}), &fakeCloudRemote{})

	saveCloudForTest(t, r)

	before, state := r.store.Cloud(), r.store.CloudState()
	opened := len(r.opened)
	input := enabledCloudInput()

	input.WebDAV.Password = ""
	input.Folder = "other-folder"
	input.Check = true

	if _, err := r.service.CheckCloud(r.ctx, input); err != nil {
		t.Fatal(err)
	}

	if len(r.opened) != opened+1 || r.opened[opened].WebDAV.Password != "test-password" {
		t.Fatalf("the check must use the stored secret: %+v", r.opened)
	}

	if !reflect.DeepEqual(r.store.Cloud(), before) || !reflect.DeepEqual(r.store.CloudState(), state) {
		t.Fatalf("a check must write nothing: %+v", r.store.Cloud())
	}

	input.WebDAV.URL = "https://elsewhere.example.test/dav/"

	var refused *cloud.Problem

	if _, err := r.service.CheckCloud(r.ctx, input); !errors.As(err, &refused) || refused.Field != "password" {
		t.Fatalf("the stored secret must not go to another address: %v", err)
	}
}

func TestAConfirmedRunIsAvailableToCloudOnlyAfterItsRunRecordIsSaved(t *testing.T) {
	uploaded := make(chan string, 1)
	remote := &fakeCloudRemote{upload: func(_ context.Context, name string, body io.ReadSeeker, _ int64, _ func(int64)) error {
		if _, err := io.Copy(io.Discard, body); err != nil {
			return err
		}

		uploaded <- name

		return nil
	}}
	r := newRigWithRemote(t, settingsFor(false, time.Time{}), remote)

	saveCloudForTest(t, r)

	if err := r.service.StartRun(); err != nil {
		t.Fatal(err)
	}

	select {
	case name := <-uploaded:
		last := r.store.State().Last

		if last == nil || !last.OK || last.Name != name {
			t.Fatalf("cloud upload began before the confirmed run was recorded: last=%+v uploaded=%q", last, name)
		}
	case <-time.After(100 * time.Millisecond):
		t.Fatal("the confirmed copy was not sent")
	}
}

func TestAnUnconfirmedRunIsNotSentToCloud(t *testing.T) {
	remote := &fakeCloudRemote{}
	after := func(d time.Duration) <-chan time.Time {
		// Keep the overall watch open, but let each poll observe a stable file.
		if d == time.Hour {
			return nil
		}

		ready := make(chan time.Time)

		close(ready)

		return ready
	}
	r := newRigWithRemote(t, settingsFor(false, time.Time{}), remote, backup.Options{
		MinCopyBytes: 1 << 20, WatchLimit: time.Hour, WatchPoll: time.Millisecond, After: after,
	})
	r.router.copyErr = router.ErrUnreachable

	saveCloudForTest(t, r)

	if err := r.service.StartRun(); err != nil {
		t.Fatal(err)
	}

	r.service.runner.Wait()

	last := r.store.State().Last

	if last == nil || last.Code != backup.CodeTimeout || !last.Unconfirmed {
		t.Fatalf("run was not recorded as unconfirmed: %+v", last)
	}

	var cloudErr *cloud.Error

	if err := r.service.SendNow(); !errors.As(err, &cloudErr) || cloudErr.Code != cloud.CodeNoCopy {
		t.Fatalf("SendNow after the failed run got %v, want %s", err, cloud.CodeNoCopy)
	}
}

func TestStartingARunCancelsAnActiveCloudUpload(t *testing.T) {
	started := make(chan struct{}, 1)
	canceled := make(chan struct{}, 1)
	remote := &fakeCloudRemote{upload: func(ctx context.Context, _ string, _ io.ReadSeeker, _ int64, _ func(int64)) error {
		started <- struct{}{}

		<-ctx.Done()

		canceled <- struct{}{}

		return ctx.Err()
	}}
	r := newRigWithRemote(t, settingsFor(false, time.Time{}), remote)
	name := "KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.000Z"

	if err := os.WriteFile(filepath.Join(r.mount, store.DefaultSubfolder, name), []byte("copy"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := r.store.SaveIndex([]store.Copy{{Name: name, Size: 4, Time: r.now, Disk: DiskUUID, Folder: store.DefaultSubfolder}}); err != nil {
		t.Fatal(err)
	}

	input := enabledCloudInput()
	input.Force = true

	if _, _, err := r.service.SaveCloud(r.ctx, input); err != nil {
		t.Fatal(err)
	}

	select {
	case <-started:
	case <-time.After(100 * time.Millisecond):
		t.Fatal("the cloud upload did not start")
	}

	if err := r.service.StartRun(); err != nil {
		t.Fatal(err)
	}

	select {
	case <-canceled:
	case <-time.After(100 * time.Millisecond):
		t.Fatal("starting a backup did not cancel the cloud upload")
	}
}

func TestSaveSettingsRefusesWhatCouldNotRun(t *testing.T) {
	good := settingsFor(true, time.Time{})

	tests := []struct {
		name   string
		change func(*SettingsInput)
		before func(*rig)
		code   string
		field  string
	}{
		{"a folder that goes up", func(i *SettingsInput) { i.Subfolder = "../etc" }, nil, ProblemBadSubfolder, "subfolder"},
		{"a folder starting with a dot", func(i *SettingsInput) { i.Subfolder = ".x" }, nil, ProblemBadSubfolder, "subfolder"},
		{"no copies kept", func(i *SettingsInput) { i.KeepLocal = 0 }, nil, ProblemBadKeep, "keepLocal"},
		{"more than 30 copies", func(i *SettingsInput) { i.KeepLocal = 31 }, nil, ProblemBadKeep, "keepLocal"},
		{"a disk id that is no uuid", func(i *SettingsInput) { i.Disk = "flash:" }, nil, ProblemBadDisk, "disk"},
		{"a disk the router does not list", func(i *SettingsInput) { i.Disk = "7080000" }, nil, ProblemDiskMissing, "disk"},
		{"a disk on flash", func(i *SettingsInput) {}, func(r *rig) { r.disks.setErr(disk.ErrUnsupportedFS) }, ProblemDiskUnusable, "disk"},
		{"no router session", func(i *SettingsInput) {}, func(r *rig) { r.disks.setErr(router.ErrNoAccess) }, ProblemNoAccess, ""},
		{"a schedule more than once an hour", func(i *SettingsInput) { i.Cron = "*/5 * * * *" }, nil, ProblemBadCron, "cron"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			r := newRig(t, store.Settings{})
			input := inputFor(good)

			if test.before != nil {
				test.before(r)
			}

			test.change(&input)

			_, problem := r.service.SaveSettings(context.Background(), input)

			if problem == nil || problem.Code != test.code || problem.Field != test.field {
				t.Fatalf("got %+v, want %s in %q", problem, test.code, test.field)
			}

			if got := r.store.Settings(); got.Disk != "" || got.Enabled {
				t.Fatalf("a refused save must change nothing: %+v", got)
			}
		})
	}
}

func TestAnEmptyDiskIsSavedWithTheScheduleOffAndNothingRunsOrIsSent(t *testing.T) {
	r := newRigWithRemote(t, settingsFor(true, time.Time{}), &fakeCloudRemote{})

	saveCloudForTest(t, r)

	input := inputFor(settingsFor(true, time.Time{}))

	input.Disk = ""

	saved, problem := r.service.SaveSettings(context.Background(), input)

	if problem != nil || saved.Disk != "" || saved.Enabled {
		t.Fatalf("got %+v, %v", saved, problem)
	}

	if got := r.store.Settings(); got.Disk != "" || got.Enabled || !r.service.Status().Next.IsZero() {
		t.Fatalf("the schedule must be off: %+v", got)
	}

	if err := r.service.StartRun(); !errors.Is(err, ErrNoDisk) {
		t.Fatalf("a run without a disk got %v", err)
	}

	var failure *cloud.Error

	if err := r.service.SendNow(); !errors.As(err, &failure) || failure.Code != cloud.CodeNoCopy {
		t.Fatalf("sending without a disk got %v", err)
	}

	if got := r.store.Cloud(); !got.Enabled {
		t.Fatalf("the cloud settings stay saved: %+v", got)
	}
}

func TestClearingTheDiskDropsAWaitingCloudRetry(t *testing.T) {
	remote := &fakeCloudRemote{upload: func(context.Context, string, io.ReadSeeker, int64, func(int64)) error {
		return &cloud.Error{Code: cloud.CodeUnreachable}
	}}
	r := newRigWithRemote(t, settingsFor(false, time.Time{}), remote)
	name := "KN-3811_nightly_6.00.A.0.0-0_router_backup_2026-12-12T20-23-06.000Z"

	if err := os.WriteFile(filepath.Join(r.mount, store.DefaultSubfolder, name), []byte("copy"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := r.store.SaveIndex([]store.Copy{{Name: name, Size: 4, Time: r.now, Disk: DiskUUID, Folder: store.DefaultSubfolder}}); err != nil {
		t.Fatal(err)
	}

	saveCloudForTest(t, r)

	deadline := time.Now().Add(time.Second)

	for r.service.CloudStatus().Upload.RetryAt.IsZero() {
		if time.Now().After(deadline) {
			t.Fatal("the failed send did not wait for a retry")
		}

		time.Sleep(time.Millisecond)
	}

	input := inputFor(settingsFor(false, time.Time{}))

	input.Disk = ""

	if _, problem := r.service.SaveSettings(context.Background(), input); problem != nil {
		t.Fatal(problem)
	}

	if retryAt := r.service.CloudStatus().Upload.RetryAt; !retryAt.IsZero() {
		t.Fatalf("a retry still waits for %v after the disk was cleared", retryAt)
	}
}

func TestACronProblemCarriesTheParsersWords(t *testing.T) {
	r := newRig(t, store.Settings{})
	input := inputFor(settingsFor(true, time.Time{}))

	input.Cron = "0 25 * * *"

	_, problem := r.service.SaveSettings(context.Background(), input)

	if problem == nil || problem.Schedule == nil || problem.Schedule.Field != schedule.FieldHour || problem.Schedule.Code != schedule.CodeRange {
		t.Fatalf("got %+v", problem)
	}
}

func TestSaveSettingsStartsTheSchedule(t *testing.T) {
	r := newRig(t, store.Settings{})
	input := inputFor(settingsFor(true, time.Time{}))

	input.Cron = " 30   3 * * * "

	saved, problem := r.service.SaveSettings(context.Background(), input)

	if problem != nil {
		t.Fatal(problem)
	}

	if saved.Cron != "30 3 * * *" || !saved.SavedAt.Equal(r.now) {
		t.Fatalf("got %+v", saved)
	}

	if next := r.service.Status().Next; !next.Equal(time.Date(2026, time.December, 14, 3, 30, 0, 0, time.UTC)) {
		t.Fatalf("next run %v", next)
	}

	input.Enabled = false

	if _, problem := r.service.SaveSettings(context.Background(), input); problem != nil || !r.service.Status().Next.IsZero() {
		t.Fatalf("a schedule that is switched off has no next run: %v, %v", problem, r.service.Status().Next)
	}
}

func TestANewDestinationStartsANewIndex(t *testing.T) {
	r := newRig(t, settingsFor(true, time.Time{}))

	_ = r.store.SaveIndex([]store.Copy{{Name: "a", Disk: DiskUUID, Folder: store.DefaultSubfolder}})

	input := inputFor(settingsFor(true, time.Time{}))

	input.KeepLocal = 3

	if _, problem := r.service.SaveSettings(context.Background(), input); problem != nil {
		t.Fatal(problem)
	}

	if _, found := r.store.Index(); !found {
		t.Fatal("the same place keeps its index")
	}

	input.Subfolder = "other"

	if _, problem := r.service.SaveSettings(context.Background(), input); problem != nil {
		t.Fatal(problem)
	}

	if _, found := r.store.Index(); found {
		t.Fatal("another folder must not inherit the copies of the first")
	}
}

func TestTheRoutersZoneDecidesWhenTheScheduleRuns(t *testing.T) {
	r := newRig(t, settingsFor(true, time.Time{}))

	// The router reports Brussels: 03:30 there is 02:30 UTC in winter.
	r.router.setClock(router.Clock{Locality: "Europe/Brussels", Rule: brussels})

	if err := r.service.refreshZone(); err != nil {
		t.Fatal(err)
	}

	status := r.service.Status()

	if want := time.Date(2026, time.December, 14, 2, 30, 0, 0, time.UTC); !status.Next.Equal(want) || status.Zone.Name != "Europe/Brussels" || !status.Zone.Known {
		t.Fatalf("got %v in %+v, want %v", status.Next, status.Zone, want)
	}

	preview := r.service.Preview("0 4 * * *", 1)

	if !preview.OK || preview.Zone != "Europe/Brussels" || preview.Next[0] != "2026-12-14T04:00:00+01:00" {
		t.Fatalf("got %+v", preview)
	}

	// A rule Go cannot read falls back to UTC and says so.
	r.router.setClock(router.Clock{Locality: "Nowhere", Rule: "garbage,,"})

	if err := r.service.refreshZone(); !errors.Is(err, errZoneUnusable) {
		t.Fatalf("got %v: an answer without a usable zone counts as a failed read", err)
	}

	if status := r.service.Status(); status.Zone.Known || !status.Next.Equal(time.Date(2026, time.December, 14, 3, 30, 0, 0, time.UTC)) {
		t.Fatalf("got %v in %+v", status.Next, status.Zone)
	}
}

func TestTheSchedulerStartsABackupAtItsSlot(t *testing.T) {
	r := newRig(t, settingsFor(true, time.Date(2026, time.December, 13, 12, 0, 0, 0, time.UTC)))

	r.now = time.Date(2026, time.December, 14, 3, 30, 10, 0, time.UTC)

	r.service.scheduler.Tick(r.now)
	r.service.runner.Wait()

	last := r.store.State().Last

	if last == nil || !last.OK || last.Trigger != backup.KindScheduled || r.router.copies != 1 {
		t.Fatalf("got %+v after %d copies", last, r.router.copies)
	}
}

func TestTheFirstScheduledRunWaitsForTheDisk(t *testing.T) {
	r := newRig(t, settingsFor(true, time.Date(2026, time.December, 13, 12, 0, 0, 0, time.UTC)))

	r.disks.setErr(disk.ErrNotMounted)

	r.now = time.Date(2026, time.December, 14, 3, 30, 10, 0, time.UTC)

	r.service.scheduler.Tick(r.now)
	r.service.runner.Wait()

	if r.store.State().Last != nil {
		t.Fatal("the run must wait for the disk to appear after a start")
	}

	r.disks.setErr(nil)

	r.service.scheduler.Tick(r.now.Add(time.Minute))
	r.service.runner.Wait()

	if last := r.store.State().Last; last == nil || !last.OK {
		t.Fatalf("got %+v", last)
	}
}

func TestAManualRunNeedsADiskAndCountsAsTheSlotsBeforeIt(t *testing.T) {
	r := newRig(t, store.Settings{})

	if err := r.service.StartRun(); !errors.Is(err, ErrNoDisk) {
		t.Fatalf("got %v", err)
	}

	_ = r.store.SaveSettings(settingsFor(false, time.Time{}))

	if err := r.service.StartRun(); err != nil {
		t.Fatal(err)
	}

	r.service.runner.Wait()

	if last := r.store.State().Last; last == nil || !last.OK || last.Trigger != backup.KindManual {
		t.Fatalf("got %+v", last)
	}
}

func TestCopiesAreListedOnlyWhileTheDiskIsThere(t *testing.T) {
	r := newRig(t, settingsFor(false, time.Time{}))

	_ = r.service.StartRun()

	r.service.runner.Wait()

	ctx := context.Background()

	listing, err := r.service.Copies(ctx)
	if err != nil || !listing.DiskPresent || len(listing.Copies) != 1 {
		t.Fatalf("got %+v, %v", listing, err)
	}

	name := listing.Copies[0].Name

	// What the page needs to say "the disk is too full" is the disk's free space and the run's own threshold.
	if want := uint64(listing.Copies[0].Size) * 3 / 2; listing.FreeBytes != 1<<40 || listing.NeededBytes != want {
		t.Fatalf("free %d, needed %d, want free %d, needed %d", listing.FreeBytes, listing.NeededBytes, uint64(1<<40), want)
	}

	r.disks.setErr(disk.ErrNotMounted)

	listing, err = r.service.Copies(ctx)

	if err != nil || listing.DiskPresent || len(listing.Copies) != 1 {
		t.Fatalf("got %+v, %v: the remembered copies stay listed", listing, err)
	}

	if listing.FreeBytes != 0 || listing.NeededBytes != 0 {
		t.Fatalf("a disk that is away has no free space to report: %+v", listing)
	}

	if _, _, err := r.service.Download(ctx, name); !errors.Is(err, disk.ErrNotMounted) {
		t.Fatalf("download with the disk away: %v", err)
	}

	if err := r.service.Delete(ctx, name); !errors.Is(err, disk.ErrNotMounted) {
		t.Fatalf("delete with the disk away: %v", err)
	}
}

// neverClock is a scheduler clock that never ticks again.
type neverClock struct{ now time.Time }

func (c neverClock) Now() time.Time                     { return c.now }
func (neverClock) After(time.Duration) <-chan time.Time { return nil }

func TestAFailedFirstZoneReadIsAskedAgainAfterAMinute(t *testing.T) {
	r := newRig(t, settingsFor(true, time.Time{}))
	ctx, stop := context.WithCancel(context.Background())

	defer stop()

	r.router.clockErrs = 1

	r.router.setClock(router.Clock{Locality: "Europe/Brussels", Rule: brussels})

	waits := make(chan time.Duration, 4)
	fire := make(chan time.Time)

	svc := New(ctx, Options{
		Router: r.router, Disks: r.disks, Store: r.store, Now: func() time.Time { return r.now },
		Clock: neverClock{now: r.now},
		After: func(d time.Duration) <-chan time.Time {
			waits <- d

			return fire
		},
	})

	svc.Start()

	if first := <-waits; first != time.Minute {
		t.Fatalf("after a failed read the next one comes after %v, want a minute", first)
	}

	if svc.Status().Zone.Known {
		t.Fatal("the zone is not known before a read works")
	}

	fire <- time.Time{}

	// The second read works: the next wait is the hour, and the zone is the router's.
	if second := <-waits; second != time.Hour {
		t.Fatalf("after a read that worked the next one comes after %v, want an hour", second)
	}

	if zone := svc.Status().Zone; !zone.Known || zone.Name != "Europe/Brussels" {
		t.Fatalf("got %+v", zone)
	}
}

func TestAWorkingFirstZoneReadWaitsAnHour(t *testing.T) {
	r := newRig(t, settingsFor(false, time.Time{}))
	ctx, stop := context.WithCancel(context.Background())

	defer stop()

	r.router.setClock(router.Clock{Locality: "Europe/Brussels", Rule: brussels})

	waits := make(chan time.Duration, 1)

	svc := New(ctx, Options{
		Router: r.router, Disks: r.disks, Store: r.store, Now: func() time.Time { return r.now },
		Clock: neverClock{now: r.now},
		After: func(d time.Duration) <-chan time.Time {
			waits <- d

			return nil
		},
	})

	svc.Start()

	if first := <-waits; first != time.Hour {
		t.Fatalf("got %v", first)
	}
}

func TestAnAnswerWithoutAUsableZoneIsAskedAgainAfterAMinute(t *testing.T) {
	for name, unusable := range map[string]router.Clock{
		"no zone at all":     {},
		"an unreadable rule": {Locality: "Nowhere", Rule: "not a rule"},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t, settingsFor(true, time.Time{}))
			ctx, stop := context.WithCancel(context.Background())

			defer stop()

			r.router.setClock(unusable)

			waits := make(chan time.Duration, 4)
			fire := make(chan time.Time)

			svc := New(ctx, Options{
				Router: r.router, Disks: r.disks, Store: r.store, Now: func() time.Time { return r.now },
				Clock: neverClock{now: r.now},
				After: func(d time.Duration) <-chan time.Time {
					waits <- d

					return fire
				},
			})

			svc.Start()

			if first := <-waits; first != time.Minute {
				t.Fatalf("a read without a usable zone is followed by a read after %v, want a minute", first)
			}

			r.router.setClock(router.Clock{Locality: "Europe/Brussels", Rule: brussels})

			fire <- time.Time{}

			if second := <-waits; second != time.Hour {
				t.Fatalf("got %v, want an hour once the zone is known", second)
			}

			if zone := svc.Status().Zone; !zone.Known {
				t.Fatalf("got %+v", zone)
			}
		})
	}
}
