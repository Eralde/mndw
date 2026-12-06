package backend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"mndwd/internal/pluginhost/services"
)

// serviceProcess is what the supervisor holds of a running service. It is an interface so that a plugin
// served by another process (the shared host) can sit in a record beside one that is a child of the daemon.
type serviceProcess interface {
	// Pid is the process whose identity the service lease records.
	Pid() int
	// Wait blocks until the process is gone and reaped. Every call returns the first result.
	Wait() error
	// Terminate asks the process to stop. It does not wait.
	Terminate() error
	// Kill ends the process. It does not wait.
	Kill() error
}

// execProcess is a service that is a child of the daemon.
type execProcess struct {
	command     *exec.Cmd
	reapTimeout time.Duration
	logger      *slog.Logger

	waitOnce sync.Once
	waitErr  error
}

func newExecProcess(command *exec.Cmd, reapTimeout time.Duration, logger *slog.Logger) *execProcess {
	return &execProcess{command: command, reapTimeout: reapTimeout, logger: logger}
}

func (p *execProcess) Pid() int {
	if p.command.Process == nil {
		return 0
	}

	return p.command.Process.Pid
}

// Wait also sweeps the leader's session (waitServiceProcess); exec.Cmd.Wait itself may be called only once.
func (p *execProcess) Wait() error {
	p.waitOnce.Do(func() {
		p.waitErr = waitServiceProcess(p.command, p.reapTimeout, p.logger)
	})

	return p.waitErr
}

func (p *execProcess) Terminate() error {
	if p.command.Process == nil {
		return nil
	}

	return terminateExecProcess(p.command.Process)
}

func (p *execProcess) Kill() error {
	if p.command.Process == nil {
		return nil
	}

	return killExecProcess(p.command.Process)
}

// processExit broadcasts one Wait result to every lifecycle observer.
// Closing done synchronizes publication of err with all waiters.
type processExit struct {
	done chan struct{}
	err  error
}

// registeredProcess owns one exact handle.Wait result until the exit is consumed.
type registeredProcess struct {
	id            uint64
	runGeneration uint64
	handle        serviceProcess
	exit          *processExit
}

type launchIdentity struct {
	id            uint64
	runGeneration uint64
	done          chan struct{}
}

func newProcessExit() *processExit {
	return &processExit{done: make(chan struct{})}
}

func (p *processExit) wait() error {
	<-p.done

	return p.err
}

type ProcessIdentity struct {
	PID            int
	PGID           int
	StartTimeTicks uint64
	ExecutablePath string
	ExecutableDev  uint64
	ExecutableIno  uint64
}

type processReader interface {
	BootID() (string, error)
	ProcessIdentity(pid int) (ProcessIdentity, error)
}

type systemProcessReader struct{}

func (systemProcessReader) BootID() (string, error) { return readBootID() }

func (systemProcessReader) ProcessIdentity(pid int) (ProcessIdentity, error) {
	return ReadProcessIdentity(pid)
}

func validateServiceLease(lease ServiceLease, reader processReader) (bool, error) {
	if !completeServiceLease(lease) {
		return false, fmt.Errorf("lease is incomplete")
	}

	bootID, err := reader.BootID()
	if err != nil {
		return false, fmt.Errorf("read boot ID: %w", err)
	}

	if bootID != lease.BootID {
		return false, nil
	}

	identity, err := reader.ProcessIdentity(lease.PID)
	if err != nil {
		return false, nil
	}

	return processIdentityMatchesLease(lease, identity), nil
}

func completeServiceLease(lease ServiceLease) bool {
	return lease.BootID != "" && lease.PID > 0 && lease.PGID > 0 && lease.StartTimeTicks != 0 && lease.ExecutablePath != "" &&
		(!lease.Guest || lease.SessionID > 0)
}

