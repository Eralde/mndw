package backend

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"mndwd/internal/httpx"
)

const DefaultMaxOutputBytes int64 = 8 << 20

// DefaultExecOutputWaitDelay bounds waiting for output pipes after an exec route command exits.
const DefaultExecOutputWaitDelay = 2 * time.Second

type ExecRequest struct {
	PluginID   string
	RouteID    string
	Dir        string
	Command    string
	RuntimeDir string
	Method     string
	Query      string
	Body       []byte
	Type       string
}

type ExecRunnerConfig struct {
	Timeout        time.Duration
	KillGrace      time.Duration
	MaxBodyBytes   int64
	MaxOutputBytes int64
	Limits         Limits
	RuntimeRoot    string
	PluginDataRoot string
	Logger         *slog.Logger
	Dev            bool
	// ChildPath is the PATH of an exec route's process. Empty means defaultChildPath, Entware's directories.
	ChildPath string
	// OutputWaitDelay bounds waiting for output pipes after the command exits. Zero uses DefaultExecOutputWaitDelay.
	OutputWaitDelay time.Duration
}

type ExecRunner struct {
	cfg       ExecRunnerConfig
	admission *Admission
}

func (cfg ExecRunnerConfig) withDefaults() ExecRunnerConfig {
	cfg.Limits = cfg.Limits.WithDefaults()

	if cfg.ChildPath == "" {
		cfg.ChildPath = defaultChildPath
	}

	if cfg.Timeout <= 0 {
		cfg.Timeout = DefaultExecTimeout
	}

	if cfg.KillGrace <= 0 {
		cfg.KillGrace = DefaultExecKillGrace
	}

	if cfg.MaxBodyBytes <= 0 {
		cfg.MaxBodyBytes = DefaultMaxRequestBytes
	}

	if cfg.MaxOutputBytes <= 0 {
		cfg.MaxOutputBytes = DefaultMaxOutputBytes
	}

	if cfg.OutputWaitDelay <= 0 {
		cfg.OutputWaitDelay = DefaultExecOutputWaitDelay
	}

	return cfg
}

func newExecRunner(cfg ExecRunnerConfig, admission *Admission) *ExecRunner {
	return &ExecRunner{cfg: cfg, admission: admission}
}

