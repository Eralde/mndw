package luabind

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	lua "github.com/yuin/gopher-lua"
	"github.com/yuin/gopher-lua/parse"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/services"
)

const (
	f1Message        = "blocking call escaped its guard"
	f1Reason         = "cannot be called inside pcall, a library callback, a for-in iterator or a metamethod"
	coroutineMessage = "coroutine.yield cannot be used in a host task"
)

type socketCloseResult struct {
	code   int
	reason string
}

type registeredRoute struct {
	transport string
	method    string
	path      string
}

func declaredRouteKey(transport, method, path string) registeredRoute {
	if transport == manifest.BackendTransportWebSocket {
		method = ""
	} else {
		method = strings.ToUpper(method)
	}

	return registeredRoute{transport: transport, method: method, path: path}
}

func blockingCallError(name string) string {
	return name + " " + f1Reason
}

// Config contains the script-specific values exposed to Lua.
type Config struct {
	ScriptPath      string
	Args            []string
	PluginID        string
	PluginDir       string
	DataDir         string
	RuntimeDir      string
	Context         context.Context
	Storage         *services.Storage
	RCI             *services.RCI
	History         services.HistoryService
	HistoryDeclared bool
	Events          services.EventsService
	GateService     func(string) error
	PluginScope     *core.Scope
	Routes          []manifest.BackendRoute
}

// Binding implements the Lua guest callbacks consumed by core.Run.
type Binding struct {
	config Config
	host   *core.Host
	state  *lua.LState
	codec  *jsonCodec

	started  time.Time
	loadTime bool

	routes            map[int]*lua.LFunction
	registeredRoutes  map[registeredRoute]struct{}
	socketAccept      map[int]*lua.LFunction
	socketScopes      map[core.Handle]*core.Scope
	closedSockets     map[core.Handle]socketCloseResult
	nextRoute         int
	tasks             map[*lua.LState]*task
	queued            []*task
	pending           map[core.Handle]*task
	timers            map[core.Handle]*timerTask
	sleepers          map[core.Handle]*sleepWaiter
	eventWaiters      map[core.Handle]*eventWaiter
	moduleCache       map[string]lua.LValue
	asyncCalls        map[core.Handle]*asyncCall
	wsMetatable       *lua.LTable
	procMetatable     *lua.LTable
	procMethods       *lua.LTable
	processTag        *lua.LTable
	timerMetatable    *lua.LTable
	eventMetatable    *lua.LTable
	eventsMetatable   *lua.LTable
	eventMethods      *lua.LTable
	shutdownHooks     []*lua.LFunction
	diagnostics       []*lua.LFunction
	shutdownStarted   bool
	shutdownRemaining int
	shutdownDone      chan struct{}
	shutdownReason    core.ShutdownReason
	shutdownFailure   error
	resuming          bool
	activeTaskMu      sync.Mutex
	activeTask        *task
	activeTaskCancel  context.CancelFunc

	// This switch keeps the failure-containment path testable without relying on
	// gopher-lua's private Go stack frames.
	disableGoStackCheck bool
	resumeObserver      func(int, int, bool, bool)
}

// New creates a binding for one Lua script.
func New(config Config) *Binding {
	if config.Context == nil {
		config.Context = context.Background()
	}

	return &Binding{
		config:           config,
		routes:           make(map[int]*lua.LFunction),
		registeredRoutes: make(map[registeredRoute]struct{}),
		socketAccept:     make(map[int]*lua.LFunction),
		socketScopes:     make(map[core.Handle]*core.Scope),
		closedSockets:    make(map[core.Handle]socketCloseResult),
		tasks:            make(map[*lua.LState]*task),
		pending:          make(map[core.Handle]*task),
		timers:           make(map[core.Handle]*timerTask),
		sleepers:         make(map[core.Handle]*sleepWaiter),
		eventWaiters:     make(map[core.Handle]*eventWaiter),
		moduleCache:      make(map[string]lua.LValue),
		asyncCalls:       make(map[core.Handle]*asyncCall),
		shutdownDone:     make(chan struct{}),
		nextRoute:        1,
		started:          time.Now(),
	}
}

