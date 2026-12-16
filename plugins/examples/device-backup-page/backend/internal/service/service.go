// Package service joins the pieces of the backup plugin: settings, the
// router's time zone, the scheduler, the run flow and the copies. The HTTP
// routes call it and nothing else.
package service

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"sync"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/cloud"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/router"
	"device-backup-page/internal/schedule"
	"device-backup-page/internal/store"
	"device-backup-page/internal/zone"
)

const (
	readTimeout = 5 * time.Second

	// The zone is read again every hour, and every minute until a read worked.
	zoneRefresh = time.Hour
	zoneRetry   = time.Minute
)

// Router is what the service reads from the router.
type Router interface {
	backup.Router
	Clock(ctx context.Context) (router.Clock, error)
}

// Disks lists and resolves disks.
type Disks interface {
	backup.Disks
	List(ctx context.Context) ([]disk.Disk, error)
}

// Options configures a Service.
type Options struct {
	Router Router
	Disks  Disks
	Store  *store.Store
	Log    *slog.Logger
	// NewCloudRemote builds a client for the saved WebDAV or S3 destination.
	NewCloudRemote func(store.Cloud) (cloud.Remote, error)
	// Now is the router's clock (the plugin runs on the router). Default time.Now.
	Now func() time.Time
	// Backup holds the run flow's timing; tests shorten it. Its Router, Disks,
	// Store, Library, Now, OnStart and NextSlot are set by the service.
	Backup backup.Options
	// Clock drives the scheduler; default the system clock.
	Clock schedule.Clock
	// After waits between zone reads; default time.After. Tests replace it.
	After func(time.Duration) <-chan time.Time
}

// Service is the plugin's logic.
type Service struct {
	ctx context.Context
	opt Options

	library   *backup.Library
	runner    *backup.Runner
	scheduler *schedule.Scheduler
	uploader  *cloud.Uploader

	mu       sync.Mutex
	cloudMu  sync.Mutex
	clock    router.Clock
	zone     zone.Zone
	schedule *schedule.Schedule
}

// New builds the service from the saved settings. Start runs it.
func New(ctx context.Context, options Options) *Service {
	if options.Log == nil {
		options.Log = slog.New(slog.DiscardHandler)
	}

	if options.Now == nil {
		options.Now = time.Now
	}

	if options.After == nil {
		options.After = time.After
	}

	service := &Service{ctx: ctx, opt: options, zone: zone.Resolve("", "")}

	settings := options.Store.Settings()
	service.schedule = service.parse(settings, service.zone.Location)

	service.library = backup.NewLibrary(options.Store, options.Router, options.Log)

	service.uploader = cloud.New(cloud.Options{
		Context: ctx, Store: options.Store, Open: service.openCloudCopy, Newest: service.newestCloudCopy,
		NewRemote: options.NewCloudRemote, Now: options.Now, Log: options.Log,
	})

	runOptions := options.Backup
	runOptions.Router, runOptions.Disks, runOptions.Store = options.Router, options.Disks, options.Store
	runOptions.Library, runOptions.Log, runOptions.Now = service.library, options.Log, options.Now
	runOptions.OnStart, runOptions.OnEnd, runOptions.NextSlot = service.noteRun, service.uploader.RunEnded, service.nextSlot
	service.runner = backup.New(ctx, runOptions)

	var lastRun time.Time

	if last := options.Store.State().Last; last != nil {
		lastRun = last.StartedAt
	}

	service.scheduler = schedule.New(schedule.Options{
		Clock: options.Clock, Schedule: service.schedule, LastRun: lastRun, Saved: settings.SavedAt,
		Ready: service.diskReady, Run: service.scheduledRun, Missed: service.runner.NoteMissed,
	})

	return service
}

// errZoneUnusable: the router answered, but with no zone rule that can be read.
var errZoneUnusable = errors.New("service: the router gave no usable time zone")

