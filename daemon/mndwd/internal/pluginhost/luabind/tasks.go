package luabind

import (
	"context"
	"fmt"
	"path/filepath"
	"runtime"
	"strings"

	lua "github.com/yuin/gopher-lua"
	"mndwd/internal/pluginhost/core"
)

type taskKind uint8

const (
	taskHTTP taskKind = iota + 1
	taskWebSocket
	taskTimer
	taskSpawn
	taskShutdown
)

func (kind taskKind) String() string {
	switch kind {
	case taskHTTP:
		return "http"
	case taskWebSocket:
		return "websocket"
	case taskTimer:
		return "timer"
	case taskSpawn:
		return "spawn"
	case taskShutdown:
		return "shutdown"
	default:
		return "unknown"
	}
}

type pendingKind uint8

const (
	pendingNone pendingKind = iota
	pendingSocketReceive
	pendingProcessRead
	pendingProcessWait
	pendingAsyncCall
	pendingSleep
	pendingEventWait
)

type task struct {
	thread            *lua.LState
	threadCancel      func()
	function          *lua.LFunction
	args              []lua.LValue
	resumeValues      []lua.LValue
	resumeResultCount int
	kind              taskKind
	route             int
	request           core.Handle
	socket            core.Handle
	pending           pendingKind
	pendingHandle     core.Handle
	suspended         bool
	started           bool
	dead              bool
	originTimer       core.Handle
	timers            map[core.Handle]struct{}
	processes         map[core.Handle]struct{}
	subscriptions     map[*luaSubscription]struct{}
	timerCanceled     bool
	scope             *core.Scope
	endScope          bool
	eventWait         *eventWaiter
}

type eventState struct {
	waiters []*eventWaiter
}

type eventWaiter struct {
	event   *eventState
	task    *task
	timer   core.Handle
	release func()
}

type sleepWaiter struct {
	task    *task
	release func()
}

type asyncResult struct {
	value any
	err   error
}

type asyncCall struct {
	task    *task
	finish  func(any, error) []lua.LValue
	cancel  context.CancelFunc
	release func()
}

type timerTask struct {
	function *lua.LFunction
	every    bool
	running  bool
	owner    *task
	scope    *core.Scope
	release  func()
}

type suspendedTaskSentinel struct{}

func (suspendedTaskSentinel) String() string {
	return "host operation attempted while its task was suspended"
}

type goStackResult uint8

const (
	goStackCallR goStackResult = iota + 1
	goStackThreadRun
	goStackRanOffEnd
)

func (result goStackResult) String() string {
	switch result {
	case goStackCallR:
		return "found callR"
	case goStackThreadRun:
		return "found threadRun"
	default:
		return "ran off the end"
	}
}

func (binding *Binding) enqueue(next *task) {
	if next.scope == nil {
		next.scope = binding.config.PluginScope
	}

	next.thread, next.threadCancel = binding.state.NewThread()
	next.timers = make(map[core.Handle]struct{})
	next.processes = make(map[core.Handle]struct{})
	binding.tasks[next.thread] = next
	binding.queued = append(binding.queued, next)
}

func (binding *Binding) startAsyncCall(state *lua.LState, current *task, run func(context.Context) (any, error), finish func(any, error) []lua.LValue) bool {
	_, started := binding.startAsyncCallHandle(state, current, run, finish)

	return started
}

// startAsyncCallHandle is startAsyncCall that also says which call it started, so that the caller can ask later
// whether it is still pending.
func (binding *Binding) startAsyncCallHandle(state *lua.LState, current *task, run func(context.Context) (any, error), finish func(any, error) []lua.LValue) (core.Handle, bool) {
	scope := current.scope

	if scope == nil {
		scope = binding.config.PluginScope
	}

	parent := binding.config.Context

	if scope != nil {
		parent = scope.Context()
	}

	ctx, cancel := context.WithCancel(parent)
	handle := binding.host.NewCompletionHandle()
	call := &asyncCall{task: current, finish: finish, cancel: cancel}

	if scope != nil {
		release, accepted := scope.Add(cancel)

		if !accepted {
			cancel()
			state.Push(lua.LNil)
			state.Push(lua.LString("canceled"))
			state.Push(lua.LString("resource scope is closing"))

			return 0, false
		}

		call.release = release
	}

	binding.asyncCalls[handle] = call
	current.timers[handle] = struct{}{}

	binding.suspend(current, handle, pendingAsyncCall)

	go func() {
		value, err := run(ctx)

		binding.host.Complete(handle, asyncResult{value: value, err: err})
	}()

	return handle, true
}

