package luabind

import (
	"testing"

	lua "github.com/yuin/gopher-lua"
)

func TestNetworkModuleValidatesHostsAndIPAddresses(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	binding := &Binding{state: state, moduleCache: make(map[string]lua.LValue)}
	module, ok := binding.builtinModule("mndw.net")

	if !ok {
		t.Fatal("mndw.net module was not found")
	}

	state.SetGlobal("net", module)

	if err := state.DoString(`
assert(net.is_ip("192.0.2.1"))
assert(net.is_ip("2001:db8::1"))
assert(not net.is_ip("999.1.1.1"))
assert(not net.is_ip("router.example"))
assert(not net.is_ip(123))

assert(net.valid_host("router.example"))
assert(net.valid_host("router.example."))
assert(net.valid_host("1.2.3"))
assert(not net.valid_host(""))
assert(not net.valid_host("::1"))
assert(not net.valid_host("-router.example"))
assert(not net.valid_host("router..example"))
assert(not net.valid_host(string.rep("a", 64)))
assert(not net.valid_host(string.rep("a", 254)))
`); err != nil {
		t.Fatalf("network module checks: %v", err)
	}

	again, ok := binding.builtinModule("mndw.net")

	if !ok || again != module {
		t.Fatal("mndw.net require did not return its cached module")
	}
}

func TestUnknownBuiltinModuleIsNotClaimed(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	binding := &Binding{state: state, moduleCache: make(map[string]lua.LValue)}

	if _, ok := binding.builtinModule("mndw.unknown"); ok {
		t.Fatal("unknown reserved module was claimed")
	}
}
