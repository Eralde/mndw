package luabind

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	lua "github.com/yuin/gopher-lua"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/services"
)

const (
	// maxTimers is the number of active timers one plugin may hold, the same limit the native guest enforces.
	maxTimers = 64
	// minTimerPeriod is the smallest period of a repeating timer, the same limit the native guest enforces.
	minTimerPeriod = 100 * time.Millisecond
)

const blockingPrelude = `
local host_socket_receive = __mndw_socket_receive
local host_process_read = __mndw_process_read
local host_process_wait = __mndw_process_wait
local host_process_capture = __mndw_process_capture
local host_sleep = __mndw_sleep
local host_event_wait = __mndw_event_wait
local host_is_task = __mndw_is_host_task
local socket_methods = __mndw_socket_methods
local process_methods = __mndw_process_methods
local event_methods = __mndw_event_methods
__mndw_socket_receive = nil
__mndw_process_read = nil
__mndw_process_wait = nil
__mndw_process_capture = nil
__mndw_sleep = nil
__mndw_event_wait = nil
__mndw_is_host_task = nil
__mndw_socket_methods = nil
__mndw_process_methods = nil
__mndw_event_methods = nil

local host_coroutine_resume = coroutine.resume
coroutine.resume = function(thread, ...)
  if host_is_task(thread) then
    return false, "coroutine.resume cannot resume a host task"
  end
  return host_coroutine_resume(thread, ...)
end

socket_methods.receive = function(self)
  local data, kind, reason = host_socket_receive(self)
  return data, kind, reason
end

process_methods.read_line = function(self)
  local line = host_process_read(self)
  return line
end

process_methods.wait = function(self)
  local result, code, message = host_process_wait(self)
  if result == nil then return nil, code, message end
  return result
end

event_methods.wait = function(self, timeout)
  local result, code, message = host_event_wait(self, timeout)
  if result == nil then return nil, code, message end
  return result
end

__mndw_sleep_wrapper = function(seconds)
  local result, code, message = host_sleep(seconds)
  if result == nil then return nil, code, message end
  return result
end

__mndw_process_capture_wrapper = function(spec)
  local result, code, message = host_process_capture(spec)
  if result == nil then return nil, code, message end
  return result
end
`

func (binding *Binding) installAPI() error {
	state := binding.state
	binding.codec = newJSONCodec(state)
	binding.wsMetatable = state.NewTypeMetatable("mndw.websocket")
	binding.procMetatable = state.NewTypeMetatable("mndw.process")
	binding.timerMetatable = state.NewTypeMetatable("mndw.timer")
	binding.eventMetatable = state.NewTypeMetatable("mndw.event")
	socketMethods := state.NewTable()
	processMethods := state.NewTable()
	eventMethods := state.NewTable()
	binding.procMethods = processMethods
	binding.eventMethods = eventMethods
	timerMethods := state.NewTable()

	state.SetField(binding.wsMetatable, "__index", socketMethods)
	state.SetField(binding.procMetatable, "__index", processMethods)

	binding.processTag = state.NewTable()

	state.SetField(binding.timerMetatable, "__index", timerMethods)
	state.SetField(binding.eventMetatable, "__index", eventMethods)
	state.SetField(socketMethods, "send", state.NewFunction(binding.socketSend))
	state.SetField(socketMethods, "close", state.NewFunction(binding.socketClose))
	state.SetField(processMethods, "kill", state.NewFunction(binding.processKill))
	state.SetField(processMethods, "stop", state.NewFunction(binding.processStop))
	state.SetField(processMethods, "signal", state.NewFunction(binding.processSignal))
	state.SetField(processMethods, "read_line", state.NewFunction(binding.processRead))
	state.SetField(processMethods, "wait", state.NewFunction(binding.processWait))
	state.SetField(eventMethods, "notify", state.NewFunction(binding.eventNotify))
	state.SetField(timerMethods, "cancel", state.NewFunction(binding.timerCancel))
	state.SetGlobal("__mndw_socket_receive", state.NewFunction(binding.socketReceive))
	state.SetGlobal("__mndw_process_read", state.NewFunction(binding.processRead))
	state.SetGlobal("__mndw_process_wait", state.NewFunction(binding.processWait))
	state.SetGlobal("__mndw_process_capture", state.NewFunction(binding.processCapture))
	state.SetGlobal("__mndw_sleep", state.NewFunction(binding.sleep))
	state.SetGlobal("__mndw_event_wait", state.NewFunction(binding.eventWait))
	state.SetGlobal("__mndw_is_host_task", state.NewFunction(binding.isHostTask))
	state.SetGlobal("__mndw_socket_methods", socketMethods)
	state.SetGlobal("__mndw_process_methods", processMethods)
	state.SetGlobal("__mndw_event_methods", eventMethods)

	if err := state.DoString(blockingPrelude); err != nil {
		return fmt.Errorf("initialize blocking API: %w", err)
	}

	processCapture := state.GetGlobal("__mndw_process_capture_wrapper")

	state.SetGlobal("__mndw_process_capture_wrapper", lua.LNil)

	sleepWrapper := state.GetGlobal("__mndw_sleep_wrapper")

	state.SetGlobal("__mndw_sleep_wrapper", lua.LNil)

	state.SetGlobal("require", state.NewFunction(binding.require))
	state.SetGlobal("print", state.NewFunction(binding.print))

	coroutine := state.GetGlobal(lua.CoroutineLibName).(*lua.LTable)

	state.SetField(coroutine, "yield", state.NewFunction(binding.coroutineYield))

	mndw := state.NewTable()
	jsonModule := state.NewTable()

	jsonModule.RawSetString("null", binding.codec.null)
	jsonModule.RawSetString("encode", state.NewFunction(binding.jsonEncode))
	jsonModule.RawSetString("decode", state.NewFunction(binding.jsonDecode))
	jsonModule.RawSetString("array", state.NewFunction(binding.jsonArray))
	mndw.RawSetString("json", jsonModule)
	mndw.RawSetString(manifest.BackendTransportHTTP, state.NewFunction(binding.registerHTTP))
	mndw.RawSetString(manifest.BackendTransportWebSocket, state.NewFunction(binding.registerWebSocket))
	mndw.RawSetString("spawn", state.NewFunction(binding.spawn))
	mndw.RawSetString("sleep", sleepWrapper)
	mndw.RawSetString("event", state.NewFunction(binding.newEvent))
	mndw.RawSetString("on_shutdown", state.NewFunction(binding.onShutdown))
	mndw.RawSetString("on_diagnostics", state.NewFunction(binding.onDiagnostics))
	mndw.RawSetString("after", state.NewFunction(binding.after))
	mndw.RawSetString("every", state.NewFunction(binding.every))
	mndw.RawSetString("now", state.NewFunction(binding.now))
	mndw.RawSetString("time", state.NewFunction(binding.wallTime))
	mndw.RawSetString("utc", state.NewFunction(binding.utc))
	mndw.RawSetString("random_bytes", state.NewFunction(binding.randomBytes))
	mndw.RawSetString("rss_kb", state.NewFunction(binding.rssKB))
	mndw.RawSetString("log", state.NewFunction(binding.logLine))
	mndw.RawSetString("args", binding.stringArray(binding.config.Args))

	plugin := state.NewTable()

	plugin.RawSetString("id", lua.LString(binding.config.PluginID))
	plugin.RawSetString("dir", lua.LString(binding.config.PluginDir))
	plugin.RawSetString("data_dir", lua.LString(binding.config.DataDir))
	plugin.RawSetString("runtime_dir", lua.LString(binding.config.RuntimeDir))
	mndw.RawSetString("plugin", plugin)

	processModule := state.NewTable()

	processModule.RawSetString("start", state.NewFunction(binding.processStart))
	processModule.RawSetString("capture", processCapture)
	mndw.RawSetString("process", processModule)

	storageModule := state.NewTable()

	for _, wrapper := range []struct {
		name     string
		function *lua.LFunction
	}{
		{name: "read", function: state.NewFunction(binding.storageRead)},
		{name: "write", function: state.NewFunction(binding.storageWrite)},
		{name: "remove", function: state.NewFunction(binding.storageRemove)},
		{name: "list", function: state.NewFunction(binding.storageList)},
	} {
		wrapped, err := binding.wrapBlocking(wrapper.function)
		if err != nil {
			return err
		}

		storageModule.RawSetString(wrapper.name, wrapped)
	}

	mndw.RawSetString("storage", storageModule)

	rciModule := state.NewTable()

	targets, err := binding.wrapBlocking(state.NewFunction(binding.rciTargets))
	if err != nil {
		return err
	}

	request, err := binding.wrapBlocking(state.NewFunction(binding.rciRequest))
	if err != nil {
		return err
	}

	rciModule.RawSetString("targets", targets)
	rciModule.RawSetString("request", request)
	mndw.RawSetString("rci", rciModule)

	historyModule := state.NewTable()

	for _, wrapper := range []struct {
		name     string
		function *lua.LFunction
	}{
		{name: "write_samples", function: state.NewFunction(binding.historyWriteSamples)},
		{name: "write_event", function: state.NewFunction(binding.historyWriteEvent)},
		{name: "query", function: state.NewFunction(binding.historyQuery)},
		{name: "events", function: state.NewFunction(binding.historyEvents)},
		{name: "status", function: state.NewFunction(binding.historyStatus)},
	} {
		wrapped, err := binding.wrapBlocking(wrapper.function)
		if err != nil {
			return err
		}

		historyModule.RawSetString(wrapper.name, wrapped)
	}

	mndw.RawSetString("history", historyModule)

	if err := binding.installEvents(mndw); err != nil {
		return err
	}

	binding.moduleCache["mndw"] = mndw

	return nil
}

