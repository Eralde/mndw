//go:build unix

package guest

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/frame"
)

var testGuestBinary string

func TestMain(m *testing.M) {
	tempDir, err := os.MkdirTemp("", "mndw-guest-test")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}

	testGuestBinary = filepath.Join(tempDir, "testguest")
	command := exec.Command("go", "build", "-p", "2", "-o", testGuestBinary, "./testguest")
	command.Env = os.Environ()
	output, err := command.CombinedOutput()
	if err != nil {
		fmt.Fprintf(os.Stderr, "build testguest: %v\n%s", err, output)

		_ = os.RemoveAll(tempDir)

		os.Exit(2)
	}

	status := m.Run()
	_ = os.RemoveAll(tempDir)

	os.Exit(status)
}

func TestGuestSeesEndOfFileWhenHostCloses(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "eof")
	connection := startScriptedGuest(t, map[string]any{
		"eofMarkerFile": marker,
		"exitAfterMs":   2500,
	})

	if err := connection.Close(); err != nil {
		t.Fatal(err)
	}

	if !waitForFile(marker, time.Second) {
		t.Fatal("guest did not report EOF after the host closed its socket")
	}
}

func TestGuestHoldsOnlyDescriptorThree(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("/proc/self/fd is available on Linux")
	}

	report := filepath.Join(t.TempDir(), "fds")
	_ = startScriptedGuest(t, map[string]any{
		"fdReportFile": report,
		"exitAfterMs":  2500,
	})
	data, err := os.ReadFile(report)
	if err != nil {
		t.Fatal(err)
	}

	if got := strings.TrimSpace(string(data)); got != "3" {
		t.Fatalf("guest socket descriptors = %q, want only descriptor 3", got)
	}
}

func TestBlockedWriteKillsGuest(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	if _, err := exec.LookPath("sleep"); err != nil {
		t.Skip("sleep is unavailable")
	}

	hostConnection, peerConnection := net.Pipe()

	defer peerConnection.Close()

	guest := New(Config{WriteTimeout: 25 * time.Millisecond})
	guest.connection = hostConnection
	guest.waitDone = make(chan struct{})
	command := exec.Command("sh", "-c", "exec sleep 30")

	if err := command.Start(); err != nil {
		t.Fatal(err)
	}

	guest.command = command

	go func() {
		_ = command.Wait()

		close(guest.waitDone)
	}()

	failed := make(chan error, 1)

	guest.SetFailureHandler(func(err error) { failed <- err })

	guest.writer = guest.newProtocolWriter(hostConnection)

	t.Cleanup(func() { _ = guest.Close() })

	writeDone := make(chan error, 1)

	go func() {
		writeDone <- guest.writer.writeControl(makeFrame("call", map[string]any{"id": 1, "op": "http.request"}, nil))
	}()

	select {
	case err := <-failed:
		if err == nil {
			t.Fatal("blocked protocol write failed without a cause")
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("blocked protocol write did not fail within its configured deadline")
	}

	select {
	case <-guest.waitDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("guest process survived a blocked host write")
	}
}

func startScriptedGuest(t *testing.T, behavior map[string]any) net.Conn {
	t.Helper()

	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "guest.json")
	script, err := json.Marshal(behavior)
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(scriptPath, script, 0o600); err != nil {
		t.Fatal(err)
	}

	connection, command, err := startGuestProcess(testGuestBinary, []string{scriptPath}, io.Discard, New(Config{}).childEnvironment(), "")
	if err != nil {
		t.Fatalf("start test guest: %v", err)
	}

	waitDone := make(chan error, 1)

	go func() { waitDone <- command.Wait() }()

	t.Cleanup(func() {
		_ = connection.Close()

		select {
		case err := <-waitDone:
			if err != nil {
				t.Errorf("test guest exited: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Error("test guest did not exit by itself within five seconds")
		}
	})

	if err := connection.SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	hello, err := frame.EncodeFrame(New(Config{}).helloFrame())
	if err != nil {
		t.Fatal(err)
	}

	if written, err := connection.Write(hello); err != nil || written != len(hello) {
		t.Fatalf("send hello: wrote %d of %d bytes: %v", written, len(hello), err)
	}

	if behavior["noReady"] != true {
		ready, err := frame.DecodeFrame(connection)
		if err != nil {
			t.Fatalf("read ready: %v", err)
		}

		if messageType(ready) != "ready" {
			t.Fatalf("first guest frame = %q, want ready", messageType(ready))
		}
	}

	if err := connection.SetDeadline(time.Time{}); err != nil {
		t.Fatal(err)
	}

	return connection
}

func waitForFile(path string, timeout time.Duration) bool {
	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(5 * time.Millisecond)

	defer ticker.Stop()

	for {
		if _, err := os.Stat(path); err == nil {
			return true
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			return false
		}
	}
}