// Load initializes Lua and runs the script's top level while routes may register.
func (binding *Binding) Load(host *core.Host) error {
	if err := binding.config.Context.Err(); err != nil {
		return err
	}

	binding.host = host
	binding.started = host.Now()
	state := lua.NewState(lua.Options{
		RegistrySize:        256,
		RegistryMaxSize:     65536,
		RegistryGrowStep:    256,
		CallStackSize:       128,
		MinimizeStackMemory: true,
		SkipOpenLibs:        true,
	})
	binding.state = state

	state.SetContext(binding.config.Context)
	binding.openLibraries()

	if err := binding.installAPI(); err != nil {
		if contextErr := binding.config.Context.Err(); contextErr != nil {
			return contextErr
		}

		return err
	}

	binding.loadTime = true

	defer func() {
		binding.loadTime = false
	}()

	if err := state.DoFile(binding.config.ScriptPath); err != nil {
		if contextErr := binding.config.Context.Err(); contextErr != nil {
			return contextErr
		}

		return formatLoadError(err)
	}

	binding.loadTime = false

	if err := binding.validateDeclaredRoutes(); err != nil {
		return err
	}

	// The signal context interrupts top-level loading. Once startup is complete,
	// core cancels the active guest task directly and ends request scopes, leaving
	// close callbacks and shutdown hooks their own live task contexts.
	state.SetContext(context.Background())
	binding.startQueued()

	return nil
}

// declaredRoute finds the manifest route a Lua registration stands for; the manifest holds its limits. A manifest
// path may or may not start with a slash, as the registration's may not.
func (binding *Binding) declaredRoute(transport, method, path string) (manifest.BackendRoute, bool) {
	want := declaredRouteKey(transport, method, "/"+strings.TrimPrefix(path, "/"))

	for _, route := range binding.config.Routes {
		key := declaredRouteKey(route.Transport, route.Method, "/"+strings.TrimPrefix(route.Path, "/"))

		if key == want {
			return route, true
		}
	}

	return manifest.BackendRoute{}, false
}

func (binding *Binding) validateDeclaredRoutes() error {
	for _, route := range binding.config.Routes {
		key := declaredRouteKey(route.Transport, route.Method, route.Path)

		_, ok := binding.registeredRoutes[key]

		if !ok {
			key.path = "/" + strings.TrimPrefix(key.path, "/")
			_, ok = binding.registeredRoutes[key]
		}

		if ok {
			continue
		}

		if route.Transport == manifest.BackendTransportWebSocket {
			return fmt.Errorf("declared WebSocket route %s has no Lua handler", route.Path)
		}

		return fmt.Errorf("declared route %s %s has no Lua handler", route.Method, route.Path)
	}

	return nil
}

func formatLoadError(err error) error {
	var apiError *lua.ApiError

	if !errors.As(err, &apiError) {
		return oneLineLoadError(err)
	}

	var parseError *parse.Error

	if !errors.As(apiError.Cause, &parseError) {
		return oneLineLoadError(err)
	}

	detail := parseError.Message

	if parseError.Token != "" {
		detail = fmt.Sprintf("near '%s': %s", parseError.Token, detail)
	}

	return fmt.Errorf("%s:%d: %s", parseError.Pos.Source, parseError.Pos.Line, detail)
}

func oneLineLoadError(err error) error {
	message, _, multiline := strings.Cut(err.Error(), "\n")

	if !multiline {
		return err
	}

	return errors.New(message)
}

func (binding *Binding) openLibraries() {
	for _, library := range []struct {
		name string
		open lua.LGFunction
	}{
		{name: lua.BaseLibName, open: lua.OpenBase},
		{name: lua.TabLibName, open: lua.OpenTable},
		{name: lua.StringLibName, open: lua.OpenString},
		{name: lua.MathLibName, open: lua.OpenMath},
		{name: lua.CoroutineLibName, open: lua.OpenCoroutine},
	} {
		binding.state.Push(binding.state.NewFunction(library.open))
		binding.state.Push(lua.LString(library.name))
		binding.state.Call(1, 0)
	}

	for _, name := range []string{"dofile", "loadfile", "module", "_printregs"} {
		binding.state.SetGlobal(name, lua.LNil)
	}
}