func processIdentityMatchesLease(lease ServiceLease, identity ProcessIdentity) bool {
	return identity.PID == lease.PID && identity.PGID == lease.PGID && identity.StartTimeTicks == lease.StartTimeTicks &&
		identity.ExecutablePath == lease.ExecutablePath && identity.ExecutableDev == lease.ExecutableDev &&
		identity.ExecutableIno == lease.ExecutableIno
}

func (s *Supervisor) prepareStart(paths RuntimePaths, spec ServiceSpec) (ValidatedCommand, error) {
	if err := paths.Ensure(); err != nil {
		return ValidatedCommand{}, err
	}

	if err := recoverStaleRuntime(paths, s.cfg.FinalReapTimeout, s.cfg.Logger); err != nil {
		s.cfg.Logger.Warn("stale service recovery failed", "plugin", spec.PluginID, "error", err)
	}

	if err := removeRuntimeEvidence(paths); err != nil {
		return ValidatedCommand{}, err
	}

	allowRootSymlink := spec.Builtin && s.cfg.AllowSymlinkedBuiltinRoot

	if spec.Runtime == runtimeLua {
		return validateHostScript(spec.Dir, spec.Command, allowRootSymlink)
	}

	if allowRootSymlink {
		return validateBuiltinCommand(spec.Dir, spec.Command)
	}

	return ValidateCommand(spec.Dir, spec.Command)
}

// The runtimes of a plugin that a host process serves. The manifest validator accepts exactly these two.
const (
	runtimeLua    = "embedded-lua"
	runtimeFramed = "native-guest"
)

// hostArguments returns the target passed to `backend host`. The plugin's own arguments follow `--`, so the host's
// flag parser cannot take one of them for its own.
func hostArguments(spec ServiceSpec, validated ValidatedCommand) []string {
	target := "--lua"

	if spec.Runtime == runtimeFramed {
		target = "--guest"
	}

	arguments := []string{target, validated.Path}

	if len(spec.Args) > 0 {
		arguments = append(append(arguments, "--"), spec.Args...)
	}

	return arguments
}

func (s *Supervisor) hostCommand(spec ServiceSpec, validated ValidatedCommand) (*exec.Cmd, error) {
	if s.cfg.HostExecutable == "" {
		return nil, errors.New("host executable is unknown")
	}

	arguments := append([]string{"backend", "host"}, hostArguments(spec, validated)...)

	return exec.Command(s.cfg.HostExecutable, arguments...), nil
}

func hostDeclarationsJSON(spec ServiceSpec) (string, error) {
	encoded, err := json.Marshal(services.Declarations{
		Capabilities: spec.Capabilities,
		HostAPI:      spec.HostAPI,
		HostServices: spec.HostServices,
		Routes:       spec.Routes,
	})
	if err != nil {
		return "", fmt.Errorf("encode host declarations: %w", err)
	}

	return string(encoded), nil
}

func (s *Supervisor) hostEnvironment(spec ServiceSpec, paths RuntimePaths, memoryLimit string) EnvironmentSpec {
	// Current declaration fields are JSON-safe strings, integers, maps and slices, so json.Marshal cannot fail.
	declarations, _ := hostDeclarationsJSON(spec)

	return EnvironmentSpec{
		Path:             os.Getenv("PATH"),
		PluginID:         spec.PluginID,
		PluginDir:        spec.Dir,
		PluginDataDir:    serviceDataDir(s.cfg.PluginDataRoot, spec),
		PluginRuntimeDir: paths.PluginDir,
		BackendSocket:    paths.BackendSocket,
		ProtocolVersion:  spec.ProtocolVersion,
		RCISessionSocket: spec.RCISessionSocket,
		Service:          true,
		HostDeclarations: declarations,
		HostMemoryLimit:  memoryLimit,
	}
}

