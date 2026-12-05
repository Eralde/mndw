package run

import (
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

type testProcessRunner struct {
	local    runner.Runner
	scripted runner.Runner
	policy   *services.ExecPolicy
}

func (testRunner *testProcessRunner) Start(program runner.Program) (runner.Process, error) {
	if testRunner.policy.IsOwnBackendPath(program.Path) {
		return testRunner.local.Start(program)
	}

	return testRunner.scripted.Start(program)
}