// Request queues the registered HTTP handler for an incoming request.
func (binding *Binding) Request(route int, request core.Handle) {
	function := binding.routes[route]

	if function == nil {
		return
	}

	if _, ok := binding.host.Request(request); !ok {
		return
	}

	argument := binding.requestValue(request)

	binding.enqueue(&task{kind: taskHTTP, route: route, request: request, function: function, args: []lua.LValue{argument}, scope: core.NewScope(), endScope: true})
	binding.startQueued()
}

// Opened queues the registered WebSocket handler for an accepted connection.
func (binding *Binding) Opened(route int, socket core.Handle) {
	function := binding.routes[route]

	if function == nil {
		binding.host.CloseSocket(socket, 1011, "handler unavailable")

		return
	}

	if accept := binding.socketAccept[route]; accept != nil {
		request, ok := binding.host.SocketRequest(socket)

		if !ok {
			binding.host.RefuseSocket(socket, http.StatusServiceUnavailable, "")
			binding.startQueued()

			return
		}

		top := binding.state.GetTop()

		binding.state.Push(accept)
		binding.state.Push(binding.requestValueFrom(request))

		if err := binding.state.PCall(1, 3, nil); err != nil {
			binding.state.SetTop(top)
			binding.host.RefuseSocket(socket, http.StatusForbidden, "")
			binding.log("lua websocket accept hook failed: " + err.Error())
			binding.startQueued()

			return
		}

		accepted := binding.state.Get(top+1) == lua.LTrue
		status := http.StatusForbidden
		message := ""

		if !accepted {
			if value, ok := binding.state.Get(top + 2).(lua.LNumber); ok && math.Trunc(float64(value)) == float64(value) {
				status = int(value)
			}

			if value, ok := binding.state.Get(top + 3).(lua.LString); ok {
				message = string(value)
			}
		}

		binding.state.SetTop(top)

		if accepted {
			binding.host.AcceptSocket(socket)
		} else {
			binding.host.RefuseSocket(socket, status, message)
			binding.startQueued()

			return
		}
	}

	request, _ := binding.host.SocketRequest(socket)
	scope := core.NewScope()
	binding.socketScopes[socket] = scope

	binding.enqueue(&task{kind: taskWebSocket, route: route, socket: socket, function: function, args: []lua.LValue{binding.handleValue(socket, binding.wsMetatable), binding.requestValueFrom(request)}, scope: scope, endScope: true})
	binding.startQueued()
}

