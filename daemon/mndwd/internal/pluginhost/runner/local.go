package runner

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"mndwd/internal/pluginhost/services"
)

// Local starts programs as child processes of the host.
type Local struct {
	dir     string
	baseEnv []string
	// path is the PATH a bare program name is looked up on: the base environment's, never one from a program's own
	// Env, so a plugin cannot widen it. hasPath is false when the base environment has none; a bare name then goes
	// to os/exec and the host's own PATH, as a runner built without an environment always did.
	path    string
	hasPath bool
}

// NewLocal returns a runner with a copied base environment.
func NewLocal(baseEnv []string) *Local {
	return NewLocalIn("", baseEnv)
}

// NewLocalIn returns a runner that starts children in dir with a copied base environment.
func NewLocalIn(dir string, baseEnv []string) *Local {
	local := &Local{dir: dir, baseEnv: append([]string(nil), baseEnv...)}

	for _, entry := range baseEnv {
		if value, ok := strings.CutPrefix(entry, "PATH="); ok {
			local.path, local.hasPath = value, true
		}
	}

	return local
}

// Start launches a child with private output pipes and a separate process group.
func (local *Local) Start(program Program) (Process, error) {
	if program.Path == "" {
		return nil, errors.New("runner: program path is required")
	}

	path := program.Path
	argv0 := program.Argv0

	if local.hasPath && !strings.Contains(path, "/") {
		found, err := lookPath(path, local.path)
		if err != nil {
			return nil, err
		}

		if argv0 == "" {
			argv0 = program.Path
		}

		path = found
	}

	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}

	stderrRead, stderrWrite, err := os.Pipe()
	if err != nil {
		_ = stdoutRead.Close()
		_ = stdoutWrite.Close()

		return nil, err
	}

	command := exec.Command(path, program.Args...)

	if argv0 != "" {
		command.Args[0] = argv0
	}

	command.Env = commandEnvironment(local.baseEnv, program.Env, program.PluginID)
	command.Dir = local.dir
	command.Stdout = stdoutWrite
	command.Stderr = stderrWrite

	configureCommand(command)

	if err := command.Start(); err != nil {
		_ = stdoutRead.Close()
		_ = stdoutWrite.Close()
		_ = stderrRead.Close()
		_ = stderrWrite.Close()

		return nil, err
	}

	_ = stdoutWrite.Close()
	_ = stderrWrite.Close()

	return &localProcess{
		command: command,
		pid:     command.Process.Pid,
		stdout:  stdoutRead,
		stderr:  stderrRead,
	}, nil
}

type localProcess struct {
	command   *exec.Cmd
	pid       int
	stdout    *os.File
	stderr    *os.File
	waitOnce  sync.Once
	closeOnce sync.Once
	exit      Exit
	closeErr  error
}

func (process *localProcess) PID() int {
	return process.pid
}

func (process *localProcess) Stdout() *os.File {
	return process.stdout
}

func (process *localProcess) Stderr() *os.File {
	return process.stderr
}

func (process *localProcess) Wait() Exit {
	process.waitOnce.Do(func() {
		err := process.command.Wait()
		process.exit = Exit{Code: process.command.ProcessState.ExitCode(), Signal: exitSignal(err), Err: err}
	})

	return process.exit
}

func (process *localProcess) Signal(signal Signal) error {
	return signalProcess(process.pid, signal, process.command.Process)
}

func (process *localProcess) Close() error {
	process.closeOnce.Do(func() {
		stdoutErr := process.stdout.Close()
		stderrErr := process.stderr.Close()

		if errors.Is(stdoutErr, os.ErrClosed) {
			stdoutErr = nil
		}

		if errors.Is(stderrErr, os.ErrClosed) {
			stderrErr = nil
		}

		process.closeErr = errors.Join(stdoutErr, stderrErr)
	})

	return process.closeErr
}

func commandEnvironment(baseEnv []string, additions []string, pluginID string) []string {
	values := make(map[string]string)

	for _, entry := range baseEnv {
		setEnvironmentValue(values, entry)
	}

	for _, entry := range additions {
		setEnvironmentValue(values, entry)
	}

	if pluginID != "" {
		values["MNDW_PLUGIN_ID"] = pluginID
	}

	keys := make([]string, 0, len(values))

	for key := range values {
		keys = append(keys, key)
	}

	sort.Strings(keys)

	environment := make([]string, 0, len(keys))

	for _, key := range keys {
		environment = append(environment, key+"="+values[key])
	}

	return environment
}

func setEnvironmentValue(values map[string]string, entry string) {
	key, value, ok := strings.Cut(entry, "=")

	if ok && key != "" {
		values[key] = value
	}
}

// lookPath finds a bare name in the absolute directories of path. An empty or relative entry is skipped: it would mean
// the host's working directory, which is the plugin's own folder.
func lookPath(name string, path string) (string, error) {
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			continue
		}

		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)

		if err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			return candidate, nil
		}
	}

	return "", notFoundError(name, path, "")
}

// notFoundError is the error of a bare name that no directory of path holds. where names the machine, when it is not
// the host's own. On EntwarePath the message says so and how to install the program.
func notFoundError(name string, path string, where string) error {
	if path == services.EntwarePath {
		return fmt.Errorf("%q was not found in Entware%s (%s); install it with opkg: %w",
			name, where, strings.ReplaceAll(path, ":", ", "), os.ErrNotExist)
	}

	return fmt.Errorf("%q was not found%s (searched PATH=%s): %w", name, where, path, os.ErrNotExist)
}
