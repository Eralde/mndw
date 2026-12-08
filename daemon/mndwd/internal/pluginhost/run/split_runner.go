package run

import (
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

// splitRunner starts the plugin's own files with the local runner and every other program with another one: the
// scripted runner under the test host, the remote runner under `mndw dev --ssh`.
type splitRunner struct {
	own    runner.Runner
	other  runner.Runner
	policy *services.ExecPolicy
}

func (split *splitRunner) Start(program runner.Program) (runner.Process, error) {
	if split.policy.IsOwnBackendPath(program.Path) {
		return split.own.Start(program)
	}

	return split.other.Start(program)
}
