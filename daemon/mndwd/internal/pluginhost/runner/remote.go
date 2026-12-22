package runner

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"mndwd/internal/pluginhost/services"
)

// MaxRemoteRuns is how many programs run on the router at once. An OpenSSH server takes 10 sessions on one
// connection, and a client that is refused one quietly opens a connection of its own, which the master check cannot
// see. Kill calls take one more session, one at a time, so 8 + 1 leaves one spare.
const MaxRemoteRuns = 8

const (
	defaultRemoteStartTimeout = 10 * time.Second
	defaultRemoteCoalesce     = 20 * time.Millisecond
	defaultRemoteCallTimeout  = 10 * time.Second
	defaultRemoteCheckTimeout = 3 * time.Second
	remoteStderrTail          = 2 << 10
)

// RouterPath is the PATH a program gets on the router under `mndw dev --ssh`: the one a device's daemon gives every
// plugin child, Entware only, so development runs the program the installed plugin runs. It is deliberately not the
// developer machine's PATH, and not the login shell's, which puts the firmware's directories first: on firmware 6.0
// a bare traceroute there is the firmware's /usr/sbin/traceroute, with other flags.
const RouterPath = services.EntwarePath

// ErrLimit is the error of a start the runner refuses because too many programs already run.
var ErrLimit = errors.New("remote run limit reached")

// RemoteConfig is everything a Remote needs; the host fills it from its environment.
type RemoteConfig struct {
	// Target is the SSH destination, user@router or user@router:port.
	Target string
	// Control is the path of the master connection's control socket.
	Control string
	// SSH is the OpenSSH client; empty means "ssh", found in the host's PATH.
	SSH string
	// Path is the PATH to set for a program on the router; empty keeps the login shell's own.
	Path string
	// Log takes lines for the developer's console; nil discards them.
	Log io.Writer
	// StartTimeout bounds the wait for a run's first marker line. Zero means 10 s. A start runs in the calling guest's
	// read loop, and the host fails a native guest after about 15 s without a frame, so a default above that would
	// never be seen: the guest would be failed first. A cancel that arrives meanwhile waits for Start to return.
	StartTimeout time.Duration
	// KillCoalesce is how long the first kill request waits for others before the call goes out. Zero means 20 ms.
	KillCoalesce time.Duration
	// KillCallTimeout bounds one kill call. Zero means 10 s.
	KillCallTimeout time.Duration
	// MasterCheckTimeout bounds one master check, which every run and every kill makes first. Zero means 3 s.
	MasterCheckTimeout time.Duration
	// Token returns a fresh random token for one run; nil means 16 random bytes in hex.
	Token func() string
}

// Remote starts programs on a router through an OpenSSH master connection that someone else opened and closes.
type Remote struct {
	config  RemoteConfig
	target  string
	port    string
	mu      sync.Mutex
	running int
	pending []killRequest
	loop    bool
}

// NewRemote checks the configuration and returns a runner.
func NewRemote(config RemoteConfig) (*Remote, error) {
	if config.Target == "" || config.Control == "" {
		return nil, errors.New("runner: a remote runner needs a target and a control socket")
	}

	if strings.HasPrefix(config.Target, "-") || strings.ContainsAny(config.Target, " \t\r\n") {
		return nil, fmt.Errorf("runner: %q is not an SSH destination", config.Target)
	}

	if config.SSH == "" {
		config.SSH = "ssh"
	}

	if config.Log == nil {
		config.Log = io.Discard
	}

	if config.StartTimeout <= 0 {
		config.StartTimeout = defaultRemoteStartTimeout
	}

	if config.KillCoalesce <= 0 {
		config.KillCoalesce = defaultRemoteCoalesce
	}

	if config.KillCallTimeout <= 0 {
		config.KillCallTimeout = defaultRemoteCallTimeout
	}

	if config.MasterCheckTimeout <= 0 {
		config.MasterCheckTimeout = defaultRemoteCheckTimeout
	}

	if config.Token == nil {
		config.Token = randomToken
	}

	target, port := splitTarget(config.Target)

	return &Remote{config: config, target: target, port: port}, nil
}

