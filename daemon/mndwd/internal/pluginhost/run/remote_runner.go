package run

import (
	"fmt"
	"io"

	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

// routerPath is the PATH sent with every program on the router. A variable only so that a test, whose pretend router
// keeps its programs elsewhere, can point it at them.
var routerPath = runner.RouterPath

// remoteRunnerFromEnvironment returns the remote runner that MNDW_DEV_EXEC_SSH asks for, or nil when it is not set.
// With a record part, the runs of that one program are also saved as scenario files.
// Only the dev daemon sets it, and only under --dev; the host does not know the flag and trusts its environment.
// The test host runs its programs from a scenario, so it never takes one.
func remoteRunnerFromEnvironment(options hostOptions, lookup func(string) (string, bool), logWriter io.Writer) (runner.Runner, error) {
	if lookup == nil || options.testMode {
		return nil, nil
	}

	value, set := lookup(services.DevExecSSHEnv)

	if !set || value == "" {
		return nil, nil
	}

	setting, err := services.ParseDevExecSSH(value)
	if err != nil {
		return nil, err
	}

	remote, err := runner.NewRemote(runner.RemoteConfig{Target: setting.Target, Control: setting.Control, Path: routerPath, Log: logWriter})
	if err != nil {
		return nil, fmt.Errorf("%s: %w", services.DevExecSSHEnv, err)
	}

	if setting.Record != nil {
		return runner.NewRecorder(remote, runner.RecordConfig{Program: setting.Record.Program, Dir: setting.Record.Dir, Log: logWriter}), nil
	}

	return remote, nil
}
