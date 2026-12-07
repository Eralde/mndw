//go:build unix

package run

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/pluginhost/control"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/shared"
)

const sharedHostHelperEnv = "MNDW_SHARED_HOST_HELPER"
const sharedHostFDProbeEnv = "MNDW_SHARED_HOST_FD_PROBE_HELPER"
const sharedHostProbeModeEnv = "MNDW_SHARED_HOST_PROBE_FD"
const sharedHostLimitReadFailureEnv = "MNDW_SHARED_HOST_LIMIT_READ_FAILURE"

func TestSharedHostHelperProcess(t *testing.T) {
	if os.Getenv(sharedHostHelperEnv) != "1" {
		return
	}

	if os.Getenv(sharedHostProbeModeEnv) == "1" {
		os.Exit(sharedMain(nil, os.LookupEnv, os.Stderr, getDescriptorLimit, verifyControlDescriptorCloseOnExec))
	}

	getLimit := getDescriptorLimit

	if os.Getenv(sharedHostLimitReadFailureEnv) == "1" {
		getLimit = func(*syscall.Rlimit) error { return errors.New("injected descriptor limit read failure") }
	}

	os.Exit(sharedMain(nil, os.LookupEnv, os.Stderr, getLimit, nil))
}

func TestSharedHostFDProbeProcess(t *testing.T) {
	if os.Getenv(sharedHostFDProbeEnv) != "1" {
		return
	}

	_, err := syscall.GetsockoptInt(3, syscall.SOL_SOCKET, syscall.SO_TYPE)
	if err == nil {
		os.Exit(1)
	}

	if !errors.Is(err, syscall.EBADF) && !errors.Is(err, syscall.ENOTSOCK) {
		os.Exit(2)
	}

	os.Exit(0)
}

func verifyControlDescriptorCloseOnExec() error {
	command := exec.Command(os.Args[0], "-test.run=^TestSharedHostFDProbeProcess$")
	command.Env = []string{sharedHostFDProbeEnv + "=1"}
	command.Stdout = io.Discard
	command.Stderr = io.Discard

	return command.Run()
}

type sharedHostHarness struct {
	command             *exec.Cmd
	control             *control.Conn
	conn                net.Conn
	controlSocketTarget string
	stderr              *bytes.Buffer
	done                chan struct{}
	waitErr             error
}

func startSharedHostProcess(t *testing.T, extraEnv map[string]string) *sharedHostHarness {
	t.Helper()

	syscall.ForkLock.RLock()

	descriptors, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.CloseOnExec(descriptors[0])
		syscall.CloseOnExec(descriptors[1])
	}

	syscall.ForkLock.RUnlock()

	if err != nil {
		t.Fatalf("create control socket pair: %v", err)
	}

	parentFile := os.NewFile(uintptr(descriptors[0]), "shared-host-parent")
	childFile := os.NewFile(uintptr(descriptors[1]), "shared-host-child")
	controlSocketTarget, _ := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", childFile.Fd()))
	parentConn, err := net.FileConn(parentFile)
	_ = parentFile.Close()

	if err != nil {
		_ = childFile.Close()

		t.Fatalf("open parent control connection: %v", err)
	}

	command := exec.Command(os.Args[0], "-test.run=^TestSharedHostHelperProcess$")
	command.ExtraFiles = []*os.File{childFile}
	command.Stdout = io.Discard
	stderr := &bytes.Buffer{}
	command.Stderr = stderr
	command.Env = sharedHostEnvironment(extraEnv)

	if err := command.Start(); err != nil {
		_ = childFile.Close()
		_ = parentConn.Close()

		t.Fatalf("start shared host helper: %v", err)
	}

	_ = childFile.Close()
	harness := &sharedHostHarness{
		command:             command,
		control:             control.NewConn(parentConn),
		conn:                parentConn,
		controlSocketTarget: controlSocketTarget,
		stderr:              stderr,
		done:                make(chan struct{}),
	}

	go func() {
		harness.waitErr = command.Wait()

		close(harness.done)
	}()

	t.Cleanup(func() {
		_ = harness.conn.Close()

		select {
		case <-harness.done:
		case <-time.After(5 * time.Second):
			_ = harness.command.Process.Kill()

			<-harness.done
		}
	})

	return harness
}

func sharedHostEnvironment(extra map[string]string) []string {
	blocked := map[string]bool{sharedHostHelperEnv: true, control.RemoteRunnerEnv: true}
	values := make([]string, 0, len(os.Environ())+len(extra)+1)

	for _, entry := range os.Environ() {
		name, _, ok := strings.Cut(entry, "=")

		if !ok || blocked[name] {
			continue
		}

		values = append(values, entry)
	}

	values = append(values, sharedHostHelperEnv+"=1")

	for name, value := range extra {
		values = append(values, name+"="+value)
	}

	return values
}