func randomToken() string {
	value := make([]byte, 16)

	_, _ = rand.Read(value)

	return hex.EncodeToString(value)
}

// splitTarget takes a trailing :port off user@host:port. A target with more than one colon is left whole.
func splitTarget(target string) (string, string) {
	index := strings.LastIndexByte(target, ':')

	if index < 0 || strings.Count(target, ":") > 1 {
		return target, ""
	}

	port := target[index+1:]

	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return target, ""
	}

	return target[:index], port
}

func (remote *Remote) logf(format string, arguments ...any) {
	_, _ = fmt.Fprintf(remote.config.Log, "mndw-dev: "+format+"\n", arguments...)
}

func (remote *Remote) acquire() error {
	remote.mu.Lock()

	defer remote.mu.Unlock()

	if remote.running >= MaxRemoteRuns {
		return fmt.Errorf("%w: %d programs already run on the router; one SSH connection holds 10 sessions, so the runner starts at most %d",
			ErrLimit, remote.running, MaxRemoteRuns)
	}

	remote.running++

	return nil
}

func (remote *Remote) release() {
	remote.mu.Lock()

	remote.running--

	remote.mu.Unlock()
}

// checkMaster asks the master connection whether it is alive. A client whose control socket is gone connects
// directly instead, without a word, so every run and every kill checks first.
func (remote *Remote) checkMaster() error {
	ctx, cancel := context.WithTimeout(context.Background(), remote.config.MasterCheckTimeout)

	defer cancel()

	command := exec.CommandContext(ctx, remote.config.SSH, "-S", remote.config.Control, "-O", "check", remote.target)
	var output bytes.Buffer

	command.Stdout = &output
	command.Stderr = &output

	if err := command.Run(); err != nil {
		return fmt.Errorf("the SSH connection is gone; restart `mndw dev` (%s)", strings.TrimSpace(output.String()))
	}

	return nil
}

func (remote *Remote) sshArguments(remoteCommand string) []string {
	arguments := []string{"-T", "-o", "BatchMode=yes", "-o", "ControlMaster=no", "-S", remote.config.Control}

	if remote.port != "" {
		arguments = append(arguments, "-p", remote.port)
	}

	return append(arguments, remote.target, remoteCommand)
}

// Start runs program on the router and returns once the wrapper has reported that it started, or why it did not.
func (remote *Remote) Start(program Program) (Process, error) {
	token := remote.config.Token()
	script, err := remoteScript(token, program, remote.config.Path)

	if err != nil {
		return nil, err
	}

	if acquireErr := remote.acquire(); acquireErr != nil {
		return nil, acquireErr
	}

	process, err := remote.start(token, program, script)

	if err != nil {
		remote.release()

		return nil, err
	}

	return process, nil
}

func (remote *Remote) start(token string, program Program, script string) (*remoteProcess, error) {
	if err := remote.checkMaster(); err != nil {
		return nil, err
	}

	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}

	sshRead, sshWrite, err := os.Pipe()
	if err != nil {
		_ = stdoutRead.Close()
		_ = stdoutWrite.Close()

		return nil, err
	}

	filteredRead, filteredWrite, err := os.Pipe()
	if err != nil {
		_ = stdoutRead.Close()
		_ = stdoutWrite.Close()
		_ = sshRead.Close()
		_ = sshWrite.Close()

		return nil, err
	}

	command := exec.Command(remote.config.SSH, remote.sshArguments(script)...)

	command.Stdout = stdoutWrite
	command.Stderr = sshWrite

	configureCommand(command)

	startErr := command.Start()

	_ = stdoutWrite.Close()
	_ = sshWrite.Close()

	if startErr != nil {
		_ = stdoutRead.Close()
		_ = sshRead.Close()
		_ = filteredRead.Close()
		_ = filteredWrite.Close()

		return nil, startErr
	}

	process := &remoteProcess{
		remote:   remote,
		program:  remoteProgram(program),
		token:    token,
		command:  command,
		stdout:   stdoutRead,
		stderr:   filteredRead,
		markers:  make(chan marker, 8),
		exitSeen: make(chan struct{}),
		pumpDone: make(chan struct{}),
		cmdDone:  make(chan struct{}),
		done:     make(chan struct{}),
	}

	go process.pump(sshRead, filteredWrite)

	go func() {
		process.waitErr = command.Wait()

		close(process.cmdDone)
	}()

	first, ok := process.awaitFirstMarker()

	switch {
	case ok && first.kind == "start":
		go process.reap()

		return process, nil
	case ok:
		process.abandon()

		err := first.startError(remoteProgram(program), remote.config.Path)

		if first.kind == "not-found" {
			remote.logf("%v", err)
		}

		return nil, err
	case process.timedOut:
		process.endSSH()
		process.abandon()
		remote.logf("no answer from the router for run %s (%s); its ssh was ended, look for the token on the router", token, remoteProgram(program))

		return nil, fmt.Errorf("no answer from the router within %v for run %s", remote.config.StartTimeout, token)
	default:
		process.abandon()

		return nil, process.sshFailure()
	}
}

