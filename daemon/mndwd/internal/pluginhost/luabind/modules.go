package luabind

import (
	"net"
	"strings"

	lua "github.com/yuin/gopher-lua"
)

func (binding *Binding) builtinModule(name string) (lua.LValue, bool) {
	if module, ok := binding.moduleCache[name]; ok {
		return module, true
	}

	var module lua.LValue

	switch name {
	case "mndw.net":
		module = newNetworkModule(binding.state)
	default:
		return nil, false
	}

	binding.moduleCache[name] = module

	return module, true
}

func newNetworkModule(state *lua.LState) *lua.LTable {
	module := state.NewTable()

	module.RawSetString("is_ip", state.NewFunction(isIP))
	module.RawSetString("valid_host", state.NewFunction(validHost))

	return module
}

func isIP(state *lua.LState) int {
	value, ok := state.Get(1).(lua.LString)

	state.Push(lua.LBool(ok && net.ParseIP(string(value)) != nil))

	return 1
}

func validHost(state *lua.LState) int {
	value, ok := state.Get(1).(lua.LString)

	state.Push(lua.LBool(ok && isValidHost(string(value))))

	return 1
}

func isValidHost(host string) bool {
	if len(host) == 0 || len(host) > 253 {
		return false
	}

	name := strings.TrimSuffix(host, ".")

	if name == "" {
		return false
	}

	for _, label := range strings.Split(name, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return false
		}

		for index := 0; index < len(label); index++ {
			character := label[index]

			if character == '-' || character >= '0' && character <= '9' || character >= 'A' && character <= 'Z' ||
				character >= 'a' && character <= 'z' {
				continue
			}

			return false
		}
	}

	return true
}
