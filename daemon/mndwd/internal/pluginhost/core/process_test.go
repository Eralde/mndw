package core

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"mndwd/internal/pluginhost/runner"
)

type processHarness struct {
	client  *http.Client
	host    *Host
	stop    func()
	started chan Handle
	events  chan Event
	waited  chan bool
	killed  chan bool
	read    chan bool
}

func startProcessHarness(t *testing.T, spec ProcessSpec, config Config, onStart func(*Host, Handle), onEvent func(*Host, Event)) *processHarness {
	t.Helper()

	harness := &processHarness{
		started: make(chan Handle, 1),
		events:  make(chan Event, 256),
		waited:  make(chan bool, 8),
		killed:  make(chan bool, 8),
		read:    make(chan bool, 8),
	}
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		harness.host = host

		for path, route := range map[string]int{"/run": 1, "/wait": 2, "/kill": 3, "/read": 4} {
			if err := host.Route(http.MethodGet, path, route, RouteOptions{}); err != nil {
				return err
			}
		}

		return nil
	}
	var processHandle Handle
	guest.request = func(route int, request Handle) {
		switch route {
		case 1:
			var err error
			processHandle, err = guest.host.StartProcess(spec)
			if err != nil {
				guest.host.Respond(request, Response{Status: http.StatusInternalServerError, Body: []byte(err.Error())})

				return
			}

			harness.started <- processHandle

			if onStart != nil {
				onStart(guest.host, processHandle)
			}

			guest.host.Respond(request, Response{Status: http.StatusAccepted})
		case 2:
			harness.waited <- guest.host.Wait(processHandle)

			guest.host.Respond(request, Response{Status: http.StatusOK})
		case 3:
			harness.killed <- guest.host.Kill(processHandle)

			guest.host.Respond(request, Response{Status: http.StatusOK})
		case 4:
			harness.read <- guest.host.ReadLine(processHandle)

			guest.host.Respond(request, Response{Status: http.StatusOK})
		}
	}
	guest.event = func(event Event) {
		harness.events <- event

		if onEvent != nil {
			onEvent(guest.host, event)
		}
	}
	harness.client, harness.stop = startTestHost(t, config, guest)
	response, err := harness.client.Get("http://unix/run")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusAccepted {
		data, _ := io.ReadAll(response.Body)

		response.Body.Close()
		t.Fatalf("start response = %d: %s", response.StatusCode, data)
	}

	response.Body.Close()

	return harness
}

func (harness *processHarness) action(t *testing.T, action string) bool {
	t.Helper()

	response, err := harness.client.Get("http://unix/" + action)
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("/%s status = %d, want 200", action, response.StatusCode)
	}

	switch action {
	case "wait":
		return <-harness.waited
	case "kill":
		return <-harness.killed
	case "read":
		return <-harness.read
	default:
		return false
	}
}

func nextProcessEvent(t *testing.T, events <-chan Event) Event {
	t.Helper()

	select {
	case event := <-events:
		return event
	case <-time.After(2 * time.Second):
		t.Fatal("process event did not arrive")

		return Event{}
	}
}

func TestProcessStartLog(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	tests := []struct {
		name    string
		enabled bool
		path    string
		args    []string
		wantErr bool
	}{
		{name: "enabled", enabled: true, path: "sh", args: []string{"-c", "exit 0"}},
		{name: "enabled on failure", enabled: true, path: filepath.Join(t.TempDir(), "missing"), wantErr: true},
		{name: "disabled", path: "sh", args: []string{"-c", "exit 0"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			output, startErr := captureProcessStartLog(t, ProcessSpec{Path: test.path, Args: test.args}, test.enabled)

			if (startErr != nil) != test.wantErr {
				t.Fatalf("StartProcess error = %v, wantErr %t", startErr, test.wantErr)
			}

			if test.enabled {
				assertProcessStartLog(t, output, test.path)

				return
			}

			if output != "" {
				t.Fatalf("disabled start log = %q, want no output", output)
			}
		})
	}
}