type marker struct {
	kind  string
	group int
	pid   int
}

func (found marker) startError(program string, path string) error {
	switch found.kind {
	case "not-leader":
		return errors.New("the SSH server did not start the command as a process group leader; `mndw dev --ssh` needs one")
	case "not-found":
		if strings.Contains(program, "/") {
			return fmt.Errorf("%q does not exist on the router: %w", program, os.ErrNotExist)
		}

		if path != "" {
			return notFoundError(program, path, " on the router")
		}

		return fmt.Errorf("%q was not found on the router (searched the login shell's PATH, because the host sent none): %w", program, os.ErrNotExist)
	case "not-executable":
		return fmt.Errorf("%q cannot be executed on the router: %w", program, os.ErrPermission)
	default:
		return fmt.Errorf("the router's wrapper sent %q before the program started", found.kind)
	}
}

type remoteProcess struct {
	remote   *Remote
	program  string
	token    string
	command  *exec.Cmd
	stdout   *os.File
	stderr   *os.File
	markers  chan marker
	exitSeen chan struct{}
	pumpDone chan struct{}
	cmdDone  chan struct{}
	done     chan struct{}
	waitErr  error
	timedOut bool

	mu sync.Mutex
	// first is set once a first marker (start or a refusal) has been taken, started once a start has: later ones are
	// ignored, so a program that prints a marker line cannot move the group or end the run twice.
	first     bool
	started   bool
	exitTaken bool
	pid       int
	group     int
	exitCode  int
	sent      Signal
	tail      []byte
	closeOnce sync.Once
	closeErr  error
	exit      Exit
}

// awaitFirstMarker reports the first marker line, or false when the stream ended or the wait ran out.
func (process *remoteProcess) awaitFirstMarker() (marker, bool) {
	timer := time.NewTimer(process.remote.config.StartTimeout)

	defer timer.Stop()

	select {
	case first, ok := <-process.markers:
		return first, ok
	case <-timer.C:
		process.timedOut = true

		return marker{}, false
	}
}

// sshFailure explains a run that ended without a marker line: ssh's own failure, or a login shell that is not POSIX.
func (process *remoteProcess) sshFailure() error {
	process.mu.Lock()

	text := strings.TrimSpace(string(process.tail))

	process.mu.Unlock()

	status := 0

	var exitError *exec.ExitError

	if errors.As(process.waitErr, &exitError) {
		status = exitError.ExitCode()
	}

	if status == 255 {
		return fmt.Errorf("ssh failed: %s", text)
	}

	return fmt.Errorf("the command did not run on the router (ssh exit %d); the login shell there must run POSIX sh scripts: %s", status, text)
}