func (harness *sharedHostHarness) handshake(t *testing.T) {
	t.Helper()

	if err := harness.conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}

	if err := harness.control.ExpectHello(); err != nil {
		t.Fatalf("shared host hello: %v", err)
	}

	if err := harness.control.Send(control.Hello{Version: control.Version}); err != nil {
		t.Fatalf("send daemon hello: %v", err)
	}

	if err := harness.conn.SetDeadline(time.Time{}); err != nil {
		t.Fatal(err)
	}
}

func (harness *sharedHostHarness) receive(t *testing.T) control.Message {
	t.Helper()

	if err := harness.conn.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		t.Fatal(err)
	}

	message, err := harness.control.Receive()
	if err != nil {
		t.Fatalf("receive shared-host message: %v", err)
	}

	if err := harness.conn.SetReadDeadline(time.Time{}); err != nil {
		t.Fatal(err)
	}

	return message
}

func (harness *sharedHostHarness) wait(t *testing.T, timeout time.Duration) error {
	t.Helper()

	select {
	case <-harness.done:
		return harness.waitErr
	case <-time.After(timeout):
		t.Fatal("shared host did not exit in time")
	}

	return nil
}

func TestSharedHostServesTwoRealTenants(t *testing.T) {
	root := shortRunDir(t)
	firstScript := writeGuestScript(t, root, map[string]any{"pidFile": root + "/first.pid"})
	secondScript := writeGuestScript(t, root, map[string]any{"pidFile": root + "/second.pid"})
	first := newTenantLoad(t, "first.shared", root, firstScript, `{}`, nil)
	second := newTenantLoad(t, "second.shared", root, secondScript, `{}`, nil)
	harness := startSharedHostProcess(t, nil)

	harness.handshake(t)

	if err := harness.control.Send(first); err != nil {
		t.Fatal(err)
	}

	if err := harness.control.Send(second); err != nil {
		t.Fatal(err)
	}

	loaded := map[string]control.Loaded{}

	for len(loaded) < 2 {
		message, ok := harness.receive(t).(control.Loaded)

		if !ok {
			t.Fatalf("load response = %T, want control.Loaded", message)
		}

		if message.Reason != "" || message.Pid <= 1 {
			t.Fatalf("load response = %+v, want a ready guest", message)
		}

		loaded[message.Plugin] = message
	}

	if loaded[first.Plugin].Pid == loaded[second.Plugin].Pid {
		t.Fatalf("both tenants reported pid %d", loaded[first.Plugin].Pid)
	}

	if err := harness.control.Send(control.Unload{Plugin: first.Plugin}); err != nil {
		t.Fatal(err)
	}

	if err := harness.control.Send(control.Unload{Plugin: second.Plugin}); err != nil {
		t.Fatal(err)
	}

	exited := map[string]bool{}

	for len(exited) < 2 {
		message, ok := harness.receive(t).(control.Exited)

		if !ok {
			t.Fatalf("unload response = %T, want control.Exited", message)
		}

		if message.Code != 0 || message.Signal != "" {
			t.Errorf("tenant %s exited as (%d, %q), want (0, empty)", message.Plugin, message.Code, message.Signal)
		}

		exited[message.Plugin] = true
	}

	_ = harness.conn.Close()

	if err := harness.wait(t, 5*time.Second); err != nil {
		t.Fatalf("shared host exit error: %v; stderr %q", err, harness.stderr.String())
	}
}

