package core

import (
	"context"
	"sync"
)

// ScopeState describes whether a resource scope accepts new work.
type ScopeState uint8

const (
	ScopeOpen ScopeState = iota
	ScopeClosing
	ScopeClosed
)

// Scope owns work until it has delivered its final event and released itself.
type Scope struct {
	mu        sync.Mutex
	state     ScopeState
	context   context.Context
	cancel    context.CancelFunc
	resources map[uint64]func()
	nextID    uint64
	done      chan struct{}
}

// NewScope creates an open scope with its own cancellation context.
func NewScope() *Scope {
	ctx, cancel := context.WithCancel(context.Background())

	return &Scope{
		context:   ctx,
		cancel:    cancel,
		resources: make(map[uint64]func()),
		done:      make(chan struct{}),
	}
}

// Add registers a resource end function and returns a release function.
func (scope *Scope) Add(end func()) (func(), bool) {
	if scope == nil {
		return func() {}, false
	}

	scope.mu.Lock()

	if scope.state != ScopeOpen {
		scope.mu.Unlock()

		return func() {}, false
	}

	id := scope.nextID
	scope.nextID++
	scope.resources[id] = end

	scope.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() { scope.release(id) })
	}, true
}

// Go runs a task with this scope's context and keeps the scope open until it returns.
func (scope *Scope) Go(task func(context.Context)) bool {
	if task == nil {
		return false
	}

	release, accepted := scope.Add(nil)

	if !accepted {
		return false
	}

	go func() {
		defer release()

		task(scope.context)
	}()

	return true
}

// End closes admission, cancels tasks and asks owned resources to stop.
func (scope *Scope) End() {
	if scope == nil {
		return
	}

	scope.mu.Lock()

	if scope.state != ScopeOpen {
		scope.mu.Unlock()

		return
	}

	scope.state = ScopeClosing
	resources := make([]func(), 0, len(scope.resources))

	for _, end := range scope.resources {
		if end != nil {
			resources = append(resources, end)
		}
	}

	if len(scope.resources) == 0 {
		scope.state = ScopeClosed

		close(scope.done)
	}

	scope.mu.Unlock()

	scope.cancel()

	for _, end := range resources {
		end()
	}
}

// State returns the scope's current lifecycle state.
func (scope *Scope) State() ScopeState {
	if scope == nil {
		return ScopeClosed
	}

	scope.mu.Lock()

	defer scope.mu.Unlock()

	return scope.state
}

// Context returns the context canceled when the scope starts closing.
func (scope *Scope) Context() context.Context {
	if scope == nil {
		return context.Background()
	}

	return scope.context
}

// Done closes when End has been called and every resource has released itself.
func (scope *Scope) Done() <-chan struct{} {
	if scope == nil {
		closed := make(chan struct{})

		close(closed)

		return closed
	}

	return scope.done
}

// Wait waits until the scope has ended and every resource has released itself.
func (scope *Scope) Wait(ctx context.Context) error {
	if scope == nil {
		return nil
	}

	select {
	case <-scope.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (scope *Scope) release(id uint64) {
	scope.mu.Lock()
	delete(scope.resources, id)

	if scope.state == ScopeClosing && len(scope.resources) == 0 {
		scope.state = ScopeClosed

		close(scope.done)
	}

	scope.mu.Unlock()
}