// pump reads ssh's stderr, takes the marker lines out and passes the rest on to the program's own stderr pipe. A
// marker is found inside one read of up to 64 KiB; one split by a longer line is missed. That is accepted for a
// development tool: the wrapper's own lines are short and each starts a fresh read once the program's line ends.
func (process *remoteProcess) pump(source *os.File, destination *os.File) {
	defer close(process.pumpDone)

	defer close(process.markers)

	defer func() { _ = destination.Close() }()

	defer func() { _ = source.Close() }()

	prefix := []byte(markerPrefix(process.token))
	reader := bufio.NewReaderSize(source, 64<<10)
	forwarding := true
	forward := func(data []byte) {
		if forwarding && len(data) > 0 {
			if _, err := destination.Write(data); err != nil {
				// The reader of the program's stderr is gone. Keep reading ssh's so that it never blocks.
				forwarding = false
			}
		}
	}

	for {
		line, err := reader.ReadSlice('\n')

		if len(line) > 0 {
			if index := bytes.Index(line, prefix); index >= 0 {
				forward(line[:index])
				process.take(strings.Fields(string(line[index+len(prefix):])))
			} else {
				process.remember(line)
				forward(line)
			}
		}

		if err != nil && !errors.Is(err, bufio.ErrBufferFull) {
			return
		}
	}
}

func (process *remoteProcess) remember(line []byte) {
	process.mu.Lock()

	if len(process.tail) < remoteStderrTail {
		process.tail = append(process.tail, line...)
	}

	process.mu.Unlock()
}

// take acts on one marker line. Only the first start (or refusal) and the first exit after it count: the token is no
// secret from the program (it is in the wrapper's command line), so a repeated line must not panic the host or
// point a later kill somewhere else.
func (process *remoteProcess) take(fields []string) {
	if len(fields) == 0 {
		return
	}

	found := marker{kind: fields[0]}

	switch fields[0] {
	case "start":
		if len(fields) != 3 {
			return
		}

		found.group, _ = strconv.Atoi(fields[1])
		found.pid, _ = strconv.Atoi(fields[2])

		if found.group <= 1 || found.pid <= 1 {
			found.kind = "bad-start"
		}
	case "exit":
		process.takeExit(fields)

		return
	case "not-leader", "not-found", "not-executable":
	default:
		return
	}

	process.mu.Lock()

	if process.first {
		process.mu.Unlock()

		return
	}

	process.first = true

	if found.kind == "start" {
		process.started = true
		process.group = found.group
		process.pid = found.pid
	}

	process.mu.Unlock()

	select {
	case process.markers <- found:
	default:
	}
}

func (process *remoteProcess) takeExit(fields []string) {
	if len(fields) != 2 {
		return
	}

	code, err := strconv.Atoi(fields[1])
	if err != nil {
		return
	}

	process.mu.Lock()

	if !process.started || process.exitTaken {
		process.mu.Unlock()

		return
	}

	process.exitTaken = true
	process.exitCode = code

	process.mu.Unlock()

	close(process.exitSeen)
}

// abandon ends a run that never started: its ssh child, its pipes and its pump.
func (process *remoteProcess) abandon() {
	select {
	case <-process.cmdDone:
	case <-time.After(2 * time.Second):
		process.endSSH()

		<-process.cmdDone
	}

	// Nobody reads the program's pipes of a run that never started. Closing them first lets a pump that is blocked
	// on a full stderr pipe fail its write, keep reading ssh's side to the end and finish.
	_ = process.stdout.Close()
	_ = process.stderr.Close()

	<-process.pumpDone
}

// endSSH ends the local ssh child. It does not touch the router. It kills the pid alone: a mux client has no
// children, and Go does not signal a pid it has already waited for, so a reused id is never hit.
func (process *remoteProcess) endSSH() {
	_ = process.command.Process.Kill()
}

// reap works out how the run ended, and gives back its place among the eight once its ssh has ended.
func (process *remoteProcess) reap() {
	sawExit := false

	select {
	case <-process.exitSeen:
		sawExit = true
	case <-process.cmdDone:
		<-process.pumpDone

		select {
		case <-process.exitSeen:
			sawExit = true
		default:
		}
	}

	process.mu.Lock()

	switch {
	case sawExit && process.exitCode >= 129 && process.exitCode <= 192:
		process.exit = Exit{Code: -1, Signal: process.exitCode - 128}
	case sawExit:
		process.exit = Exit{Code: process.exitCode}
	case process.sent == SignalKill:
		process.exit = Exit{Code: -1, Signal: 9}
	case process.sent == SignalTerm:
		process.exit = Exit{Code: -1, Signal: 15}
	default:
		process.exit = Exit{Code: -1, Err: fmt.Errorf("the connection to the router was lost (run %s)", process.token)}

		process.remote.logf("the connection to the router was lost during %s (run %s, group %d, router pid %d); "+
			"the program may still run there, look for the token on the router", process.program, process.token, process.group, process.pid)
	}

	process.mu.Unlock()

	close(process.done)

	// The run's place is given back when its local ssh has ended, not at its exit line: until then its session is
	// still open on the master, and the cap of 8 is there to keep every session under the server's 10. The ssh ends
	// by itself, or when the host closes the run (core does so once the pipes are drained).
	<-process.cmdDone

	process.remote.release()
}

