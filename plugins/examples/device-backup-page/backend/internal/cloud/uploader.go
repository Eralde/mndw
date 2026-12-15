package cloud

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"sort"
	"strings"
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
	NewProbe           func() ([16]byte, error)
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

// Uploader sends confirmed local copies to the selected cloud destination.
type Uploader struct {
	ctx context.Context
	opt Options

	wg sync.WaitGroup

	mu              sync.Mutex
	generation      uint64
	retryID         uint64
	activeCancel    context.CancelFunc
	activeCopy      *store.Copy
	activeAttempt   int
	running         bool
	bytesSent       int64
	size            int64
	retryCancel     context.CancelFunc
	retryCopy       *store.Copy
	retryAttempt    int
	retryWaiting    bool
	retryAt         time.Time
	runActive       bool
	runCanceledCopy *store.Copy
	resumeCalled    bool
}

type uploadResult struct {
	name         string
	code         string
	remoteStatus int
	step         string
	host         string
	durationMs   int64
	retryAfter   time.Duration
	next         *store.Copy
	silent       bool
}

// New returns an Uploader whose workers stop when Context is canceled.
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

	if options.NewProbe == nil {
		options.NewProbe = randomProbe
	}

	return &Uploader{ctx: options.Context, opt: options}
}

// Send cancels the current upload or retry and starts copy at attempt 1.
func (u *Uploader) Send(copy store.Copy) {
	u.sendAttempt(copy, 1)
}

func (u *Uploader) sendAttempt(copy store.Copy, attempt int) {
	u.mu.Lock()

	u.cancelLocked()
	launch := u.launchLocked(copy, attempt)

	u.mu.Unlock()

	if launch != nil {
		launch()
	}
}

// RunStarted cancels upload work while a local backup is being written.
func (u *Uploader) RunStarted() {
	u.mu.Lock()

	u.runActive = true
	u.runCanceledCopy = u.pendingCopyLocked()
	u.generation++
	u.cancelLocked()

	u.mu.Unlock()
}

// RunEnded sends a successful copy or retries the copy canceled by the run.
func (u *Uploader) RunEnded(copy *store.Copy) {
	u.mu.Lock()

	u.runActive = false
	if copy == nil {
		copy = u.runCanceledCopy
	}
	u.runCanceledCopy = nil

	u.cancelLocked()
	var launch func()
	if copy != nil {
		launch = u.launchLocked(*copy, 1)
	}

	u.mu.Unlock()

	if launch != nil {
		launch()
	}
}

// SendNewest sends the newest confirmed copy unless it is already sent.
func (u *Uploader) SendNewest() error {
	u.mu.Lock()
	running := u.runActive
	u.mu.Unlock()

	if running {
		return &Error{Code: CodeBusy}
	}

	if u.opt.Store == nil {
		return &Error{Code: CodeNoCopy}
	}

	settings := u.opt.Store.Cloud()
	if !settings.Enabled {
		return &Error{Code: CodeOff}
	}
	if u.opt.Newest == nil {
		return &Error{Code: CodeNoCopy}
	}

	if err := u.reconcileTarget(settings); err != nil {
		return &Error{Code: CodeServer}
	}

	copy, found, err := u.opt.Newest(u.ctx)
	if err != nil {
		return safeError(err, settings)
	}

	if !found || !validCopy(copy) {
		return &Error{Code: CodeNoCopy}
	}

	u.mu.Lock()
	if u.runActive {
		u.mu.Unlock()
		return &Error{Code: CodeBusy}
	}
	if (u.running && u.activeCopy != nil && u.activeCopy.Name == copy.Name) ||
		(u.retryWaiting && u.retryCopy != nil && u.retryCopy.Name == copy.Name) ||
		isSent(u.opt.Store.CloudState().Sent, copy.Name) {
		u.mu.Unlock()
		return &Error{Code: CodeAlready}
	}
	u.cancelLocked()
	launch := u.launchLocked(copy, 1)
	u.mu.Unlock()
	if launch != nil {
		launch()
	}

	return nil
}