func (binding *Binding) wrapBlocking(function *lua.LFunction) (*lua.LFunction, error) {
	const helper = "__mndw_wrap_blocking_call"

	binding.state.SetGlobal(helper, function)

	chunk, err := binding.state.LoadString("local call = " + helper + "; return function(...) return call(...) end")
	if err != nil {
		return nil, fmt.Errorf("initialize blocking service wrapper: %w", err)
	}

	if err := binding.state.CallByParam(lua.P{Fn: chunk, NRet: 1, Protect: true}); err != nil {
		return nil, fmt.Errorf("initialize blocking service wrapper: %w", err)
	}

	wrapper, ok := binding.state.Get(-1).(*lua.LFunction)

	binding.state.Pop(1)
	binding.state.SetGlobal(helper, lua.LNil)

	if !ok {
		return nil, fmt.Errorf("initialize blocking service wrapper: wrapper is not a function")
	}

	return wrapper, nil
}

func (binding *Binding) registerHTTP(state *lua.LState) int {
	binding.assertHostCall(state)

	if !binding.loadTime {
		state.RaiseError("mndw.http can only be called while loading")

		return 0
	}

	method := state.CheckString(1)
	path := state.CheckString(2)

	if state.GetTop() >= 4 {
		state.ArgError(3, "mndw.http takes (method, path, handler); a route's body limit is maxBodyBytes in the manifest")
	}

	function := binding.taskFunction(state, 3, "mndw.http")
	routeOptions := core.RouteOptions{}

	if declared, ok := binding.declaredRoute(manifest.BackendTransportHTTP, method, path); ok {
		routeOptions.MaxBodyBytes = declared.MaxBodyBytes
	}

	route := binding.nextRoute

	if err := binding.host.Route(method, path, route, routeOptions); err != nil {
		state.RaiseError("%s", err)

		return 0
	}

	binding.nextRoute++
	binding.routes[route] = function
	binding.registeredRoutes[registeredRoute{transport: manifest.BackendTransportHTTP, method: method, path: path}] = struct{}{}

	return 0
}

func (binding *Binding) registerWebSocket(state *lua.LState) int {
	binding.assertHostCall(state)

	if !binding.loadTime {
		state.RaiseError("mndw.websocket can only be called while loading")

		return 0
	}

	path := state.CheckString(1)
	options := state.CheckTable(2)
	function := binding.taskFunction(state, 3, "mndw.websocket")
	maxBytes := int64(64 * 1024)
	acceptHook := false
	var acceptFunction *lua.LFunction

	if value := options.RawGetString("accept"); value != lua.LNil {
		var ok bool
		acceptFunction, ok = value.(*lua.LFunction)

		if !ok || acceptFunction.IsG {
			state.ArgError(2, "accept must be a Lua function")
		}

		acceptHook = true
	}

	if options.RawGetString("max_message_bytes") != lua.LNil {
		state.ArgError(2, "a route's message limit is maxMessageBytes in the manifest, not an option")
	}

	if declared, ok := binding.declaredRoute(manifest.BackendTransportWebSocket, "", path); ok && declared.MaxMessageBytes > 0 {
		maxBytes = declared.MaxMessageBytes
	}

	route := binding.nextRoute

	if err := binding.host.SocketRoute(path, route, core.SocketRouteOptions{MaxMessageBytes: maxBytes, AcceptHook: acceptHook}); err != nil {
		state.RaiseError("%s", err)

		return 0
	}

	binding.nextRoute++
	binding.routes[route] = function
	binding.registeredRoutes[registeredRoute{transport: manifest.BackendTransportWebSocket, path: path}] = struct{}{}

	if acceptFunction != nil {
		binding.socketAccept[route] = acceptFunction
	}

	return 0
}