func (process *remoteProcess) PID() int {
	process.mu.Lock()

	defer process.mu.Unlock()

	return process.pid
}

func (process *remoteProcess) groupID() int {
	process.mu.Lock()

	defer process.mu.Unlock()

	return process.group
}

func (process *remoteProcess) Stdout() *os.File {
	return process.stdout
}

func (process *remoteProcess) Stderr() *os.File {
	return process.stderr
}

func (process *remoteProcess) Wait() Exit {
	<-process.done

	process.mu.Lock()

	defer process.mu.Unlock()

	return process.exit
}

// Signal asks the router to signal the program's group. It returns at once; the call goes out with the others that
// are due, one session at a time.
func (process *remoteProcess) Signal(signal Signal) error {
	if signal != SignalTerm && signal != SignalKill {
		return errors.New("runner: unsupported process signal")
	}

	select {
	case <-process.done:
		return os.ErrProcessDone
	default:
	}

	process.remote.requestKill(killRequest{process: process, signal: signal})

	return nil
}

func (process *remoteProcess) Close() error {
	process.closeOnce.Do(func() {
		process.endSSH()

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

type killRequest struct {
	process *remoteProcess
	signal  Signal
}

func (request killRequest) text(group int) string {
	if request.signal == SignalKill {
		return "kill -KILL -" + strconv.Itoa(group)
	}

	return "kill -TERM -" + strconv.Itoa(group)
}

// requestKill queues a signal. One goroutine sends the queue, so kill calls never overlap.
func (remote *Remote) requestKill(request killRequest) {
	remote.mu.Lock()

	remote.pending = append(remote.pending, request)
	start := !remote.loop
	remote.loop = true

	remote.mu.Unlock()

	if start {
		go remote.killLoop()
	}
}

func (remote *Remote) killLoop() {
	time.Sleep(remote.config.KillCoalesce)

	for {
		remote.mu.Lock()

		batch := remote.pending
		remote.pending = nil

		if len(batch) == 0 {
			remote.loop = false

			remote.mu.Unlock()

			return
		}

		remote.mu.Unlock()

		remote.sendKills(batch)
	}
}

// sendKills makes one ssh call for every group that is due: one `kill` per group. The call's exit status proves
// nothing (a group that ended by itself makes kill fail), so it is not read: the run's own end decides.
func (remote *Remote) sendKills(batch []killRequest) {
	if err := remote.checkMaster(); err != nil {
		for _, request := range batch {
			remote.logf("could not signal group %d of run %s (%s): %v", request.process.groupID(), request.process.token, request.process.program, err)
		}

		return
	}

	texts := make([]string, 0, len(batch))

	for _, request := range batch {
		group := request.process.groupID()

		if group <= 1 {
			continue
		}

		request.process.mu.Lock()

		if request.signal == SignalKill || request.process.sent == "" {
			request.process.sent = request.signal
		}

		request.process.mu.Unlock()

		texts = append(texts, request.text(group))
	}

	if len(texts) == 0 {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), remote.config.KillCallTimeout)

	defer cancel()

	command := exec.CommandContext(ctx, remote.config.SSH, remote.sshArguments(strings.Join(texts, "; "))...)

	command.Stdout = io.Discard
	command.Stderr = io.Discard

	configureCommand(command)

	if err := command.Run(); err != nil && ctx.Err() != nil {
		remote.logf("a kill call to the router timed out: %s", strings.Join(texts, "; "))
	}

	for _, request := range batch {
		if request.signal == SignalKill {
			request.process.endSSH()
		}
	}
}
