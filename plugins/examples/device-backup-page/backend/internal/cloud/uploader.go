package cloud

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"time"

	"device-backup-page/internal/naming"
	"device-backup-page/internal/schedule"
	"device-backup-page/internal/store"
)

const defaultCloudClockInterval = time.Minute

var (
	// ErrDiskAway identifies a missing backup disk without exposing a device path.
	ErrDiskAway = errors.New("cloud backup disk is away")
	// ErrNoCopy identifies a copy that is no longer available through the service.
	ErrNoCopy = errors.New("cloud backup copy is unavailable")
)

// Options configures an Uploader. Open and Newest use the service's checked
// path to local copies; NewRemote builds a client for the selected destination.
type Options struct {
	Context context.Context
	Store   *store.Store

	Open      func(context.Context, string) (io.ReadSeekCloser, store.Copy, error)
	Newest    func(context.Context) (store.Copy, bool, error)
	NewRemote func(store.Cloud) (Remote, error)

	Now   func() time.Time
	After func(time.Duration) <-chan time.Time
	Log   *slog.Logger

	RetryDelays        []time.Duration
	ClockCheckInterval time.Duration
	UploadTimeout      time.Duration
	CheckTimeout       time.Duration
}

// Status is the uploader snapshot for the page.
type Status struct {
	Uploading    bool
	BytesSent    int64
	Size         int64
	RetryWaiting bool
	RetryAt      time.Time
	Last         *store.CloudLast
	RemoteCount  int
	Warning      string
}

// Uploader sends the newest confirmed local copy not marked as sent.
type Uploader struct {
	ctx context.Context
	opt Options
	wg  sync.WaitGroup

	wake chan struct{}
	mu   sync.Mutex

	attemptCancel context.CancelFunc
	attemptName   string
	running       bool
	bytesSent     int64
	size          int64
	retryName     string
	retryWaiting  bool
	retryAt       time.Time
	runActive     bool
}

// New starts the uploader loop. Context cancellation stops the loop and any
// active transfer; Wait then joins it.
func New(options Options) *Uploader {
	if options.Context == nil {
		options.Context = context.Background()
	}

	if options.Now == nil {
		options.Now = time.Now
	}

	if options.After == nil {
		options.After = time.After
	}

	if options.Log == nil {
		options.Log = slog.New(slog.DiscardHandler)
	}

	if len(options.RetryDelays) == 0 {
		options.RetryDelays = []time.Duration{5 * time.Minute, 30 * time.Minute, 2 * time.Hour}
	} else {
		options.RetryDelays = append([]time.Duration(nil), options.RetryDelays...)
	}

	if options.ClockCheckInterval <= 0 {
		options.ClockCheckInterval = defaultCloudClockInterval
	}

	if options.UploadTimeout <= 0 {
		options.UploadTimeout = 2 * time.Hour
	}

	if options.CheckTimeout <= 0 {
		options.CheckTimeout = 20 * time.Second
	}

	uploader := &Uploader{ctx: options.Context, opt: options, wake: make(chan struct{}, 1)}

	uploader.wg.Add(1)

	go uploader.loop()

	return uploader
}

// RunStarted pauses cloud work and cancels an active attempt.
func (u *Uploader) RunStarted() {
	u.mu.Lock()

	u.runActive = true

	u.kickLocked()
	u.mu.Unlock()
}

// RunEnded resumes cloud work and checks the newest copy in the index.
func (u *Uploader) RunEnded() {
	u.mu.Lock()

	u.runActive = false

	u.kickLocked()
	u.mu.Unlock()
}

// Reconfigure saves settings while no attempt can write state, then wakes the loop.
func (u *Uploader) Reconfigure(save func() error) error {
	u.mu.Lock()

	defer u.mu.Unlock()

	u.kickLocked()

	return save()
}