// Cancel stops the active upload and retry timer. Any persisted owed copy is
// left intact so it can be resumed after a settings save or restart.
func (u *Uploader) Cancel() {
	u.mu.Lock()

	u.generation++
	u.cancelLocked()
	u.mu.Unlock()

	if u.opt.Store != nil {
		if err := u.reconcileTarget(u.opt.Store.Cloud()); err != nil {
			u.opt.Log.Warn("could not reset cloud upload state")
		}
	}
}

// Resume retries the durable owed copy once, after the router clock is set.
func (u *Uploader) Resume() {
	u.mu.Lock()
	if u.resumeCalled {
		u.mu.Unlock()

		return
	}
	u.resumeCalled = true
	u.mu.Unlock()

	if u.opt.Store == nil {
		return
	}

	settings := u.opt.Store.Cloud()
	if !settings.Enabled {
		return
	}

	if err := u.reconcileTarget(settings); err != nil {
		u.opt.Log.Warn("could not read cloud upload state")

		return
	}

	owed := u.opt.Store.CloudState().Owed
	if owed == nil || !safeCopyName(owed.Name) {
		return
	}

	nextAttempt := owed.Attempt + 1
	if nextAttempt > len(u.opt.RetryDelays)+1 {
		_ = u.opt.Store.UpdateCloudState(func(state *store.CloudState) {
			state.Owed = nil
		})

		return
	}

	u.sendAttempt(store.Copy{Name: owed.Name}, nextAttempt)
}

// Wait returns when current upload and retry workers have stopped.
func (u *Uploader) Wait() {
	u.wg.Wait()
}

