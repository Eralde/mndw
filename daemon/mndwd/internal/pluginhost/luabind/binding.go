package luabind

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"github.com/coder/websocket"
	lua "github.com/yuin/gopher-lua"
	"github.com/yuin/gopher-lua/parse"
	"mndwd/internal/pluginhost/core"
)

const (
	f1Message        = "blocking call escaped its guard"
	f1Reason         = "cannot be called inside pcall, a library callback, a for-in iterator or a metamethod"
	coroutineMessage = "coroutine.yield cannot be used in a host task"
)

func blockingCallError(name string) string {
	return name + " " + f1Reason
}

// Config contains the script-specific values exposed to Lua.
type Config struct {
	ScriptPath string
	Args       []string
	PluginID   string
	PluginDir  string
	DataDir    string
	RuntimeDir string
	Context    context.Context
}

// Binding implements the Lua guest callbacks consumed by core.Run.
type Binding struct {
	config Config
	host   *core.Host
	state  *lua.LState
	codec  *jsonCodec

	started  time.Time
	loadTime bool

	routes         map[int]*lua.LFunction
	nextRoute      int
	tasks          map[*lua.LState]*task
	queued         []*task
	pending        map[core.Handle]*task
	timers         map[core.Handle]*timerTask
	moduleCache    map[string]lua.LValue
	wsMetatable    *lua.LTable
	procMetatable  *lua.LTable
	timerMetatable *lua.LTable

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
		config:      config,
		routes:      make(map[int]*lua.LFunction),
		tasks:       make(map[*lua.LState]*task),
		pending:     make(map[core.Handle]*task),
		timers:      make(map[core.Handle]*timerTask),
		moduleCache: make(map[string]lua.LValue),
		nextRoute:   1,
		started:     time.Now(),
	}
}

// Load initializes Lua and runs the script's top level while routes may register.
func (binding *Binding) Load(host *core.Host) error {
	binding.host = host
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
	binding.installAPI()

	binding.loadTime = true

	defer func() {
		binding.loadTime = false
	}()

	if err := state.DoFile(binding.config.ScriptPath); err != nil {
		return formatLoadError(err)
	}

	binding.loadTime = false

	binding.startQueued()

	return nil
}

func formatLoadError(err error) error {
	apiError, ok := err.(*lua.ApiError)

	if !ok {
		return err
	}

	parseError, ok := apiError.Cause.(*parse.Error)

	if !ok {
		return err
	}

	detail := parseError.Message

	if parseError.Token != "" {
		detail = fmt.Sprintf("near '%s': %s", parseError.Token, detail)
	}

	return fmt.Errorf("%s:%d: %s", parseError.Pos.Source, parseError.Pos.Line, detail)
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

	binding.enqueue(&task{kind: taskHTTP, route: route, request: request, function: function, args: []lua.LValue{argument}})
	binding.startQueued()
}

// Opened queues the registered WebSocket handler for an accepted connection.
func (binding *Binding) Opened(route int, socket core.Handle) {
	function := binding.routes[route]

	if function == nil {
		binding.host.CloseSocket(socket, 1011, "handler unavailable")

		return
	}

	binding.enqueue(&task{kind: taskWebSocket, route: route, socket: socket, function: function, args: []lua.LValue{binding.handleValue(socket, binding.wsMetatable)}})
	binding.startQueued()
}

// Event resumes a task waiting on the event's handle, or starts a timer callback.
func (binding *Binding) Event(event core.Event) {
	if event.Kind == core.EventTimer {
		binding.timerFired(event)
		binding.startQueued()

		return
	}

	waiting := binding.pending[event.Handle]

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

		values = []lua.LValue{lua.LString(event.Data), lua.LString(kind)}
	case core.EventSocketClosed:
		if waiting.pending != pendingSocketReceive {
			return
		}

		reason := "socket closed"

		if event.Err != nil {
			reason = event.Err.Error()
		}

		values = []lua.LValue{lua.LNil, lua.LString(reason)}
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

		values = []lua.LValue{exit}
	default:
		return
	}

	delete(binding.pending, event.Handle)

	waiting.pending = pendingNone
	waiting.suspended = false

	binding.resumeTask(waiting, values...)
	binding.startQueued()
}

// Close releases the Lua state after core.Run has stopped calling the guest.
func (binding *Binding) Close() {
	if binding.state != nil {
		binding.state.Close()

		binding.state = nil
	}
}

func (binding *Binding) require(state *lua.LState) int {
	binding.assertHostCall(state)

	name := state.CheckString(1)

	if name == "mndw" {
		state.Push(binding.moduleCache[name])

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

	value := binding.state.NewTable()

	value.RawSetString("method", lua.LString(request.Method))
	value.RawSetString("path", lua.LString(request.Path))

	return value
}

func (binding *Binding) handleValue(handle core.Handle, metatable *lua.LTable) lua.LValue {
	value := binding.state.NewUserData()
	value.Value = uint64(handle)

	binding.state.SetMetatable(value, metatable)

	return value
}

func (binding *Binding) handle(state *lua.LState, index int, metatable *lua.LTable) core.Handle {
	value := state.CheckUserData(index)

	if value.Metatable != metatable {
		state.ArgError(index, "expected a host handle")
	}

	handle, ok := value.Value.(uint64)

	if !ok {
		state.ArgError(index, "invalid host handle")
	}

	return core.Handle(handle)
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

		if !(character >= 'A' && character <= 'Z' || character >= 'a' && character <= 'z' || character >= '0' && character <= '9' || character == '_') {
			return false
		}
	}

	return true
}
