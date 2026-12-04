//go:build linux

package backend

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type sessionProcess struct {
	PID            int
	PGID           int
	SessionID      int
	State          byte
	StartTimeTicks uint64
}

type sessionSweepReader interface {
	Processes() ([]sessionProcess, error)
	ProcessEnvironment(pid int) ([]byte, error)
	SignalProcess(pid int, signal syscall.Signal) error
	SignalProcessGroup(pgid int, signal syscall.Signal) error
	ProcessGroupAlive(pgid int) bool
}

type staleRecoveryReader interface {
	processReader
	sessionSweepReader
}

type sessionSweepGuard struct {
	pluginID      string
	minimumStart  uint64
	requireMark   bool
	anyPluginMark bool
}

func waitServiceProcess(command *exec.Cmd, timeout time.Duration, logger *slog.Logger) error {
	if command.Process == nil {
		return command.Wait()
	}

	var info unix.Siginfo

	for {
		err := unix.Waitid(unix.P_PID, command.Process.Pid, &info, unix.WEXITED|unix.WNOWAIT, nil)
		if errors.Is(err, unix.EINTR) {
			continue
		}

		if err != nil {
			logger.Warn("wait for service leader without reaping failed", "pid", command.Process.Pid, "error", err)

			return command.Wait()
		}

		break
	}

	sweepSession(command.Process.Pid, sessionSweepGuard{}, timeout, systemProcessReader{}, logger)

	return command.Wait()
}

func sweepSession(sessionID int, guard sessionSweepGuard, timeout time.Duration, reader sessionSweepReader, logger *slog.Logger) {
	if logger == nil {
		logger = slog.Default()
	}

	deadline := time.Now().Add(timeout)

	for {
		processes, err := reader.Processes()
		if err != nil {
			logger.Warn("read process table during service session sweep failed", "session", sessionID, "error", err)

			return
		}

		var matches []sessionProcess

		for _, process := range processes {
			if process.SessionID != sessionID || process.PID <= 0 || process.State == 'Z' || process.State == 'X' {
				continue
			}

			if process.StartTimeTicks < guard.minimumStart {
				continue
			}

			if guard.requireMark {
				environment, err := reader.ProcessEnvironment(process.PID)
				if err != nil {
					continue
				}

				hasMark := processHasPluginMark(environment, guard.pluginID)

				if guard.anyPluginMark {
					hasMark = processHasAnyPluginMark(environment)
				}

				if !hasMark {
					continue
				}
			}

			matches = append(matches, process)
		}

		if len(matches) == 0 {
			return
		}

		if !time.Now().Before(deadline) {
			logger.Warn("service session sweep left processes", "session", sessionID, "pids", sessionProcessIDs(matches), "timeout", timeout)

			return
		}

		for _, process := range matches {
			if err := reader.SignalProcess(process.PID, syscall.SIGKILL); err != nil {
				logger.Warn("kill service session process failed", "session", sessionID, "pid", process.PID, "error", err)
			}
		}

		delay := time.Until(deadline)

		if delay > 10*time.Millisecond {
			delay = 10 * time.Millisecond
		}

		timer := time.NewTimer(delay)

		<-timer.C
	}
}

func processHasPluginMark(environment []byte, pluginID string) bool {
	if pluginID == "" {
		return false
	}

	want := "MNDW_PLUGIN_ID=" + pluginID

	for _, entry := range strings.Split(string(environment), "\x00") {
		if entry == want {
			return true
		}
	}

	return false
}

func processHasAnyPluginMark(environment []byte) bool {
	const prefix = "MNDW_PLUGIN_ID="

	for _, entry := range strings.Split(string(environment), "\x00") {
		if strings.HasPrefix(entry, prefix) && len(entry) > len(prefix) {
			return true
		}
	}

	return false
}

func sessionProcessIDs(processes []sessionProcess) []int {
	ids := make([]int, 0, len(processes))

	for _, process := range processes {
		ids = append(ids, process.PID)
	}

	return ids
}

func (systemProcessReader) Processes() ([]sessionProcess, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}

	processes := make([]sessionProcess, 0, len(entries))

	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}

		data, err := os.ReadFile(filepath.Join("/proc", entry.Name(), "stat"))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}

		if err != nil {
			return nil, fmt.Errorf("read process %d stat: %w", pid, err)
		}

		process, err := parseSessionProcessStat(pid, data)
		if err != nil {
			continue
		}

		processes = append(processes, process)
	}

	return processes, nil
}

func (systemProcessReader) ProcessEnvironment(pid int) ([]byte, error) {
	return os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "environ"))
}

func (systemProcessReader) SignalProcess(pid int, signal syscall.Signal) error {
	err := syscall.Kill(pid, signal)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}

	return err
}

func (systemProcessReader) SignalProcessGroup(pgid int, signal syscall.Signal) error {
	err := syscall.Kill(-pgid, signal)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}

	return err
}

func (systemProcessReader) ProcessGroupAlive(pgid int) bool {
	return processGroupAlive(pgid)
}