func (binding *Binding) asyncCallFired(event core.Event) bool {
	call := binding.asyncCalls[event.Handle]

	if call == nil {
		return false
	}

	result, ok := event.Result.(asyncResult)

	if !ok {
		result.err = fmt.Errorf("invalid asynchronous host result")
	}

	delete(binding.asyncCalls, event.Handle)
	delete(call.task.timers, event.Handle)

	if binding.pending[event.Handle] == call.task {
		delete(binding.pending, event.Handle)
	}

	call.task.pending = pendingNone
	call.task.pendingHandle = 0
	call.task.suspended = false

	call.cancel()

	if call.release != nil {
		call.release()
	}

	values := call.finish(result.value, result.err)

	binding.resumeTask(call.task, values...)

	return true
}

func (binding *Binding) startQueued() {
	for len(binding.queued) > 0 {
		next := binding.queued[0]
		binding.queued[0] = nil
		binding.queued = binding.queued[1:]

		if next.timerCanceled || next.kind == taskTimer && next.scope != nil && next.scope.State() != core.ScopeOpen {
			if timer := binding.timers[next.originTimer]; timer != nil {
				delete(binding.timers, next.originTimer)

				if timer.owner != nil {
					delete(timer.owner.timers, next.originTimer)
				}

				if timer.release != nil {
					timer.release()
				}
			}

			binding.endTask(next, nil, false)

			continue
		}

		values := next.resumeValues
		next.resumeValues = nil

		binding.resumeTask(next, values...)
	}
}

func (binding *Binding) resumeTask(current *task, values ...lua.LValue) {
	if current.dead {
		return
	}

	function := current.function
	arguments := current.args

	if current.started {
		function = nil
		arguments = realResumeValues(values, current.resumeResultCount)
		current.resumeResultCount = 0
	} else {
		current.started = true
	}

	current.function = nil
	current.args = nil

	binding.activeTaskMu.Lock()

	binding.activeTask = current
	binding.activeTaskCancel = current.threadCancel

	binding.activeTaskMu.Unlock()

	status, results, panicValue, err := binding.resume(current, function, arguments...)

	binding.activeTaskMu.Lock()

	if binding.activeTask == current {
		binding.activeTask = nil
		binding.activeTaskCancel = nil
	}

	binding.activeTaskMu.Unlock()

	if panicValue != nil {
		binding.endTask(current, fmt.Errorf("%s: %v", f1Message, panicValue), true)

		return
	}

	switch status {
	case lua.ResumeYield:
		if current.pending == pendingNone {
			binding.endTask(current, fmt.Errorf("%s", coroutineMessage), true)
		}
	case lua.ResumeOK:
		if current.pending != pendingNone {
			binding.endTask(current, fmt.Errorf("%s", f1Message), true)

			return
		}

		if finishErr := binding.finishTask(current, results); finishErr != nil {
			binding.endTask(current, finishErr, true)

			return
		}

		binding.endTask(current, nil, false)
	case lua.ResumeError:
		if err == nil {
			//nolint:staticcheck // preserve Lua error text written to plugin logs
			err = fmt.Errorf("Lua task failed")
		}

		binding.endTask(current, err, true)
	default:
		binding.endTask(current, fmt.Errorf("unknown Lua resume state %d", status), true)
	}
}

func (binding *Binding) resume(current *task, function *lua.LFunction, args ...lua.LValue) (status lua.ResumeState, values []lua.LValue, panicValue any, err error) {
	mainTop := binding.state.GetTop()
	recoveredPanic := false
	binding.resuming = true

	defer func() {
		if recovered := recover(); recovered != nil {
			panicValue = recovered
			recoveredPanic = true
		}

		binding.state.G.CurrentThread = binding.state

		binding.state.SetTop(mainTop)

		if binding.resumeObserver != nil {
			binding.resumeObserver(mainTop, binding.state.GetTop(), binding.state.G.CurrentThread == binding.state, recoveredPanic)
		}

		binding.resuming = false
	}()

	status, err, values = binding.state.Resume(current.thread, function, args...)

	return status, values, nil, err
}

func (binding *Binding) finishTask(current *task, values []lua.LValue) error {
	switch current.kind {
	case taskHTTP:
		response, err := binding.httpResponse(values)
		if err != nil {
			return err
		}

		binding.host.Respond(current.request, response)
	case taskWebSocket:
		binding.host.CloseSocket(current.socket, 1000, "")
	}

	return nil
}