// Event resumes a task waiting on the event's handle, or starts a timer callback.
func (binding *Binding) Event(event core.Event) {
	if event.Kind == core.EventRequestCanceled {
		binding.requestCanceled(event.Handle)
		binding.startQueued()

		return
	}

	if event.Kind == core.EventCompletion {
		binding.asyncCallFired(event)
		binding.startQueued()

		return
	}

	if event.Kind == core.EventTimer {
		if _, ok := binding.sleepers[event.Handle]; ok {
			binding.wakeSleep(event.Handle, []lua.LValue{lua.LTrue})
			binding.startQueued()

			return
		}

		if waiter := binding.eventWaiters[event.Handle]; waiter != nil {
			binding.wakeEvent(waiter, lua.LFalse, "", "")
			binding.startQueued()

			return
		}

		binding.timerFired(event)
		binding.startQueued()

		return
	}

	waiting := binding.pending[event.Handle]
	var closeResult socketCloseResult

	if event.Kind == core.EventSocketClosed {
		code := event.CloseCode

		if code <= 0 {
			code = 1006
		}

		reason := "socket closed"

		if event.Err != nil {
			var closeError websocket.CloseError

			if errors.As(event.Err, &closeError) {
				reason = closeError.Reason
			} else {
				reason = event.Err.Error()
			}
		}

		closeResult = socketCloseResult{code: code, reason: reason}

		if binding.socketScopes[event.Handle] != nil {
			// The handler may call receive after the socket has closed; plugin-scope readers can outlive it.
			binding.closedSockets[event.Handle] = closeResult
		}

		if scope := binding.socketScopes[event.Handle]; scope != nil {
			delete(binding.socketScopes, event.Handle)
			binding.endScope(scope)
		}
	}

	if waiting == nil || waiting.dead {
		return
	}

	var values []lua.LValue

	switch event.Kind {
	case core.EventSocketMessage:
		if waiting.pending != pendingSocketReceive {
			return
		}

		kind := "text"

		if event.MessageType == websocket.MessageBinary {
			kind = "binary"
		}

		// The receive shim must return a third Lua value when callers assign three results.
		values = []lua.LValue{lua.LString(event.Data), lua.LString(kind), lua.LNil}
	case core.EventSocketClosed:
		if waiting.pending != pendingSocketReceive {
			return
		}

		values = []lua.LValue{lua.LNil, lua.LNumber(closeResult.code), lua.LString(closeResult.reason)}
	case core.EventProcessLine:
		if waiting.pending != pendingProcessRead {
			return
		}

		values = []lua.LValue{lua.LString(event.Line)}
	case core.EventProcessEnd:
		if waiting.pending != pendingProcessRead {
			return
		}

		values = []lua.LValue{lua.LNil}
	case core.EventProcessExited:
		if waiting.pending != pendingProcessWait {
			return
		}

		exit := binding.state.NewTable()

		if event.Signal != 0 {
			exit.RawSetString("signal", lua.LNumber(event.Signal))
		} else {
			exit.RawSetString("code", lua.LNumber(event.ExitCode))
		}

		exit.RawSetString("stderr", lua.LString(event.Stderr))

		reason := event.Reason

		if reason == "" {
			reason = core.ProcessReasonExit
		}

		exit.RawSetString("reason", lua.LString(reason))
		exit.RawSetString("dropped", lua.LNumber(event.Dropped))

		values = []lua.LValue{exit}
	default:
		return
	}

	delete(binding.pending, event.Handle)

	waiting.pending = pendingNone
	waiting.pendingHandle = 0
	waiting.suspended = false

	binding.resumeTask(waiting, values...)
	binding.startQueued()
}

// requestCanceled ends the scope of an HTTP handler whose request ended without its answer, as a socket close
// ends a WebSocket handler's scope: its programs and timers stop and its waiting calls return canceled.
func (binding *Binding) requestCanceled(request core.Handle) {
	var handler *task

	for _, current := range binding.tasks {
		if current.kind == taskHTTP && current.request == request {
			handler = current

			break
		}
	}

	if handler != nil {
		binding.endScope(handler.scope)
	}
}

func (binding *Binding) endScope(scope *core.Scope) {
	if scope == nil {
		return
	}

	scope.End()

	for handle, timer := range binding.timers {
		if timer.scope != scope {
			continue
		}

		binding.host.CancelTimer(handle)
		delete(binding.timers, handle)

		if timer.owner != nil {
			delete(timer.owner.timers, handle)
		}

		if timer.release != nil {
			timer.release()
		}
	}

	for handle, waiter := range binding.sleepers {
		if waiter.task.scope == scope {
			binding.wakeSleep(handle, []lua.LValue{lua.LNil, lua.LString("canceled"), lua.LString("resource scope ended")})
		}
	}

	for _, current := range binding.tasks {
		if current.scope == scope && current.eventWait != nil {
			binding.wakeEvent(current.eventWait, nil, "canceled", "resource scope ended")
		}
	}

	for handle, call := range binding.asyncCalls {
		if call.task.scope != scope {
			continue
		}

		delete(binding.asyncCalls, handle)
		call.cancel()

		if call.release != nil {
			call.release()
		}

		delete(call.task.timers, handle)

		if binding.pending[handle] == call.task {
			delete(binding.pending, handle)
		}

		call.task.pending = pendingNone
		call.task.pendingHandle = 0
		call.task.suspended = false

		binding.resumeTask(call.task, lua.LNil, lua.LString("canceled"), lua.LString("resource scope ended"))
	}
}