func (binding *Binding) taskFunction(state *lua.LState, index int, name string) *lua.LFunction {
	function := state.CheckFunction(index)

	if function.IsG {
		state.RaiseError("%s expects a Lua function", name)
	}

	return function
}

func (binding *Binding) spawn(state *lua.LState) int {
	binding.assertHostCall(state)

	function := binding.taskFunction(state, 1, "mndw.spawn")
	startIndex := 2
	scope := binding.config.PluginScope

	if current := binding.tasks[state]; current != nil {
		scope = current.scope
	}

	if options, ok := state.Get(2).(*lua.LTable); ok && options.RawGetString("scope") != lua.LNil {
		value, valid := options.RawGetString("scope").(lua.LString)

		if !valid || value != "plugin" {
			state.ArgError(2, "scope must be plugin")
		}

		scope = binding.config.PluginScope
		startIndex++
	}

	arguments := make([]lua.LValue, 0, state.GetTop()-startIndex+1)

	for index := startIndex; index <= state.GetTop(); index++ {
		arguments = append(arguments, state.Get(index))
	}

	binding.enqueue(&task{kind: taskSpawn, function: function, args: arguments, scope: scope})

	return 0
}

func (binding *Binding) after(state *lua.LState) int {
	binding.assertHostCall(state)

	return binding.startTimer(state, false)
}

func (binding *Binding) every(state *lua.LState) int {
	binding.assertHostCall(state)

	return binding.startTimer(state, true)
}

func (binding *Binding) startTimer(state *lua.LState, repeating bool) int {
	seconds := float64(state.CheckNumber(1))
	function := binding.taskFunction(state, 2, "mndw."+map[bool]string{true: "every", false: "after"}[repeating])

	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 {
		state.ArgError(1, "timer interval must be finite and within duration bounds")
	}

	nanoseconds := seconds * float64(time.Second)

	if math.IsInf(nanoseconds, 0) || nanoseconds >= float64(time.Duration(1<<63-1)) {
		state.ArgError(1, "timer interval must be finite and within duration bounds")
	}

	duration := time.Duration(nanoseconds)

	if repeating && duration < minTimerPeriod {
		state.ArgError(1, fmt.Sprintf("timer period must be at least %d ms", minTimerPeriod.Milliseconds()))
	}

	if len(binding.timers) >= maxTimers {
		state.Push(lua.LNil)
		state.Push(lua.LString(services.CodeLimit))
		state.Push(lua.LString(fmt.Sprintf("plugin already has %d active timers", maxTimers)))

		return 3
	}

	var owner *task
	scope := binding.config.PluginScope

	if current := binding.tasks[state]; current != nil {
		owner = current
		scope = current.scope
	}

	var handle core.Handle

	if repeating {
		handle = binding.host.StartTimer(duration, duration)
	} else {
		handle = binding.host.StartTimer(duration, 0)
	}

	if handle == 0 {
		state.RaiseError("could not start timer")

		return 0
	}

	timer := &timerTask{function: function, every: repeating, owner: owner, scope: scope}

	if scope != nil {
		release, accepted := scope.Add(func() {
			binding.host.CancelTimer(handle)
		})

		if !accepted {
			binding.host.CancelTimer(handle)
			state.Push(lua.LNil)
			state.Push(lua.LString("canceled"))
			state.Push(lua.LString("resource scope is closing"))

			return 3
		}

		timer.release = release
	}

	binding.timers[handle] = timer

	if owner != nil {
		owner.timers[handle] = struct{}{}
	}

	state.Push(binding.handleValue(handle, binding.timerMetatable))

	return 1
}

func (binding *Binding) timerCancel(state *lua.LState) int {
	binding.assertHostCall(state)

	handle := binding.handle(state, binding.timerMetatable)
	canceled := binding.host.CancelTimer(handle)

	if canceled {
		for _, queued := range binding.queued {
			if queued.kind == taskTimer && queued.originTimer == handle {
				queued.timerCanceled = true
			}
		}

		if timer := binding.timers[handle]; timer != nil {
			if timer.owner != nil {
				delete(timer.owner.timers, handle)
			}

			if timer.release != nil {
				timer.release()
			}
		}

		delete(binding.timers, handle)
	}

	state.Push(lua.LBool(canceled))

	return 1
}

func (binding *Binding) timerFired(event core.Event) {
	timer := binding.timers[event.Handle]

	if timer == nil {
		return
	}

	if timer.scope != nil && timer.scope.State() != core.ScopeOpen {
		binding.host.CancelTimer(event.Handle)
		delete(binding.timers, event.Handle)

		if timer.owner != nil {
			delete(timer.owner.timers, event.Handle)
		}

		if timer.release != nil {
			timer.release()
		}

		return
	}

	if timer.every {
		if timer.running {
			return
		}

		timer.running = true
	}

	if !timer.every {
		delete(binding.timers, event.Handle)

		if timer.release != nil {
			timer.release()
		}

		if timer.owner != nil {
			delete(timer.owner.timers, event.Handle)
		}
	}

	binding.enqueue(&task{kind: taskTimer, function: timer.function, originTimer: event.Handle, scope: timer.scope})
}

func (binding *Binding) sleep(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.sleep")
	seconds := state.CheckNumber(1)
	duration, valid := durationFromSeconds(float64(seconds))

	if !valid || seconds < 0 {
		state.ArgError(1, "sleep interval must be a finite non-negative number of seconds")
	}

	if duration == 0 {
		state.Push(lua.LTrue)

		return 1
	}

	handle := binding.host.StartTimer(duration, 0)

	if handle == 0 {
		state.Push(lua.LNil)
		state.Push(lua.LString("closed"))
		state.Push(lua.LString("host could not start a sleep timer"))

		return 3
	}

	waiter := &sleepWaiter{task: current}

	if current.scope != nil {
		release, accepted := current.scope.Add(func() { binding.host.CancelTimer(handle) })

		if !accepted {
			binding.host.CancelTimer(handle)
			state.Push(lua.LNil)
			state.Push(lua.LString("canceled"))
			state.Push(lua.LString("resource scope is closing"))

			return 3
		}

		waiter.release = release
	}

	binding.sleepers[handle] = waiter
	current.timers[handle] = struct{}{}

	binding.suspend(current, handle, pendingSleep)

	return state.Yield()
}

func (binding *Binding) newEvent(state *lua.LState) int {
	binding.assertHostCall(state)

	value := state.NewUserData()
	value.Value = &eventState{}

	state.SetMetatable(value, binding.eventMetatable)
	state.Push(value)

	return 1
}