func captureProcessStartLog(t *testing.T, spec ProcessSpec, enabled bool) (string, error) {
	t.Helper()

	var output bytes.Buffer

	startError := make(chan error, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		return host.Route(http.MethodGet, "/start", 1, RouteOptions{})
	}
	guest.request = func(_ int, request Handle) {
		_, startErr := guest.host.StartProcess(spec)
		startError <- startErr
		status := http.StatusAccepted

		if startErr != nil {
			status = http.StatusInternalServerError
		}

		guest.host.Respond(request, Response{Status: status})
	}
	client, stop := startTestHost(t, Config{LogWriter: &output, LogProcessStarts: enabled}, guest)
	stopped := false

	defer func() {
		if !stopped {
			stop()
		}
	}()

	response, err := client.Get("http://unix/start")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	startErr := <-startError
	wantStatus := http.StatusAccepted

	if startErr != nil {
		wantStatus = http.StatusInternalServerError
	}

	if response.StatusCode != wantStatus {
		t.Fatalf("start response status = %d, want %d", response.StatusCode, wantStatus)
	}

	stop()

	stopped = true

	return output.String(), startErr
}

func assertProcessStartLog(t *testing.T, output string, path string) {
	t.Helper()

	if !strings.HasSuffix(output, "\n") {
		t.Fatalf("start log = %q, want one newline-terminated line", output)
	}

	line := strings.TrimSuffix(output, "\n")

	if strings.Contains(line, "\n") {
		t.Fatalf("start log has multiple lines: %q", output)
	}

	prefix := "mndw-lua: start " + path + " "

	if !strings.HasPrefix(line, prefix) {
		t.Fatalf("start log = %q, want prefix %q", line, prefix)
	}

	duration := strings.TrimPrefix(line, prefix)

	if !strings.HasSuffix(duration, "us") {
		t.Fatalf("start duration = %q, want microseconds", duration)
	}

	microseconds, err := strconv.ParseInt(strings.TrimSuffix(duration, "us"), 10, 64)
	if err != nil || microseconds < 0 {
		t.Fatalf("start duration = %q, want nonnegative integer microseconds", duration)
	}
}

func TestProcessStartLinesExitWithUnterminatedLine(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", "printf 'a\\nb'"}}, Config{}, func(host *Host, handle Handle) {
		if !host.ReadLine(handle) {
			t.Error("initial ReadLine returned false")
		}
	}, func(host *Host, event Event) {
		if event.Kind == EventProcessLine {
			host.ReadLine(event.Handle)
		}

		if event.Kind == EventProcessEnd {
			host.Wait(event.Handle)
		}
	})

	defer harness.stop()

	<-harness.started

	first := nextProcessEvent(t, harness.events)

	if first.Kind != EventProcessLine || first.Line != "a" {
		t.Fatalf("first output event = %#v", first)
	}

	second := nextProcessEvent(t, harness.events)

	if second.Kind != EventProcessLine || second.Line != "b" {
		t.Fatalf("second output event = %#v", second)
	}

	end := nextProcessEvent(t, harness.events)

	if end.Kind != EventProcessEnd {
		t.Fatalf("end event = %#v, want output end before exit", end)
	}

	exited := nextProcessEvent(t, harness.events)

	if exited.Kind != EventProcessExited || exited.ExitCode != 0 || exited.Signal != 0 || exited.Dropped != 0 {
		t.Fatalf("exit event = %#v", exited)
	}
}

func TestProcessDropsLongLineAndDeliversUnterminatedLine(t *testing.T) {
	if _, err := exec.LookPath("awk"); err != nil {
		t.Skip("awk is unavailable")
	}

	harness := startProcessHarness(t, ProcessSpec{Path: "awk", Args: []string{"BEGIN { for (i=0; i<65537; i++) printf \"x\"; print \"\"; print \"valid\"; printf \"unfinished\" }"}}, Config{}, func(host *Host, handle Handle) {
		host.ReadLine(handle)
	}, func(host *Host, event Event) {
		switch event.Kind {
		case EventProcessLine:
			host.ReadLine(event.Handle)
		case EventProcessEnd:
			host.Wait(event.Handle)
		}
	})

	defer harness.stop()

	<-harness.started

	if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessLine || got.Line != "valid" {
		t.Fatalf("line event = %#v, want valid line after dropping long line", got)
	}

	if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessLine || got.Line != "unfinished" {
		t.Fatalf("line event = %#v, want unterminated final line", got)
	}

	if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessEnd {
		t.Fatalf("end event = %#v", got)
	}

	if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessExited || got.ExitCode != 0 || got.Dropped != 1 {
		t.Fatalf("exit event = %#v", got)
	}
}

func TestProcessSpecDiscardsStdout(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", "printf 'hidden\\n'"}, Stdout: processStdoutDiscard}, Config{}, func(host *Host, handle Handle) {
		if host.ReadLine(handle) {
			t.Error("ReadLine accepted a process with discarded stdout")
		}

		host.Wait(handle)
	}, func(_ *Host, event Event) {
		if event.Kind == EventProcessLine {
			t.Errorf("discarded stdout produced a line event: %#v", event)
		}
	})

	defer harness.stop()

	<-harness.started

	for {
		event := nextProcessEvent(t, harness.events)

		if event.Kind == EventProcessExited {
			if event.ExitCode != 0 || event.Reason != ProcessReasonExit {
				t.Fatalf("discarded stdout exit = %#v", event)
			}

			return
		}
	}
}

