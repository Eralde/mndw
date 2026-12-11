package services

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

type execFixture struct {
	backend string
	outside string
}

// newExecFixture makes a plugin's backend directory with run.sh and bin/probe, links out of it (a file and a
// directory) and a link inside it. Every path it returns is real: the temporary directory may itself be a link.
func newExecFixture(t *testing.T) execFixture {
	t.Helper()

	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	backend := filepath.Join(root, "plugin", "backend")
	outside := filepath.Join(root, "elsewhere", "tool")
	deep := filepath.Join(root, "elsewhere", "deep")

	for _, path := range []string{filepath.Join(backend, "run.sh"), filepath.Join(backend, "bin", "probe"), outside, filepath.Join(deep, "run.sh")} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	missing := filepath.Join(root, "elsewhere", "missing")

	for link, target := range map[string]string{"out": outside, "alias": filepath.Join(backend, "run.sh"), "d": deep, "dangling": missing} {
		if err := os.Symlink(target, filepath.Join(backend, link)); err != nil {
			t.Skipf("cannot create a symbolic link: %v", err)
		}
	}

	return execFixture{backend: backend, outside: outside}
}

func newPolicy(t *testing.T, list string, backend string) *ExecPolicy {
	t.Helper()

	policy, err := NewExecPolicy(list, backend)
	if err != nil {
		t.Fatal(err)
	}

	return policy
}

func TestExecBareNameNeedsDeclaration(t *testing.T) {
	fixture := newExecFixture(t)
	policy := newPolicy(t, "traceroute,start-stop-daemon", fixture.backend)

	for program, want := range map[string]Code{
		"traceroute":        "",
		"start-stop-daemon": "",
		"ping":              CodeNotPermitted,
		"trace":             CodeNotPermitted,
		"bin/x":             CodeBadRequest,
		"../x":              CodeBadRequest,
		"":                  CodeBadRequest,
	} {
		path, err := policy.Resolve(program)

		if want == "" && (err != nil || path != program) || want != "" && CodeOf(err) != want {
			t.Errorf("Resolve(%q) = %q, %v, want the name itself or %q", program, path, err, want)
		}
	}

	if _, err := newPolicy(t, "", fixture.backend).Resolve("traceroute"); CodeOf(err) != CodeNotPermitted {
		t.Errorf("a plugin without exec: may start %v", err)
	}
}

func TestExecRefusesRelativeBackendDirectory(t *testing.T) {
	for _, backend := range []string{"", ".", "backend"} {
		if _, err := NewExecPolicy("*", backend); err == nil {
			t.Errorf("NewExecPolicy accepted the backend directory %q", backend)
		}
	}
}

func TestExecResolveReturnsTheRealPathToStart(t *testing.T) {
	fixture := newExecFixture(t)
	run := filepath.Join(fixture.backend, "run.sh")
	policy := newPolicy(t, "./run.sh,./bin/probe", fixture.backend)

	// One file, one rule, one answer: the real path, however the file was spelled.
	for _, program := range []string{"./run.sh", run, fixture.backend + "/bin/../run.sh", "./alias", "./bin/../run.sh"} {
		got, err := policy.Resolve(program)
		if err != nil || got != run {
			t.Errorf("Resolve(%q) = %q, %v, want %q", program, got, err, run)
		}
	}

	if got, err := policy.Resolve("./bin/probe"); err != nil || got != filepath.Join(fixture.backend, "bin", "probe") {
		t.Errorf("a file in a subdirectory = %q, %v", got, err)
	}

	for _, program := range []string{"./bin", fixture.backend} {
		if _, err := policy.Resolve(program); CodeOf(err) != CodeNotPermitted {
			t.Errorf("Resolve(%q) with a list of files = %v, want not_permitted", program, err)
		}
	}

	// A file that does not exist yet is judged by its name and keeps the real prefix, so the start itself
	// fails with not_found.
	if got, err := newPolicy(t, "./later", fixture.backend).Resolve("./later"); err != nil || got != filepath.Join(fixture.backend, "later") {
		t.Errorf("a declared file that is missing = %q, %v", got, err)
	}
}