func (binding *Binding) eventWait(state *lua.LState) int {
	current := binding.checkBlocking(state, "event:wait")
	value := state.CheckUserData(1)

	if value.Metatable != binding.eventMetatable {
		state.ArgError(1, "expected an event")
	}

	event, ok := value.Value.(*eventState)

	if !ok || event == nil {
		state.ArgError(1, "invalid event")
	}

	var timer core.Handle

	if state.GetTop() >= 2 && state.Get(2) != lua.LNil {
		seconds := state.CheckNumber(2)
		duration, valid := durationFromSeconds(float64(seconds))

		if !valid || seconds < 0 {
			state.ArgError(2, "timeout must be a finite non-negative number of seconds")
		}

		if duration == 0 {
			state.Push(lua.LFalse)

			return 1
		}

		timer = binding.host.StartTimer(duration, 0)

		if timer == 0 {
			state.Push(lua.LNil)
			state.Push(lua.LString("closed"))
			state.Push(lua.LString("host could not start an event timer"))

			return 3
		}
	}

	waiter := &eventWaiter{event: event, task: current, timer: timer}

	if current.scope != nil && timer != 0 {
		release, accepted := current.scope.Add(func() { binding.host.CancelTimer(timer) })

		if !accepted {
			binding.host.CancelTimer(timer)
			state.Push(lua.LNil)
			state.Push(lua.LString("canceled"))
			state.Push(lua.LString("resource scope is closing"))

			return 3
		}

		waiter.release = release
	}

	event.waiters = append(event.waiters, waiter)
	current.eventWait = waiter
	current.pending = pendingEventWait
	current.pendingHandle = timer
	current.suspended = true
	current.resumeResultCount = resumeResultCount(pendingEventWait)

	if timer != 0 {
		binding.eventWaiters[timer] = waiter
		binding.pending[timer] = current
		current.timers[timer] = struct{}{}
	}

	return state.Yield()
}

func (binding *Binding) eventNotify(state *lua.LState) int {
	binding.assertHostCall(state)

	value := state.CheckUserData(1)

	if value.Metatable != binding.eventMetatable {
		state.ArgError(1, "expected an event")
	}

	event, ok := value.Value.(*eventState)

	if !ok || event == nil {
		state.ArgError(1, "invalid event")
	}

	for _, waiter := range event.waiters {
		if waiter.task.dead {
			continue
		}

		binding.detachEventWaiter(waiter)

		waiter.task.resumeValues = []lua.LValue{lua.LTrue}
		binding.queued = append(binding.queued, waiter.task)

		state.Push(lua.LTrue)

		return 1
	}

	state.Push(lua.LFalse)

	return 1
}

func durationFromSeconds(seconds float64) (time.Duration, bool) {
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || seconds*float64(time.Second) >= float64(time.Duration(1<<63-1)) {
		return 0, false
	}

	return time.Duration(seconds * float64(time.Second)), true
}

func (binding *Binding) processStart(state *lua.LState) int {
	binding.assertHostCall(state)

	if err := binding.serviceError(services.ServiceProcess); err != nil {
		return binding.pushHostError(state, err)
	}

	spec := binding.readProcessSpec(state, state.CheckTable(1))
	handle, err := binding.host.StartProcess(spec)
	if err != nil {
		return binding.pushHostError(state, err)
	}

	if current := binding.tasks[state]; current != nil && (spec.Scope == current.scope || spec.Scope == nil && current.scope == nil) {
		current.processes[handle] = struct{}{}
	}

	state.Push(binding.processValue(handle))

	return 1
}

func (binding *Binding) readProcessSpec(state *lua.LState, table *lua.LTable) core.ProcessSpec {
	path, ok := table.RawGetString("path").(lua.LString)

	if !ok || path == "" {
		state.ArgError(1, "path must be a non-empty string")
	}

	spec := core.ProcessSpec{Path: string(path)}

	if value := table.RawGetString("args"); value != lua.LNil {
		args, ok := value.(*lua.LTable)

		if !ok {
			state.ArgError(1, "args must be an array")
		}

		for index := 1; index <= args.Len(); index++ {
			text, ok := args.RawGetInt(index).(lua.LString)

			if !ok {
				state.ArgError(1, "args must contain strings")
			}

			spec.Args = append(spec.Args, string(text))
		}
	}

	if value := table.RawGetString("env"); value != lua.LNil {
		env, ok := value.(*lua.LTable)

		if !ok {
			state.ArgError(1, "env must be a table of string values")
		}

		entries := make(map[string]string)

		env.ForEach(func(key, value lua.LValue) {
			name, nameOK := key.(lua.LString)
			text, valueOK := value.(lua.LString)

			if !nameOK || !valueOK || string(name) == "" || strings.Contains(string(name), "=") {
				state.ArgError(1, "env must map non-empty names to strings")
			}

			entries[string(name)] = string(text)
		})

		names := make([]string, 0, len(entries))

		for name := range entries {
			names = append(names, name)
		}

		sort.Strings(names)

		for _, name := range names {
			spec.Env = append(spec.Env, name+"="+entries[name])
		}
	}

	if value := table.RawGetString("timeout"); value != lua.LNil {
		seconds, ok := value.(lua.LNumber)

		if !ok || math.IsNaN(float64(seconds)) || math.IsInf(float64(seconds), 0) || seconds < 0 || float64(seconds) > float64(time.Duration(1<<63-1))/float64(time.Second) {
			state.ArgError(1, "timeout must be a finite non-negative number of seconds")
		}

		spec.Timeout = time.Duration(float64(seconds) * float64(time.Second))
	}

	if value := table.RawGetString("max_line_bytes"); value != lua.LNil {
		spec.MaxLineBytes = binding.integerOption(state, value, "max_line_bytes", 1)
	}

	if value := table.RawGetString("stdout"); value != lua.LNil {
		stdout, ok := value.(lua.LString)

		if !ok || stdout != "lines" && stdout != "discard" {
			state.ArgError(1, "stdout must be lines or discard")
		}

		spec.Stdout = string(stdout)
	}

	if value := table.RawGetString("scope"); value != lua.LNil {
		scope, ok := value.(lua.LString)

		if !ok || scope != "plugin" {
			state.ArgError(1, "scope must be plugin")
		}

		spec.Scope = binding.config.PluginScope
	} else if current := binding.tasks[state]; current != nil {
		spec.Scope = current.scope
	}

	return spec
}

func (binding *Binding) integerOption(state *lua.LState, value lua.LValue, name string, minimum int) int {
	maximum := 1 << 20

	number, ok := value.(lua.LNumber)

	if !ok || math.IsNaN(float64(number)) || math.IsInf(float64(number), 0) || math.Trunc(float64(number)) != float64(number) || number < lua.LNumber(minimum) || number > lua.LNumber(maximum) {
		state.ArgError(1, fmt.Sprintf("%s must be an integer from %d to %d", name, minimum, maximum))
	}

	return int(number)
}

