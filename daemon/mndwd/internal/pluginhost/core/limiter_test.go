package core

import (
	"context"
	"errors"
	"os/exec"
	"testing"
	"time"
)

func TestSeventeenthProcessGetsLimit(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	host := newLimitedProcessHost(NewLimiter(16, 128))

	for index := 0; index < 16; index++ {
		if _, err := host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}}); err != nil {
			t.Fatalf("StartProcess %d: %v", index+1, err)
		}
	}

	if _, err := host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}}); !isProcessError(err, ErrorLimit) {
		t.Fatalf("seventeenth process error = %v, want limit", err)
	}

	scope := host.config.PluginScope

	scope.End()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := scope.Wait(ctx); err != nil {
		t.Fatalf("process scope did not stop all children: %v", err)
	}

	freshScope := NewScope()

	if _, err := host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}, Scope: freshScope}); err != nil {
		t.Fatalf("process slot was not released after scope end: %v", err)
	}

	freshScope.End()

	if err := freshScope.Wait(ctx); err != nil {
		t.Fatalf("fresh process scope did not stop: %v", err)
	}
}

func TestLimiterIsPerHostValue(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	firstHost := newLimitedProcessHost(NewLimiter(1, 128))
	secondHost := newLimitedProcessHost(NewLimiter(1, 128))
	firstScope := NewScope()
	secondScope := NewScope()
	processSpec := func(scope *Scope) ProcessSpec {
		return ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}, Scope: scope}
	}

	if _, err := firstHost.StartProcess(processSpec(firstScope)); err != nil {
		t.Fatalf("first host failed to fill its cap: %v", err)
	}

	if _, err := firstHost.StartProcess(processSpec(firstScope)); !isProcessError(err, ErrorLimit) {
		t.Fatalf("second process in first host error = %v, want limit", err)
	}

	if _, err := secondHost.StartProcess(processSpec(secondScope)); err != nil {
		t.Fatalf("second host refused its first process: %v", err)
	}

	firstScope.End()
	secondScope.End()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	for _, scope := range []*Scope{firstScope, secondScope} {
		if err := scope.Wait(ctx); err != nil {
			t.Fatalf("process scope did not stop: %v", err)
		}
	}
}

func TestProcessPipeDescriptorsCountTowardLimit(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("sh is unavailable")
	}

	host := newLimitedProcessHost(NewLimiter(16, 3))
	firstScope := NewScope()

	if _, err := host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}, Scope: firstScope}); err != nil {
		t.Fatalf("first process start: %v", err)
	}

	if _, err := host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}, Scope: NewScope()}); !isProcessError(err, ErrorLimit) {
		t.Fatalf("second process start error = %v, want descriptor limit", err)
	}

	firstScope.End()

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)

	defer cancel()

	if err := firstScope.Wait(ctx); err != nil {
		t.Fatalf("first process scope did not stop: %v", err)
	}

	freshScope := NewScope()
	retry := time.NewTicker(time.Millisecond)

	defer retry.Stop()

	deadline := time.NewTimer(time.Second)

	defer deadline.Stop()

	for {
		_, err := host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "exec sleep 30"}, Scope: freshScope})
		if err == nil {
			break
		}

		if !isProcessError(err, ErrorLimit) {
			t.Fatalf("process start after pipe close: %v", err)
		}

		select {
		case <-deadline.C:
			t.Fatal("descriptor slots were not released after pipe close")
		case <-retry.C:
		}
	}

	freshScope.End()

	if err := freshScope.Wait(ctx); err != nil {
		t.Fatalf("fresh process scope did not stop: %v", err)
	}
}

func isProcessError(err error, code ErrorCode) bool {
	var processError *ProcessError

	return errors.As(err, &processError) && processError.Code == code
}

func newLimitedProcessHost(limiter *Limiter) *Host {
	return &Host{
		ctx:       context.Background(),
		config:    processDefaults(Config{Limiter: limiter, ProcessStopGrace: 10 * time.Millisecond, PipeIdleLimit: 20 * time.Millisecond}),
		events:    make(chan internalEvent, 128),
		processes: make(map[Handle]*managedProcess),
	}
}
