package run

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testStopWait = 50 * time.Millisecond

func shortDir(t *testing.T) string {
	t.Helper()

	dir, err := os.MkdirTemp("", "mws-")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	return dir
}

// runWith calls run and returns the exit code and what it wrote to stderr.
func runWith(ctx context.Context, args []string, opts options) (int, string) {
	var stderr bytes.Buffer

	code := run(ctx, args, func(string) string { return "" }, &stderr, opts)

	return code, stderr.String()
}

func requireOneLine(t *testing.T, stderr string) {
	t.Helper()

	if strings.Count(stderr, "\n") != 1 || !strings.HasSuffix(stderr, "\n") || strings.Contains(stderr, "goroutine") {
		t.Fatalf("stderr = %q, want exactly one line", stderr)
	}
}

func TestMainConfigErrorWritesOneLineAndReturns1(t *testing.T) {
	code, stderr := runWith(context.Background(), []string{"--io-timeout=0"}, options{})

	if code != 1 {
		t.Fatalf("code = %d, want 1", code)
	}

	requireOneLine(t, stderr)
}

func TestMainMissingSocketWritesOneLineAndReturns1(t *testing.T) {
	t.Setenv("MNDW_BACKEND_SOCKET", "")

	code, stderr := runWith(context.Background(), nil, options{})

	if code != 1 {
		t.Fatalf("code = %d, want 1", code)
	}

	requireOneLine(t, stderr)
}

func TestMainServeErrorWritesOneLineAndReturns1(t *testing.T) {
	// A regular file as the socket's parent makes the server fail to create its directory.
	blocker := filepath.Join(shortDir(t), "file")

	if err := os.WriteFile(blocker, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("MNDW_BACKEND_SOCKET", filepath.Join(blocker, "backend.sock"))

	code, stderr := runWith(context.Background(), nil, options{
		runService: func(ctx context.Context) { <-ctx.Done() },
		stopWait:   testStopWait,
	})

	if code != 1 {
		t.Fatalf("code = %d, want 1", code)
	}

	requireOneLine(t, stderr)
}

func TestMainWaitsForServiceRunAfterStop(t *testing.T) {
	t.Setenv("MNDW_BACKEND_SOCKET", filepath.Join(shortDir(t), "backend.sock"))

	started := make(chan struct{})
	release := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	cancel()

	result := make(chan int, 1)

	go func() {
		code, _ := runWith(ctx, nil, options{
			runService: func(context.Context) {
				close(started)
				<-release
			},
			stopWait: time.Minute,
		})
		result <- code
	}()

	<-started

	select {
	case code := <-result:
		t.Fatalf("run returned %d while the service loop was still running", code)
	case <-time.After(testStopWait):
	}

	close(release)

	if code := <-result; code != 0 {
		t.Fatalf("code = %d, want 0", code)
	}
}

func TestMainWaitsForServiceRunWhenServerFails(t *testing.T) {
	blocker := filepath.Join(shortDir(t), "file")

	if err := os.WriteFile(blocker, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv("MNDW_BACKEND_SOCKET", filepath.Join(blocker, "backend.sock"))

	release := make(chan struct{})
	canceled := make(chan struct{})
	result := make(chan int, 1)

	go func() {
		code, _ := runWith(context.Background(), nil, options{
			runService: func(ctx context.Context) {
				<-ctx.Done()
				close(canceled)
				<-release
			},
			stopWait: time.Minute,
		})
		result <- code
	}()

	<-canceled

	select {
	case code := <-result:
		t.Fatalf("run returned %d while the service loop was still running", code)
	case <-time.After(testStopWait):
	}

	close(release)

	if code := <-result; code != 1 {
		t.Fatalf("code = %d, want 1", code)
	}
}

func TestMainBoundsServiceRunWait(t *testing.T) {
	t.Setenv("MNDW_BACKEND_SOCKET", filepath.Join(shortDir(t), "backend.sock"))

	ctx, cancel := context.WithCancel(context.Background())

	cancel()

	never := make(chan struct{})

	t.Cleanup(func() { close(never) })

	code, stderr := runWith(ctx, nil, options{
		runService: func(context.Context) { <-never },
		stopWait:   testStopWait,
	})

	if code != 1 {
		t.Fatalf("code = %d, want 1", code)
	}

	requireOneLine(t, stderr)
}
