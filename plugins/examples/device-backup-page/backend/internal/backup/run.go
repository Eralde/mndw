// Package backup runs one backup: it checks the router and the disk, has the
// router write its backup to the disk, names the file, and keeps the newest
// copies. One run at a time; a failed scheduled run is tried again later.
package backup

import (
	"context"
	"crypto/rand"
	"errors"
	"io/fs"
	"log/slog"
	"sync"
	"time"

	"device-backup-page/internal/disk"
	"device-backup-page/internal/folder"
	"device-backup-page/internal/naming"
	"device-backup-page/internal/router"
	"device-backup-page/internal/store"
)

// Failure codes of a run, shown on the page.
const (
	CodeNoDisk          = "no-disk"
	CodeNoPassword      = "no-password"
	CodeUnsupported     = "unsupported-firmware"
	CodeDiskMissing     = "disk-missing"
	CodeDiskUnsupported = "disk-unsupported"
	CodeNoSpace         = "no-space"
	CodeCopyFailed      = "copy-failed"
	CodeTimeout         = "timeout"
	CodeNoAccess        = "no-access"
	CodeBadCopy         = "bad-copy"
	CodeIO              = "io-error"
	CodeUnsafeFolder    = "unsafe-folder"
	CodeCollision       = "name-collision"

	// CodePreviousCopyActive: a copy of an earlier run may still be writing.
	CodePreviousCopyActive = "previous-copy-active"

	// codeCanceled is a run cut short by the plugin stopping; it is not recorded.
	codeCanceled = "canceled"
)

// What started a run.
const (
	KindManual    = "manual"
	KindScheduled = "scheduled"
	KindRetry     = "retry"
)

// Phases of a running backup.
const (
	PhasePreparing = "preparing"
	PhaseCopying   = "copying"
	PhaseCleaning  = "cleaning"
)

// ErrBusy means a run is already going.
var ErrBusy = errors.New("backup: already running")

// Router is what a run asks of the router.
type Router interface {
	BackupStatus(ctx context.Context) (router.BackupStatus, error)
	Identity(ctx context.Context) (router.Identity, error)
	Copy(ctx context.Context, uuid, folder, incoming string) error
}

// Disks finds the disk of the settings.
type Disks interface {
	Resolve(ctx context.Context, uuid string) (disk.Disk, error)
}

// Trigger says what starts a run and, for a retry, which attempt it is.
type Trigger struct {
	Kind    string
	Attempt int
}

// Options configures a Runner. Zero values take the defaults in brackets.
type Options struct {
	Router  Router
	Disks   Disks
	Store   *store.Store
	Library *Library
	Log     *slog.Logger

	// Now is the router's clock, since the plugin runs on the router (time.Now).
	Now func() time.Time
	// After waits; tests replace it.
	After func(time.Duration) <-chan time.Time
	// NewID makes the 12 characters (a-z0-9) of a temporary name.
	NewID func() string

	// OnStart is told when a run starts, so the scheduler counts its slots as done.
	OnStart func(started time.Time)
	// OnEnd is told after a non-canceled run is recorded.
	OnEnd func()
	// NextSlot returns the next scheduled run after t, zero if there is none. A
	// retry that would come after it is dropped.
	NextSlot func(after time.Time) time.Time

	RetryDelay time.Duration // [30 min]
	MaxRetries int           // [3]
	// WatchPoll and WatchLimit bound the wait for the router to stop writing
	// after the plugin gave up on the copy [5 s, 60 s].
	WatchPoll  time.Duration
	WatchLimit time.Duration
	// MinCopyBytes: a smaller file is not a backup [1 MiB].
	MinCopyBytes int64
	// FirstRunFree is the free space needed before any copy size is known [64 MiB].
	FirstRunFree int64
}

// Status is a snapshot for the page.
type Status struct {
	Running   bool
	Phase     string
	StartedAt time.Time
	RetryAt   time.Time
	Last      *store.Run
	Missed    *time.Time
}

// Runner starts backups and follows them.
type Runner struct {
	ctx context.Context
	opt Options

	wg sync.WaitGroup

	mu          sync.Mutex
	running     bool
	phase       string
	startedAt   time.Time
	retryAt     time.Time
	retryCancel context.CancelFunc
}

