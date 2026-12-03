package luabind

import (
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	lua "github.com/yuin/gopher-lua"
	"mndwd/internal/pluginhost/core"
)

const blockingPrelude = `
local host_socket_receive = __mndw_socket_receive
local host_process_read = __mndw_process_read
local host_process_wait = __mndw_process_wait
local host_is_task = __mndw_is_host_task
local socket_methods = __mndw_socket_methods
local process_methods = __mndw_process_methods
__mndw_socket_receive = nil
__mndw_process_read = nil
__mndw_process_wait = nil
__mndw_is_host_task = nil
__mndw_socket_methods = nil
__mndw_process_methods = nil

local host_coroutine_resume = coroutine.resume
coroutine.resume = function(thread, ...)
  if host_is_task(thread) then
    return false, "coroutine.resume cannot resume a host task"
  end
  return host_coroutine_resume(thread, ...)
end

socket_methods.receive = function(self)
  local data, kind = host_socket_receive(self)
  return data, kind
end

process_methods.read_line = function(self)
  local line = host_process_read(self)
  return line
end

process_methods.wait = function(self)
  local result, message = host_process_wait(self)
  if result == nil then return nil, message end
  return result
end
`

const maxWebSocketMessageBytes = int64(4 * 1024 * 1024)

func (binding *Binding) installAPI() {
	state := binding.state
	binding.codec = newJSONCodec(state)
	binding.wsMetatable = state.NewTypeMetatable("mndw.websocket")
	binding.procMetatable = state.NewTypeMetatable("mndw.process")
	binding.timerMetatable = state.NewTypeMetatable("mndw.timer")
	socketMethods := state.NewTable()
	processMethods := state.NewTable()
	timerMethods := state.NewTable()

	state.SetField(binding.wsMetatable, "__index", socketMethods)
	state.SetField(binding.procMetatable, "__index", processMethods)
	state.SetField(binding.timerMetatable, "__index", timerMethods)
	state.SetField(socketMethods, "send", state.NewFunction(binding.socketSend))
	state.SetField(processMethods, "kill", state.NewFunction(binding.processKill))
	state.SetField(timerMethods, "cancel", state.NewFunction(binding.timerCancel))
	state.SetGlobal("__mndw_socket_receive", state.NewFunction(binding.socketReceive))
	state.SetGlobal("__mndw_process_read", state.NewFunction(binding.processRead))
	state.SetGlobal("__mndw_process_wait", state.NewFunction(binding.processWait))
	state.SetGlobal("__mndw_is_host_task", state.NewFunction(binding.isHostTask))
	state.SetGlobal("__mndw_socket_methods", socketMethods)
	state.SetGlobal("__mndw_process_methods", processMethods)

	if err := state.DoString(blockingPrelude); err != nil {
		state.RaiseError("initialize blocking API: %v", err)
	}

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
	mndw.RawSetString("http", state.NewFunction(binding.registerHTTP))
	mndw.RawSetString("websocket", state.NewFunction(binding.registerWebSocket))
	mndw.RawSetString("spawn", state.NewFunction(binding.spawn))
	mndw.RawSetString("after", state.NewFunction(binding.after))
	mndw.RawSetString("every", state.NewFunction(binding.every))
	mndw.RawSetString("now", state.NewFunction(binding.now))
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
	mndw.RawSetString("process", processModule)

	binding.moduleCache["mndw"] = mndw
}