// ServeReserved executes a request while its caller owns the matching exec
// reservation. The caller must release the reservation on every exit path.
func (r *ExecRunner) ServeReserved(ctx context.Context, request ExecRequest, writer http.ResponseWriter, reservation *Reservation) *httpx.APIError {
	if reservation == nil || reservation.admission != r.admission || reservation.kind != reservationExec || reservation.pluginID != request.PluginID {
		return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "backend execution reservation is invalid")
	}

	if int64(len(request.Body)) > r.cfg.MaxBodyBytes {
		return httpx.NewError(http.StatusRequestEntityTooLarge, httpx.CodeBackendBodyTooLarge, "request body exceeds backend limit")
	}

	command := exec.Command(request.Command)

	configureExecCommand(command)

	command.Dir = request.Dir
	runtimeDirectory := request.RuntimeDir

	if runtimeDirectory == "" && r.cfg.RuntimeRoot != "" {
		paths, err := NewRuntimePaths(r.cfg.RuntimeRoot, request.PluginID)
		if err != nil {
			return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "backend runtime path is invalid")
		}

		if err := paths.Ensure(); err != nil {
			return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "backend runtime directory is unavailable")
		}

		runtimeDirectory = paths.PluginDir
	}

	dataDirectory := request.Dir

	if r.cfg.PluginDataRoot != "" {
		dataDirectory = filepath.Join(r.cfg.PluginDataRoot, request.PluginID)

		if err := os.MkdirAll(dataDirectory, 0o700); err != nil {
			return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "backend data directory is unavailable")
		}

		if err := os.Chmod(dataDirectory, 0o700); err != nil {
			return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "backend data directory is unavailable")
		}
	}

	contentType := request.Type

	if contentType == "" {
		contentType = "application/json"
	}

	command.Env = BuildChildEnvironment(EnvironmentSpec{
		Path:             r.cfg.ChildPath,
		PluginID:         request.PluginID,
		PluginDir:        request.Dir,
		PluginDataDir:    dataDirectory,
		PluginRuntimeDir: runtimeDirectory,
	})
	command.Env = append(command.Env,
		"REQUEST_METHOD="+request.Method,
		"QUERY_STRING="+request.Query,
		"CONTENT_TYPE="+contentType,
		"CONTENT_LENGTH="+strconv.Itoa(len(request.Body)),
		"MNDW_ROUTE_ID="+request.RouteID,
	)
	command.Stdin = bytes.NewReader(request.Body)
	deadlineCtx, cancel := context.WithTimeout(ctx, r.cfg.Timeout)

	defer cancel()

	stdout := &boundedBuffer{limit: r.cfg.MaxOutputBytes, onOverflow: cancel}
	stderr := &boundedBuffer{limit: 4 << 10}
	command.Stdout = stdout
	command.Stderr = stderr
	command.WaitDelay = r.cfg.OutputWaitDelay

	if deadlineCtx.Err() != nil {
		return httpx.NewError(http.StatusGatewayTimeout, httpx.CodeScriptTimeout, "backend execution timed out")
	}

	if err := command.Start(); err != nil {
		return httpx.NewError(http.StatusBadGateway, httpx.CodeScriptFailed, "backend execution failed")
	}

	done := make(chan error, 1)

	go func() {
		done <- command.Wait()
	}()

	var runErr error

	select {
	case runErr = <-done:
		// The process has ended. The reservation stays until the caller releases it, after the answer is written, so a
		// client that does not read holds a slot and its answer but no longer holds up a delete.
		reservation.EndRun()
	case <-deadlineCtx.Done():
		terminateAndReap(command, done, r.cfg.KillGrace)

		// Only now: until the group has had its grace and the KILL, a member that ignored TERM may still write.
		reservation.EndRun()

		if stdout.Overflowed() {
			return httpx.NewError(http.StatusBadGateway, httpx.CodeBackendOutputTooLarge, "backend response exceeds output limit")
		}

		return httpx.NewError(http.StatusGatewayTimeout, httpx.CodeScriptTimeout, "backend execution timed out")
	}

	// Without a command context, WaitDelay starts counting when the process exits. A leftover child can hold the
	// output pipes, so a successful exit still reports ErrWaitDelay; the response already written is valid. A
	// leftover in the command's own process group is left running after a normal exit; only the time-limit path
	// kills the group.
	if errors.Is(runErr, exec.ErrWaitDelay) {
		if r.cfg.Logger != nil {
			r.cfg.Logger.Warn("exec output cut: a background process still holds it",
				"plugin", request.PluginID,
				"route", request.RouteID,
				"waited", r.cfg.OutputWaitDelay,
				"stdoutBytes", len(stdout.Bytes()),
			)
		}

		runErr = nil
	}

	if runErr != nil {
		apiErr := httpx.NewError(http.StatusBadGateway, httpx.CodeScriptFailed, "backend execution failed")

		if r.cfg.Dev && len(stderr.Bytes()) > 0 {
			apiErr = apiErr.WithDetail(map[string]string{"stderr": redactStderr(stderr.Bytes())})
		}

		return apiErr
	}

	if stdout.Overflowed() {
		return httpx.NewError(http.StatusBadGateway, httpx.CodeBackendOutputTooLarge, "backend response exceeds output limit")
	}

	parsed, err := ParseCGIResponse(stdout.Bytes(), r.cfg.MaxOutputBytes)
	if err != nil {
		return httpx.NewError(http.StatusBadGateway, httpx.CodeScriptFailed, "backend response was malformed")
	}

	for key, values := range parsed.Headers {
		for _, value := range values {
			writer.Header().Add(key, value)
		}
	}

	writer.WriteHeader(parsed.Status)

	_, _ = writer.Write(parsed.Body)

	return nil
}

type boundedBuffer struct {
	buf        bytes.Buffer
	limit      int64
	overflow   atomic.Bool
	onOverflow func()
}

func (b *boundedBuffer) Write(data []byte) (int, error) {
	if b.limit <= 0 {
		return len(data), nil
	}

	remaining := b.limit - int64(b.buf.Len())

	if remaining <= 0 {
		b.markOverflow()

		return len(data), nil
	}

	if int64(len(data)) > remaining {
		_, _ = b.buf.Write(data[:remaining])

		b.markOverflow()

		return len(data), nil
	}

	return b.buf.Write(data)
}

func (b *boundedBuffer) Bytes() []byte { return b.buf.Bytes() }

func (b *boundedBuffer) markOverflow() {
	if b.overflow.CompareAndSwap(false, true) && b.onOverflow != nil {
		b.onOverflow()
	}
}

func (b *boundedBuffer) Overflowed() bool { return b.overflow.Load() }

func redactStderr(data []byte) string {
	return strings.Join(redactStderrLines(strings.Split(string(data), "\n")), "\n")
}

func terminateAndReap(command *exec.Cmd, done <-chan error, grace time.Duration) {
	if command.Process == nil {
		return
	}

	_ = terminateExecProcess(command.Process)
	deadline := time.Now().Add(grace)
	timer := time.NewTimer(time.Until(deadline))

	defer timer.Stop()

	select {
	case waitErr := <-done:
		_ = waitErr

		// Wait can return before the grace ends, for example when WaitDelay cuts a pipe held by a group member.
		// Members that ignored TERM are still in the group; give them the rest of the grace, then kill the group.
		for processGroupAlive(command.Process.Pid) {
			remaining := time.Until(deadline)

			if remaining <= 0 {
				_ = killExecProcess(command.Process)

				return
			}

			delay := 10 * time.Millisecond

			if remaining < delay {
				delay = remaining
			}

			time.Sleep(delay)
		}
	case <-timer.C:
		_ = killExecProcess(command.Process)

		waitErr := <-done

		_ = waitErr
	}
}