// New returns a Runner. Runs and retries end when ctx does.
func New(ctx context.Context, options Options) *Runner {
	if options.Now == nil {
		options.Now = time.Now
	}

	if options.After == nil {
		options.After = time.After
	}

	if options.NewID == nil {
		options.NewID = randomID
	}

	if options.Log == nil {
		options.Log = slog.New(slog.DiscardHandler)
	}

	options.RetryDelay = orDefault(options.RetryDelay, 30*time.Minute)
	options.WatchPoll = orDefault(options.WatchPoll, 5*time.Second)
	options.WatchLimit = orDefault(options.WatchLimit, 60*time.Second)

	if options.MaxRetries == 0 {
		options.MaxRetries = 3
	}

	if options.MinCopyBytes == 0 {
		options.MinCopyBytes = 1 << 20
	}

	if options.FirstRunFree == 0 {
		options.FirstRunFree = 64 << 20
	}

	if options.Library == nil {
		options.Library = NewLibrary(options.Store, options.Router, options.Log)
	}

	return &Runner{ctx: ctx, opt: options}
}

func orDefault(value, fallback time.Duration) time.Duration {
	if value == 0 {
		return fallback
	}

	return value
}

// Start begins a run in the background and returns at once; ErrBusy when one
// is going. Any run cancels a retry that is waiting: it covers it.
func (r *Runner) Start(trigger Trigger) error {
	r.mu.Lock()

	if r.running {
		r.mu.Unlock()

		return ErrBusy
	}

	r.cancelRetryLocked()

	started := r.opt.Now()

	r.running, r.phase, r.startedAt = true, PhasePreparing, started

	r.wg.Add(1)

	r.mu.Unlock()

	if r.opt.OnStart != nil {
		r.opt.OnStart(started)
	}

	go r.run(trigger, started)

	return nil
}

// Wait returns when no run is going.
func (r *Runner) Wait() {
	r.wg.Wait()
}

// Status returns what the page shows about the run.
func (r *Runner) Status() Status {
	state := r.opt.Store.State()

	r.mu.Lock()

	defer r.mu.Unlock()

	return Status{
		Running: r.running, Phase: r.phase, StartedAt: r.startedAt, RetryAt: r.retryAt,
		Last: state.Last, Missed: state.Missed,
	}
}

// NoteMissed records the latest slot that was too old to run.
func (r *Runner) NoteMissed(slot time.Time) {
	err := r.opt.Store.UpdateState(func(state *store.State) {
		state.Missed = &slot
	})
	if err != nil {
		r.opt.Log.Warn("could not save the missed run", "error", err)
	}
}

func (r *Runner) run(trigger Trigger, started time.Time) {
	defer r.wg.Done()

	result := r.execute(started)

	if result.code == codeCanceled {
		r.idle()

		return
	}

	finished := r.opt.Now()
	record := store.Run{
		Trigger: trigger.Kind, Attempt: trigger.Attempt, StartedAt: started, FinishedAt: finished,
		OK: result.code == "", Code: result.code, Message: result.message, DurationMs: finished.Sub(started).Milliseconds(),
		Size: result.size, Name: result.name, Unconfirmed: result.unconfirmed,
	}

	err := r.opt.Store.UpdateState(func(state *store.State) {
		state.Last = &record

		if record.OK {
			state.Missed = nil
		}
	})
	if err != nil {
		r.opt.Log.Warn("could not save the run record", "error", err)
	}

	r.opt.Log.Info("backup run finished", "trigger", trigger.Kind, "ok", record.OK, "code", record.Code, "message", record.Message)

	if r.opt.OnEnd != nil {
		r.opt.OnEnd()
	}

	r.idle()

	if !record.OK && trigger.Kind != KindManual {
		r.armRetry(trigger.Attempt + 1)
	}
}

func (r *Runner) idle() {
	r.mu.Lock()

	r.running, r.phase, r.startedAt = false, "", time.Time{}

	r.mu.Unlock()
}

func (r *Runner) setPhase(phase string) {
	r.mu.Lock()

	r.phase = phase

	r.mu.Unlock()
}

// armRetry waits RetryDelay and tries again, unless the attempts are used up or
// the next scheduled run comes first.
func (r *Runner) armRetry(attempt int) {
	if attempt > r.opt.MaxRetries {
		return
	}

	now := r.opt.Now()
	at := now.Add(r.opt.RetryDelay)

	if r.opt.NextSlot != nil {
		if next := r.opt.NextSlot(now); !next.IsZero() && !next.After(at) {
			return
		}
	}

	ctx, cancel := context.WithCancel(r.ctx)

	r.mu.Lock()

	r.cancelRetryLocked()

	r.retryAt, r.retryCancel = at, cancel

	r.mu.Unlock()

	go func() {
		select {
		case <-ctx.Done():
			return
		case <-r.opt.After(r.opt.RetryDelay):
		}

		if err := r.Start(Trigger{Kind: KindRetry, Attempt: attempt}); err != nil {
			r.opt.Log.Debug("retry dropped", "error", err)
		}
	}()
}

