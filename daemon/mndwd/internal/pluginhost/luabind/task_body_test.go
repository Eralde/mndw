package luabind

import (
	"strings"
	"testing"

	lua "github.com/yuin/gopher-lua"
)

func TestGoFunctionsAreRejectedAsTaskBodies(t *testing.T) {
	state := lua.NewState(lua.Options{SkipOpenLibs: true})
	binding := New(Config{})
	binding.state = state

	binding.openLibraries()
	binding.installAPI()

	binding.loadTime = true
	binding.tasks[state] = &task{}

	defer state.Close()

	for _, test := range []struct {
		name   string
		source string
	}{
		{name: "spawn pcall", source: `local m = require("mndw"); m.spawn(pcall, function() end)`},
		{name: "spawn table.sort", source: `local m = require("mndw"); m.spawn(table.sort, {}, function() end)`},
		{name: "after print", source: `local m = require("mndw"); m.after(0.01, print)`},
		{name: "every print", source: `local m = require("mndw"); m.every(0.01, print)`},
		{name: "http tostring", source: `local m = require("mndw"); m.http("GET", "/x", tostring)`},
		{name: "websocket tostring", source: `local m = require("mndw"); m.websocket("/x", {}, tostring)`},
	} {
		t.Run(test.name, func(t *testing.T) {
			err := state.DoString(test.source)
			if err == nil || !strings.Contains(err.Error(), "expects a Lua function") {
				t.Fatalf("task body error = %v, want function refusal", err)
			}

			if len(binding.queued) != 0 {
				t.Fatalf("invalid task body queued %d tasks", len(binding.queued))
			}
		})
	}
}