func parseSessionProcessStat(pid int, data []byte) (sessionProcess, error) {
	closeParen := strings.LastIndexByte(string(data), ')')

	if closeParen < 0 || closeParen+2 >= len(data) {
		return sessionProcess{}, fmt.Errorf("malformed process stat")
	}

	fields := strings.Fields(string(data)[closeParen+2:])

	if len(fields) <= 19 {
		return sessionProcess{}, fmt.Errorf("truncated process stat")
	}

	pgid, err := strconv.Atoi(fields[2])
	if err != nil {
		return sessionProcess{}, fmt.Errorf("parse process group: %w", err)
	}

	sessionID, err := strconv.Atoi(fields[3])
	if err != nil {
		return sessionProcess{}, fmt.Errorf("parse session ID: %w", err)
	}

	startTime, err := strconv.ParseUint(fields[19], 10, 64)
	if err != nil {
		return sessionProcess{}, fmt.Errorf("parse process start time: %w", err)
	}

	return sessionProcess{
		PID:            pid,
		PGID:           pgid,
		SessionID:      sessionID,
		State:          fields[0][0],
		StartTimeTicks: startTime,
	}, nil
}

func recoverStaleRuntime(paths RuntimePaths, timeout time.Duration, logger *slog.Logger) error {
	return recoverStaleRuntimeLinuxWithReader(paths, timeout, systemProcessReader{}, logger)
}

func recoverStaleRuntimeLinuxWithReader(paths RuntimePaths, timeout time.Duration, reader staleRecoveryReader, logger *slog.Logger) error {
	lease, err := ReadServiceLease(paths.ServiceLease)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		_ = removeIfExists(paths.ServiceLease)

		return err
	}

	if !completeServiceLease(lease) {
		_ = removeRuntimeEvidence(paths)

		return fmt.Errorf("lease is incomplete")
	}

	bootID, err := reader.BootID()
	if err != nil {
		_ = removeRuntimeEvidence(paths)

		return fmt.Errorf("read boot ID: %w", err)
	}

	if bootID != lease.BootID {
		return removeRuntimeEvidence(paths)
	}

	if paths.PluginID == sharedHostRuntimeDir {
		return recoverStaleSharedHostLease(paths, lease, timeout, reader, logger)
	}

	if lease.Guest {
		return recoverStaleGuestLease(paths, lease, timeout, reader, logger)
	}

	identity, identityErr := reader.ProcessIdentity(lease.PID)
	leaderMatches := identityErr == nil && processIdentityMatchesLease(lease, identity)

	if leaderMatches && lease.PGID == lease.PID {
		if err := reader.SignalProcessGroup(lease.PGID, syscall.SIGTERM); err != nil {
			return err
		}

		reapProcessGroupWith(
			lease.PGID,
			timeout,
			reader.ProcessGroupAlive,
			func(pgid int) error { return reader.SignalProcessGroup(pgid, syscall.SIGKILL) },
		)
	}

	sweepSession(lease.PID, sessionSweepGuard{
		pluginID:     paths.PluginID,
		minimumStart: lease.StartTimeTicks,
		requireMark:  true,
	}, timeout, reader, logger)

	return removeRuntimeEvidence(paths)
}

func recoverStaleGuestLease(
	paths RuntimePaths,
	lease ServiceLease,
	timeout time.Duration,
	reader staleRecoveryReader,
	logger *slog.Logger,
) error {
	identity, identityErr := reader.ProcessIdentity(lease.PID)
	leaderMatches := identityErr == nil && processIdentityMatchesLease(lease, identity)

	if leaderMatches {
		if err := reader.SignalProcess(lease.PID, syscall.SIGTERM); err != nil {
			return err
		}

		stillMatches := func(pid int) bool {
			identity, err := reader.ProcessIdentity(pid)

			return err == nil && processIdentityMatchesLease(lease, identity)
		}

		reapProcessWith(lease.PID, timeout, stillMatches, func(pid int) error {
			if !stillMatches(pid) {
				return nil
			}

			return reader.SignalProcess(pid, syscall.SIGKILL)
		})
	}

	sweepSession(lease.SessionID, sessionSweepGuard{
		pluginID:     paths.PluginID,
		minimumStart: lease.StartTimeTicks,
		requireMark:  true,
	}, timeout, reader, logger)

	return removeRuntimeEvidence(paths)
}

func recoverStaleSharedHostLease(
	paths RuntimePaths,
	lease ServiceLease,
	timeout time.Duration,
	reader staleRecoveryReader,
	logger *slog.Logger,
) error {
	if lease.Guest {
		return removeRuntimeEvidence(paths)
	}

	identity, identityErr := reader.ProcessIdentity(lease.PID)
	leaderMatches := identityErr == nil && processIdentityMatchesLease(lease, identity)

	if leaderMatches && lease.PGID == lease.PID {
		if err := reader.SignalProcessGroup(lease.PGID, syscall.SIGTERM); err != nil {
			return err
		}

		reapProcessGroupWith(
			lease.PGID,
			timeout,
			reader.ProcessGroupAlive,
			func(pgid int) error { return reader.SignalProcessGroup(pgid, syscall.SIGKILL) },
		)
	}

	sweepSession(lease.PID, sessionSweepGuard{
		minimumStart:  lease.StartTimeTicks,
		requireMark:   true,
		anyPluginMark: true,
	}, timeout, reader, logger)

	return removeRuntimeEvidence(paths)
}