// SendNow sends the newest confirmed copy unless it is already sent or active.
func (u *Uploader) SendNow() error {
	u.mu.Lock()

	running := u.runActive

	u.mu.Unlock()

	if running {
		return &Error{Code: CodeBusy}
	}

	settings := u.opt.Store.Cloud()

	if !settings.Enabled {
		return &Error{Code: CodeOff}
	}

	copy, found, err := u.opt.Newest(u.ctx)
	if err != nil {
		return sourceError(err)
	}

	if !found || !validCopy(copy) {
		return &Error{Code: CodeNoCopy}
	}

	sent := u.opt.Store.CloudState().Sent

	u.mu.Lock()

	defer u.mu.Unlock()

	if u.runActive {
		return &Error{Code: CodeBusy}
	}

	if u.attemptName == copy.Name || (u.retryWaiting && u.retryName == copy.Name) || isSent(sent, copy.Name) {
		return &Error{Code: CodeAlready}
	}

	u.kickLocked()

	return nil
}

// Wait joins the long-lived loop after its context is canceled.
func (u *Uploader) Wait() {
	u.wg.Wait()
}

// Status returns current progress and the latest durable result.
func (u *Uploader) Status() Status {
	state := u.opt.Store.CloudState()

	u.mu.Lock()

	defer u.mu.Unlock()

	status := Status{
		Uploading: u.running, BytesSent: u.bytesSent, Size: u.size,
		RetryWaiting: u.retryWaiting, RetryAt: u.retryAt,
	}

	if state.Last != nil {
		last := *state.Last
		status.Last = &last
	}

	if state.Remote != nil {
		status.RemoteCount = state.Remote.Count
		status.Warning = state.Remote.Warning
	}

	return status
}

func (u *Uploader) loop() {
	defer u.wg.Done()

	var timer <-chan time.Time
	name, attempt := u.resume()
	start := name != ""
	reread, clockNoted := false, false

	for {
		if !start {
			select {
			case <-u.ctx.Done():
				return
			case <-u.wake:
				name, attempt, reread, clockNoted = "", 0, false, false
			case <-timer:
			}
		}

		start, timer = false, nil

		u.setRetryStatus(false, "", time.Time{})

		ctx, ok := u.begin()

		if !ok {
			continue
		}

		settings := u.opt.Store.Cloud()

		if !settings.Enabled {
			u.end()

			name, attempt, reread, clockNoted = "", 0, false, false

			continue
		}

		var result *Error

		copy, found, err := u.newestUnsent(ctx)

		switch {
		case err != nil:
			attempt++
			result = u.fail(ctx, store.Copy{Name: name}, u.opt.Now(), attempt, sourceError(err))
		case !found:
			u.end()

			continue
		default:
			if copy.Name != name {
				name, attempt, clockNoted = copy.Name, 0, false
			}

			if !u.clockReady() {
				if !clockNoted {
					last := store.CloudLast{Name: copy.Name, Code: CodeClockUnset, At: u.opt.Now()}
					clockNoted = u.updateState(ctx, func(state *store.CloudState) {
						state.Owed = &store.CloudOwed{Name: copy.Name, Attempt: attempt}
						state.Last = &last
					})
				}

				u.end()

				timer = u.opt.After(u.opt.ClockCheckInterval)

				continue
			}

			attempt++
			result = u.upload(ctx, copy, settings, attempt)
		}

		u.end()

		switch {
		case result != nil && result.Code == CodeNoCopy && !reread:
			reread, start = true, true
		case result != nil && retryable(result.Code) && attempt <= len(u.opt.RetryDelays):
			delay := u.opt.RetryDelays[attempt-1]

			u.setRetryStatus(true, name, u.opt.Now().Add(delay))

			timer = u.opt.After(delay)
		default:
			name, attempt, reread, clockNoted = "", 0, false, false
		}
	}
}