func (binding *Binding) processCapture(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.process.capture")

	if err := binding.serviceError(services.ServiceProcess); err != nil {
		return binding.pushHostError(state, err)
	}

	table := state.CheckTable(1)

	if table.RawGetString("stdout") != lua.LNil || table.RawGetString("max_line_bytes") != lua.LNil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeBadRequest, Message: "capture does not accept stdout or max_line_bytes"})
	}

	capture := core.CaptureSpec{ProcessSpec: binding.readProcessSpec(state, table)}
	capture.Timeout = capture.ProcessSpec.Timeout
	capture.ProcessSpec.Timeout = 0

	if value := table.RawGetString("max_stdout_bytes"); value != lua.LNil {
		capture.MaxStdoutBytes = int64(binding.integerOption(state, value, "max_stdout_bytes", 1))
	}

	if value := table.RawGetString("max_stderr_bytes"); value != lua.LNil {
		capture.MaxStderrBytes = int64(binding.integerOption(state, value, "max_stderr_bytes", 1))
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		return binding.host.Capture(ctx, capture)
	}, func(value any, err error) []lua.LValue {
		if err != nil {
			return binding.hostErrorValues(err)
		}

		result := value.(core.CaptureResult)
		captured := binding.state.NewTable()

		if result.Signal != 0 {
			captured.RawSetString("signal", lua.LNumber(result.Signal))
		} else {
			captured.RawSetString("code", lua.LNumber(result.ExitCode))
		}

		captured.RawSetString("stdout", lua.LString(result.Stdout))
		captured.RawSetString("stderr", lua.LString(result.Stderr))

		return []lua.LValue{captured}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) serviceError(name string) error {
	if binding.config.GateService != nil {
		if err := binding.config.GateService(name); err != nil {
			return err
		}
	}

	switch name {
	case services.ServiceStorage:
		if binding.config.Storage == nil {
			return &services.Error{Code: services.CodeNotPermitted, Message: "storage service is unavailable"}
		}
	case services.ServiceRCI:
		if binding.config.RCI == nil {
			return &services.Error{Code: services.CodeNotPermitted, Message: "persistent RCI session is unavailable"}
		}
	case services.ServiceHistory:
		if binding.config.History == nil {
			if !binding.config.HistoryDeclared {
				return &services.Error{Code: services.CodeNotPermitted, Message: "manifest declares no history series"}
			}

			return &services.Error{Code: services.CodeBusy, Message: "history socket is unavailable"}
		}
	}

	return nil
}

