//go:build linux

package ttyd

import (
	"os/exec"
	"syscall"
	"testing"
)

func TestConfigureKillsTtydWithParent(t *testing.T) {
	command := exec.Command("true")

	configure(command)

	if command.SysProcAttr == nil {
		t.Fatal("SysProcAttr = nil, want process group settings")
	}

	if !command.SysProcAttr.Setpgid {
		t.Fatal("Setpgid = false, want true")
	}

	if command.SysProcAttr.Pdeathsig != syscall.SIGTERM {
		t.Fatalf("Pdeathsig = %v, want SIGTERM", command.SysProcAttr.Pdeathsig)
	}
}
