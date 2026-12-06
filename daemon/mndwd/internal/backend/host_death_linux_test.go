//go:build realhost && linux

package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	manifestpkg "mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

func TestHostDeathWithGrandchildLeavesNoProcess(t *testing.T) {
	root := t.TempDir()
	pluginName := "host-death"
	pluginDir := filepath.Join(root, "plugins", pluginName)
	backendDir := filepath.Join(pluginDir, "backend")

	if err := os.MkdirAll(backendDir, 0o700); err != nil {
		t.Fatal(err)
	}

	guestBinary := filepath.Join(backendDir, "guest")
	_, testFile, _, ok := goruntime.Caller(0)

	if !ok {
		t.Fatal("resolve the backend test source path")
	}

	moduleDir := filepath.Clean(filepath.Join(filepath.Dir(testFile), "..", ".."))
	buildGuest := exec.Command("go", "build", "-o", guestBinary, "./internal/pluginhost/guest/testguest")
	buildGuest.Dir = moduleDir
	buildOutput, err := buildGuest.CombinedOutput()
	if err != nil {
		t.Fatalf("build the real-host test guest: %v\n%s", err, buildOutput)
	}

	eventsPath := filepath.Join(root, "guest-events.jsonl")
	guestPIDPath := filepath.Join(root, "guest.pid")
	grandchildPIDPath := filepath.Join(root, "grandchild.pid")
	command := "sleep 30 & echo $! > " + shellQuoteForTest(grandchildPIDPath) + "; wait"
	script, err := json.Marshal(map[string]any{
		"eventFile":      eventsPath,
		"pidFile":        guestPIDPath,
		"startProcess":   true,
		"processPath":    "sh",
		"processCommand": command,
	})
	if err != nil {
		t.Fatal(err)
	}

	scriptPath := filepath.Join(root, "guest.json")

	if err := os.WriteFile(scriptPath, script, 0o600); err != nil {
		t.Fatal(err)
	}

	manifest := fmt.Sprintf(`{"manifestVersion":1,"name":%q,"version":"1.0.0","type":"page","label":"Host death","entry":"index.js","route":"/host-death","capabilities":["exec:*"],"backend":{"kind":"service","protocolVersion":1,"runtime":"native-guest","hostApi":1,"hostServices":{"process":1},"command":"backend/guest","args":[%q],"routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`, pluginName, scriptPath)

	if _, err := manifestpkg.Validate([]byte(manifest)); err != nil {
		t.Fatalf("validate framed test plugin manifest: %v", err)
	}

	store, err := state.Open(filepath.Join(root, "state.json"))
	if err != nil {
		t.Fatal(err)
	}

	if err := store.Mutate(func(current *state.State) error {
		current.Plugins[pluginName] = &state.Plugin{
			Name: pluginName, Source: state.SourceUpload, Version: "1.0.0", Type: "page", Label: "Host death",
			Approval: state.ApprovalApproved, Enabled: true, Manifest: []byte(manifest),
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	reg := registry.NewWithLogger(store, filepath.Join(root, "plugins"), "", backendTestLogger())
	plugin, ok := reg.Resolve(pluginName)

	if !ok {
		t.Fatal("the framed test plugin did not resolve")
	}

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	runtime := NewRuntime(RuntimeConfig{
		RuntimeRoot:    filepath.Join(root, "plugin-runtime"),
		PluginDataRoot: filepath.Join(root, "plugin-data"),
		HostExecutable: self,
		FramedOwnHost:  true,
		Limits:         Limits{MaxConcurrentExecTotal: 1, MaxConcurrentExecPerPlugin: 1, MaxSupervisedServices: 1},
		Supervisor: SupervisorConfig{
			ReadinessTimeout: 10 * time.Second,
			StopTimeout:      2 * time.Second,
			FinalReapTimeout: 2 * time.Second,
			Logger:           backendTestLogger(),
		},
	})
	var trackedPIDs []int
	seenDead := make(map[int]struct{})

	t.Cleanup(func() {
		trackPIDFile(&trackedPIDs, guestPIDPath)
		trackPIDFile(&trackedPIDs, grandchildPIDPath)
		trackHostDeathProcessEvent(&trackedPIDs, eventsPath)
		killTestPIDs(trackedPIDs, seenDead)

		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)

		defer cancel()

		if err := runtime.Shutdown(ctx); err != nil {
			t.Errorf("shut down host-death test runtime: %v", err)
		}
	})

	runtime.Reconcile(context.Background(), []*registry.Plugin{plugin})
	waitForServiceState(t, runtime, pluginName, StateReady, 15*time.Second)

	runtime.supervisor.mu.Lock()

	record := runtime.supervisor.serviceRecordLocked(pluginName)

	if record == nil || record.service.process() == nil {
		runtime.supervisor.unlock()
		t.Fatal("the plugin has no supervised host process")
	}

	hostPID := record.service.process().handle.Pid()

	runtime.supervisor.unlock()

	trackedPIDs = append(trackedPIDs, hostPID)

	guestPID := awaitHostDeathTestPID(t, guestPIDPath, 2*time.Second)
	trackedPIDs = append(trackedPIDs, guestPID)
	processEvent := awaitHostDeathProcessEvent(t, eventsPath, 2*time.Second)
	shellPIDValue, ok := processEvent["pid"].(float64)

	if !ok || shellPIDValue <= 1 || shellPIDValue != float64(int(shellPIDValue)) {
		t.Fatalf("guest process.start pid = %#v, want a positive integer", processEvent["pid"])
	}

	shellPID := int(shellPIDValue)
	trackedPIDs = append(trackedPIDs, shellPID)
	grandchildPID := awaitHostDeathTestPID(t, grandchildPIDPath, 2*time.Second)
	trackedPIDs = append(trackedPIDs, grandchildPID)

	// This test does not assert plugin restart: platform maintenance blocks replacement while the session sweep runs.
	runtime.supervisor.beginPlatformMaintenance()

	deathDeadline := time.Now().Add(5 * time.Second)

	if err := syscall.Kill(hostPID, syscall.SIGKILL); err != nil {
		t.Fatalf("kill real host process %d: %v", hostPID, err)
	}

	for _, pid := range trackedPIDs {
		waitForTestPIDExit(t, pid, deathDeadline)

		seenDead[pid] = struct{}{}
	}
}

func awaitHostDeathTestPID(t *testing.T, path string, timeout time.Duration) int {
	t.Helper()

	deadline := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		if data, err := os.ReadFile(path); err == nil {
			if pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data))); parseErr == nil && pid > 0 {
				return pid
			}
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("test process did not write a pid to %q within %s", path, timeout)
		}
	}
}

