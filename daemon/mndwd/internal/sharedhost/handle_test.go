package sharedhost

import (
	"os"
	"os/exec"
	"testing"
)

func TestHandleHostPidReturnsHostProcessPID(t *testing.T) {
	const want = 321
	handle := &Handle{host: &host{cmd: &exec.Cmd{Process: &os.Process{Pid: want}}}}

	if got := handle.HostPid(); got != want {
		t.Fatalf("host PID = %d, want %d", got, want)
	}

	if got := (&Handle{}).HostPid(); got != 0 {
		t.Fatalf("empty handle host PID = %d, want 0", got)
	}
}