func (u *Uploader) resume() (string, int) {
	owed := u.opt.Store.CloudState().Owed

	if owed == nil || !safeCopyName(owed.Name) {
		return "", 0
	}

	if owed.Attempt > len(u.opt.RetryDelays) {
		// Write directly so startup recovery can clear owed even if the context is already canceled.
		if err := u.opt.Store.UpdateCloudState(func(state *store.CloudState) { state.Owed = nil }); err != nil {
			u.opt.Log.Warn("could not clear exhausted cloud upload")
		}

		return "", 0
	}

	return owed.Name, owed.Attempt
}

func (u *Uploader) begin() (context.Context, bool) {
	u.mu.Lock()

	defer u.mu.Unlock()

	if u.runActive || u.ctx.Err() != nil {
		return nil, false
	}

	ctx, cancel := context.WithCancel(u.ctx)
	u.attemptCancel = cancel

	return ctx, true
}

func (u *Uploader) end() {
	u.mu.Lock()

	if u.attemptCancel != nil {
		u.attemptCancel()
	}

	u.attemptCancel, u.attemptName, u.running = nil, "", false

	u.mu.Unlock()
}

func (u *Uploader) upload(ctx context.Context, copy store.Copy, settings store.Cloud, attempt int) *Error {
	u.mu.Lock()

	if ctx.Err() != nil {
		u.mu.Unlock()

		return nil
	}

	u.attemptName = copy.Name
	u.running, u.bytesSent, u.size = true, 0, copy.Size

	u.mu.Unlock()

	started := u.opt.Now()
	workCtx, stopWork := context.WithTimeout(ctx, u.opt.UploadTimeout)

	defer stopWork()

	if !u.updateState(ctx, func(state *store.CloudState) {
		state.Owed = &store.CloudOwed{Name: copy.Name, Attempt: attempt}
	}) {
		return nil
	}

	file, openedCopy, err := u.opt.Open(workCtx, copy.Name)
	if err != nil {
		return u.fail(ctx, copy, started, attempt, sourceError(err))
	}

	defer file.Close()

	if openedCopy.Name != copy.Name || !validCopy(openedCopy) {
		return u.fail(ctx, copy, started, attempt, &Error{Code: CodeNoCopy, Step: "open"})
	}

	remote, err := u.opt.NewRemote(settings)
	if err != nil {
		return u.fail(ctx, copy, started, attempt, remoteError(err))
	}

	entry, err := remote.Stat(workCtx, openedCopy.Name)
	if err == nil {
		if entry.Size != openedCopy.Size {
			return u.fail(ctx, copy, started, attempt, &Error{Code: CodeExists, Step: "stat"})
		}
	} else if !errors.Is(err, ErrNotFound) {
		return u.fail(ctx, copy, started, attempt, remoteError(err))
	} else {
		tracked := &trackedReadSeeker{reader: file}
		err = remote.Upload(workCtx, openedCopy.Name, tracked, openedCopy.Size, func(sent int64) {
			u.addProgress(ctx, sent)
		})

		if tracked.readError() != nil {
			err = &Error{Code: CodeReadFailed, Step: "put"}
		}

		if err != nil && workCtx.Err() == context.DeadlineExceeded && ctx.Err() == nil {
			err = &Error{Code: CodeTimeout}
		}

		if err != nil {
			return u.fail(ctx, copy, started, attempt, remoteError(err))
		}
	}

	finished := u.opt.Now()
	duration := finished.Sub(started)
	last := store.CloudLast{Name: copy.Name, OK: true, At: finished, DurationMs: duration.Milliseconds()}

	if !u.updateState(ctx, func(state *store.CloudState) {
		state.Sent = appendSent(state.Sent, store.CloudSent{Name: copy.Name, At: finished, DurationMs: duration.Milliseconds()})
		state.Owed = nil
		state.Last = &last
	}) {
		return nil
	}

	u.logUpload(copy.Name, nil, duration.Milliseconds())
	u.retain(workCtx, ctx, settings, copy, remote)

	return nil
}