func (s *Supervisor) launchService(ctx context.Context, spec ServiceSpec, paths RuntimePaths, validated ValidatedCommand) (serviceProcess, *StderrRing, error) {
	if spec.Runtime == runtimeFramed && !s.cfg.FramedOwnHost {
		return s.loadIntoSharedHost(ctx, spec, paths, validated)
	}

	command := exec.Command(validated.Path, spec.Args...)
	environment := EnvironmentSpec{
		Path:             os.Getenv("PATH"),
		PluginID:         spec.PluginID,
		PluginDir:        spec.Dir,
		PluginDataDir:    serviceDataDir(s.cfg.PluginDataRoot, spec),
		PluginRuntimeDir: paths.PluginDir,
		BackendSocket:    paths.BackendSocket,
		ProtocolVersion:  spec.ProtocolVersion,
		RCISessionSocket: spec.RCISessionSocket,
		Service:          true,
	}

	if spec.Runtime != "" {
		var err error

		command, err = s.hostCommand(spec, validated)
		if err != nil {
			return nil, nil, err
		}

		environment = s.hostEnvironment(spec, paths, s.cfg.HostMemoryLimit)
	}

	configureServiceCommand(command)

	command.Dir = spec.Dir
	command.Env = BuildChildEnvironment(environment)
	stderr := NewStderrRing(4<<10, 64)
	command.Stderr = stderr
	command.WaitDelay = s.cfg.FinalReapTimeout

	if err := command.Start(); err != nil {
		return nil, nil, err
	}

	return newExecProcess(command, s.cfg.FinalReapTimeout, s.cfg.Logger), stderr, nil
}

func (s *Supervisor) loadIntoSharedHost(
	ctx context.Context,
	spec ServiceSpec,
	paths RuntimePaths,
	validated ValidatedCommand,
) (serviceProcess, *StderrRing, error) {
	stderr := NewStderrRing(4<<10, 64)

	if s.cfg.HostExecutable == "" {
		return nil, stderr, errors.New("host executable is unknown")
	}

	loadCtx, cancel := context.WithTimeout(ctx, s.cfg.ReadinessTimeout)

	defer cancel()

	environment := BuildChildEnvironment(s.hostEnvironment(spec, paths, ""))
	env := make(map[string]string, len(environment))

	for _, entry := range environment {
		key, value, ok := strings.Cut(entry, "=")

		if ok {
			env[key] = value
		}
	}

	process, err := s.sharedHost.Load(loadCtx, spec.PluginID, hostArguments(spec, validated), env, stderr)
	if err != nil {
		return nil, stderr, err
	}

	return process, stderr, nil
}

func (s *Supervisor) reapUnregisteredProcess(pluginID string, process *registeredProcess) {
	s.mu.Lock()

	record := s.serviceRecordLocked(pluginID)
	owned := record != nil && record.service.process() == process && !record.service.registered()

	s.unlock()

	if !owned {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), s.cfg.StopTimeout+s.cfg.FinalReapTimeout)

	defer cancel()

	_ = s.stopProcess(ctx, pluginID, stopRelease)
}

func serviceDataDir(root string, spec ServiceSpec) string {
	if root == "" {
		return spec.Dir
	}

	path := filepath.Join(root, spec.PluginID)

	if err := os.MkdirAll(path, 0o700); err == nil {
		_ = os.Chmod(path, 0o700)
	}

	return path
}