func TestExecSymlinkOutOfBackendIsRefused(t *testing.T) {
	fixture := newExecFixture(t)

	if _, err := newPolicy(t, "./out", fixture.backend).Resolve("./out"); CodeOf(err) != CodeNotPermitted {
		t.Errorf("a link that leaves backend/ with only its own name: %v, want not_permitted", err)
	}

	if got, err := newPolicy(t, "*,./out", fixture.backend).Resolve("./out"); err != nil || got != fixture.outside {
		t.Errorf("the same link with exec:*: %q, %v, want %q", got, err, fixture.outside)
	}

	// `..` applies to the link's target, as the kernel opens it: d/../run.sh is elsewhere/run.sh, not
	// backend/run.sh, so it is no own file.
	policy := newPolicy(t, "./run.sh", fixture.backend)

	// Not joined: Join would clean the `..` away before the policy sees it.
	for _, program := range []string{"./d/../run.sh", fixture.backend + "/d/../run.sh"} {
		if _, err := policy.Resolve(program); CodeOf(err) != CodeNotPermitted {
			t.Errorf("Resolve(%q) = %v, want not_permitted", program, err)
		}
	}

	// A link to a file that does not exist is not judged by its own name: it would run an outside file if the
	// target appeared, under the own-file rule.
	for _, list := range []string{"./dangling", "*,./dangling"} {
		if _, err := newPolicy(t, list, fixture.backend).Resolve("./dangling"); CodeOf(err) != CodeNotFound {
			t.Errorf("a dangling link with exec:%s = %v, want not_found", list, err)
		}
	}

	if _, err := policy.Resolve("./missing/../run.sh"); CodeOf(err) != CodeBadRequest {
		t.Errorf("`..` after a missing directory = %v, want bad_request", err)
	}
}

func TestExecAbsolutePathCannotBorrowBareNameDeclaration(t *testing.T) {
	fixture := newExecFixture(t)
	absoluteTrue := filepath.Join(filepath.Dir(fixture.outside), "true")

	if err := os.WriteFile(absoluteTrue, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := newPolicy(t, "true", fixture.backend).Resolve(absoluteTrue); CodeOf(err) != CodeNotPermitted {
		t.Fatalf("absolute path %q with exec:true = %v, want not_permitted", absoluteTrue, err)
	}
}

func TestExecStarCoversOutsideButNotOwnFiles(t *testing.T) {
	fixture := newExecFixture(t)
	policy := newPolicy(t, "*,./run.sh", fixture.backend)

	for program, want := range map[string]string{
		"anything":        "anything",
		"ping":            "ping",
		fixture.outside:   fixture.outside,
		"./run.sh":        filepath.Join(fixture.backend, "run.sh"),
		"/bin/../bin/sh":  "",
		"./d/../tool":     "",
		"./../elsewhere/": "",
	} {
		got, err := policy.Resolve(program)
		if err != nil || want != "" && got != want {
			t.Errorf("Resolve(%q) with *,./run.sh = %q, %v, want %q", program, got, err, want)
		}
	}

	for _, program := range []string{"./bin/probe", filepath.Join(fixture.backend, "bin", "probe")} {
		if _, err := policy.Resolve(program); CodeOf(err) != CodeNotPermitted {
			t.Errorf("Resolve(%q) with *,./run.sh = %v, want not_permitted", program, err)
		}
	}

	if _, err := policy.Resolve("bin/probe"); CodeOf(err) != CodeBadRequest {
		t.Errorf("a relative path without ./ = %v, want bad_request", err)
	}
}

// The builtin terminal is its own Go module and cannot import EntwarePath, so it keeps a copy at the front of its
// shells' PATH. This keeps the two in step.
func TestTerminalShellPathStartsWithEntwarePath(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "plugins", "builtin", "terminal-page", "backend", "internal", "ttyd", "process.go"))
	if err != nil {
		t.Fatal(err)
	}

	found := regexp.MustCompile(`(?m)^const shellPath = "([^"]*)"$`).FindSubmatch(source)

	if found == nil || !strings.HasPrefix(string(found[1]), EntwarePath+":") {
		t.Fatalf("terminal shellPath = %q, want it to start with %q", found, EntwarePath+":")
	}
}