func (binding *Binding) wakeSleep(handle core.Handle, values []lua.LValue) {
	waiter := binding.sleepers[handle]

	if waiter == nil {
		return
	}

	delete(binding.sleepers, handle)
	binding.host.CancelTimer(handle)
	delete(waiter.task.timers, handle)

	if binding.pending[handle] == waiter.task {
		delete(binding.pending, handle)
	}

	waiter.task.pending = pendingNone
	waiter.task.pendingHandle = 0
	waiter.task.suspended = false

	if waiter.release != nil {
		waiter.release()
	}

	binding.resumeTask(waiter.task, values...)
}

func (binding *Binding) wakeEvent(waiter *eventWaiter, result lua.LValue, code, message string) {
	if waiter == nil || waiter.task.dead {
		return
	}

	binding.detachEventWaiter(waiter)

	if result == nil {
		binding.resumeTask(waiter.task, lua.LNil, lua.LString(code), lua.LString(message))
	} else {
		binding.resumeTask(waiter.task, result)
	}
}

func (binding *Binding) detachEventWaiter(waiter *eventWaiter) {
	if waiter == nil || waiter.task.dead {
		return
	}

	for index, candidate := range waiter.event.waiters {
		if candidate == waiter {
			waiter.event.waiters = append(waiter.event.waiters[:index], waiter.event.waiters[index+1:]...)

			break
		}
	}

	waiter.task.eventWait = nil

	if waiter.timer != 0 {
		delete(binding.eventWaiters, waiter.timer)
		binding.host.CancelTimer(waiter.timer)
		delete(waiter.task.timers, waiter.timer)

		if binding.pending[waiter.timer] == waiter.task {
			delete(binding.pending, waiter.timer)
		}
	}

	waiter.task.pending = pendingNone
	waiter.task.pendingHandle = 0
	waiter.task.suspended = false

	if waiter.release != nil {
		waiter.release()
	}
}

func (binding *Binding) hostErrorValues(err error) []lua.LValue {
	code := services.CodeInternal
	var processError *core.ProcessError
	var serviceError *services.Error

	switch {
	case errors.As(err, &processError):
		code = services.Code(processError.Code)
	case errors.As(err, &serviceError):
		code = serviceError.Code
	}

	switch code {
	case services.CodeBadRequest, services.CodeUnsupported, services.CodeNotPermitted, services.CodeNotFound,
		services.CodePermission, services.CodeLimit, services.CodeOutputLimit, services.CodeTimeout,
		services.CodeCanceled, services.CodeClosed, services.CodeBusy, services.CodeTargetUnreachable, services.CodeInternal:
	default:
		code = services.CodeInternal
	}

	message := "host operation failed"

	if err != nil {
		message = err.Error()
	}

	return []lua.LValue{lua.LNil, lua.LString(code), lua.LString(message)}
}

func (binding *Binding) pushHostError(state *lua.LState, err error) int {
	values := binding.hostErrorValues(err)

	for _, value := range values {
		state.Push(value)
	}

	return len(values)
}

// Close releases the Lua state after core.Run has stopped calling the guest.
func (binding *Binding) Close() {
	if binding.state != nil {
		if binding.config.RCI != nil {
			_ = binding.config.RCI.Close()
		}

		binding.state.Close()

		binding.state = nil
	}
}

// BeginShutdown queues Lua shutdown hooks as plugin-scoped host tasks.
func (binding *Binding) BeginShutdown(shutdownReason core.ShutdownReason) {
	if binding.state == nil || binding.shutdownStarted {
		return
	}

	if !shutdownReason.Valid() {
		shutdownReason = core.ShutdownReasonStop
	}

	binding.shutdownStarted = true
	binding.shutdownReason = shutdownReason

	// The signal context has already stopped ordinary guest work. Shutdown hooks
	// run in fresh host tasks and need a live Lua instruction context so they can
	// finish awaited host operations before the runtime is torn down.
	binding.state.SetContext(context.Background())

	for _, hook := range binding.shutdownHooks {
		binding.shutdownRemaining++

		binding.enqueue(&task{
			kind:     taskShutdown,
			function: hook,
			args:     []lua.LValue{lua.LString(shutdownReason)},
			scope:    binding.config.PluginScope,
		})
	}

	if binding.shutdownRemaining == 0 {
		close(binding.shutdownDone)

		return
	}

	if !binding.resuming {
		binding.startQueued()
	}
}