func waitForProcessExit(done <-chan struct{}, timeout time.Duration) bool {
	if timeout <= 0 {
		select {
		case <-done:
			return true
		default:
			return false
		}
	}

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

func waitForProcessExitContext(ctx context.Context, done <-chan struct{}, timeout time.Duration) (bool, error) {
	select {
	case <-done:
		return true, nil
	default:
	}

	if err := ctx.Err(); err != nil {
		return false, err
	}

	if timeout <= 0 {
		return false, nil
	}

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	select {
	case <-done:
		return true, nil
	case <-ctx.Done():
		select {
		case <-done:
			return true, nil
		default:
		}

		return false, ctx.Err()
	case <-timer.C:
		select {
		case <-done:
			return true, nil
		default:
		}

		if err := ctx.Err(); err != nil {
			return false, err
		}

		return false, nil
	}
}

func waitForProcessReap(ctx context.Context, done <-chan struct{}, timeout time.Duration) (bool, error) {
	select {
	case <-done:
		return true, nil
	default:
	}

	if timeout <= 0 {
		return false, ctx.Err()
	}

	timer := time.NewTimer(timeout)

	defer timer.Stop()

	ctxDone := ctx.Done()
	var ctxErr error

	for {
		select {
		case <-done:
			return true, ctxErr
		case <-ctxDone:
			ctxErr = ctx.Err()
			ctxDone = nil
		case <-timer.C:
			select {
			case <-done:
				return true, ctxErr
			default:
			}

			if ctxErr == nil {
				ctxErr = ctx.Err()
			}

			return false, ctxErr
		}
	}
}

func removeRuntimeEvidence(paths RuntimePaths) error {
	// The persistent-RCI listener is a daemon-owned facility and intentionally
	// outlives child start, crash, and restart. Its reconciler owns this socket.
	for _, path := range []string{paths.BackendSocket, paths.ServiceLease} {
		if err := removeIfExists(path); err != nil {
			return err
		}
	}

	return nil
}

func removeIfExists(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	return nil
}

// reapProcessGroup waits up to timeout for the process group to exit, polling
// every 10ms and escalating to SIGKILL once the deadline elapses. A timeout of
// zero or less skips the wait entirely. It does not remove runtime evidence;
// the caller owns that cleanup.
func reapProcessGroup(pgid int, timeout time.Duration) {
	reapProcessGroupWith(pgid, timeout, processGroupAlive, killExecGroup)
}

func reapProcessGroupWith(pgid int, timeout time.Duration, alive func(int) bool, kill func(int) error) {
	if timeout <= 0 {
		return
	}

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(10 * time.Millisecond)

	defer ticker.Stop()

	for alive(pgid) {
		select {
		case <-deadline.C:
			_ = kill(pgid)

			return
		case <-ticker.C:
		}
	}
}

func reapProcessWith(pid int, timeout time.Duration, alive func(int) bool, kill func(int) error) {
	if timeout <= 0 {
		return
	}

	deadline := time.NewTimer(timeout)

	defer deadline.Stop()

	ticker := time.NewTicker(10 * time.Millisecond)

	defer ticker.Stop()

	for alive(pid) {
		select {
		case <-deadline.C:
			_ = kill(pid)

			return
		case <-ticker.C:
		}
	}
}

func writeProcessLease(path string, pid int) error {
	lease, err := serviceLeaseForPID(pid)
	if err != nil {
		return err
	}

	return WriteServiceLease(path, lease)
}

func writeLeaseFor(path string, process serviceProcess) error {
	guest, ok := process.(guestHostProcess)

	if !ok {
		return writeProcessLease(path, process.Pid())
	}

	lease, err := serviceLeaseForPID(process.Pid())
	if err != nil {
		return err
	}

	hostPID := guest.HostPid()

	if hostPID <= 0 {
		return fmt.Errorf("shared host process has no positive PID")
	}

	lease.Guest = true
	lease.SessionID = hostPID

	return WriteServiceLease(path, lease)
}

func serviceLeaseForPID(pid int) (ServiceLease, error) {
	reader := systemProcessReader{}
	bootID, err := reader.BootID()
	if err != nil {
		return ServiceLease{}, err
	}

	if bootID == "" {
		return ServiceLease{}, fmt.Errorf("boot ID is empty")
	}

	identity, err := reader.ProcessIdentity(pid)
	if err != nil {
		return ServiceLease{}, err
	}

	return ServiceLease{
		BootID:         bootID,
		PID:            identity.PID,
		PGID:           identity.PGID,
		StartTimeTicks: identity.StartTimeTicks,
		ExecutablePath: identity.ExecutablePath,
		ExecutableDev:  identity.ExecutableDev,
		ExecutableIno:  identity.ExecutableIno,
	}, nil
}