// Start reads the router's zone once, then runs the scheduler and the hourly
// zone read until the context ends.
func (s *Service) Start() {
	wait := zoneRefresh

	if err := s.refreshZone(); err != nil {
		// Until a read works the schedule runs in UTC, which may be hours off:
		// ask again soon, not after the hour.
		s.opt.Log.Warn("router zone unknown, using UTC", "error", err)

		wait = zoneRetry
	}

	go s.scheduler.Loop(s.ctx)

	go s.zoneLoop(wait)
}

// Wait joins the backup runner and uploader after the service context is canceled.
func (s *Service) Wait() {
	s.runner.Wait()
	s.uploader.Wait()
}

func (s *Service) zoneLoop(wait time.Duration) {
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-s.opt.After(wait):
		}

		wait = zoneRefresh

		if err := s.refreshZone(); err != nil {
			s.opt.Log.Debug("router zone read failed", "error", err)

			wait = zoneRetry
		}
	}
}

// refreshZone reads the zone and, when it changed, parses the schedule again
// in it. Runs are matched in the router's wall time, so a changed rule moves
// them.
func (s *Service) refreshZone() error {
	ctx, cancel := context.WithTimeout(s.ctx, readTimeout)

	defer cancel()

	clock, err := s.opt.Router.Clock(ctx)
	if err != nil {
		return err
	}

	s.mu.Lock()

	changed := clock != s.clock

	if changed {
		s.clock = clock
		s.zone = zone.Resolve(clock.Locality, clock.Rule)
		s.schedule = s.parse(s.opt.Store.Settings(), s.zone.Location)
	}

	next, known := s.schedule, s.zone.Known

	s.mu.Unlock()

	if changed {
		s.scheduler.SetSchedule(next)
	}

	// An answer without a usable rule is no better than a failed read: the
	// schedule runs in UTC until one comes, so ask again soon.
	if !known {
		return errZoneUnusable
	}

	return nil
}

// parse reads the saved cron text in the current zone; nil when scheduling is
// off. Text that was saved is valid, so a refusal only means a library change.
func (s *Service) parse(settings store.Settings, location *time.Location) *schedule.Schedule {
	if !settings.Enabled {
		return nil
	}

	parsed, problem := schedule.Parse(settings.Cron, location, s.opt.Now())

	if problem != nil {
		s.opt.Log.Warn("the saved schedule is not valid, scheduling is off", "error", problem)

		return nil
	}

	return parsed
}

func (s *Service) currentZone() zone.Zone {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.zone
}

func (s *Service) noteRun(started time.Time) {
	s.scheduler.NoteRun(started)
	s.uploader.RunStarted()
}

func (s *Service) nextSlot(after time.Time) time.Time {
	s.mu.Lock()

	current := s.schedule

	s.mu.Unlock()

	if current == nil {
		return time.Time{}
	}

	return current.Next(after)
}

func (s *Service) scheduledRun(time.Time) {
	if err := s.runner.Start(backup.Trigger{Kind: backup.KindScheduled}); err != nil {
		s.opt.Log.Info("scheduled run skipped", "reason", err)
	}
}

func (s *Service) diskReady() bool {
	ctx, cancel := context.WithTimeout(s.ctx, readTimeout)

	defer cancel()

	_, err := s.opt.Disks.Resolve(ctx, s.opt.Store.Settings().Disk)

	return err == nil
}

// Status is what the page shows besides the copies.
type Status struct {
	Settings store.Settings
	Run      backup.Status
	Next     time.Time
	Zone     zone.Zone
	Now      time.Time
}

// Status returns the settings, the run and the next scheduled time.
func (s *Service) Status() Status {
	now := s.opt.Now()

	s.mu.Lock()

	current, currentZone := s.schedule, s.zone

	s.mu.Unlock()

	status := Status{Settings: s.opt.Store.Settings(), Run: s.runner.Status(), Zone: currentZone, Now: now}

	if current != nil {
		status.Next = current.Next(now)
	}

	return status
}