func (binding *Binding) storageRead(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.storage.read")

	if err := binding.serviceError(services.ServiceStorage); err != nil {
		return binding.pushHostError(state, err)
	}

	name := state.CheckString(1)

	if !binding.startAsyncCall(state, current, func(context.Context) (any, error) {
		return binding.config.Storage.Get(name)
	}, func(value any, err error) []lua.LValue {
		if err != nil {
			return binding.hostErrorValues(err)
		}

		return []lua.LValue{lua.LString(value.([]byte))}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) storageWrite(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.storage.write")

	if err := binding.serviceError(services.ServiceStorage); err != nil {
		return binding.pushHostError(state, err)
	}

	name := state.CheckString(1)
	data := []byte(state.CheckString(2))

	if !binding.startAsyncCall(state, current, func(context.Context) (any, error) {
		return nil, binding.config.Storage.Put(name, data)
	}, func(_ any, err error) []lua.LValue {
		if err != nil {
			return binding.hostErrorValues(err)
		}

		return []lua.LValue{lua.LTrue}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) storageRemove(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.storage.remove")

	if err := binding.serviceError(services.ServiceStorage); err != nil {
		return binding.pushHostError(state, err)
	}

	name := state.CheckString(1)

	if !binding.startAsyncCall(state, current, func(context.Context) (any, error) {
		return nil, binding.config.Storage.Remove(name)
	}, func(_ any, err error) []lua.LValue {
		if err != nil {
			return binding.hostErrorValues(err)
		}

		return []lua.LValue{lua.LTrue}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) storageList(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.storage.list")

	if err := binding.serviceError(services.ServiceStorage); err != nil {
		return binding.pushHostError(state, err)
	}

	if !binding.startAsyncCall(state, current, func(context.Context) (any, error) {
		return binding.config.Storage.List()
	}, func(value any, err error) []lua.LValue {
		if err != nil {
			return binding.hostErrorValues(err)
		}

		result := binding.stringArray(value.([]string))

		binding.codec.markArray(result)

		return []lua.LValue{result}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) rciTargets(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.rci.targets")

	if err := binding.serviceError(services.ServiceRCI); err != nil {
		return binding.pushHostError(state, err)
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		return binding.config.RCI.Targets(ctx)
	}, func(value any, err error) []lua.LValue {
		if err != nil {
			return binding.hostErrorValues(err)
		}

		result := binding.state.NewTable()

		for _, target := range value.([]services.RCITarget) {
			item := binding.state.NewTable()

			item.RawSetString("identity", lua.LString(target.Identity))
			item.RawSetString("name", lua.LString(target.Name))
			item.RawSetString("mac", lua.LString(target.MAC))
			result.Append(item)
		}

		binding.codec.markArray(result)

		return []lua.LValue{result}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) rciRequest(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.rci.request")

	if err := binding.serviceError(services.ServiceRCI); err != nil {
		return binding.pushHostError(state, err)
	}

	table := state.CheckTable(1)
	request := services.RCIRequest{
		Target: stateTableString(state, table, "target"),
		Method: stateTableString(state, table, "method"),
		Path:   stateTableString(state, table, "path"),
	}

	if value := table.RawGetString("body"); value != lua.LNil {
		if text, ok := value.(lua.LString); ok {
			request.Body = []byte(text)
		} else {
			encoded, err := binding.codec.encode(value)
			if err != nil {
				return binding.pushHostError(state, &services.Error{Code: services.CodeBadRequest, Message: err.Error()})
			}

			request.Body = encoded
		}
	}

	if value := table.RawGetString("timeout"); value != lua.LNil {
		seconds, ok := value.(lua.LNumber)

		if !ok || math.IsNaN(float64(seconds)) || math.IsInf(float64(seconds), 0) || seconds < 0 || float64(seconds) > float64(time.Duration(1<<63-1))/float64(time.Second) {
			state.ArgError(1, "timeout must be a finite non-negative number of seconds")
		}

		request.Timeout = time.Duration(float64(seconds) * float64(time.Second))
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		return binding.config.RCI.Request(ctx, request)
	}, func(value any, err error) []lua.LValue {
		if err != nil {
			return binding.hostErrorValues(err)
		}

		response := value.(services.RCIResponse)
		result := binding.state.NewTable()

		result.RawSetString("status", lua.LNumber(response.Status))
		result.RawSetString("body", lua.LString(response.Body))

		return []lua.LValue{result}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) historyWriteSamples(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.history.write_samples")

	if err := binding.serviceError(services.ServiceHistory); err != nil {
		return binding.pushHostError(state, err)
	}

	series := state.CheckString(1)
	samples := state.CheckTable(2)
	array := binding.state.NewTable()
	samples.ForEach(func(key, value lua.LValue) {
		array.RawSet(key, value)
	})

	binding.codec.markArray(array)

	payload, err := binding.codec.encode(array)
	if err != nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeBadRequest, Message: err.Error()})
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		return nil, binding.config.History.WriteSamples(ctx, series, payload)
	}, func(_ any, callErr error) []lua.LValue {
		if callErr != nil {
			return binding.hostErrorValues(callErr)
		}

		return []lua.LValue{lua.LTrue}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) historyWriteEvent(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.history.write_event")

	if err := binding.serviceError(services.ServiceHistory); err != nil {
		return binding.pushHostError(state, err)
	}

	series := state.CheckString(1)
	eventTable := state.CheckTable(2)
	if agoMs, ok := eventTable.RawGetString("agoMs").(lua.LNumber); ok && math.Trunc(float64(agoMs)) != float64(agoMs) {
		copy := binding.state.NewTable()
		eventTable.ForEach(func(key, value lua.LValue) {
			copy.RawSet(key, value)
		})
		copy.RawSetString("agoMs", lua.LNumber(math.Floor(float64(agoMs))))
		eventTable = copy
	}

	event, err := binding.codec.encode(eventTable)
	if err != nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeBadRequest, Message: err.Error()})
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		return nil, binding.config.History.WriteEvent(ctx, series, event)
	}, func(_ any, callErr error) []lua.LValue {
		if callErr != nil {
			return binding.hostErrorValues(callErr)
		}

		return []lua.LValue{lua.LTrue}
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) historyQuery(state *lua.LState) int {
	return binding.historyRead(state, false)
}

func (binding *Binding) historyEvents(state *lua.LState) int {
	return binding.historyRead(state, true)
}

func (binding *Binding) historyRead(state *lua.LState, events bool) int {
	name := "mndw.history.query"

	if events {
		name = "mndw.history.events"
	}

	current := binding.checkBlocking(state, name)

	if err := binding.serviceError(services.ServiceHistory); err != nil {
		return binding.pushHostError(state, err)
	}

	series := state.CheckString(1)
	query, err := historyQueryString(state.CheckTable(2))
	if err != nil {
		return binding.pushHostError(state, &services.Error{Code: services.CodeBadRequest, Message: err.Error()})
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		if events {
			return binding.config.History.Events(ctx, series, query)
		}

		return binding.config.History.Query(ctx, series, query)
	}, func(value any, callErr error) []lua.LValue {
		return binding.historyAnswer(value, callErr)
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) historyStatus(state *lua.LState) int {
	current := binding.checkBlocking(state, "mndw.history.status")

	if err := binding.serviceError(services.ServiceHistory); err != nil {
		return binding.pushHostError(state, err)
	}

	if !binding.startAsyncCall(state, current, func(ctx context.Context) (any, error) {
		return binding.config.History.Status(ctx)
	}, func(value any, err error) []lua.LValue {
		return binding.historyAnswer(value, err)
	}) {
		return 3
	}

	return state.Yield()
}

func (binding *Binding) historyAnswer(value any, callErr error) []lua.LValue {
	if callErr != nil {
		return binding.hostErrorValues(callErr)
	}

	answer, ok := value.([]byte)

	if !ok {
		return binding.hostErrorValues(&services.Error{Code: services.CodeInternal, Message: "history answer is invalid"})
	}

	decoded, decodeErr := binding.codec.decode(string(answer))

	if decodeErr != nil {
		return binding.hostErrorValues(&services.Error{Code: services.CodeInternal, Message: "history answer is invalid JSON"})
	}

	return []lua.LValue{decoded}
}

func historyQueryString(options *lua.LTable) ([]byte, error) {
	query := make(url.Values)
	var queryErr error

	options.ForEach(func(key lua.LValue, value lua.LValue) {
		if queryErr != nil {
			return
		}

		name, ok := key.(lua.LString)

		if !ok {
			queryErr = errors.New("history options must use string keys")

			return
		}

		field := string(name)

		switch field {
		case "from", "to":
			queryErr = fmt.Errorf("%s is not supported; use %sMs", field, field)

			return
		case "fromMs", "toMs", "limit":
			number, ok := value.(lua.LNumber)

			if !ok || math.IsNaN(float64(number)) || math.IsInf(float64(number), 0) ||
				float64(number) < math.MinInt64 || float64(number) >= math.MaxInt64 {
				queryErr = fmt.Errorf("%s must be a finite millisecond value", field)

				return
			}

			wireName := field
			wireValue := float64(number)

			if field == "fromMs" || field == "toMs" {
				wireName = strings.TrimSuffix(field, "Ms")
				wireValue = math.Floor(wireValue)
			} else if math.Trunc(wireValue) != wireValue {
				queryErr = errors.New("limit must be an integer")

				return
			}

			query.Set(wireName, strconv.FormatInt(int64(wireValue), 10))
		case "step":
			text, ok := value.(lua.LString)

			if !ok {
				queryErr = errors.New("step must be a string")

				return
			}

			query.Set(field, string(text))
		case "keys", "fields", "types":
			items, err := historyStringList(value)
			if err != nil {
				queryErr = fmt.Errorf("%s %w", field, err)

				return
			}

			query.Set(field, strings.Join(items, ","))
		default:
			queryErr = fmt.Errorf("unknown history option %q", field)
		}
	})

	if queryErr != nil {
		return nil, queryErr
	}

	return []byte(query.Encode()), nil
}

func historyStringList(value lua.LValue) ([]string, error) {
	list, ok := value.(*lua.LTable)

	if !ok {
		return nil, errors.New("must be a list of strings")
	}

	length := list.Len()
	items := make([]string, length)
	count := 0
	var listErr error

	list.ForEach(func(key lua.LValue, value lua.LValue) {
		index, ok := key.(lua.LNumber)

		if !ok || math.Trunc(float64(index)) != float64(index) || index < 1 || index > lua.LNumber(length) {
			listErr = errors.New("must be a contiguous list of strings")

			return
		}

		item, ok := value.(lua.LString)

		if !ok {
			listErr = errors.New("must be a list of strings")

			return
		}

		if strings.Contains(string(item), ",") {
			listErr = errors.New("items cannot contain commas")

			return
		}

		items[int(index)-1] = string(item)
		count++
	})

	if listErr != nil {
		return nil, listErr
	}

	if count != length {
		return nil, errors.New("must be a contiguous list of strings")
	}

	return items, nil
}

func stateTableString(state *lua.LState, table *lua.LTable, name string) string {
	value := table.RawGetString(name)

	if value == lua.LNil {
		return ""
	}

	text, ok := value.(lua.LString)

	if !ok {
		state.ArgError(1, name+" must be a string")
	}

	return string(text)
}

func (binding *Binding) processRead(state *lua.LState) int {
	current := binding.checkBlocking(state, "proc:read_line")
	handle := binding.handle(state, binding.procMetatable)

	if !binding.host.ReadLine(handle) {
		state.Push(lua.LNil)

		return 1
	}

	binding.suspend(current, handle, pendingProcessRead)

	return state.Yield()
}

func (binding *Binding) processWait(state *lua.LState) int {
	current := binding.checkBlocking(state, "proc:wait")
	handle := binding.handle(state, binding.procMetatable)

	if !binding.host.Wait(handle) {
		if binding.pending[handle] != nil {
			state.Push(lua.LNil)
			state.Push(lua.LString(string(services.CodeBusy)))
			state.Push(lua.LString("process already has a waiter"))

			return 3
		}

		if _, stillAvailable := binding.host.ProcessPID(handle); stillAvailable {
			binding.suspend(current, handle, pendingProcessWait)

			return state.Yield()
		}

		state.Push(lua.LNil)
		state.Push(lua.LString(string(services.CodeNotFound)))
		state.Push(lua.LString("process is unavailable"))

		return 3
	}

	binding.suspend(current, handle, pendingProcessWait)

	return state.Yield()
}

func (binding *Binding) processKill(state *lua.LState) int {
	binding.assertHostCall(state)

	if err := binding.serviceError(services.ServiceProcess); err != nil {
		return binding.pushHostError(state, err)
	}

	handle := binding.handle(state, binding.procMetatable)

	state.Push(lua.LBool(binding.host.StopProcess(handle, 0)))

	return 1
}

func (binding *Binding) processStop(state *lua.LState) int {
	binding.assertHostCall(state)

	if err := binding.serviceError(services.ServiceProcess); err != nil {
		return binding.pushHostError(state, err)
	}

	handle := binding.handle(state, binding.procMetatable)
	grace := 2 * time.Second

	if state.GetTop() >= 2 && state.Get(2) != lua.LNil {
		seconds := state.CheckNumber(2)

		if math.IsNaN(float64(seconds)) || math.IsInf(float64(seconds), 0) || seconds < 0 || float64(seconds) > float64(time.Duration(1<<63-1))/float64(time.Second) {
			state.ArgError(2, "grace must be a finite non-negative number of seconds")
		}

		grace = time.Duration(float64(seconds) * float64(time.Second))
	}

	state.Push(lua.LBool(binding.host.StopProcess(handle, grace)))

	return 1
}

func (binding *Binding) processSignal(state *lua.LState) int {
	binding.assertHostCall(state)

	if err := binding.serviceError(services.ServiceProcess); err != nil {
		return binding.pushHostError(state, err)
	}

	handle := binding.handle(state, binding.procMetatable)

	switch state.CheckString(2) {
	case "kill":
		state.Push(lua.LBool(binding.host.SignalProcess(handle, runner.SignalKill)))
	case "term":
		state.Push(lua.LBool(binding.host.SignalProcess(handle, runner.SignalTerm)))
	default:
		state.Push(lua.LNil)
		state.Push(lua.LString(string(services.CodeUnsupported)))
		state.Push(lua.LString("signal must be term or kill"))

		return 3
	}

	return 1
}

func (binding *Binding) socketReceive(state *lua.LState) int {
	current := binding.checkBlocking(state, "ws:receive")
	handle := binding.handle(state, binding.wsMetatable)

	if !binding.host.Receive(handle) {
		if closed, ok := binding.closedSockets[handle]; ok {
			if closed.code <= 0 {
				closed.code = 1006
			}

			state.Push(lua.LNil)
			state.Push(lua.LNumber(closed.code))
			state.Push(lua.LString(closed.reason))

			return 3
		}

		if code, isClosed := binding.host.SocketCloseCode(handle); isClosed {
			state.Push(lua.LNil)
			state.Push(lua.LNumber(code))
			state.Push(lua.LString("socket closed"))

			return 3
		}

		state.Push(lua.LNil)
		state.Push(lua.LString(string(services.CodeBusy)))
		state.Push(lua.LString("socket is already receiving"))

		return 3
	}

	binding.suspend(current, handle, pendingSocketReceive)

	return state.Yield()
}

func (binding *Binding) socketSend(state *lua.LState) int {
	binding.assertHostCall(state)

	handle := binding.handle(state, binding.wsMetatable)
	text := state.CheckString(2)
	kind := websocket.MessageText

	if state.GetTop() >= 3 {
		switch state.CheckString(3) {
		case "text":
		case "binary":
			kind = websocket.MessageBinary
		default:
			state.ArgError(3, "message type must be text or binary")
		}
	}

	// A message this large can never fit the plugin budget; refusing it keeps the socket open instead of the 1013
	// close the budget would cause.
	if int64(len(text)) > core.MaxSocketMessageBytes {
		state.Push(lua.LFalse)
		state.Push(lua.LString(core.ErrorLimit))
		state.Push(lua.LString(fmt.Sprintf("message above %d bytes", core.MaxSocketMessageBytes)))

		return 3
	}

	state.Push(lua.LBool(binding.host.Send(handle, kind, []byte(text))))

	return 1
}

func (binding *Binding) socketClose(state *lua.LState) int {
	binding.assertHostCall(state)

	handle := binding.handle(state, binding.wsMetatable)
	code := int(websocket.StatusNormalClosure)

	if state.GetTop() >= 2 && state.Get(2) != lua.LNil {
		number, ok := state.Get(2).(lua.LNumber)

		if !ok || math.Trunc(float64(number)) != float64(number) || number < 1000 || number > 4999 {
			state.ArgError(2, "close code must be an integer from 1000 to 4999")
		}

		code = int(number)
	}

	reason := ""

	if state.GetTop() >= 3 && state.Get(3) != lua.LNil {
		reason = state.CheckString(3)
	}

	state.Push(lua.LBool(binding.host.CloseSocket(handle, code, reason)))

	return 1
}

func (binding *Binding) suspend(current *task, handle core.Handle, kind pendingKind) {
	current.pending = kind
	current.pendingHandle = handle
	current.suspended = true
	current.resumeResultCount = resumeResultCount(kind)
	binding.pending[handle] = current
}

func resumeResultCount(kind pendingKind) int {
	switch kind {
	case pendingAsyncCall, pendingEventWait, pendingProcessWait, pendingSleep, pendingSocketReceive:
		return 3
	default:
		return 1
	}
}

func realResumeValues(values []lua.LValue, count int) []lua.LValue {
	if count < len(values) {
		count = len(values)
	}

	result := make([]lua.LValue, count)

	for index := range result {
		if index < len(values) && values[index] != nil {
			result[index] = values[index]
		} else {
			result[index] = lua.LNil
		}
	}

	return result
}

func (binding *Binding) httpResponse(values []lua.LValue) (core.Response, error) {
	response := core.Response{Status: http.StatusOK, Headers: make(http.Header)}

	if len(values) == 0 || values[0] == lua.LNil {
		return response, nil
	}

	table, ok := values[0].(*lua.LTable)

	if !ok {
		return response, fmt.Errorf("HTTP handler must return a response table")
	}

	if status := table.RawGetString("status"); status != lua.LNil {
		number, ok := status.(lua.LNumber)

		if !ok {
			return response, fmt.Errorf("HTTP response status must be a number")
		}

		response.Status = int(number)
	}

	if headersValue := table.RawGetString("headers"); headersValue != lua.LNil {
		headers, ok := headersValue.(*lua.LTable)

		if !ok {
			return response, fmt.Errorf("HTTP response headers must be a table")
		}

		headers.ForEach(func(key, value lua.LValue) {
			name, nameOK := key.(lua.LString)
			text, valueOK := value.(lua.LString)

			if !nameOK || !valueOK {
				return
			}

			response.Headers.Set(string(name), string(text))
		})
	}

	if jsonValue := table.RawGetString("json"); jsonValue != lua.LNil {
		body, err := binding.codec.encode(jsonValue)
		if err != nil {
			return response, err
		}

		response.Body = body

		if response.Headers.Get("Content-Type") == "" {
			response.Headers.Set("Content-Type", "application/json")
		}
	} else if bodyValue := table.RawGetString("body"); bodyValue != lua.LNil {
		body, ok := bodyValue.(lua.LString)

		if !ok {
			return response, fmt.Errorf("HTTP response body must be a string")
		}

		response.Body = []byte(body)
	}

	return response, nil
}

func (binding *Binding) now(state *lua.LState) int {
	binding.assertHostCall(state)
	state.Push(lua.LNumber(binding.host.Now().Sub(binding.started).Seconds()))

	return 1
}

func (binding *Binding) wallTime(state *lua.LState) int {
	binding.assertHostCall(state)
	state.Push(lua.LNumber(float64(binding.host.Now().UnixNano()) / float64(time.Second)))

	return 1
}

func (binding *Binding) utc(state *lua.LState) int {
	binding.assertHostCall(state)

	seconds := float64(state.CheckNumber(1))
	nanoseconds := seconds * float64(time.Second)

	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || math.IsInf(nanoseconds, 0) || nanoseconds >= float64(time.Duration(1<<63-1)) || nanoseconds <= float64(-1<<63) {
		state.ArgError(1, "time must be a finite timestamp")
	}

	state.Push(lua.LString(time.Unix(0, int64(nanoseconds)).UTC().Format(time.RFC3339)))

	return 1
}

func (binding *Binding) randomBytes(state *lua.LState) int {
	binding.assertHostCall(state)

	count := binding.integerOption(state, state.CheckAny(1), "byte count", 0)
	data := make([]byte, count)

	if _, err := rand.Read(data); err != nil {
		state.Push(lua.LNil)
		state.Push(lua.LString("internal"))
		state.Push(lua.LString(err.Error()))

		return 3
	}

	state.Push(lua.LString(data))

	return 1
}

func (binding *Binding) onShutdown(state *lua.LState) int {
	binding.assertHostCall(state)

	if !binding.loadTime {
		state.RaiseError("mndw.on_shutdown can only be called while loading")

		return 0
	}

	binding.shutdownHooks = append(binding.shutdownHooks, binding.taskFunction(state, 1, "mndw.on_shutdown"))

	return 0
}

func (binding *Binding) onDiagnostics(state *lua.LState) int {
	binding.assertHostCall(state)

	if !binding.loadTime {
		state.RaiseError("mndw.on_diagnostics can only be called while loading")

		return 0
	}

	binding.diagnostics = append(binding.diagnostics, binding.taskFunction(state, 1, "mndw.on_diagnostics"))

	return 0
}

func (binding *Binding) rssKB(state *lua.LState) int {
	binding.assertHostCall(state)

	value, ok := binding.host.RSSKb()

	if !ok {
		state.Push(lua.LNil)
	} else {
		state.Push(lua.LNumber(value))
	}

	return 1
}

func (binding *Binding) logLine(state *lua.LState) int {
	binding.assertHostCall(state)
	binding.log(state.CheckString(1))

	return 0
}

func (binding *Binding) print(state *lua.LState) int {
	binding.assertHostCall(state)

	values := make([]string, state.GetTop())

	for index := range values {
		values[index] = state.Get(index + 1).String()
	}

	binding.log(strings.Join(values, "\t"))

	return 0
}

func (binding *Binding) coroutineYield(state *lua.LState) int {
	if current := binding.assertHostCall(state); current != nil {
		state.RaiseError("%s", coroutineMessage)

		return 0
	}

	return -1
}

func (binding *Binding) jsonEncode(state *lua.LState) int {
	binding.assertHostCall(state)

	encoded, err := binding.codec.encode(state.CheckAny(1))
	if err != nil {
		state.RaiseError("%s", err)

		return 0
	}

	state.Push(lua.LString(encoded))

	return 1
}

func (binding *Binding) jsonDecode(state *lua.LState) int {
	binding.assertHostCall(state)

	value, err := binding.codec.decode(state.CheckString(1))
	if err != nil {
		state.Push(lua.LNil)
		state.Push(lua.LString(err.Error()))

		return 2
	}

	state.Push(value)

	return 1
}

func (binding *Binding) jsonArray(state *lua.LState) int {
	binding.assertHostCall(state)

	table := state.CheckTable(1)

	binding.codec.markArray(table)
	state.Push(table)

	return 1
}

func (binding *Binding) stringArray(values []string) *lua.LTable {
	table := binding.state.NewTable()

	for _, value := range values {
		table.Append(lua.LString(value))
	}

	return table
}