// RemovalShutdownError reports a failed Lua shutdown hook when the host was removing the plugin.
func (binding *Binding) RemovalShutdownError() error {
	if binding.shutdownReason != core.ShutdownReasonRemove {
		return nil
	}

	return binding.shutdownFailure
}

// Interrupt cancels the Lua task currently executing on the host event loop.
// It is safe to call from the signal watcher because it only cancels a context.
func (binding *Binding) Interrupt() {
	binding.activeTaskMu.Lock()

	cancel := binding.activeTaskCancel

	binding.activeTaskMu.Unlock()

	if cancel != nil {
		cancel()
	}
}

// CancelRequests ends request-scoped tasks before shutdown hooks run.
func (binding *Binding) CancelRequests() {
	for _, current := range binding.tasks {
		if current.kind == taskHTTP {
			if current.threadCancel != nil {
				current.threadCancel()
			}

			binding.endScope(current.scope)
		}
	}

	binding.startQueued()
}

// ShutdownDone is closed after every queued shutdown hook task has ended.
func (binding *Binding) ShutdownDone() <-chan struct{} {
	return binding.shutdownDone
}

// Shutdown queues hooks for compatibility with callers that begin shutdown on the host event loop.
func (binding *Binding) Shutdown(reason core.ShutdownReason) {
	binding.BeginShutdown(reason)
}

// Diagnostics returns the merged fields from registered diagnostics hooks.
func (binding *Binding) Diagnostics() *lua.LTable {
	if binding.state == nil {
		return nil
	}

	result := binding.state.NewTable()

	for _, hook := range binding.diagnostics {
		if err := binding.state.CallByParam(lua.P{Fn: hook, NRet: 1, Protect: true}); err != nil {
			binding.log("lua diagnostics hook failed: " + err.Error())

			continue
		}

		value := binding.state.Get(-1)

		binding.state.Pop(1)

		if table, ok := value.(*lua.LTable); ok {
			table.ForEach(func(key, value lua.LValue) {
				result.RawSet(key, value)
			})
		}
	}

	return result
}

// DiagnosticsJSON returns plugin diagnostics as JSON for the core diagnostics route.
func (binding *Binding) DiagnosticsJSON() json.RawMessage {
	result := binding.Diagnostics()

	if result == nil {
		return json.RawMessage(`{}`)
	}

	encoded, err := binding.codec.encode(result)
	if err != nil {
		binding.log("lua diagnostics hook result is invalid: " + err.Error())

		return json.RawMessage(`{}`)
	}

	if len(encoded) > core.MaxPluginDiagnosticsBytes {
		return json.RawMessage(`{"error":"diagnostics too large"}`)
	}

	return json.RawMessage(encoded)
}

func (binding *Binding) require(state *lua.LState) int {
	binding.assertHostCall(state)

	name := state.CheckString(1)

	if name == "mndw" {
		state.Push(binding.moduleCache[name])

		return 1
	}

	if strings.HasPrefix(name, "mndw.") {
		module, ok := binding.builtinModule(name)

		if !ok {
			state.RaiseError("module %q not found", name)

			return 0
		}

		state.Push(module)

		return 1
	}

	if !validModuleName(name) {
		state.RaiseError("invalid module name %q", name)

		return 0
	}

	if cached, ok := binding.moduleCache[name]; ok {
		state.Push(cached)

		return 1
	}

	path := filepath.Join(filepath.Dir(binding.config.ScriptPath), name+".lua")
	function, err := state.LoadFile(path)
	if err != nil {
		state.RaiseError("module %q not found: %v", name, err)

		return 0
	}

	if err := state.CallByParam(lua.P{Fn: function, NRet: 1, Protect: true}); err != nil {
		state.RaiseError("%s", err)

		return 0
	}

	value := state.Get(-1)

	state.Pop(1)

	if value == lua.LNil {
		value = lua.LTrue
	}

	binding.moduleCache[name] = value

	state.Push(value)

	return 1
}