func (r *Runner) cancelRetryLocked() {
	if r.retryCancel != nil {
		r.retryCancel()
	}

	r.retryCancel, r.retryAt = nil, time.Time{}
}

// result is how a run ended: code is empty on success.
type result struct {
	code    string
	message string
	size    int64
	name    string

	// unconfirmed: a timed-out run whose file was kept.
	unconfirmed bool
}

func fail(code, message string) result {
	return result{code: code, message: message}
}

func (r *Runner) execute(started time.Time) result {
	ctx := r.ctx
	settings := r.opt.Store.Settings()

	if settings.Disk == "" {
		return fail(CodeNoDisk, "")
	}

	status, err := r.opt.Router.BackupStatus(ctx)
	if err != nil {
		return routerFailure(ctx, err)
	}

	if !status.PasswordSet {
		return fail(CodeNoPassword, "")
	}

	dest, f, failure := r.prepare(ctx, settings)

	if failure != nil {
		return *failure
	}

	// The folder stays open for the whole copy: the router names it by path, and
	// the held directory is what the path is compared with afterward.
	defer func() {
		if f != nil {
			f.Close()
		}
	}()

	identity, err := r.opt.Router.Identity(ctx)
	if err != nil {
		return fail(codeCanceled, "")
	}

	incoming := router.IncomingName(r.opt.NewID())

	r.setPhase(PhaseCopying)

	err = r.opt.Router.Copy(ctx, settings.Disk, settings.Subfolder, incoming)

	var refusal *router.CopyError

	if errors.As(err, &refusal) && refusal.NoSuchFile() {
		// The folder was there a moment ago: the disk was pulled or wiped. Look
		// again, and send the command once more if the disk is back.
		f.Close()

		f = nil

		if dest, f, failure = r.prepare(ctx, settings); failure != nil {
			return *failure
		}

		err = r.opt.Router.Copy(ctx, settings.Disk, settings.Subfolder, incoming)

		if errors.As(err, &refusal) && refusal.NoSuchFile() {
			return fail(CodeDiskMissing, refusal.Message)
		}
	}

	if err != nil {
		return r.copyFailure(ctx, err, f, dest, settings, identity, incoming, started)
	}

	// The firmware may follow a symlink: if the path does not lead to the folder
	// that was opened, the file went somewhere else, and nothing is touched.
	if err := f.Verify(); err != nil {
		return folderFailure(err)
	}

	return r.finish(ctx, f, dest, settings, identity, incoming, started, true)
}

// copyFailure names why `copy` did not finish and cleans up after it.
func (r *Runner) copyFailure(
	ctx context.Context, err error, f *folder.Folder, dest Dest, settings store.Settings, identity router.Identity,
	incoming string, started time.Time,
) result {
	var refusal *router.CopyError

	switch {
	case ctx.Err() != nil:
		return fail(codeCanceled, "")
	case errors.Is(err, router.ErrNoAccess):
		return fail(CodeNoAccess, err.Error())
	case errors.Is(err, router.ErrUnreachable):
		return r.afterTimeout(ctx, err, f, dest, settings, identity, incoming, started)
	case errors.As(err, &refusal) && refusal.UnknownFilesystem():
		return fail(CodeDiskMissing, refusal.Message)
	}

	if verr := f.Verify(); verr != nil {
		return folderFailure(verr)
	}

	_ = f.Remove(incoming)

	return fail(CodeCopyFailed, err.Error())
}

// afterTimeout deals with a `copy` whose answer did not come in time. The
// router cannot be told to stop, and it may have finished the file and lost
// only the answer, so a file that has stopped growing is an unknown outcome,
// not proof of a failed copy. One that is big enough to be a backup is kept: it
// gets the firmware's name with the unconfirmed mark and an entry in the index,
// and no retention runs for it, so no confirmed copy is deleted to make room. A
// smaller one is deleted. A file that is still growing when the watch ends is
// left: the next run looks at it again before it does anything else.
func (r *Runner) afterTimeout(
	ctx context.Context, cause error, f *folder.Folder, dest Dest, settings store.Settings, identity router.Identity,
	incoming string, started time.Time,
) result {
	size, stable := r.settle(ctx, f, incoming)

	if !stable {
		return fail(CodeTimeout, cause.Error())
	}

	if err := f.Verify(); err != nil {
		return folderFailure(err)
	}

	if size < r.opt.MinCopyBytes {
		_ = f.Remove(incoming)

		return fail(CodeTimeout, cause.Error())
	}

	kept := r.finish(ctx, f, dest, settings, identity, incoming, started, false)

	if kept.code == "" {
		kept.code, kept.message, kept.unconfirmed = CodeTimeout, cause.Error(), true

		return kept
	}

	if kept.name != "" {
		// The file has its name but the index does not list it: the run record is
		// then the only place that says where it is.
		kept.code, kept.message = CodeTimeout, cause.Error()+"; "+kept.message

		return kept
	}

	return fail(CodeTimeout, cause.Error())
}