func (binding *Binding) registerHTTP(state *lua.LState) int {
	binding.assertHostCall(state)

	if !binding.loadTime {
		state.RaiseError("mndw.http can only be called while loading")

		return 0
	}

	method := state.CheckString(1)
	path := state.CheckString(2)
	function := binding.taskFunction(state, 3, "mndw.http")
	route := binding.nextRoute

	if err := binding.host.Route(method, path, route, core.RouteOptions{}); err != nil {
		state.RaiseError("%s", err)

		return 0
	}

	binding.nextRoute++
	binding.routes[route] = function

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

	if value := options.RawGetString("max_message_bytes"); value != lua.LNil {
		number, ok := value.(lua.LNumber)
		messageBytes := float64(number)

		if !ok || math.IsNaN(messageBytes) || math.IsInf(messageBytes, 0) || messageBytes < 1 || math.Trunc(messageBytes) != messageBytes || messageBytes > float64(maxWebSocketMessageBytes) {
			state.ArgError(2, "max_message_bytes must be an integer from 1 to 4194304")
		}

		maxBytes = int64(messageBytes)
	}

	route := binding.nextRoute

	if err := binding.host.SocketRoute(path, route, core.SocketRouteOptions{MaxMessageBytes: maxBytes}); err != nil {
		state.RaiseError("%s", err)

		return 0
	}

	binding.nextRoute++
	binding.routes[route] = function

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
	arguments := make([]lua.LValue, 0, state.GetTop()-1)

	for index := 2; index <= state.GetTop(); index++ {
		arguments = append(arguments, state.Get(index))
	}

	binding.enqueue(&task{kind: taskSpawn, function: function, args: arguments})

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

	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || repeating && seconds == 0 {
		state.ArgError(1, "timer interval must be finite and within duration bounds")
	}

	nanoseconds := seconds * float64(time.Second)

	if math.IsInf(nanoseconds, 0) || nanoseconds >= float64(time.Duration(1<<63-1)) {
		state.ArgError(1, "timer interval must be finite and within duration bounds")
	}

	duration := time.Duration(nanoseconds)

	if repeating && duration <= 0 {
		state.ArgError(1, "timer interval must be at least one nanosecond")
	}

	var owner *task

	if current := binding.tasks[state]; current != nil {
		owner = current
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

	binding.timers[handle] = &timerTask{function: function, every: repeating, owner: owner}

	if owner != nil {
		owner.timers[handle] = struct{}{}
	}

	state.Push(binding.handleValue(handle, binding.timerMetatable))

	return 1
}

func (binding *Binding) timerCancel(state *lua.LState) int {
	binding.assertHostCall(state)

	handle := binding.handle(state, 1, binding.timerMetatable)
	canceled := binding.host.CancelTimer(handle)

	if canceled {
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

	if timer.every {
		if timer.running {
			return
		}

		timer.running = true
	}

	if !timer.every {
		delete(binding.timers, event.Handle)

		if timer.owner != nil {
			delete(timer.owner.timers, event.Handle)
		}
	}

	binding.enqueue(&task{kind: taskTimer, function: timer.function, originTimer: event.Handle})
}

func (binding *Binding) processStart(state *lua.LState) int {
	binding.assertHostCall(state)

	spec := state.CheckTable(1)
	pathValue, ok := spec.RawGetString("path").(lua.LString)

	if !ok || pathValue == "" {
		state.ArgError(1, "path must be a non-empty string")
	}

	path := string(pathValue)
	argsValue := spec.RawGetString("args")
	var args []string

	if argsValue != lua.LNil {
		argsTable, ok := argsValue.(*lua.LTable)

		if !ok {
			state.ArgError(1, "args must be an array")
		}

		for index := 1; index <= argsTable.Len(); index++ {
			value := argsTable.RawGetInt(index)
			text, ok := value.(lua.LString)

			if !ok {
				state.ArgError(1, "args must contain strings")
			}

			args = append(args, string(text))
		}
	}

	handle, err := binding.host.StartProcess(core.ProcessSpec{Path: path, Args: args})
	if err != nil {
		state.Push(lua.LNil)
		state.Push(lua.LString(err.Error()))

		return 2
	}

	if current := binding.tasks[state]; current != nil {
		current.processes[handle] = struct{}{}
	}

	state.Push(binding.handleValue(handle, binding.procMetatable))

	return 1
}

func (binding *Binding) processRead(state *lua.LState) int {
	current := binding.checkBlocking(state, "proc:read_line")
	handle := binding.handle(state, 1, binding.procMetatable)

	if !binding.host.ReadLine(handle) {
		state.Push(lua.LNil)

		return 1
	}

	binding.suspend(current, handle, pendingProcessRead)

	return state.Yield()
}

func (binding *Binding) processWait(state *lua.LState) int {
	current := binding.checkBlocking(state, "proc:wait")
	handle := binding.handle(state, 1, binding.procMetatable)

	if !binding.host.Wait(handle) {
		state.Push(lua.LNil)
		state.Push(lua.LString("process is unavailable"))

		return 2
	}

	binding.suspend(current, handle, pendingProcessWait)

	return state.Yield()
}

func (binding *Binding) processKill(state *lua.LState) int {
	binding.assertHostCall(state)

	handle := binding.handle(state, 1, binding.procMetatable)

	state.Push(lua.LBool(binding.host.Kill(handle)))

	return 1
}

func (binding *Binding) socketReceive(state *lua.LState) int {
	current := binding.checkBlocking(state, "ws:receive")
	handle := binding.handle(state, 1, binding.wsMetatable)

	if !binding.host.Receive(handle) {
		state.Push(lua.LNil)
		state.Push(lua.LString("socket is closed or already receiving"))

		return 2
	}

	binding.suspend(current, handle, pendingSocketReceive)

	return state.Yield()
}

func (binding *Binding) socketSend(state *lua.LState) int {
	binding.assertHostCall(state)

	handle := binding.handle(state, 1, binding.wsMetatable)
	text := state.CheckString(2)

	state.Push(lua.LBool(binding.host.Send(handle, websocket.MessageText, []byte(text))))

	return 1
}

func (binding *Binding) suspend(current *task, handle core.Handle, kind pendingKind) {
	current.pending = kind
	current.pendingHandle = handle
	current.suspended = true
	binding.pending[handle] = current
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
