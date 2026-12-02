package luabind

import (
	"fmt"
	"testing"

	lua "github.com/yuin/gopher-lua"
)

func TestGoStackGuardFindsPinnedGopherLuaFrames(t *testing.T) {
	for _, test := range []struct {
		name   string
		source string
		want   goStackResult
	}{
		{name: "normal task call", source: `return probe()`, want: goStackThreadRun},
		{name: "nested callback", source: `local ok, result = pcall(probe); return result`, want: goStackCallR},
		{name: "iterator", source: `for value in probe do return value end`, want: goStackCallR},
		{name: "index metamethod", source: `local value = setmetatable({}, {__index = probe}).missing; return value`, want: goStackCallR},
	} {
		t.Run(test.name, func(t *testing.T) {
			state := lua.NewState()

			defer state.Close()

			state.OpenLibs()
			state.SetGlobal("probe", state.NewFunction(func(state *lua.LState) int {
				state.Push(lua.LString(goStackBoundary().String()))

				return 1
			}))

			function, err := state.LoadString(test.source)
			if err != nil {
				t.Fatalf("load stack probe: %v", err)
			}

			thread, cancel := state.NewThread()

			if cancel != nil {
				defer cancel()
			}

			status, resumeErr, values := state.Resume(thread, function)

			if status != lua.ResumeOK || resumeErr != nil {
				t.Fatalf("stack probe status=%v err=%v", status, resumeErr)
			}

			got := values[0].String()

			if got != test.want.String() {
				t.Fatalf("gopher-lua callR/threadRun name changed: got %q, want %q; pinned names: (*LState).callR and threadRun", got, test.want.String())
			}
		})
	}
}

func TestSuspendedTaskSentinelHasReadableString(t *testing.T) {
	if got := fmt.Sprint(suspendedTaskSentinel{}); got != "host operation attempted while its task was suspended" {
		t.Fatalf("sentinel text = %q", got)
	}
}

func TestBlockingShimsDoNotExposeRawGoFunctions(t *testing.T) {
	binding := New(Config{})
	state := lua.NewState(lua.Options{SkipOpenLibs: true})
	binding.state = state

	binding.openLibraries()
	binding.installAPI()

	defer state.Close()

	for _, name := range []string{
		"io", "os", "debug", "package", "channel", "dofile", "loadfile", "module", "_printregs",
		"__mndw_socket_receive", "__mndw_process_read", "__mndw_process_wait", "__mndw_is_host_task", "__mndw_socket_methods", "__mndw_process_methods",
	} {
		if value := state.GetGlobal(name); value != lua.LNil {
			t.Errorf("global %q = %s, want nil", name, value.Type())
		}
	}

	for _, test := range []struct {
		name       string
		metatable  *lua.LTable
		methodName string
	}{
		{name: "socket receive", metatable: binding.wsMetatable, methodName: "receive"},
		{name: "process read_line", metatable: binding.procMetatable, methodName: "read_line"},
		{name: "process wait", metatable: binding.procMetatable, methodName: "wait"},
	} {
		methods := state.GetField(test.metatable, "__index").(*lua.LTable)
		function, ok := methods.RawGetString(test.methodName).(*lua.LFunction)

		if !ok || function.IsG {
			t.Fatalf("%s is not a Lua shim", test.name)
		}

		info := lua.Debug{}

		if _, err := state.GetInfo(">S", &info, function); err != nil || info.What != "Lua" {
			t.Fatalf("%s debug source = %q, error %v; want Lua", test.name, info.What, err)
		}
	}
}