// settle waits up to WatchLimit for the incoming file to stop growing. It
// reports the size and true when it did; false when the file is gone, is not a
// plain file, or was still growing at the end.
func (r *Runner) settle(ctx context.Context, f *folder.Folder, incoming string) (int64, bool) {
	r.setPhase(PhaseCleaning)

	limit := r.opt.After(r.opt.WatchLimit)
	last := int64(-1)

	for {
		info, err := f.Regular(incoming)
		if err != nil {
			return 0, false
		}

		if info.Size() == last {
			return last, true
		}

		last = info.Size()

		select {
		case <-ctx.Done():
			return 0, false
		case <-limit:
			return 0, false
		case <-r.opt.After(r.opt.WatchPoll):
		}
	}
}

// prepare finds the disk, checks the free space, opens the folder (making it
// if it is not there) and deals with what an earlier run left in it. The folder
// is returned open.
func (r *Runner) prepare(ctx context.Context, settings store.Settings) (Dest, *folder.Folder, *result) {
	found, err := r.opt.Disks.Resolve(ctx, settings.Disk)

	switch {
	case ctx.Err() != nil:
		return Dest{}, nil, &result{code: codeCanceled}
	case errors.Is(err, disk.ErrNotFound), errors.Is(err, disk.ErrNotMounted):
		return Dest{}, nil, &result{code: CodeDiskMissing}
	case errors.Is(err, disk.ErrUnsupportedFS):
		return Dest{}, nil, &result{code: CodeDiskUnsupported}
	case err != nil:
		failure := routerFailure(ctx, err)

		if failure.code == CodeCopyFailed {
			failure.code = CodeIO
		}

		return Dest{}, nil, &failure
	}

	dest := Dest{UUID: settings.Disk, Subfolder: settings.Subfolder, Mount: found.Mount, Dev: found.Dev}

	// An index that cannot be read leaves the list empty here: the run then goes by the last run's size.
	copies, _ := r.opt.Library.Copies(ctx, dest)

	if need := r.NeededBytes(copies); found.FreeBytes < need {
		return Dest{}, nil, &result{code: CodeNoSpace}
	}

	f, err := folder.Open(dest.Mount, dest.Dev, dest.Subfolder, true)
	if err != nil {
		failure := folderFailure(err)

		return Dest{}, nil, &failure
	}

	if failure := r.reconcile(ctx, f, dest, settings); failure != nil {
		f.Close()

		return Dest{}, nil, failure
	}

	return dest, f, nil
}

// NeededFor is the free space a run wants on the disk: 1.5 times the newest copy in the list, or 1.5 times the last
// confirmed run when the list is empty, or firstRunFree before any size is known. The run refuses from it, and the
// page shows a disk that is too full from it, so the answer and the refusal never differ.
func NeededFor(copies []store.Copy, last *store.Run, firstRunFree int64) uint64 {
	if len(copies) > 0 {
		return uint64(copies[0].Size) * 3 / 2
	}

	if last != nil && last.OK && last.Size > 0 {
		return uint64(last.Size) * 3 / 2
	}

	return uint64(firstRunFree)
}

// NeededBytes is NeededFor for the copies already read (newest first), with this runner's last run and limit. A copy
// list that could not be read counts as an empty one, as it always has for the run.
func (r *Runner) NeededBytes(copies []store.Copy) uint64 {
	return NeededFor(copies, r.opt.Store.State().Last, r.opt.FirstRunFree)
}

