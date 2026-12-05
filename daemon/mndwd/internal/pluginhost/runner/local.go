package runner

import (
	"errors"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
)

// Local starts programs as child processes of the host.
type Local struct {
	dir     string
	baseEnv []string
}

// NewLocal returns a runner with a copied base environment.
func NewLocal(baseEnv []string) *Local {
	return NewLocalIn("", baseEnv)
}

// NewLocalIn returns a runner that starts children in dir with a copied base environment.
func NewLocalIn(dir string, baseEnv []string) *Local {
	return &Local{dir: dir, baseEnv: append([]string(nil), baseEnv...)}
}

// Start launches a child with private output pipes and a separate process group.
func (local *Local) Start(program Program) (Process, error) {
	if program.Path == "" {
		return nil, errors.New("runner: program path is required")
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

	command := exec.Command(program.Path, program.Args...)

	if program.Argv0 != "" {
		command.Args[0] = program.Argv0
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
