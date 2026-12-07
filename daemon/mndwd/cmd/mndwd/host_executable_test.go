package main

import (
	"errors"
	"os"
	"strings"
	"testing"
)

// The daemon names its own path as the host executable. The test calls only the resolver: no test here starts
// a host.
func TestResolveHostExecutable(t *testing.T) {
	got, err := resolveHostExecutable(func() (string, error) { return "/opt/bin/mndwd", nil })
	if err != nil || got != "/opt/bin/mndwd" {
		t.Errorf("resolveHostExecutable = %q, %v, want /opt/bin/mndwd", got, err)
	}

	own, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	if got, err := resolveHostExecutable(os.Executable); err != nil || got != own {
		t.Errorf("resolveHostExecutable(os.Executable) = %q, %v, want %q", got, err, own)
	}

	failure := errors.New("no /proc")

	if _, err := resolveHostExecutable(func() (string, error) { return "", failure }); !errors.Is(err, failure) || !strings.Contains(err.Error(), "host executable") {
		t.Errorf("a failing os.Executable: err = %v, want it to wrap the cause and name the host executable", err)
	}

	if _, err := resolveHostExecutable(func() (string, error) { return "", nil }); err == nil || !strings.Contains(err.Error(), "host executable") {
		t.Errorf("an empty path: err = %v, want a refusal that names the host executable", err)
	}
}