func TestSharedHostUnloadKillsDetachedGroupMemberWithinOneSecond(t *testing.T) {
	root := shortRunDir(t)
	eventPath := filepath.Join(root, "events.jsonl")
	childPIDPath := filepath.Join(root, "child.pid")
	scriptPath := writeGuestScript(t, root, map[string]any{
		"eventFile": eventPath, "startProcess": true, "processPath": "/bin/sh",
		"processCommand": fmt.Sprintf("sleep 30 & echo $! > %q", childPIDPath),
	})
	load := newTenantLoad(t, "detached.shared", root, scriptPath, `{"capabilities":["exec:*"],"hostServices":{"process":1}}`, nil)
	harness := startSharedHostProcess(t, nil)

	harness.handshake(t)

	if err := harness.control.Send(load); err != nil {
		t.Fatal(err)
	}

	loaded, ok := harness.receive(t).(control.Loaded)

	if !ok || loaded.Reason != "" || loaded.Pid <= 1 {
		t.Fatalf("load response = %#v, want successful load with pid > 1", loaded)
	}

	waitForTestEventCount(t, eventPath, `"type":"process.start"`, 1)

	processPID := processPIDFromEvents(t, eventPath)
	childPID := waitPIDFile(t, childPIDPath)

	t.Cleanup(func() { _ = syscall.Kill(childPID, syscall.SIGKILL) })
	waitForPIDGone(t, processPID)
	waitForTestEventCount(t, eventPath, `"type":"close"`, 1)

	if err := syscall.Kill(childPID, 0); err != nil {
		t.Fatalf("background sleep %d exited before tenant shutdown: %v", childPID, err)
	}

	started := time.Now()

	if err := harness.control.Send(control.Unload{Plugin: load.Plugin}); err != nil {
		t.Fatal(err)
	}

	exited, ok := harness.receive(t).(control.Exited)

	if !ok || exited.Plugin != load.Plugin {
		t.Fatalf("unload response = %#v, want exit for %s", exited, load.Plugin)
	}

	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("unload took %s, want at most one second", elapsed)
	}

	waitForPIDGone(t, childPID)

	_ = harness.conn.Close()

	if err := harness.wait(t, 5*time.Second); err != nil {
		t.Fatalf("shared host exit error: %v", err)
	}
}

func TestSharedHostStopsTenantOnTerminate(t *testing.T) {
	root := shortRunDir(t)
	guestPIDPath := filepath.Join(root, "guest.pid")
	scriptPath := writeGuestScript(t, root, map[string]any{"pidFile": guestPIDPath})
	load := newTenantLoad(t, "term.shared", root, scriptPath, `{}`, nil)
	harness := startSharedHostProcess(t, nil)

	harness.handshake(t)

	if err := harness.control.Send(load); err != nil {
		t.Fatal(err)
	}

	loaded, ok := harness.receive(t).(control.Loaded)

	if !ok || loaded.Reason != "" || loaded.Pid <= 1 {
		t.Fatalf("load response = %#v, want successful load with pid > 1", loaded)
	}

	guestPID := waitPIDFile(t, guestPIDPath)

	if err := harness.command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("send TERM to shared host: %v", err)
	}

	exited, ok := harness.receive(t).(control.Exited)

	if !ok || exited.Plugin != load.Plugin || exited.Code != 0 || exited.Signal != "" {
		t.Fatalf("tenant exit = %#v, want clean exit for %s", exited, load.Plugin)
	}

	if err := harness.wait(t, 5*time.Second); err != nil {
		t.Fatalf("shared host exit error: %v", err)
	}

	waitForPIDGone(t, guestPID)
}

func TestSharedHostContinuesWhenDescriptorLimitReadFails(t *testing.T) {
	harness := startSharedHostProcess(t, map[string]string{sharedHostLimitReadFailureEnv: "1"})

	harness.handshake(t)

	_ = harness.conn.Close()

	if err := harness.wait(t, 5*time.Second); err != nil {
		t.Fatalf("shared host exit after descriptor limit read failure: %v; stderr %q", err, harness.stderr.String())
	}

	if !strings.Contains(harness.stderr.String(), "descriptor limit") {
		t.Fatalf("startup log %q does not report the failed limit read", harness.stderr.String())
	}
}

func TestSharedHostCloseOnExecProbe(t *testing.T) {
	harness := startSharedHostProcess(t, map[string]string{sharedHostProbeModeEnv: "1"})

	harness.handshake(t)

	_ = harness.conn.Close()

	if err := harness.wait(t, 5*time.Second); err != nil {
		t.Fatalf("shared host exit error: %v; stderr %q", err, harness.stderr.String())
	}
}