func TestProcessStderrTailIsBounded(t *testing.T) {
	if _, err := exec.LookPath("head"); err != nil {
		t.Skip("head is unavailable")
	}

	harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", "head -c 1048576 /dev/zero >&2 && printf 'done\\n'"}}, Config{}, func(host *Host, handle Handle) {
		host.ReadLine(handle)
	}, func(host *Host, event Event) {
		if event.Kind == EventProcessLine {
			host.ReadLine(event.Handle)
		}

		if event.Kind == EventProcessEnd {
			host.Wait(event.Handle)
		}
	})

	defer harness.stop()

	<-harness.started

	if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessLine || got.Line != "done" {
		t.Fatalf("line event = %#v", got)
	}

	if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessEnd {
		t.Fatalf("end event = %#v", got)
	}

	exited := nextProcessEvent(t, harness.events)

	if exited.Kind != EventProcessExited || exited.ExitCode != 0 || len(exited.Stderr) != stderrTailSize || strings.Trim(string(exited.Stderr), "\x00") != "" {
		t.Fatalf("exit event stderr tail is invalid: kind=%d code=%d len=%d", exited.Kind, exited.ExitCode, len(exited.Stderr))
	}
}

func TestKillReturnsFalseAfterChildExitBeforeWait(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	processPID := make(chan int, 1)
	harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", "exit 0"}}, Config{}, func(host *Host, handle Handle) {
		process := host.process(handle)

		if process == nil || process.process == nil {
			t.Error("started process was missing from the host")

			return
		}

		processPID <- process.process.PID()
	}, nil)

	defer harness.stop()

	pid := <-processPID

	assertProcessGone(t, pid)

	if harness.action(t, "kill") {
		t.Fatal("Kill returned true after the child exited but before Wait")
	}

	if !harness.action(t, "wait") {
		t.Fatal("Wait rejected a live process handle after child exit")
	}

	if event := nextProcessEvent(t, harness.events); event.Kind != EventProcessEnd {
		t.Fatalf("output end event = %#v", event)
	}

	if event := nextProcessEvent(t, harness.events); event.Kind != EventProcessExited || event.ExitCode != 0 {
		t.Fatalf("exit event = %#v", event)
	}
}