// Status returns current progress and the latest durable result.
func (u *Uploader) Status() Status {
	var state store.CloudState
	if u.opt.Store != nil {
		state = u.opt.Store.CloudState()
	}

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

func (u *Uploader) launchLocked(copy store.Copy, attempt int) func() {
	if u.ctx.Err() != nil {
		return nil
	}

	u.generation++
	generation := u.generation
	ctx, cancel := context.WithCancel(u.ctx)
	u.activeCancel, u.activeCopy, u.activeAttempt = cancel, copyPtr(copy), attempt
	u.running, u.bytesSent, u.size = true, 0, copy.Size
	u.wg.Add(1)

	return func() {
		go func() {
			defer cancel()
			u.run(ctx, generation, copy, attempt)
		}()
	}
}

func (u *Uploader) run(ctx context.Context, generation uint64, copy store.Copy, attempt int) {
	defer u.wg.Done()

	result := u.upload(ctx, generation, copy, attempt)

	if result.silent {
		u.complete(generation, copy, attempt, result)

		return
	}

	if ctx.Err() == nil {
		u.logUpload(result)
	}

	u.complete(generation, copy, attempt, result)
}

func (u *Uploader) upload(ctx context.Context, generation uint64, requested store.Copy, attempt int) uploadResult {
	if u.opt.Store == nil {
		return uploadResult{silent: true}
	}

	settings := u.opt.Store.Cloud()
	logName := safeLogName(requested.Name, settings)
	quiet := func() uploadResult {
		return uploadResult{silent: true, name: logName}
	}
	target := cloudTarget(settings)
	if !settings.Enabled {
		return uploadResult{silent: true, name: logName}
	}

	if !safeCopyName(requested.Name) {
		return u.finishFailure(ctx, generation, requested, attempt, settings, u.opt.Now(), &Error{Code: CodeNoCopy, Step: "open"})
	}

	if !u.clockReady() {
		if !u.waitForClock(ctx, generation, requested, attempt, target) {
			return quiet()
		}
	}

	started := u.opt.Now()
	workCtx, cancel := context.WithTimeout(ctx, u.opt.UploadTimeout)
	defer cancel()

	if !u.updateCurrent(ctx, generation, func(state *store.CloudState) {
		if state.Target != target {
			*state = store.CloudState{Target: target}
		}
		state.Owed = &store.CloudOwed{Name: requested.Name, Attempt: attempt}
		if state.Last != nil && state.Last.Code == CodeClockUnset {
			state.Last = nil
		}
	}) {
		return quiet()
	}

	if u.opt.Open == nil || u.opt.NewRemote == nil {
		return u.finishFailure(ctx, generation, requested, attempt, settings, started, &Error{Code: CodeServer})
	}

	file, copy, err := u.opt.Open(workCtx, requested.Name)
	if err != nil {
		return u.finishFailure(ctx, generation, requested, attempt, settings, started, safeError(err, settings))
	}
	if file == nil {
		return u.finishFailure(ctx, generation, requested, attempt, settings, started, &Error{Code: CodeReadFailed})
	}
	defer file.Close()

	if copy.Name != requested.Name || !validCopy(copy) {
		return u.finishFailure(ctx, generation, requested, attempt, settings, started, &Error{Code: CodeNoCopy})
	}
	u.setActiveCopy(generation, copy)

	remote, err := u.opt.NewRemote(settings)
	if err != nil || remote == nil {
		return u.finishFailure(ctx, generation, copy, attempt, settings, started, safeRemoteError(err, settings))
	}

	entry, err := remote.Stat(workCtx, copy.Name)
	if err == nil {
		if entry.Size != copy.Size {
			return u.finishFailure(ctx, generation, copy, attempt, settings, started, &Error{Code: CodeExists, Step: "stat"})
		}
	} else if !errors.Is(err, ErrNotFound) {
		return u.finishFailure(ctx, generation, copy, attempt, settings, started, safeRemoteError(err, settings))
	} else {
		tracked := &trackedReadSeeker{reader: file}
		err = remote.Upload(workCtx, copy.Name, tracked, copy.Size, func(sent int64) {
			u.mu.Lock()
			if generation == u.generation && sent > 0 {
				u.bytesSent += sent
			}
			u.mu.Unlock()
		})
		if tracked.readError() != nil {
			err = &Error{Code: CodeReadFailed, Step: "put"}
		}
		if err != nil && workCtx.Err() == context.DeadlineExceeded && ctx.Err() == nil {
			err = &Error{Code: CodeTimeout}
		}
		if err != nil {
			if ctx.Err() != nil {
				return quiet()
			}
			return u.finishFailure(ctx, generation, copy, attempt, settings, started, safeRemoteError(err, settings))
		}
	}

	finished := u.opt.Now()
	duration := finished.Sub(started)
	index, _ := u.opt.Store.Index()
	last := store.CloudLast{Name: safeLogName(copy.Name, settings), OK: true, At: finished, DurationMs: duration.Milliseconds()}
	if !u.updateCurrent(ctx, generation, func(state *store.CloudState) {
		if state.Target != target {
			*state = store.CloudState{Target: target}
		}
		state.Sent = addSent(state.Sent, store.CloudSent{Name: copy.Name, At: finished, DurationMs: duration.Milliseconds()})
		state.Sent = trimSent(state.Sent, index, settings.KeepCloud)
		state.Owed = nil
		state.Last = &last
	}) {
		return quiet()
	}

	return u.retain(workCtx, ctx, generation, settings, copy,
		uploadResult{name: safeLogName(copy.Name, settings), durationMs: duration.Milliseconds()}, remote)
}

func (u *Uploader) waitForClock(ctx context.Context, generation uint64, copy store.Copy, attempt int, target string) bool {
	if !u.updateCurrent(ctx, generation, func(state *store.CloudState) {
		if state.Target != target {
			*state = store.CloudState{Target: target}
		}
		state.Owed = &store.CloudOwed{Name: copy.Name, Attempt: attempt - 1}
		state.Last = &store.CloudLast{Name: copy.Name, Code: CodeClockUnset, At: u.opt.Now()}
	}) {
		return false
	}

	for !u.clockReady() {
		select {
		case <-ctx.Done():
			return false
		case <-u.opt.After(u.opt.ClockCheckInterval):
		}
	}

	return ctx.Err() == nil
}

func (u *Uploader) clockReady() bool {
	return !u.opt.Now().Before(schedule.PlausibleAfter)
}

func (u *Uploader) finishFailure(
	ctx context.Context,
	generation uint64,
	copy store.Copy,
	attempt int,
	settings store.Cloud,
	started time.Time,
	err error,
) uploadResult {
	if ctx.Err() != nil {
		return uploadResult{silent: true, name: safeLogName(copy.Name, settings)}
	}

	code, status, step, host := errorDetails(err, settings)
	finished := u.opt.Now()
	duration := finished.Sub(started)
	last := store.CloudLast{
		Name: safeLogName(copy.Name, settings), Code: code, RemoteStatus: status, Step: step, Host: host,
		At: finished, DurationMs: duration.Milliseconds(),
	}

	result := uploadResult{
		name: safeLogName(copy.Name, settings), code: code, remoteStatus: status, step: step, host: host,
		durationMs: duration.Milliseconds(),
	}
	if code == CodeNoCopy && safeCopyName(copy.Name) && u.opt.Newest != nil {
		newest, found, newestErr := u.opt.Newest(ctx)
		switch {
		case newestErr != nil:
			result.code, result.remoteStatus, result.step, result.host = errorDetails(newestErr, settings)
			last.Code, last.RemoteStatus, last.Step, last.Host = result.code, result.remoteStatus, result.step, result.host
		case found && validCopy(newest) && newest.Name != copy.Name && !isSent(u.opt.Store.CloudState().Sent, newest.Name):
			result.next = copyPtr(newest)
		}
	}

	retryIndex := attempt - 1
	if retryable(result.code) && retryIndex >= 0 && retryIndex < len(u.opt.RetryDelays) {
		result.retryAfter = u.opt.RetryDelays[retryIndex]
	} else if result.next == nil {
		if !u.updateCurrent(ctx, generation, func(state *store.CloudState) {
			state.Owed = nil
			state.Last = &last
		}) {
			return uploadResult{silent: true, name: result.name}
		}
	} else if !u.updateCurrent(ctx, generation, func(state *store.CloudState) {
		state.Owed = nil
		state.Last = &last
	}) {
		return uploadResult{silent: true, name: result.name}
	}

	if result.retryAfter > 0 {
		if !u.updateCurrent(ctx, generation, func(state *store.CloudState) {
			state.Last = &last
		}) {
			return uploadResult{silent: true, name: result.name}
		}
	}

	return result
}

func (u *Uploader) retain(
	operationCtx context.Context,
	stateCtx context.Context,
	generation uint64,
	settings store.Cloud,
	copy store.Copy,
	result uploadResult,
	remote Remote,
) uploadResult {
	entries, err := remote.List(operationCtx)
	if err != nil {
		return u.saveRetentionWarning(stateCtx, generation, result, safeRemoteError(err, settings))
	}

	state := u.opt.Store.CloudState()
	deletes, warning := Retain(entries, copy, state.Sent, settings.KeepCloud, settings.NoDelete)
	removed := map[string]bool{}
	for _, name := range deletes {
		if stateCtx.Err() != nil {
			return uploadResult{silent: true, name: result.name}
		}
		if operationCtx.Err() != nil {
			if errors.Is(operationCtx.Err(), context.DeadlineExceeded) && warning == "" {
				warning = CodeDeleteFailed
			}

			break
		}

		if err := remote.Delete(operationCtx, name); err != nil {
			code, _, _, _ := errorDetails(err, settings)
			if errors.Is(err, ErrNotFound) || code == CodeNotFound {
				removed[name] = true
				continue
			}
			if warning == "" {
				warning = CodeDeleteFailed
			}
			if operationCtx.Err() != nil {
				break
			}

			continue
		}

		removed[name] = true
	}

	count, newest := remoteSummary(entries, copy.Name, removed)
	listedAt := u.opt.Now()
	remoteState := &store.CloudRemote{Count: count, Newest: newest, ListedAt: &listedAt, Warning: warning}
	if !u.updateCurrent(stateCtx, generation, func(state *store.CloudState) {
		state.Remote = remoteState
	}) {
		return uploadResult{silent: true, name: result.name}
	}

	u.opt.Log.Info("cloud retention finished", "deleted", len(removed), "warning", warning)

	return result
}

func (u *Uploader) saveRetentionWarning(
	ctx context.Context,
	generation uint64,
	result uploadResult,
	err error,
) uploadResult {
	code, _, _, _ := errorDetails(err, u.opt.Store.Cloud())
	listedAt := u.opt.Now()
	if !u.updateCurrent(ctx, generation, func(state *store.CloudState) {
		remote := store.CloudRemote{Warning: code, ListedAt: &listedAt}
		if state.Remote != nil {
			remote.Count, remote.Newest = state.Remote.Count, state.Remote.Newest
		}
		state.Remote = &remote
	}) {
		return uploadResult{silent: true, name: result.name}
	}

	u.opt.Log.Info("cloud retention finished", "deleted", 0, "warning", code)

	return result
}

func (u *Uploader) complete(generation uint64, copy store.Copy, attempt int, result uploadResult) {
	u.mu.Lock()
	if generation != u.generation {
		u.mu.Unlock()

		return
	}

	u.activeCancel, u.activeCopy, u.activeAttempt = nil, nil, 0
	u.running = false
	u.retryWaiting, u.retryAt = false, time.Time{}

	if result.next != nil {
		launch := u.launchLocked(*result.next, 1)
		u.mu.Unlock()

		if launch != nil {
			launch()
		}

		return
	}

	if result.retryAfter > 0 && u.ctx.Err() == nil {
		u.retryID++
		retryID := u.retryID
		retryCtx, cancel := context.WithCancel(u.ctx)
		u.retryCancel, u.retryCopy, u.retryAttempt = cancel, copyPtr(copy), attempt+1
		u.retryWaiting = true
		u.retryAt = u.opt.Now().Add(result.retryAfter)
		u.wg.Add(1)
		u.mu.Unlock()

		go u.waitRetry(retryCtx, retryID, result.retryAfter, copy, attempt+1)

		return
	}

	u.mu.Unlock()
}

func (u *Uploader) setActiveCopy(generation uint64, copy store.Copy) {
	u.mu.Lock()
	if generation == u.generation {
		u.activeCopy = copyPtr(copy)
		u.size = copy.Size
	}
	u.mu.Unlock()
}

func (u *Uploader) waitRetry(ctx context.Context, retryID uint64, delay time.Duration, copy store.Copy, attempt int) {
	defer u.wg.Done()

	select {
	case <-ctx.Done():
		return
	case <-u.opt.After(delay):
	}

	u.mu.Lock()
	if retryID != u.retryID || u.ctx.Err() != nil {
		u.mu.Unlock()

		return
	}

	u.retryCancel, u.retryCopy, u.retryAttempt = nil, nil, 0
	u.retryWaiting, u.retryAt = false, time.Time{}
	launch := u.launchLocked(copy, attempt)
	u.mu.Unlock()

	if launch != nil {
		launch()
	}
}

func (u *Uploader) cancelLocked() {
	u.retryID++
	if u.activeCancel != nil {
		u.activeCancel()
	}
	if u.retryCancel != nil {
		u.retryCancel()
	}

	u.activeCancel, u.activeCopy, u.activeAttempt = nil, nil, 0
	u.retryCancel, u.retryCopy, u.retryAttempt = nil, nil, 0
	u.running, u.retryWaiting = false, false
	u.retryAt = time.Time{}
}

func (u *Uploader) pendingCopyLocked() *store.Copy {
	if u.activeCopy != nil {
		return copyPtr(*u.activeCopy)
	}

	if u.retryCopy != nil {
		return copyPtr(*u.retryCopy)
	}

	return nil
}

func (u *Uploader) updateCurrent(ctx context.Context, generation uint64, change func(*store.CloudState)) bool {
	u.mu.Lock()

	defer u.mu.Unlock()

	if generation != u.generation || ctx.Err() != nil || u.opt.Store == nil {
		return false
	}

	if err := u.opt.Store.UpdateCloudState(change); err != nil {
		u.opt.Log.Warn("could not save cloud upload state")

		return false
	}

	return true
}

func (u *Uploader) reconcileTarget(settings store.Cloud) error {
	if u.opt.Store == nil {
		return errors.New("cloud store unavailable")
	}

	target := cloudTarget(settings)
	if state := u.opt.Store.CloudState(); state.Target == target {
		return nil
	}

	return u.opt.Store.UpdateCloudState(func(state *store.CloudState) {
		if state.Target != target {
			*state = store.CloudState{Target: target}
		}
	})
}

func trimSent(sent []store.CloudSent, index []store.Copy, keep int) []store.CloudSent {
	keepNames := make(map[string]bool, len(index))
	for _, copy := range index {
		keepNames[copy.Name] = true
	}

	byTime := append([]store.CloudSent(nil), sent...)
	// Names carry the router timestamp, which stays meaningful if the clock is
	// corrected after the upload.
	sortSent(byTime)
	for start := len(byTime) - keep; start < len(byTime); start++ {
		if start >= 0 {
			keepNames[byTime[start].Name] = true
		}
	}

	trimmed := make([]store.CloudSent, 0, len(keepNames))
	seen := make(map[string]bool, len(keepNames))
	for _, entry := range sent {
		if keepNames[entry.Name] && !seen[entry.Name] {
			trimmed = append(trimmed, entry)
			seen[entry.Name] = true
		}
	}

	return trimmed
}

func (u *Uploader) logUpload(result uploadResult) {
	u.opt.Log.Info("cloud upload finished",
		"name", result.name,
		"code", result.code,
		"remoteStatus", result.remoteStatus,
		"step", safeStep(result.step),
		"durationMs", result.durationMs,
		"host", result.host,
	)
}

func cloudTarget(settings store.Cloud) string {
	identity, address := "", ""
	switch settings.Kind {
	case "webdav":
		if settings.WebDAV != nil {
			address, identity = settings.WebDAV.URL, settings.WebDAV.User
		}
	case "s3":
		if settings.S3 != nil {
			address, identity = settings.S3.Endpoint, settings.S3.Bucket
		}
	}

	value := settings.Kind + "\x00" + address + "\x00" + identity + "\x00" + settings.Folder
	hash := sha256.Sum256([]byte(value))

	return hex.EncodeToString(hash[:8])
}

func safeCopyName(name string) bool {
	parsed, ok := naming.Parse(name)

	return ok && !parsed.Unconfirmed
}

func validCopy(copy store.Copy) bool {
	return safeCopyName(copy.Name) && !copy.Unconfirmed && copy.Size >= 0
}

func copyPtr(copy store.Copy) *store.Copy {
	return &copy
}

func isSent(sent []store.CloudSent, name string) bool {
	for _, entry := range sent {
		if entry.Name == name {
			return true
		}
	}

	return false
}

func addSent(sent []store.CloudSent, next store.CloudSent) []store.CloudSent {
	result := make([]store.CloudSent, 0, len(sent)+1)
	for _, entry := range sent {
		if entry.Name != next.Name {
			result = append(result, entry)
		}
	}
	result = append(result, next)

	return result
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

func safeError(err error, settings store.Cloud) error {
	code, status, step, host := errorDetails(err, settings)
	return &Error{Code: code, RemoteStatus: status, Step: step, Host: host}
}

func safeRemoteError(err error, settings store.Cloud) error {
	if err == nil {
		return &Error{Code: CodeServer}
	}

	var remoteErr *Error
	if errors.As(err, &remoteErr) || errors.Is(err, context.DeadlineExceeded) {
		return safeError(err, settings)
	}

	return &Error{Code: CodeServer}
}

func errorDetails(err error, settings store.Cloud) (string, int, string, string) {
	if err == nil {
		return CodeServer, 0, "", ""
	}
	if errors.Is(err, ErrDiskAway) {
		return CodeDiskAway, 0, "open", ""
	}
	if errors.Is(err, ErrNoCopy) {
		return CodeNoCopy, 0, "open", ""
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return CodeTimeout, 0, "", ""
	}

	var remoteErr *Error
	if errors.As(err, &remoteErr) {
		code := knownCode(remoteErr.Code)
		return code, remoteErr.RemoteStatus, safeStep(remoteErr.Step), safeLogHost(remoteErr.Host, settings)
	}

	return CodeReadFailed, 0, "open", ""
}

func knownCode(code string) string {
	switch code {
	case CodeAuth, CodeForbidden, CodeNotFound, CodeFull, CodeRegion, CodeMoved, CodeTLS, CodeNoRoots,
		CodeExists, CodeClock, CodeLocked, CodeServer, CodeDNS, CodeUnreachable, CodeStalled, CodeTimeout,
		CodeBadSize, CodeDiskAway, CodeReadFailed, CodeNoCopy, CodeClockUnset, CodeOff, CodeAlready,
		CodeBusy, CodeDeleteFailed, CodeDeleteRefused, CodeSharedFolder, CodeListTooBig, CodeBadCloudKind,
		CodeBadCloudURL, CodeBadCloudUser, CodeBadCloudPassword, CodeBadCloudRegion, CodeBadCloudBucket,
		CodeBadCloudKey, CodeBadCloudFolder, CodeBadKeepCloud:
		return code
	default:
		return CodeServer
	}
}

func safeStep(step string) string {
	switch step {
	case "mkcol", "put", "size", "move", "stat", "list", "delete", "open":
		return step
	default:
		return ""
	}
}

func safeLogHost(host string, settings store.Cloud) string {
	if host == "" {
		return ""
	}

	for _, char := range host {
		if !(char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z' || char >= '0' && char <= '9' ||
			char == '.' || char == '-' || char == ':') {
			return ""
		}
	}

	if !safeLogText(host, settings) {
		return ""
	}

	return host
}

func safeLogText(value string, settings store.Cloud) bool {
	if value == "" {
		return true
	}

	if settings.WebDAV != nil && (containsSensitive(value, settings.WebDAV.User, settings.WebDAV.Password)) {
		return false
	}
	if settings.S3 != nil && containsSensitive(value, settings.S3.AccessKey, settings.S3.SecretKey) {
		return false
	}

	return true
}

func safeLogName(name string, settings store.Cloud) string {
	if !safeCopyName(name) || !safeLogText(name, settings) {
		return ""
	}

	return name
}

func containsSensitive(value string, secrets ...string) bool {
	for _, secret := range secrets {
		if secret != "" && strings.Contains(value, secret) {
			return true
		}
	}

	return false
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

func sortSent(sent []store.CloudSent) {
	sort.Slice(sent, func(left, right int) bool {
		leftParsed, leftOK := naming.Parse(sent[left].Name)
		rightParsed, rightOK := naming.Parse(sent[right].Name)
		if leftOK && rightOK && !leftParsed.Time.Equal(rightParsed.Time) {
			return leftParsed.Time.Before(rightParsed.Time)
		}
		if leftOK != rightOK {
			return !leftOK
		}

		return sent[left].Name < sent[right].Name
	})
}