func (binding *Binding) endTask(current *task, err error, failed bool) {
	if current.dead {
		return
	}

	current.dead = true

	if current.kind == taskShutdown && failed && binding.shutdownFailure == nil {
		binding.shutdownFailure = err
	}

	delete(binding.tasks, current.thread)

	if current.pendingHandle != 0 {
		if binding.pending[current.pendingHandle] == current {
			delete(binding.pending, current.pendingHandle)
		}
	}

	if failed {
		for handle := range current.timers {
			binding.host.CancelTimer(handle)

			if timer := binding.timers[handle]; timer != nil && timer.release != nil {
				timer.release()
			}

			delete(binding.timers, handle)

			if call := binding.asyncCalls[handle]; call != nil {
				call.cancel()

				if call.release != nil {
					call.release()
				}

				delete(binding.asyncCalls, handle)
			}
		}

		for handle := range current.processes {
			binding.host.Kill(handle)
			binding.host.Wait(handle)
		}

		// A task that failed leaves nobody to close its subscription, and the one slot would stay taken.
		for subscription := range current.subscriptions {
			subscription.shutdown()
		}

		if current.originTimer != 0 {
			binding.host.CancelTimer(current.originTimer)

			if timer := binding.timers[current.originTimer]; timer != nil && timer.release != nil {
				timer.release()
			}

			delete(binding.timers, current.originTimer)
		}

		binding.log(binding.taskError(current, err))

		switch current.kind {
		case taskHTTP:
			binding.host.Respond(current.request, core.Response{
				Status: 500,
				Headers: map[string][]string{
					"Content-Type": {"application/json"},
				},
				Body: []byte(`{"error":"internal error"}`),
			})
		case taskWebSocket:
			binding.host.CloseSocket(current.socket, 1011, "internal error")
		}
	}

	if timer := binding.timers[current.originTimer]; timer != nil && timer.every {
		timer.running = false
	}

	if current.threadCancel != nil {
		current.threadCancel()
	}

	if current.endScope && current.scope != nil {
		binding.endScope(current.scope)
		delete(binding.socketScopes, current.socket)
	}

	if current.kind == taskWebSocket {
		delete(binding.closedSockets, current.socket)
		delete(binding.socketScopes, current.socket)
	}

	for handle := range current.timers {
		if timer := binding.timers[handle]; timer != nil && timer.scope != nil && timer.scope.State() != core.ScopeOpen {
			binding.host.CancelTimer(handle)
			delete(binding.timers, handle)

			if timer.owner != nil {
				delete(timer.owner.timers, handle)
			}

			if timer.release != nil {
				timer.release()
			}
		}
	}

	if current.kind == taskShutdown {
		binding.shutdownRemaining--

		if binding.shutdownRemaining == 0 {
			close(binding.shutdownDone)
		}
	}

	current.thread.Close()

	current.thread = nil
	current.threadCancel = nil
	current.timers = nil
	current.processes = nil
}

func (binding *Binding) taskError(current *task, err error) string {
	if err == nil {
		err = fmt.Errorf("unknown Lua error")
	}

	message := strings.ReplaceAll(err.Error(), "\n", " ")
	frames := make([]string, 0, 8)

	for level := 1; ; level++ {
		frame, ok := current.thread.GetStack(level)

		if !ok {
			break
		}

		if _, infoErr := current.thread.GetInfo("Sln", frame, lua.LNil); infoErr != nil {
			continue
		}

		if frame.What != "Lua" && frame.What != "main" && frame.What != "tail" {
			continue
		}

		source := strings.TrimPrefix(frame.Source, "@")

		if source == "" {
			source = scriptErrorName(binding.config.ScriptPath)
		}

		name := frame.Name

		if name == "" {
			name = "<main>"
		}

		frames = append(frames, fmt.Sprintf("%s:%d in %s", filepath.Base(source), frame.CurrentLine, name))
	}

	trace := message

	if len(frames) > 0 {
		trace += " | " + strings.Join(frames, " <- ")
	}

	return fmt.Sprintf("lua %s route=%d: %s", current.kind, current.route, trace)
}

func (binding *Binding) checkBlocking(state *lua.LState, name string) *task {
	current := binding.assertHostCall(state)

	if current == nil {
		state.RaiseError("%s requires a host task", name)

		return nil
	}

	if !binding.disableGoStackCheck {
		result := goStackBoundary()

		if result != goStackThreadRun {
			state.RaiseError("%s", blockingCallError(name))

			return nil
		}
	}

	if hasGoFrame(state) {
		state.RaiseError("%s", blockingCallError(name))

		return nil
	}

	return current
}

func goStackBoundary() goStackResult {
	var pcs [64]uintptr
	count := runtime.Callers(1, pcs[:])
	frames := runtime.CallersFrames(pcs[:count])

	for {
		frame, more := frames.Next()

		if strings.HasSuffix(frame.Function, ".callR") {
			return goStackCallR
		}

		if strings.HasSuffix(frame.Function, ".threadRun") {
			return goStackThreadRun
		}

		if !more {
			return goStackRanOffEnd
		}
	}
}

func hasGoFrame(state *lua.LState) bool {
	for level := 1; ; level++ {
		frame, ok := state.GetStack(level)

		if !ok {
			return false
		}

		if _, err := state.GetInfo("S", frame, lua.LNil); err == nil && frame.What == "G" {
			return true
		}
	}
}
