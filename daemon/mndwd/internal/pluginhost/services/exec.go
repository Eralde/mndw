package services

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// EntwarePath is the PATH of every plugin child on a device, and so the only place a bare program name is found
// there: Entware's directories, in the order /opt/etc/profile gives them. The firmware's directories are left out on
// purpose: firmware 6.0 ships programs of its own under the usual names (traceroute, ping) with other flags, and a
// firmware update may change them. A missing program then fails as not found instead of running a different one. The
// builtin terminal's shellPath starts with a copy of it (TestTerminalShellPathStartsWithEntwarePath).
const EntwarePath = "/opt/sbin:/opt/bin:/opt/usr/sbin:/opt/usr/bin"

// ExecPolicy decides which programs a plugin may start, and which file each start resolves to. Its list is
// the body of the manifest's exec: entry, which the manifest validators already checked against the generated
// pattern. The process call contract is in contracts/hostproto/PROTOCOL.md#guest-calls.
type ExecPolicy struct {
	star    bool
	names   map[string]struct{}
	own     map[string]struct{}
	backend string
}

// NewExecPolicy parses list ("*", "traceroute,./run.sh", ...; empty allows nothing). backendDir is the
// plugin's backend/ directory and must be absolute: a relative one would make every own file look like an
// outside file, and `*` would then cover it. The directory is resolved once, so a plugin directory reached
// through a link still counts as the backend.
func NewExecPolicy(list string, backendDir string) (*ExecPolicy, error) {
	if !filepath.IsAbs(backendDir) {
		return nil, fmt.Errorf("backend directory %q is not absolute", backendDir)
	}

	backend, err := resolve(backendDir)
	if err != nil {
		return nil, fmt.Errorf("resolve backend directory: %w", err)
	}

	policy := &ExecPolicy{
		names:   map[string]struct{}{},
		own:     map[string]struct{}{},
		backend: backend,
	}

	if list == "" {
		return policy, nil
	}

	for _, entry := range strings.Split(list, ",") {
		switch {
		case entry == "*":
			policy.star = true
		case strings.HasPrefix(entry, "./"):
			policy.own[entry] = struct{}{}
		default:
			policy.names[entry] = struct{}{}
		}
	}

	return policy, nil
}

// Resolve checks that the plugin may start program and returns what to start. The caller starts exactly the
// returned path and nothing else, and keeps the plugin's own spelling for argv[0] (busybox picks its applet
// by that name).
//
//   - A bare name (no slash) is a system program: the name comes back unchanged and the runner looks it up on the
//     host's PATH, which on a device is EntwarePath. It needs its name in the list, or `*`.
//   - `./x` is resolved against backend/; an absolute path is taken as it is. Either way the answer is the
//     real path, symbolic links included, and that is the path that was judged. A real path inside backend/ is
//     the plugin's own file and needs its ./ name in the list, however it was spelled; `*` never covers it. A
//     real path outside backend/ needs `*`.
//   - Any other relative form (`bin/x`, `../x`) is bad_request.
//
// A file that does not exist yet is judged by its longest existing ancestor, so the start fails with
// not_found and not here.
func (p *ExecPolicy) Resolve(program string) (string, error) {
	if program == "" {
		return "", newError(CodeBadRequest, "program path is empty")
	}

	if !strings.Contains(program, "/") {
		if err := p.permitSystem(program); err != nil {
			return "", err
		}

		return program, nil
	}

	var candidate string

	switch {
	case filepath.IsAbs(program):
		candidate = program
	case strings.HasPrefix(program, "./"):
		// Not joined: Join cleans, and a cleaned `link/..` is not what the kernel opens.
		candidate = p.backend + string(filepath.Separator) + program[2:]
	default:
		return "", newError(CodeBadRequest, fmt.Sprintf("path %q must be a bare name, ./name or absolute", program))
	}

	real, err := resolve(candidate)
	if err != nil {
		if errors.Is(err, errDanglingLink) {
			return "", wrapError(CodeNotFound, fmt.Sprintf("path %q goes through a link whose target does not exist", program), err)
		}

		if errors.Is(err, errDotDotAfterMissing) {
			return "", wrapError(CodeBadRequest, fmt.Sprintf("path %q goes through a missing directory and then `..`", program), err)
		}

		return "", wrapError(CodeNotPermitted, fmt.Sprintf("cannot resolve %q", program), err)
	}

	relative, inside := within(p.backend, real)

	if !inside {
		if p.star {
			return real, nil
		}

		return "", newError(CodeNotPermitted, fmt.Sprintf("%q is outside the plugin and exec:* is not declared", program))
	}

	if _, declared := p.own[relative]; declared {
		return real, nil
	}

	return "", newError(CodeNotPermitted, fmt.Sprintf("%q is the plugin's own file and %s is not declared", program, relative))
}

// IsOwnBackendPath reports whether a path already resolved by this policy is inside backend/.
func (p *ExecPolicy) IsOwnBackendPath(resolvedPath string) bool {
	if p == nil || !filepath.IsAbs(resolvedPath) {
		return false
	}

	_, inside := within(p.backend, resolvedPath)

	return inside
}

func (p *ExecPolicy) permitSystem(program string) error {
	if p.star {
		return nil
	}

	if _, declared := p.names[program]; declared {
		return nil
	}

	return newError(CodeNotPermitted, fmt.Sprintf("program %q is not declared in exec:", program))
}

var (
	errDotDotAfterMissing = errors.New("`..` after a component that does not exist")
	errDanglingLink       = errors.New("link to a path that does not exist")
)

// resolve returns the real path of an absolute path, symbolic links included. It does not clean the path
// first: `..` applies to the real parent of a link's target, as the kernel does, and EvalSymlinks does the
// same. A path that does not exist yet keeps the real path of its longest existing ancestor and the rest as
// written. A `..` after a missing component is refused, because no path says where it leads, and so is a
// link whose target is missing: its own name is not the file the kernel would run if the target appeared.
func resolve(path string) (string, error) {
	separator := string(filepath.Separator)
	segments := strings.Split(path, separator)

	for count := len(segments); count > 0; count-- {
		prefix := strings.Join(segments[:count], separator)

		if prefix == "" {
			prefix = separator
		}

		real, err := filepath.EvalSymlinks(prefix)

		if err == nil {
			for _, segment := range segments[count:] {
				switch segment {
				case "", ".":
				case "..":
					return "", errDotDotAfterMissing
				default:
					real = filepath.Join(real, segment)
				}
			}

			return real, nil
		}

		if !errors.Is(err, fs.ErrNotExist) {
			return "", err
		}

		if info, statErr := os.Lstat(prefix); statErr == nil && info.Mode()&fs.ModeSymlink != 0 {
			return "", errDanglingLink
		}
	}

	return "", fs.ErrNotExist
}

// within reports whether path lies strictly inside dir, and if so its ./ name.
func within(dir string, path string) (string, bool) {
	relative, err := filepath.Rel(dir, path)
	if err != nil || relative == "." || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", false
	}

	return "./" + filepath.ToSlash(relative), true
}