func TestSharedHostClosesControlDescriptorOnExec(t *testing.T) {
	if _, err := os.Stat("/proc/self/fd"); err != nil {
		t.Skip("socket descriptor identities require /proc")
	}

	root := shortRunDir(t)
	events := root + "/events.jsonl"
	harness := startSharedHostProcess(t, nil)

	if harness.controlSocketTarget == "" {
		t.Fatal("could not read control socket identity from descriptor 3")
	}

	command := `for fd in /proc/self/fd/*; do target=$(readlink "$fd" 2>/dev/null || true); case "$target" in socket:*) if [ "$target" = "$MNDW_TEST_CONTROL_SOCKET" ]; then echo "control:$fd:$target"; else echo "socket:$fd:$target"; fi;; esac; done`
	script := writeGuestScript(t, root, map[string]any{
		"eventFile": events, "startProcess": true, "processPath": "sh", "processCommand": command,
		"processEnv": []string{"MNDW_TEST_CONTROL_SOCKET=" + harness.controlSocketTarget},
	})
	load := newTenantLoad(t, "descriptor.shared", root, script, `{"capabilities":["exec:*"],"hostServices":{"process":1}}`, nil)

	harness.handshake(t)

	if err := harness.control.Send(load); err != nil {
		t.Fatal(err)
	}

	message, ok := harness.receive(t).(control.Loaded)

	if !ok || message.Reason != "" {
		t.Fatalf("load response = %#v, want success", message)
	}

	waitForTestEventCount(t, events, `"type":"close"`, 1)

	guestEvents := readTestEvents(t, events)
	var otherSocketLines []string

	for _, line := range strings.Split(guestEvents, "\n") {
		if strings.Contains(line, `"data":"socket:`) {
			otherSocketLines = append(otherSocketLines, line)
		}
	}

	t.Logf("exec child sockets apart from the control identity: %v", otherSocketLines)

	if strings.Contains(guestEvents, `"data":"control:`) || strings.Contains(guestEvents, harness.controlSocketTarget) {
		t.Fatalf("exec child inherited control fd 3 identity %s; events=%s", harness.controlSocketTarget, guestEvents)
	}

	if err := harness.control.Send(control.Unload{Plugin: load.Plugin}); err != nil {
		t.Fatal(err)
	}

	if message, ok := harness.receive(t).(control.Exited); !ok || message.Plugin != load.Plugin {
		t.Fatalf("unload response = %#v, want exit for %s", message, load.Plugin)
	}

	_ = harness.conn.Close()

	if err := harness.wait(t, 5*time.Second); err != nil {
		t.Fatalf("shared host exit error: %v", err)
	}
}

func TestSharedHostRefusesRemoteRunnerSettingInItsEnvironment(t *testing.T) {
	harness := startSharedHostProcess(t, map[string]string{control.RemoteRunnerEnv: "enabled"})
	err := harness.wait(t, 5*time.Second)
	var exitError *exec.ExitError

	if !errors.As(err, &exitError) || exitError.ExitCode() != 2 {
		t.Fatalf("shared host exit = %v, want status 2; stderr %q", err, harness.stderr.String())
	}

	if got := strings.TrimSpace(harness.stderr.String()); got != "shared host: "+control.RemoteRunnerEnv+" is not supported" {
		t.Fatalf("remote-runner refusal = %q", got)
	}
}

func TestSoftDescriptorLimitIsLoggedAtStart(t *testing.T) {
	get := func(limit *syscall.Rlimit) error {
		*limit = syscall.Rlimit{Cur: 32, Max: 96}

		return nil
	}
	soft, line, err := descriptorLimitLogLine(get)
	if err != nil {
		t.Fatal(err)
	}

	if soft != 32 {
		t.Fatalf("soft limit = %d, want current soft limit 32", soft)
	}

	if want := "shared host: descriptor limit soft 32 hard 96"; line != want {
		t.Fatalf("descriptor limit log = %q, want %q", line, want)
	}
}

func TestSharedServeStatusWritesOneLine(t *testing.T) {
	var stderr bytes.Buffer
	status := sharedServeStatus(fmt.Errorf("protocol\nerror"), &stderr)

	if status != 1 || stderr.String() != "shared host: protocol error\n" {
		t.Fatalf("status=%d stderr=%q, want one-line protocol error", status, stderr.String())
	}
}

func TestSharedServerBudgetCountsTheCapOfTenantLimiters(t *testing.T) {
	perTenant := int(sharedConfig(nil, 0, io.Discard).TenantDescriptors)
	dir := t.TempDir()
	load := control.Load{
		Plugin: "budget.plugin",
		Args:   []string{"--guest", filepath.Join(dir, "guest")},
		Env: map[string]string{
			"MNDW_BACKEND_SOCKET":    filepath.Join(dir, "socket"),
			"MNDW_PLUGIN_DIR":        dir,
			services.DeclarationsEnv: `{}`,
		},
	}
	built, err := NewTenant(load, shared.TenantLogs{Host: io.Discard, Guest: io.Discard})
	if err != nil {
		t.Fatalf("NewTenant: %v", err)
	}

	host := built.(*tenant).host

	t.Cleanup(host.close)

	// The host keeps 4 of its cap for itself; the rest is the tenant's. The server must count the whole cap.
	limiter := host.built.config.Limiter
	free := perTenant - 4

	if _, err := limiter.AcquireDescriptors(free + 1); err == nil {
		t.Fatalf("a tenant's limiter grants %d descriptors, but the server counts %d per tenant less 4", free+1, perTenant)
	}

	release, err := limiter.AcquireDescriptors(free)
	if err != nil {
		t.Fatalf("a tenant's limiter refuses %d descriptors, but the server counts %d per tenant: %v", free, perTenant, err)
	}

	release()
}
