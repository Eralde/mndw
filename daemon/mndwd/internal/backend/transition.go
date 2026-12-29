package backend

import (
	"context"
	"errors"

	"mndwd/internal/pluginhost/core"
)

// Intent is the desired runtime state for one plugin.
type Intent int

const (
	IntentRun Intent = iota
	IntentStop
	IntentRemove
)

// Operation is the accepted lifecycle operation currently owning a plugin.
type Operation int

const (
	OpNone Operation = iota
	OpStarting
	OpStopping
	OpRestarting
	OpUpdating
	OpDeleting
	OpInstalling
	// OpRemoving is the reconcile-driven removal run: it stops the service of a plugin whose durable state says the
	// removal is pending and does no file or state cleanup. A management delete supersedes it and finishes the
	// removal.
	OpRemoving
)

var errSuperseded = errors.New("operation superseded")

type operationRun struct {
	name                   string
	generation             uint64
	op                     Operation
	targetIntent           Intent
	shutdownReason         core.ShutdownReason
	interruptedCleanup     *CleanupResult
	interruptedCleanupErr  error
	discardRecordOnFailure bool
	ctx                    context.Context
	done                   chan struct{}
	result                 error
	completed              bool
	workDone               chan struct{}
	cancel                 context.CancelFunc
}

type beginOutcome struct {
	run                *operationRun
	joined             bool
	conflict           bool
	removeIntent       bool
	supersededWorkDone <-chan struct{}
}

func waitRun(run *operationRun) error {
	<-run.done

	return run.result
}
