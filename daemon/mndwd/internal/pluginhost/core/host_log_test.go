package core

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type hostLogWriter func([]byte) (int, error)

func (writer hostLogWriter) Write(value []byte) (int, error) {
	return writer(value)
}

func TestHostLogGoesToItsWriter(t *testing.T) {
	writes := make(chan string, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		host.Log("host diagnostic")

		return nil
	}
	_, stop := startTestHost(t, Config{LogWriter: hostLogWriter(func(value []byte) (int, error) {
		writes <- string(value)

		return len(value), nil
	})}, guest)

	defer stop()

	select {
	case got := <-writes:
		if got != "host diagnostic\n" {
			t.Fatalf("host log = %q, want newline-terminated diagnostic", got)
		}
	case <-time.After(time.Second):
		t.Fatal("host log was not written")
	}
}

func TestRunSerializesAndDrainsLogs(t *testing.T) {
	var output bytes.Buffer
	const processCount = 8
	const queuedMessages = 16
	hostReady := make(chan *Host, 1)
	guest := &testGuest{}
	guest.load = func(host *Host) error {
		hostReady <- host

		return host.Route(http.MethodGet, "/start", 1, RouteOptions{})
	}
	guest.request = func(_ int, request Handle) {
		for index := 0; index < queuedMessages; index++ {
			hostMessage := fmt.Sprintf("queued diagnostic %02d %s", index, strings.Repeat("x", 64<<10))

			guest.host.Log(hostMessage)

			if index < processCount {
				_, err := guest.host.StartProcess(ProcessSpec{
					Path: os.Args[0],
					Args: []string{"-test.run=^TestProcessPipeChildHelper$"},
					Env:  []string{"CORE_PROCESS_PIPE_MODE=none"},
				})
				if err != nil {
					t.Errorf("StartProcess: %v", err)
				}
			}
		}

		guest.host.Respond(request, Response{Status: http.StatusAccepted})
	}
	client, stop := startTestHost(t, Config{LogWriter: &output, LogProcessStarts: true}, guest)
	host := <-hostReady

	response, err := client.Get("http://unix/start")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("start response = %d, want 202", response.StatusCode)
	}

	host.Log("queued before shutdown")
	stop()

	got := output.String()

	if count := strings.Count(got, "queued diagnostic "); count != queuedMessages {
		t.Fatalf("queued diagnostic count = %d, want %d", count, queuedMessages)
	}

	if count := strings.Count(got, "mndw-lua: start "); count != processCount {
		t.Fatalf("process start log count = %d, want %d", count, processCount)
	}

	if !strings.Contains(got, "queued before shutdown\n") {
		t.Fatalf("shutdown log was not drained: %q", got[len(got)-min(len(got), 128):])
	}

	host.Log("after Run returned")

	if after := output.String(); after != got {
		t.Fatalf("log writer wrote after Run returned: appended %q", after[len(got):])
	}
}

type blockingLogWriter struct {
	buffer  bytes.Buffer
	started chan struct{}
	release chan struct{}
	once    sync.Once
}

func (writer *blockingLogWriter) Write(value []byte) (int, error) {
	writer.once.Do(func() { close(writer.started) })
	<-writer.release

	return writer.buffer.Write(value)
}

func TestRunWaitsForLogWriter(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	writer := &blockingLogWriter{started: make(chan struct{}), release: make(chan struct{})}

	t.Cleanup(func() {
		select {
		case <-writer.release:
		default:
			close(writer.release)
		}
	})

	guest := &testGuest{}
	guest.load = func(host *Host) error {
		host.Log("blocked diagnostic")

		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())

	t.Cleanup(cancel)

	runDone := make(chan error, 1)

	go func() {
		runDone <- Run(ctx, Config{SocketPath: socketPath, LogWriter: writer}, guest)
	}()

	waitForSocket(t, socketPath)

	select {
	case <-writer.started:
	case <-time.After(time.Second):
		t.Fatal("log writer was not called")
	}

	cancel()

	select {
	case err := <-runDone:
		t.Fatalf("Run returned while a log write was still in progress: %v", err)
	case <-time.After(25 * time.Millisecond):
	}

	close(writer.release)

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("Run() error = %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Run did not return after the log writer completed")
	}

	if got := writer.buffer.String(); got != "blocked diagnostic\n" {
		t.Fatalf("logged output = %q, want queued diagnostic", got)
	}
}