func (u *Uploader) retain(
	operationCtx context.Context,
	stateCtx context.Context,
	settings store.Cloud,
	copy store.Copy,
	remote Remote,
) {
	entries, err := remote.List(operationCtx)
	if err != nil {
		cloudErr := remoteError(err)
		listedAt := u.opt.Now()

		if !u.updateState(stateCtx, func(state *store.CloudState) {
			remote := store.CloudRemote{Warning: cloudErr.Code, ListedAt: &listedAt}

			if state.Remote != nil {
				remote.Count, remote.Newest = state.Remote.Count, state.Remote.Newest
			}

			state.Remote = &remote
		}) {
			return
		}

		u.opt.Log.Info("cloud retention finished", "deleted", 0, "warning", cloudErr.Code)

		return
	}

	state := u.opt.Store.CloudState()
	deletes := Retain(entries, copy, state.Sent, settings.KeepCloud, settings.NoDelete)
	removed := map[string]bool{}
	warning := ""

	for _, name := range deletes {
		if err := remote.Delete(operationCtx, name); err != nil {
			warning = CodeDeleteFailed

			if operationCtx.Err() != nil {
				break
			}

			continue
		}

		removed[name] = true
	}

	kept := keptSent(entries, state.Sent, removed)
	count, newest := sentSummary(kept)
	listedAt := u.opt.Now()
	remoteState := &store.CloudRemote{Count: count, Newest: newest, ListedAt: &listedAt, Warning: warning}

	if !u.updateState(stateCtx, func(state *store.CloudState) {
		state.Sent = kept
		state.Remote = remoteState
	}) {
		return
	}

	u.opt.Log.Info("cloud retention finished", "deleted", len(removed), "warning", warning)
}

func (u *Uploader) fail(ctx context.Context, copy store.Copy, started time.Time, attempt int, cloudErr *Error) *Error {
	if ctx.Err() != nil {
		return nil
	}

	finished := u.opt.Now()
	duration := finished.Sub(started).Milliseconds()
	last := store.CloudLast{
		Name: copy.Name, Code: cloudErr.Code, RemoteStatus: cloudErr.RemoteStatus,
		Step: cloudErr.Step, Host: cloudErr.Host, At: finished, DurationMs: duration,
	}

	if !retryable(cloudErr.Code) || attempt > len(u.opt.RetryDelays) {
		if !u.updateState(ctx, func(state *store.CloudState) {
			state.Owed = nil
			state.Last = &last
		}) {
			return nil
		}
	} else if !u.updateState(ctx, func(state *store.CloudState) { state.Last = &last }) {
		return nil
	}

	u.logUpload(copy.Name, cloudErr, duration)

	return cloudErr
}

func (u *Uploader) updateState(ctx context.Context, change func(*store.CloudState)) bool {
	u.mu.Lock()

	defer u.mu.Unlock()

	if ctx.Err() != nil {
		return false
	}

	if err := u.opt.Store.UpdateCloudState(change); err != nil {
		u.opt.Log.Warn("could not save cloud upload state")

		return false
	}

	return true
}

func (u *Uploader) newestUnsent(ctx context.Context) (store.Copy, bool, error) {
	newest, found, err := u.opt.Newest(ctx)

	if err != nil {
		return store.Copy{}, false, err
	}

	if !found || !validCopy(newest) || isSent(u.opt.Store.CloudState().Sent, newest.Name) {
		return store.Copy{}, false, nil
	}

	return newest, true, nil
}

func (u *Uploader) clockReady() bool {
	return !u.opt.Now().Before(schedule.PlausibleAfter)
}

func (u *Uploader) kickLocked() {
	if u.attemptCancel != nil {
		u.attemptCancel()
	}

	u.retryWaiting, u.retryAt, u.retryName = false, time.Time{}, ""

	select {
	case u.wake <- struct{}{}:
	default:
	}
}

