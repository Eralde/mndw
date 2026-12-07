//go:build unix

package runner

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

func TestLocalArgv0HelperProcess(t *testing.T) {
	if os.Getenv("RUNNER_ARGV0_HELPER") != "1" {
		return
	}

	_, _ = fmt.Fprintln(os.Stdout, os.Args[0])
}

func TestLocalUsesConfiguredArgv0(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	process, err := NewLocal(os.Environ()).Start(Program{
		Path:  executable,
		Argv0: "./run.sh",
		Args:  []string{"-test.run=^TestLocalArgv0HelperProcess$"},
		Env:   []string{"RUNNER_ARGV0_HELPER=1"},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	output, err := io.ReadAll(process.Stdout())
	if err != nil {
		t.Fatalf("read stdout: %v", err)
	}

	if exit := process.Wait(); exit.Err != nil || exit.Code != 0 {
		t.Fatalf("helper exit = %#v", exit)
	}

	if err := process.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	if !strings.HasPrefix(string(output), "./run.sh\n") {
		t.Fatalf("child argv[0] = %q, want ./run.sh", output)
	}
}

func TestLocalEnvironmentAndPluginID(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	baseEnv := []string{"CORE_CHILD_VALUE=inherited", "MNDW_PLUGIN_ID=base"}
	local := NewLocal(baseEnv)
	baseEnv[0] = "CORE_CHILD_VALUE=mutated"

	process, err := local.Start(Program{
		Path:     "sh",
		Args:     []string{"-c", "printf '%s\\n' \"$CORE_CHILD_VALUE\"; printf '%s\\n' \"$MNDW_PLUGIN_ID\""},
		Env:      []string{"MNDW_PLUGIN_ID=spoofed"},
		PluginID: "runner-plugin",
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	defer func() {
		_ = process.Signal(SignalKill)
		_ = process.Wait()
		_ = process.Close()
	}()

	output, err := io.ReadAll(process.Stdout())
	if err != nil {
		t.Fatalf("read stdout: %v", err)
	}

	exit := process.Wait()

	if err := process.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	if exit.Err != nil {
		t.Fatalf("Wait error: %v", exit.Err)
	}

	if string(output) != "inherited\nrunner-plugin\n" {
		t.Fatalf("child environment = %q, want copied base value and pinned plugin id", output)
	}

	emptyIDProcess, err := NewLocal([]string{"MNDW_PLUGIN_ID=base"}).Start(Program{
		Path: "sh",
		Args: []string{"-c", "printf '%s\\n' \"$MNDW_PLUGIN_ID\""},
	})
	if err != nil {
		t.Fatalf("Start with empty plugin id: %v", err)
	}

	emptyIDOutput, err := io.ReadAll(emptyIDProcess.Stdout())
	if err != nil {
		t.Fatalf("read empty-id stdout: %v", err)
	}

	emptyIDExit := emptyIDProcess.Wait()

	if err := emptyIDProcess.Close(); err != nil {
		t.Fatalf("Close empty-id process: %v", err)
	}

	if emptyIDExit.Err != nil || string(emptyIDOutput) != "base\n" {
		t.Fatalf("empty plugin id result = (%q, %v), want base environment value", emptyIDOutput, emptyIDExit.Err)
	}
}

func TestSignalTermReachesGrandchild(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	process, err := NewLocal(nil).Start(Program{
		Path: "sh",
		Args: []string{"-c", "sleep 30 & child=$!; trap '' TERM; echo \"$child\"; wait"},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	defer func() {
		_ = process.Signal(SignalKill)
		_ = process.Wait()
		_ = process.Close()
	}()

	line, err := bufio.NewReader(process.Stdout()).ReadString('\n')
	if err != nil {
		t.Fatalf("read grandchild pid: %v", err)
	}

	grandchildPID, err := strconv.Atoi(strings.TrimSpace(line))
	if err != nil {
		t.Fatalf("grandchild pid %q: %v", line, err)
	}

	if err := process.Signal(SignalTerm); err != nil {
		t.Fatalf("Signal TERM: %v", err)
	}

	process.Wait()

	if err := syscall.Kill(grandchildPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("grandchild %d still exists after group TERM: %v", grandchildPID, err)
	}
}

func TestWaitReportsSignalAfterKill(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	process, err := NewLocal(nil).Start(Program{Path: "sh", Args: []string{"-c", "exec sleep 30"}})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	defer func() {
		_ = process.Signal(SignalKill)
		_ = process.Wait()
		_ = process.Close()
	}()

	if err := process.Signal(SignalKill); err != nil {
		t.Fatalf("Signal KILL: %v", err)
	}

	if exit := process.Wait(); exit.Signal != 9 {
		t.Fatalf("Wait exit = %#v, want signal 9", exit)
	}
}