// Preview checks cron text and lists its next runs in the router's zone.
func (s *Service) Preview(text string, count int) schedule.Preview {
	return schedule.PreviewOf(text, count, s.opt.Now(), s.currentZone())
}

// Disks lists the external disks.
func (s *Service) Disks(ctx context.Context) ([]disk.Disk, error) {
	return s.opt.Disks.List(ctx)
}

// ProblemNoDisk is the code of a run or a list asked for while no disk is chosen; the settings route does not
// answer it (an empty disk is a valid choice there).
const ProblemNoDisk = "no-disk"

// ErrNoDisk means no disk is chosen in the settings.
var ErrNoDisk = errors.New("service: no disk chosen")

// StartRun starts a manual backup. ErrNoDisk when none is chosen, backup.ErrBusy
// when one is going.
func (s *Service) StartRun() error {
	if s.opt.Store.Settings().Disk == "" {
		return ErrNoDisk
	}

	return s.runner.Start(backup.Trigger{Kind: backup.KindManual})
}

// Listing is the copies at the chosen destination.
type Listing struct {
	Copies []store.Copy
	// DiskPresent is false when the disk is away: the copies listed are the ones
	// remembered.
	DiskPresent bool
	// FreeBytes is the free space on the disk, and NeededBytes what a run wants there; both are zero while the disk
	// is away.
	FreeBytes, NeededBytes uint64
}

// Copies lists the copies, newest first.
func (s *Service) Copies(ctx context.Context) (Listing, error) {
	dest, found, present, err := s.destFound(ctx)
	if err != nil {
		return Listing{}, err
	}

	copies, err := s.library.Copies(ctx, dest)
	if err != nil {
		return Listing{}, err
	}

	listing := Listing{Copies: copies, DiskPresent: present}

	if present {
		listing.FreeBytes, listing.NeededBytes = found.FreeBytes, s.runner.NeededBytes(copies)
	}

	return listing, nil
}

// Delete removes one copy.
func (s *Service) Delete(ctx context.Context, name string) error {
	dest, present, err := s.dest(ctx)
	if err != nil {
		return err
	}

	if !present {
		return disk.ErrNotMounted
	}

	return s.library.Delete(ctx, dest, name)
}

// Download opens the file of a copy the index lists; the caller closes it.
func (s *Service) Download(ctx context.Context, name string) (*os.File, store.Copy, error) {
	dest, present, err := s.dest(ctx)
	if err != nil {
		return nil, store.Copy{}, err
	}

	if !present {
		return nil, store.Copy{}, disk.ErrNotMounted
	}

	return s.library.Open(ctx, dest, name)
}

// dest is the destination of the settings. present is false when the disk is
// away; the router failing is an error.
func (s *Service) dest(ctx context.Context) (backup.Dest, bool, error) {
	dest, _, present, err := s.destFound(ctx)

	return dest, present, err
}

// destFound is dest with the disk as the router described it, for the free space.
func (s *Service) destFound(ctx context.Context) (backup.Dest, disk.Disk, bool, error) {
	settings := s.opt.Store.Settings()

	if settings.Disk == "" {
		return backup.Dest{}, disk.Disk{}, false, ErrNoDisk
	}

	dest := backup.Dest{UUID: settings.Disk, Subfolder: settings.Subfolder}

	found, err := s.opt.Disks.Resolve(ctx, settings.Disk)

	switch {
	case err == nil:
		dest.Mount, dest.Dev = found.Mount, found.Dev

		return dest, found, true, nil
	case errors.Is(err, disk.ErrNotFound), errors.Is(err, disk.ErrNotMounted), errors.Is(err, disk.ErrUnsupportedFS):
		return dest, disk.Disk{}, false, nil
	}

	return backup.Dest{}, disk.Disk{}, false, err
}