func (u *Uploader) setRetryStatus(waiting bool, name string, retryAt time.Time) {
	u.mu.Lock()

	u.retryWaiting, u.retryName, u.retryAt = waiting, name, retryAt

	u.mu.Unlock()
}

func (u *Uploader) addProgress(ctx context.Context, sent int64) {
	u.mu.Lock()

	if ctx.Err() == nil {
		u.bytesSent += sent
	}

	u.mu.Unlock()
}

func (u *Uploader) logUpload(name string, cloudErr *Error, duration int64) {
	code, status, step, host := "", 0, "", ""

	if cloudErr != nil {
		code, status, step, host = cloudErr.Code, cloudErr.RemoteStatus, cloudErr.Step, cloudErr.Host
	}

	u.opt.Log.Info("cloud upload finished",
		"name", name,
		"code", code,
		"remoteStatus", status,
		"step", step,
		"durationMs", duration,
		"host", host,
	)
}

func appendSent(sent []store.CloudSent, next store.CloudSent) []store.CloudSent {
	result := make([]store.CloudSent, 0, len(sent)+1)

	for _, entry := range sent {
		if entry.Name != next.Name {
			result = append(result, entry)
		}
	}

	result = append(result, next)

	if len(result) > 64 {
		result = append([]store.CloudSent(nil), result[len(result)-64:]...)
	}

	return result
}

func isSent(sent []store.CloudSent, name string) bool {
	for _, entry := range sent {
		if entry.Name == name {
			return true
		}
	}

	return false
}

func safeCopyName(name string) bool {
	parsed, ok := naming.Parse(name)

	return ok && !parsed.Unconfirmed
}

func validCopy(copy store.Copy) bool {
	return safeCopyName(copy.Name) && !copy.Unconfirmed && copy.Size >= 0
}

func copyTime(name string) (time.Time, bool) {
	parsed, ok := naming.Parse(name)

	if !ok || parsed.Unconfirmed {
		return time.Time{}, false
	}

	return parsed.Time, true
}

func remoteError(err error) *Error {
	if errors.Is(err, context.DeadlineExceeded) {
		return &Error{Code: CodeTimeout}
	}

	var cloudErr *Error

	if errors.As(err, &cloudErr) {
		return cloudErr
	}

	return &Error{Code: CodeServer}
}

func sourceError(err error) *Error {
	switch {
	case errors.Is(err, ErrDiskAway):
		return &Error{Code: CodeDiskAway, Step: "open"}
	case errors.Is(err, ErrNoCopy):
		return &Error{Code: CodeNoCopy, Step: "open"}
	default:
		return &Error{Code: CodeReadFailed, Step: "open"}
	}
}

func retryable(code string) bool {
	switch code {
	case CodeClock, CodeLocked, CodeServer, CodeDNS, CodeUnreachable, CodeStalled, CodeTimeout,
		CodeBadSize, CodeDiskAway, CodeReadFailed:
		return true
	default:
		return false
	}
}

type trackedReadSeeker struct {
	mu     sync.Mutex
	reader io.ReadSeeker
	err    error
}

func (r *trackedReadSeeker) Read(buffer []byte) (int, error) {
	n, err := r.reader.Read(buffer)
	if err != nil && !errors.Is(err, io.EOF) {
		r.rememberError(err)
	}

	return n, err
}

func (r *trackedReadSeeker) Seek(offset int64, whence int) (int64, error) {
	n, err := r.reader.Seek(offset, whence)
	if err != nil {
		r.rememberError(err)
	}

	return n, err
}

func (r *trackedReadSeeker) rememberError(err error) {
	r.mu.Lock()

	if r.err == nil {
		r.err = err
	}

	r.mu.Unlock()
}

func (r *trackedReadSeeker) readError() error {
	r.mu.Lock()

	defer r.mu.Unlock()

	return r.err
}
