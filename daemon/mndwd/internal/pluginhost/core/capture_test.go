package core

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestCaptureSplitsStdoutAndStderr(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	host := newCaptureHost(Config{})
	result, err := host.Capture(context.Background(), CaptureSpec{
		ProcessSpec: ProcessSpec{Path: "sh", Args: []string{"-c", "printf 'out\\n'; printf 'err\\n' >&2; exit 7"}},
	})
	if err != nil {
		t.Fatalf("Capture: %v", err)
	}

	if string(result.Stdout) != "out\n" || string(result.Stderr) != "err\n" || result.ExitCode != 7 {
		t.Fatalf("Capture result = %#v, want separated output and exit code 7", result)
	}
}

func TestCaptureTimeoutCarriesStderrTail(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	host := newCaptureHost(Config{ProcessStopGrace: 10 * time.Millisecond})
	_, err := host.Capture(context.Background(), CaptureSpec{
		ProcessSpec: ProcessSpec{Path: "sh", Args: []string{"-c", "printf 'diagnostic tail\\n' >&2; exec sleep 30"}},
		Timeout:     40 * time.Millisecond,
	})
	var processError *ProcessError

	if !errors.As(err, &processError) || processError.Code != ErrorTimeout {
		t.Fatalf("Capture error = %v, want timeout", err)
	}

	if !strings.Contains(string(processError.Stderr), "diagnostic tail") {
		t.Fatalf("timeout stderr = %q, want diagnostic tail", processError.Stderr)
	}
}

func TestCaptureExitBeforeTimeoutIsNotATimeout(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	if _, err := exec.LookPath("sleep"); err != nil {
		t.Skip("sleep is unavailable")
	}

	host := newCaptureHost(Config{PipeIdleLimit: 600 * time.Millisecond})

	type captureOutcome struct {
		result CaptureResult
		err    error
	}

	finished := make(chan captureOutcome, 1)

	go func() {
		result, err := host.Capture(context.Background(), CaptureSpec{
			ProcessSpec: ProcessSpec{Path: "sh", Args: []string{"-c", "printf 'out\\n'; sleep 1 & exit 0"}},
			Timeout:     150 * time.Millisecond,
		})
		finished <- captureOutcome{result: result, err: err}
	}()

	select {
	case outcome := <-finished:
		if outcome.err != nil {
			t.Fatalf("Capture error = %v, want successful exit despite a lingering pipe", outcome.err)
		}

		if string(outcome.result.Stdout) != "out\n" || outcome.result.ExitCode != 0 {
			t.Fatalf("Capture result = %#v, want stdout out and exit code 0", outcome.result)
		}
	case <-time.After(time.Second):
		t.Fatal("Capture did not finish within the pipe-drain deadline")
	}
}

func TestCaptureCancelBeforeTimeoutStaysCanceled(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	host := newCaptureHost(Config{ProcessStopGrace: 400 * time.Millisecond, PipeIdleLimit: 600 * time.Millisecond})
	ctx, cancel := context.WithCancel(context.Background())
	cancelTimer := time.AfterFunc(30*time.Millisecond, cancel)

	defer cancel()

	defer cancelTimer.Stop()

	finished := make(chan error, 1)

	go func() {
		_, err := host.Capture(ctx, CaptureSpec{
			ProcessSpec: ProcessSpec{Path: "sh", Args: []string{"-c", "trap '' TERM; sleep 1"}},
			Timeout:     150 * time.Millisecond,
		})
		finished <- err
	}()

	select {
	case err := <-finished:
		var processErr *ProcessError

		if !errors.As(err, &processErr) || processErr.Code != ErrorCanceled {
			t.Fatalf("Capture error = %v, want canceled (the cancel came first)", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Capture did not finish")
	}
}

func TestCaptureRejectsOutputCapsAboveMaximum(t *testing.T) {
	if _, err := exec.LookPath("true"); err != nil {
		t.Skip("true is unavailable")
	}

	tests := []struct {
		name string
		spec CaptureSpec
	}{
		{name: "stdout", spec: CaptureSpec{ProcessSpec: ProcessSpec{Path: "true"}, MaxStdoutBytes: maxCaptureOutput + 1}},
		{name: "stderr", spec: CaptureSpec{ProcessSpec: ProcessSpec{Path: "true"}, MaxStderrBytes: maxCaptureOutput + 1}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := newCaptureHost(Config{}).Capture(context.Background(), test.spec)
			if !isProcessError(err, ErrorBadRequest) {
				t.Fatalf("Capture error = %v, want bad_request", err)
			}
		})
	}
}

func TestCaptureDoesNotLeakPipeDescriptors(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("/proc/self/fd is available on Linux")
	}

	path, err := exec.LookPath("true")
	if err != nil {
		t.Skip("true is unavailable")
	}

	countDescriptors := func() int {
		t.Helper()

		entries, readErr := os.ReadDir("/proc/self/fd")

		if readErr != nil {
			t.Fatalf("read process descriptors: %v", readErr)
		}

		return len(entries)
	}

	before := countDescriptors()
	host := newCaptureHost(Config{})

	for index := 0; index < 20; index++ {
		if _, captureErr := host.Capture(context.Background(), CaptureSpec{ProcessSpec: ProcessSpec{Path: path}}); captureErr != nil {
			t.Fatalf("Capture %d: %v", index+1, captureErr)
		}
	}

	if after := countDescriptors(); after != before {
		t.Fatalf("open descriptors after captures = %d, want unchanged count %d", after, before)
	}
}

func newCaptureHost(config Config) *Host {
	config = processDefaults(config)

	if config.LogWriter == nil {
		config.LogWriter = io.Discard
	}

	return &Host{
		ctx:       context.Background(),
		config:    config,
		processes: make(map[Handle]*managedProcess),
	}
}