func TestMissingProcessDoesNotCreateHandle(t *testing.T) {
	startError := make(chan error, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error { return host.Route(http.MethodGet, "/run", 1, RouteOptions{}) }
	guest.request = func(_ int, request Handle) {
		handle, err := guest.host.StartProcess(ProcessSpec{Path: "/missing/lua-core-process"})
		startError <- err

		if handle != 0 {
			t.Errorf("missing process handle = %d, want zero", handle)
		}

		guest.host.Respond(request, Response{Status: http.StatusNotFound})
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	response, err := client.Get("http://unix/run")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusNotFound {
		t.Fatalf("missing process status = %d", response.StatusCode)
	}

	if err := <-startError; err == nil {
		t.Fatal("StartProcess error = nil")
	}
}

func TestKillReportsSignalAndStaleOperations(t *testing.T) {
	harness := startProcessHarness(t, ProcessSpec{Path: "sleep", Args: []string{"10"}}, Config{}, func(host *Host, handle Handle) {
		host.Wait(handle)
	}, nil)

	defer harness.stop()

	handle := <-harness.started

	if !harness.action(t, "kill") {
		t.Fatal("Kill on running process returned false")
	}

	end := nextProcessEvent(t, harness.events)

	if end.Kind != EventProcessEnd {
		t.Fatalf("output end event = %#v", end)
	}

	exited := nextProcessEvent(t, harness.events)

	if exited.Kind != EventProcessExited || exited.Signal != 9 {
		t.Fatalf("exit after Kill = %#v, want signal 9", exited)
	}

	if harness.action(t, "kill") || harness.action(t, "read") || harness.action(t, "wait") {
		t.Fatal("operation on an exited process returned true")
	}

	if harness.client == nil || handle == 0 {
		t.Fatal("process handle was not allocated")
	}
}

func TestStopZeroGraceSendsKillToTermTrappingChild(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	stopResult := make(chan bool, 1)
	harness := startProcessHarness(t, ProcessSpec{
		Path: "sh", Args: []string{"-c", "trap '' TERM; printf 'ready\\n'; exec sleep 30"},
	}, Config{}, func(host *Host, handle Handle) {
		if !host.ReadLine(handle) {
			t.Error("ReadLine returned false before the child was ready")
		}
	}, func(host *Host, event Event) {
		if event.Kind == EventProcessLine {
			if event.Line != "ready" {
				t.Errorf("ready line = %q", event.Line)
			}

			stopResult <- host.StopProcess(event.Handle, 0)
		}
	})

	defer harness.stop()

	<-harness.started

	if !<-stopResult {
		t.Fatal("StopProcess(0) returned false")
	}

	for {
		event := nextProcessEvent(t, harness.events)

		if event.Kind != EventProcessExited {
			continue
		}

		if event.Signal != 9 || event.Reason != ProcessReasonCanceled {
			t.Fatalf("StopProcess(0) exit = %#v, want KILL and canceled", event)
		}

		return
	}
}

func TestProcessExitReportsDroppedOutputLines(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	harness := startProcessHarness(t, ProcessSpec{
		Path: "sh", Args: []string{"-c", "printf '%0200d' 1"}, MaxLineBytes: 128,
	}, Config{}, nil, nil)

	defer harness.stop()

	<-harness.started

	if !harness.action(t, "read") {
		t.Fatal("ReadLine returned false for a live process")
	}

	if event := nextProcessEvent(t, harness.events); event.Kind != EventProcessEnd {
		t.Fatalf("output event = %#v, want EOF after dropping oversized final line", event)
	}

	if !harness.action(t, "wait") {
		t.Fatal("Wait returned false")
	}

	for {
		event := nextProcessEvent(t, harness.events)

		if event.Kind != EventProcessExited {
			continue
		}

		if event.Dropped != 1 {
			t.Fatalf("exit dropped lines = %d, want 1", event.Dropped)
		}

		return
	}
}

func TestProcessEndArrivesBeforeExitWhenDescendantHoldsStdout(t *testing.T) {
	harness := startProcessHarness(t, ProcessSpec{Path: os.Args[0], Args: []string{"-test.run=^TestProcessPipeChildHelper$"}, Env: []string{"CORE_PROCESS_PIPE_MODE=parent"}}, Config{}, func(host *Host, handle Handle) {
		host.Wait(handle)
	}, nil)

	defer harness.stop()

	<-harness.started

	if event := nextProcessEvent(t, harness.events); event.Kind != EventProcessEnd {
		t.Fatalf("output end event = %#v, want before process exit", event)
	}

	if event := nextProcessEvent(t, harness.events); event.Kind != EventProcessExited || event.ExitCode != 0 {
		t.Fatalf("exit event = %#v", event)
	}
}

func TestProcessPipeChildHelper(t *testing.T) {
	switch os.Getenv("CORE_PROCESS_PIPE_MODE") {
	case "parent":
		command := exec.Command(os.Args[0], "-test.run=^TestProcessPipeChildHelper$")
		command.Env = []string{"CORE_PROCESS_PIPE_MODE=holder"}
		command.Stdout = os.Stdout
		stderr, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}

		defer stderr.Close()

		command.Stderr = stderr

		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
	case "holder":
		timer := time.NewTimer(250 * time.Millisecond)

		<-timer.C
	}
}

func TestWaitDrainsUnconsumedOutputAndBackpressure(t *testing.T) {
	t.Run("wait without reading", func(t *testing.T) {
		harness := startProcessHarness(t, ProcessSpec{Path: "head", Args: []string{"-c", "1048576", "/dev/zero"}}, Config{}, func(host *Host, handle Handle) {
			host.Wait(handle)
		}, nil)

		defer harness.stop()

		<-harness.started

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessEnd {
			t.Fatalf("end event = %#v", got)
		}

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessExited || got.ExitCode != 0 {
			t.Fatalf("exit event = %#v", got)
		}
	})

	t.Run("wait with one line held", func(t *testing.T) {
		harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", "printf 'first\\n'; head -c 1048576 /dev/zero"}}, Config{}, func(host *Host, handle Handle) {
			host.ReadLine(handle)
		}, nil)

		defer harness.stop()

		<-harness.started

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessLine || got.Line != "first" {
			t.Fatalf("first line event = %#v", got)
		}

		if !harness.action(t, "wait") {
			t.Fatal("Wait with a held line returned false")
		}

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessEnd {
			t.Fatalf("end event = %#v", got)
		}

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessExited || got.ExitCode != 0 {
			t.Fatalf("exit event = %#v", got)
		}
	})

	t.Run("reader stops after one line", func(t *testing.T) {
		command := "i=0; while [ $i -lt 10000 ]; do printf '12345678\\n'; i=$((i+1)); done"
		harness := startProcessHarness(t, ProcessSpec{Path: "sh", Args: []string{"-c", command}}, Config{}, func(host *Host, handle Handle) {
			host.ReadLine(handle)
		}, nil)

		defer harness.stop()

		<-harness.started

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessLine {
			t.Fatalf("first line event = %#v", got)
		}

		select {
		case event := <-harness.events:
			t.Fatalf("reader read ahead without another request: %#v", event)
		case <-time.After(40 * time.Millisecond):
		}

		if !harness.action(t, "wait") {
			t.Fatal("Wait returned false")
		}

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessEnd {
			t.Fatalf("end event = %#v", got)
		}

		if got := nextProcessEvent(t, harness.events); got.Kind != EventProcessExited || got.ExitCode != 0 {
			t.Fatalf("exit event = %#v", got)
		}
	})
}