// reconcile deals with the temporary files an earlier run left: regular files
// named exactly as the plugin names one. The router cannot be told to stop a
// copy, so such a file may still be growing. Each is looked at twice, WatchPoll
// apart. If any changed, the earlier copy is still going and nothing is touched
// and no new copy starts (CodePreviousCopyActive). Otherwise a file big enough to
// be a backup is kept as an unconfirmed copy, the router may have finished it
// after the run gave up, and a smaller one is deleted. A file that cannot be
// kept stays where it is.
func (r *Runner) reconcile(ctx context.Context, f *folder.Folder, dest Dest, settings store.Settings) *result {
	entries, err := f.List()
	if err != nil {
		return &result{code: CodeIO, message: err.Error()}
	}

	var leftovers []folder.Entry

	for _, entry := range entries {
		if router.ValidIncoming(entry.Name) {
			leftovers = append(leftovers, entry)
		}
	}

	if len(leftovers) == 0 {
		return nil
	}

	select {
	case <-ctx.Done():
		return &result{code: codeCanceled}
	case <-r.opt.After(r.opt.WatchPoll):
	}

	type seen struct {
		name string
		info fs.FileInfo
	}

	var stable []seen

	for _, entry := range leftovers {
		info, err := f.Regular(entry.Name)

		switch {
		case err != nil:
			continue
		case info.Size() != entry.Size:
			return &result{code: CodePreviousCopyActive, message: entry.Name}
		}

		stable = append(stable, seen{entry.Name, info})
	}

	var identity router.Identity

	for _, file := range stable {
		name, info := file.name, file.info

		if info.Size() < r.opt.MinCopyBytes {
			_ = f.Remove(name)

			continue
		}

		if identity == (router.Identity{}) {
			if identity, err = r.opt.Router.Identity(ctx); err != nil {
				return &result{code: codeCanceled}
			}
		}

		kept := r.finish(ctx, f, dest, settings, identity, name, info.ModTime(), false)

		if kept.code != "" {
			r.opt.Log.Warn("a copy left by an earlier run could not be kept", "name", name, "code", kept.code)
		}
	}

	return nil
}

// finish checks the file the router wrote, gives it the firmware's name without
// replacing anything, records it and, for a confirmed copy, applies retention.
// A copy that is not confirmed gets the unconfirmed mark in its name and is left
// where it is when anything goes wrong.
func (r *Runner) finish(
	ctx context.Context, f *folder.Folder, dest Dest, settings store.Settings, identity router.Identity, incoming string,
	started time.Time, confirmed bool,
) result {
	info, err := f.Regular(incoming)

	if err != nil || info.Size() < r.opt.MinCopyBytes {
		if confirmed {
			_ = f.Remove(incoming)
		}

		return fail(CodeBadCopy, "the router reported a copy but the file is missing or too small")
	}

	name := naming.Build(naming.Fields(identity), started)

	if !confirmed {
		name = naming.Unconfirmed(name)
	}

	if err := f.Rename(incoming, name); err != nil {
		if errors.Is(err, folder.ErrExists) {
			if confirmed {
				_ = f.Remove(incoming)
			}

			return fail(CodeCollision, name+" exists already and was kept")
		}

		if confirmed {
			_ = f.Remove(incoming)
		}

		return folderFailure(err)
	}

	entry := store.Copy{
		Name: name, Size: info.Size(), Time: started,
		Disk: dest.UUID, Folder: dest.Subfolder, Unconfirmed: !confirmed,
	}

	if confirmed {
		entry.DurationMs = r.opt.Now().Sub(started).Milliseconds()
	}

	if err := r.opt.Library.Add(ctx, dest, entry); err != nil {
		return result{code: CodeIO, message: err.Error(), name: name, size: entry.Size, unconfirmed: !confirmed}
	}

	if confirmed {
		if err := r.opt.Library.Retain(ctx, dest, settings.KeepLocal); err != nil {
			r.opt.Log.Warn("retention failed", "error", err)
		}
	}

	return result{name: name, size: entry.Size}
}

func folderFailure(err error) result {
	if errors.Is(err, folder.ErrUnsafe) {
		return fail(CodeUnsafeFolder, "")
	}

	return fail(CodeIO, err.Error())
}

// routerFailure maps an error of a read from the router to a code.
func routerFailure(ctx context.Context, err error) result {
	switch {
	case ctx.Err() != nil:
		return fail(codeCanceled, "")
	case errors.Is(err, router.ErrNoAccess):
		return fail(CodeNoAccess, err.Error())
	case errors.Is(err, router.ErrUnsupported):
		return fail(CodeUnsupported, "")
	case errors.Is(err, router.ErrUnreachable):
		return fail(CodeTimeout, err.Error())
	}

	return fail(CodeCopyFailed, err.Error())
}

func randomID() string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789"

	raw := make([]byte, 12)

	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}

	for index, value := range raw {
		raw[index] = alphabet[int(value)%len(alphabet)]
	}

	return string(raw)
}