func (binding *Binding) requestValue(handle core.Handle) lua.LValue {
	request, ok := binding.host.Request(handle)

	if !ok {
		return lua.LNil
	}

	return binding.requestValueFrom(request)
}

func (binding *Binding) requestValueFrom(request core.Request) lua.LValue {
	value := binding.state.NewTable()

	value.RawSetString("method", lua.LString(request.Method))
	value.RawSetString("path", lua.LString(request.Path))

	query, _ := url.ParseQuery(request.RawQuery)

	value.RawSetString("query", binding.stringMap(query))
	value.RawSetString("headers", binding.stringMap(request.Headers))
	value.RawSetString("body", lua.LString(request.Body))

	if request.Protocol != "" {
		protocol := strings.TrimSpace(strings.Split(request.Protocol, ",")[0])

		value.RawSetString("protocol", lua.LString(protocol))
	}

	return value
}

func (binding *Binding) stringMap(values map[string][]string) *lua.LTable {
	table := binding.state.NewTable()

	for name, items := range values {
		array := binding.state.NewTable()

		for _, item := range items {
			array.Append(lua.LString(item))
		}

		table.RawSetString(name, array)
	}

	return table
}

func (binding *Binding) handleValue(handle core.Handle, metatable *lua.LTable) lua.LValue {
	value := binding.state.NewUserData()
	value.Value = uint64(handle)

	binding.state.SetMetatable(value, metatable)

	return value
}

func (binding *Binding) processValue(handle core.Handle) lua.LValue {
	value := binding.state.NewUserData()
	value.Value = uint64(handle)

	metatable := binding.state.NewTable()

	metatable.RawSetString("__mndw_process_tag", binding.processTag)
	metatable.RawSetString("__metatable", lua.LString("mndw.process"))

	methods := binding.state.NewTable()

	binding.procMethods.ForEach(func(key, value lua.LValue) {
		methods.RawSet(key, value)
	})

	if pid, ok := binding.host.ProcessPID(handle); ok {
		methods.RawSetString("pid", lua.LNumber(pid))
	}

	metatable.RawSetString("__index", methods)
	binding.state.SetMetatable(value, metatable)

	return value
}

func (binding *Binding) handle(state *lua.LState, metatable *lua.LTable) core.Handle {
	value := state.CheckUserData(1)

	validProcessHandle := metatable == binding.procMetatable && binding.isProcessMetatable(value.Metatable)

	if value.Metatable != metatable && !validProcessHandle {
		state.ArgError(1, "expected a host handle")
	}

	handle, ok := value.Value.(uint64)

	if !ok {
		state.ArgError(1, "invalid host handle")
	}

	return core.Handle(handle)
}

func (binding *Binding) isProcessMetatable(value lua.LValue) bool {
	metatable, ok := value.(*lua.LTable)

	return ok && metatable.RawGetString("__mndw_process_tag") == binding.processTag
}

func (binding *Binding) assertHostCall(state *lua.LState) *task {
	current := binding.tasks[state]

	if current != nil && current.suspended {
		panic(suspendedTaskSentinel{})
	}

	return current
}

func (binding *Binding) isHostTask(state *lua.LState) int {
	thread := state.CheckThread(1)

	state.Push(lua.LBool(binding.tasks[thread] != nil))

	return 1
}

func (binding *Binding) log(message string) {
	if binding.host != nil {
		binding.host.Log(message)
	}
}

func scriptErrorName(path string) string {
	if path == "" {
		return "<script>"
	}

	return strings.TrimPrefix(path, "./")
}

func validModuleName(name string) bool {
	if name == "" {
		return false
	}

	for index := 0; index < len(name); index++ {
		character := name[index]

		if (character < 'A' || character > 'Z') && (character < 'a' || character > 'z') &&
			(character < '0' || character > '9') && character != '_' {
			return false
		}
	}

	return true
}
