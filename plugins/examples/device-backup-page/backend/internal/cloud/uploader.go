package cloud

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/url"
	"sync"
	"sync/atomic"
	"time"

	"device-backup-page/internal/backup"
	"device-backup-page/internal/disk"
	"device-backup-page/internal/naming"
	"device-backup-page/internal/store"
)

const (
	firstRetryDelay  = 5 * time.Minute
	secondRetryDelay = 30 * time.Minute
	thirdRetryDelay  = 2 * time.Hour
	maxRetries       = 3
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

	UploadTimeout time.Duration
}

// Status is the uploader snapshot for the page.
type Status struct {
	Name      string
	BytesSent int64
	Size      int64
	RetryAt   time.Time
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
	bytesSent     int64
	size          int64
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

	if options.UploadTimeout <= 0 {
		options.UploadTimeout = 2 * time.Hour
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

// Wake cancels the attempt that goes and drops a waiting retry, then looks at the newest copy again. The service calls
// it when the disk is cleared, so a send for a disk that is gone does not linger.
func (u *Uploader) Wake() {
	u.mu.Lock()

	u.kickLocked()
	u.mu.Unlock()
}

// Save cancels cloud work before saving settings and waking the loop.
func (u *Uploader) Save(next store.Cloud) error {
	u.mu.Lock()

	defer u.mu.Unlock()

	u.kickLocked()

	return u.opt.Store.SaveCloud(next)
}

// Forget cancels cloud work before removing settings and state, then wakes the loop.
func (u *Uploader) Forget() error {
	u.mu.Lock()

	defer u.mu.Unlock()

	u.kickLocked()

	return u.opt.Store.ForgetCloud()
}

// SendNow sends the newest confirmed copy unless it is already sent or active.
func (u *Uploader) SendNow() error {
	settings := u.opt.Store.Cloud()

	if !settings.Enabled {
		return &Error{Code: CodeOff}
	}

	u.mu.Lock()

	paused := u.runActive

	u.mu.Unlock()

	if paused {
		return &Error{Code: CodeBusy}
	}

	copy, found, err := u.opt.Newest(u.ctx)
	if err != nil {
		return sourceError(err)
	}

	if !found || !validCopy(copy) {
		return &Error{Code: CodeNoCopy}
	}

	state := u.opt.Store.CloudState()

	u.mu.Lock()

	defer u.mu.Unlock()

	if u.runActive {
		return &Error{Code: CodeBusy}
	}

	waitingForRetry := !u.retryAt.IsZero() && state.Owed != nil && state.Owed.Name == copy.Name

	if u.attemptName == copy.Name || waitingForRetry || isSent(state.Sent, copy.Name) {
		return &Error{Code: CodeAlready}
	}

	u.kickLocked()

	return nil
}

// Wait joins the long-lived loop after its context is canceled.
func (u *Uploader) Wait() {
	u.wg.Wait()
}

// Status returns only the progress and retry time held in memory.
func (u *Uploader) Status() Status {
	u.mu.Lock()

	defer u.mu.Unlock()

	return Status{Name: u.attemptName, BytesSent: u.bytesSent, Size: u.size, RetryAt: u.retryAt}
}

func (u *Uploader) loop() {
	defer u.wg.Done()

	var timer <-chan time.Time
	name, attempt := u.resume()
	start := name != ""

	for {
		if !start {
			select {
			case <-u.ctx.Done():
				return
			case <-u.wake:
				name, attempt = "", 0
			case <-timer:
			}
		}

		start, timer = false, nil

		u.setRetryStatus(time.Time{})

		ctx, ok := u.begin()

		if !ok {
			continue
		}

		settings := u.opt.Store.Cloud()

		if !settings.Enabled {
			u.end()

			name, attempt = "", 0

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
				name, attempt = copy.Name, 0
			}

			attempt++
			result = u.upload(ctx, copy, settings, attempt)
		}

		u.end()

		switch {
		case result != nil && retryable(result.Code) && attempt <= maxRetries:
			delay := retryDelay(attempt)

			u.setRetryStatus(u.opt.Now().Add(delay))

			timer = u.opt.After(delay)
		default:
			name, attempt = "", 0
		}
	}
}

func (u *Uploader) resume() (string, int) {
	owed := u.opt.Store.CloudState().Owed

	if owed == nil || !safeCopyName(owed.Name) {
		return "", 0
	}

	if owed.Attempt > maxRetries {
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

	u.attemptCancel, u.attemptName = nil, ""
	u.bytesSent, u.size = 0, 0

	u.mu.Unlock()
}

func (u *Uploader) upload(ctx context.Context, copy store.Copy, settings store.Cloud, attempt int) *Error {
	host := SettingsHost(settings)

	u.mu.Lock()

	u.attemptName = copy.Name
	u.bytesSent, u.size = 0, copy.Size

	u.mu.Unlock()

	started := u.opt.Now()
	workCtx, stopWork := context.WithTimeout(ctx, u.opt.UploadTimeout)

	defer stopWork()

	if !u.updateState(ctx, func(state *store.CloudState) {
		state.Owed = &store.CloudOwed{Name: copy.Name, Attempt: attempt}
	}) {
		return nil
	}

	file, _, err := u.opt.Open(workCtx, copy.Name)
	if err != nil {
		return u.fail(ctx, copy, started, attempt, sourceError(err))
	}

	defer file.Close()

	remote, err := u.opt.NewRemote(settings)
	if err != nil {
		return u.fail(ctx, copy, started, attempt, remoteError(err))
	}

	entry, err := remote.Stat(workCtx, copy.Name)
	if err == nil {
		if entry.Size != copy.Size {
			return u.fail(ctx, copy, started, attempt, &Error{Code: CodeExists, Step: "stat"})
		}
	} else if !errors.Is(err, ErrNotFound) {
		return u.fail(ctx, copy, started, attempt, remoteErrorWithHost(err, host))
	} else {
		tracked := &trackedReadSeeker{ReadSeeker: file}
		err = remote.Upload(workCtx, copy.Name, tracked, copy.Size, func(sent int64) {
			u.addProgress(ctx, sent)
		})

		trackedFailed := tracked.failed.Load()

		if trackedFailed {
			err = &Error{Code: CodeReadFailed, Step: "put"}
		}

		timedOut := err != nil && workCtx.Err() == context.DeadlineExceeded && ctx.Err() == nil

		if timedOut {
			err = &Error{Code: CodeTimeout}
		}

		if err != nil {
			cloudErr := remoteError(err)

			if !trackedFailed && !timedOut {
				cloudErr = remoteErrorWithHost(err, host)
			}

			return u.fail(ctx, copy, started, attempt, cloudErr)
		}
	}

	finished := u.opt.Now()
	duration := finished.Sub(started)
	last := store.CloudLast{Name: copy.Name, OK: true, At: finished}

	if !u.updateState(ctx, func(state *store.CloudState) {
		state.Sent = appendSent(state.Sent, store.CloudSent{Name: copy.Name, At: finished})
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

		if !u.updateState(stateCtx, func(state *store.CloudState) {
			state.Warning = cloudErr.Code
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

	if !u.updateState(stateCtx, func(state *store.CloudState) {
		state.Sent = kept
		state.Warning = warning
	}) {
		return
	}

	u.opt.Log.Info("cloud retention finished", "deleted", len(removed), "warning", warning)
}

func (u *Uploader) fail(ctx context.Context, copy store.Copy, started time.Time, attempt int, cloudErr *Error) *Error {
	finished := u.opt.Now()
	duration := finished.Sub(started).Milliseconds()
	last := store.CloudLast{
		Name: copy.Name, Code: cloudErr.Code, RemoteStatus: cloudErr.RemoteStatus,
		Step: cloudErr.Step, Host: cloudErr.Host, At: finished,
	}

	final := !retryable(cloudErr.Code) || attempt > maxRetries

	if !u.updateState(ctx, func(state *store.CloudState) {
		if final {
			state.Owed = nil
		}

		state.Last = &last
	}) {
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

func (u *Uploader) kickLocked() {
	if u.attemptCancel != nil {
		u.attemptCancel()
	}

	u.retryAt = time.Time{}

	select {
	case u.wake <- struct{}{}:
	default:
	}
}

func (u *Uploader) setRetryStatus(retryAt time.Time) {
	u.mu.Lock()

	u.retryAt = retryAt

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
	fields := append([]any{"name", name}, errorLogFields(cloudErr)...)
	fields = append(fields, "durationMs", duration)

	u.opt.Log.Info("cloud upload finished", fields...)
}

func errorLogFields(cloudErr *Error) []any {
	code, status, step, host := "", 0, "", ""

	if cloudErr != nil {
		code, status, step, host = cloudErr.Code, cloudErr.RemoteStatus, cloudErr.Step, cloudErr.Host
	}

	return []any{"code", code, "remoteStatus", status, "step", step, "host", host}
}

func retryDelay(attempt int) time.Duration {
	switch attempt {
	case 1:
		return firstRetryDelay
	case 2:
		return secondRetryDelay
	case 3:
		return thirdRetryDelay
	default:
		return 0
	}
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

func remoteErrorWithHost(err error, host string) *Error {
	cloudErr := remoteError(err)

	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return cloudErr
	}

	var remoteErr *Error

	if errors.As(err, &remoteErr) {
		return withHost(cloudErr, host)
	}

	return cloudErr
}

// SettingsHost returns the configured remote host for safe diagnostics.
func SettingsHost(settings store.Cloud) string {
	var address string

	switch settings.Kind {
	case "webdav":
		if settings.WebDAV != nil {
			address = settings.WebDAV.URL
		}
	case "s3":
		if settings.S3 != nil {
			address = settings.S3.Endpoint
		}
	}

	target, err := url.Parse(address)
	if err != nil {
		return ""
	}

	return SafeHost(target)
}

func sourceError(err error) *Error {
	switch {
	case errors.Is(err, disk.ErrNotMounted):
		return &Error{Code: CodeDiskAway, Step: "open"}
	case errors.Is(err, backup.ErrNoCopy):
		return &Error{Code: CodeNoCopy, Step: "open"}
	default:
		return &Error{Code: CodeReadFailed, Step: "open"}
	}
}

func retryable(code string) bool {
	switch code {
	case CodeClock, CodeServer, CodeDNS, CodeUnreachable, CodeTimeout,
		CodeBadSize, CodeDiskAway, CodeReadFailed:
		return true
	default:
		return false
	}
}

type trackedReadSeeker struct {
	io.ReadSeeker
	failed atomic.Bool
}

func (r *trackedReadSeeker) Read(buffer []byte) (int, error) {
	n, err := r.ReadSeeker.Read(buffer)
	if err != nil && !errors.Is(err, io.EOF) {
		r.failed.Store(true)
	}

	return n, err
}

func (r *trackedReadSeeker) Seek(offset int64, whence int) (int64, error) {
	n, err := r.ReadSeeker.Seek(offset, whence)
	if err != nil {
		r.failed.Store(true)
	}

	return n, err
}
