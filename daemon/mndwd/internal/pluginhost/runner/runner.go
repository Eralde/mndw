package runner

import "os"

type Signal string

const (
	SignalTerm Signal = "term"
	SignalKill Signal = "kill"
)

// Program is the complete, value-owned input to a process runner.
type Program struct {
	Path     string
	Argv0    string
	Args     []string
	Env      []string
	PluginID string
}

// Exit describes a completed program.
type Exit struct {
	Code   int
	Signal int
	Err    error
}

// Process exposes a started program and its output streams.
type Process interface {
	PID() int
	Stdout() *os.File
	Stderr() *os.File
	Wait() Exit
	Signal(Signal) error
	Close() error
}

// Runner starts a program and gives the host access to its output and exit.
type Runner interface {
	Start(Program) (Process, error)
}