func TestOutputBufferedAtExitIsNotLostAfterLoopPause(t *testing.T) {
	if _, err := exec.LookPath("seq"); err != nil {
		t.Skip("seq is unavailable")
	}

	release := make(chan struct{})
	first := make(chan struct{}, 1)
	var releaseOnce sync.Once
	lines := 0
	harness := startProcessHarness(t, ProcessSpec{Path: "seq", Args: []string{"1", "100"}}, Config{}, func(host *Host, handle Handle) {
		host.ReadLine(handle)
	}, func(host *Host, event Event) {
		if event.Kind == EventProcessLine {
			lines++

			if lines == 1 {
				first <- struct{}{}

				<-release
			}

			host.ReadLine(event.Handle)
		}

		if event.Kind == EventProcessEnd {
			host.Wait(event.Handle)
		}
	})

	defer func() {
		releaseOnce.Do(func() { close(release) })
		harness.stop()
	}()

	<-harness.started
	<-first

	timer := time.NewTimer(600 * time.Millisecond)

	<-timer.C
	releaseOnce.Do(func() { close(release) })

	for {
		event := nextProcessEvent(t, harness.events)

		if event.Kind == EventProcessExited {
			if event.ExitCode != 0 || lines != 100 {
				t.Fatalf("exit event=%#v, lines delivered=%d", event, lines)
			}

			break
		}
	}
}

func TestProcessSpecRejectsEmptyPath(t *testing.T) {
	host := &Host{}

	if _, err := host.StartProcess(ProcessSpec{}); err == nil {
		t.Fatal("StartProcess with empty path returned nil error")
	}
}

func TestStartErrorsAreTyped(t *testing.T) {
	missingPath := filepath.Join(t.TempDir(), "missing")
	deniedPath := filepath.Join(t.TempDir(), "not-executable")

	if err := os.WriteFile(deniedPath, []byte("#!/bin/sh\nexit 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name string
		path string
		code ErrorCode
	}{
		{name: "not found", path: missingPath, code: ErrorNotFound},
		{name: "permission", path: deniedPath, code: ErrorPermission},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			host := &Host{config: processDefaults(Config{}), processes: make(map[Handle]*managedProcess)}

			if _, err := host.StartProcess(ProcessSpec{Path: test.path}); !isProcessError(err, test.code) {
				t.Fatalf("StartProcess error = %v, want %s", err, test.code)
			}
		})
	}
}

type refusingRunner struct{ err error }

func (refusing refusingRunner) Start(runner.Program) (runner.Process, error) {
	return nil, refusing.err
}

func TestRunnerLimitIsALimitError(t *testing.T) {
	refused := fmt.Errorf("nine runs: %w", runner.ErrLimit)
	host := &Host{config: processDefaults(Config{ProcessRunner: refusingRunner{err: refused}}), processes: make(map[Handle]*managedProcess)}

	if _, err := host.StartProcess(ProcessSpec{Path: "traceroute"}); !isProcessError(err, ErrorLimit) || !strings.Contains(err.Error(), "nine runs") {
		t.Fatalf("StartProcess error = %v, want a limit error that keeps the runner's message", err)
	}

	if _, err := host.Capture(context.Background(), CaptureSpec{ProcessSpec: ProcessSpec{Path: "traceroute"}, Timeout: time.Second}); !isProcessError(err, ErrorLimit) {
		t.Fatalf("Capture error = %v, want a limit error", err)
	}
}
