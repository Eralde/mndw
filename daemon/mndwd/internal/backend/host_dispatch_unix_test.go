//go:build !realhost && (darwin || linux)

package backend

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const dispatchCanaryEnv = "MNDW_TEST_DISPATCH_CANARY"

// TestDispatchCanary is a test that only leaves a mark: if the suite ever runs inside a child that was started
// as `backend host`, the mark shows it. Without the variable it does nothing.
func TestDispatchCanary(t *testing.T) {
	if path := os.Getenv(dispatchCanaryEnv); path != "" {
		if err := os.WriteFile(path, []byte("ran"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// TestBinaryStartedAsHostWithoutHostMainRefuses pins TestMain's refusal: without the realhost tag the test
// binary started as `backend host` exits 2 at once and runs no test, so a host start that picks the test
// binary cannot multiply into a fork bomb.
func TestBinaryStartedAsHostWithoutHostMainRefuses(t *testing.T) {
	if os.Getenv(dispatchCanaryEnv) != "" {
		t.Skip("running inside the child: never start another one")
	}

	if hostMain != nil {
		t.Skip("hostMain is set")
	}

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	canary := filepath.Join(t.TempDir(), "canary")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	command := exec.CommandContext(ctx, self, "backend", "host", "--lua", "x")

	command.Env = append(os.Environ(), dispatchCanaryEnv+"="+canary)

	output, err := command.CombinedOutput()

	if ctx.Err() != nil {
		t.Fatalf("the child did not exit within the deadline; output %q", output)
	}

	var exit *exec.ExitError

	if !errors.As(err, &exit) || exit.ExitCode() != 2 {
		t.Fatalf("child result = %v, want exit code 2; output %q", err, output)
	}

	// A nil hostMain that is called panics, and a panic exits with status 2 too: the refusal line is what
	// tells the two apart.
	if !strings.Contains(string(output), "refusing to run the suite") {
		t.Fatalf("the child did not print the refusal; output %q", output)
	}

	if strings.Contains(string(output), "panic:") {
		t.Fatalf("the child panicked instead of refusing; output %q", output)
	}

	if _, err := os.Stat(canary); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a test ran inside the child (canary stat: %v); the suite must not start", err)
	}
}

func TestBinaryStartedAsSharedHostWithoutMainRefuses(t *testing.T) {
	if os.Getenv(dispatchCanaryEnv) != "" {
		t.Skip("running inside the child: never start another one")
	}

	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	canary := filepath.Join(t.TempDir(), "canary")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)

	defer cancel()

	command := exec.CommandContext(ctx, self, "backend", "shared-host")
	command.Env = append(os.Environ(), dispatchCanaryEnv+"="+canary)
	output, err := command.CombinedOutput()

	if ctx.Err() != nil {
		t.Fatalf("the child did not exit within the deadline; output %q", output)
	}

	var exit *exec.ExitError

	if !errors.As(err, &exit) || exit.ExitCode() != 2 {
		t.Fatalf("child result = %v, want exit code 2; output %q", err, output)
	}

	if sharedHostMain == nil {
		if !strings.Contains(string(output), "refusing to run the suite") || strings.Contains(string(output), "panic:") {
			t.Fatalf("child did not refuse cleanly; output %q", output)
		}
	} else if strings.Contains(string(output), "PASS") || strings.Contains(string(output), "=== RUN") {
		t.Fatalf("the child ran the test suite instead of dispatching to the fake host; output %q", output)
	}

	if _, err := os.Stat(canary); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("a test ran inside the child (canary stat: %v); the suite must not start", err)
	}
}