func awaitHostDeathProcessEvent(t *testing.T, eventsPath string, timeout time.Duration) map[string]any {
	t.Helper()

	deadline := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		if data, err := os.ReadFile(eventsPath); err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				var event map[string]any

				if json.Unmarshal([]byte(line), &event) == nil && event["type"] == "process.start" {
					return event
				}
			}
		}

		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatalf("test guest did not report process.start within %s", timeout)
		}
	}
}

func trackPIDFile(pids *[]int, path string) {
	if data, err := os.ReadFile(path); err == nil {
		if pid, parseErr := strconv.Atoi(strings.TrimSpace(string(data))); parseErr == nil && pid > 0 {
			*pids = append(*pids, pid)
		}
	}
}

func trackHostDeathProcessEvent(pids *[]int, eventsPath string) {
	data, err := os.ReadFile(eventsPath)
	if err != nil {
		return
	}

	for _, line := range strings.Split(string(data), "\n") {
		var event map[string]any

		if json.Unmarshal([]byte(line), &event) == nil && event["type"] == "process.start" {
			if pid, ok := event["pid"].(float64); ok && pid > 1 {
				*pids = append(*pids, int(pid))
			}

			return
		}
	}
}

func killTestPIDs(pids []int, seenDead map[int]struct{}) {
	for _, pid := range pids {
		if _, ok := seenDead[pid]; ok {
			continue
		}

		if pid > 1 && !testPIDExited(pid) {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	}
}

func waitForTestPIDExit(t *testing.T, pid int, deadline time.Time) {
	t.Helper()

	remaining := time.Until(deadline)

	if remaining <= 0 {
		t.Fatalf("shared host-death deadline elapsed before checking process %d", pid)
	}

	timer := time.NewTimer(remaining)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	for !testPIDExited(pid) {
		select {
		case <-ticker.C:
		case <-timer.C:
			t.Fatalf("process %d remained live after the shared 5 s host-death deadline", pid)
		}
	}
}

func testPIDExited(pid int) bool {
	if err := syscall.Kill(pid, 0); errors.Is(err, syscall.ESRCH) {
		return true
	}

	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if errors.Is(err, os.ErrNotExist) {
		return true
	}

	if err != nil {
		return false
	}

	endCommand := strings.LastIndexByte(string(data), ')')

	if endCommand < 0 {
		return false
	}

	fields := strings.Fields(string(data)[endCommand+1:])

	return len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X")
}
