package luabind

import (
	"math"
	"runtime"
	"strings"
	"testing"

	lua "github.com/yuin/gopher-lua"
)

func TestJSONDecodeBuildsLuaValues(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	codec := newJSONCodec(state)

	value, err := codec.decode(`{"object":{"x":"ok"},"array":[1,true],"nested":[{"v":2.5}],"null":null,"integer":30.0,"fraction":2.5,"text":"30"}`)
	if err != nil {
		t.Fatalf("decode JSON: %v", err)
	}

	root, ok := value.(*lua.LTable)

	if !ok {
		t.Fatalf("decode result is %T, want table", value)
	}

	object, ok := root.RawGetString("object").(*lua.LTable)

	if !ok || object.RawGetString("x") != lua.LString("ok") {
		t.Fatalf("object field = %v, want nested x=ok", root.RawGetString("object"))
	}

	array, ok := root.RawGetString("array").(*lua.LTable)

	if !ok || array.RawGetInt(1) != lua.LNumber(1) || array.RawGetInt(2) != lua.LTrue {
		t.Fatalf("array = %v, want {1, true}", root.RawGetString("array"))
	}

	nested := root.RawGetString("nested").(*lua.LTable).RawGetInt(1).(*lua.LTable)

	if nested.RawGetString("v") != lua.LNumber(2.5) {
		t.Fatalf("nested number = %v, want 2.5", nested.RawGetString("v"))
	}

	if root.RawGetString("null") != codec.null {
		t.Fatalf("null = %v, want json.null", root.RawGetString("null"))
	}

	if root.RawGetString("integer") != lua.LNumber(30) || root.RawGetString("fraction") != lua.LNumber(2.5) {
		t.Fatalf("numbers were not decoded as Lua numbers: integer=%v fraction=%v", root.RawGetString("integer"), root.RawGetString("fraction"))
	}

	if root.RawGetString("text") != lua.LString("30") {
		t.Fatalf("string number = %v, want string 30", root.RawGetString("text"))
	}
}

func TestJSONDecodeDoesNotRetainDroppedArrays(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	codec := newJSONCodec(state)
	source := "[" + strings.TrimSuffix(strings.Repeat(`"value",`, 100), ",") + "]"

	runtime.GC()

	var before runtime.MemStats

	runtime.ReadMemStats(&before)

	if err := decodeAndDropArrays(codec, source, 10_000); err != nil {
		t.Fatal(err)
	}

	runtime.GC()

	var after runtime.MemStats

	runtime.ReadMemStats(&after)
	runtime.KeepAlive(codec)

	if after.HeapAlloc > before.HeapAlloc {
		growth := after.HeapAlloc - before.HeapAlloc

		if growth > 8<<20 {
			t.Fatalf("heap grew by %d bytes after decoding and dropping arrays; want under %d", growth, 8<<20)
		}
	}
}

func decodeAndDropArrays(codec *jsonCodec, source string, count int) error {
	for index := 0; index < count; index++ {
		if _, err := codec.decode(source); err != nil {
			return err
		}
	}

	return nil
}

func TestJSONDecodeRejectsMalformedAndTrailingInput(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	codec := newJSONCodec(state)

	for _, input := range []string{`{`, `{} {}`, `1e400`} {
		t.Run(input, func(t *testing.T) {
			if _, err := codec.decode(input); err == nil {
				t.Fatalf("decode(%q) succeeded, want an error", input)
			}
		})
	}
}

func TestJSONDecodeUsesLastDuplicateKeyAndReplacesInvalidUTF8(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	codec := newJSONCodec(state)

	value, err := codec.decode(`{"key":1,"key":2}`)
	if err != nil {
		t.Fatalf("decode duplicate key: %v", err)
	}

	if got := value.(*lua.LTable).RawGetString("key"); got != lua.LNumber(2) {
		t.Fatalf("duplicate key value = %v, want 2", got)
	}

	value, err = codec.decode(string([]byte{'"', 0xff, '"'}))
	if err != nil {
		t.Fatalf("decode invalid UTF-8 string: %v", err)
	}

	if got := value.(lua.LString).String(); got != "\ufffd" {
		t.Fatalf("invalid UTF-8 decoded as %q, want replacement character", got)
	}
}

func TestJSONEncodeArraysObjectsAndNumbers(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	codec := newJSONCodec(state)

	emptyArray := state.NewTable()

	codec.markArray(emptyArray)

	emptyObject := state.NewTable()
	array := state.NewTable()

	array.Append(lua.LNumber(1))
	array.Append(lua.LString("two"))

	object := state.NewTable()

	object.RawSetString("z", lua.LNumber(30))
	object.RawSetString("a", lua.LNumber(2.5))

	for _, test := range []struct {
		name  string
		value lua.LValue
		want  string
	}{
		{name: "marked empty array", value: emptyArray, want: `[]`},
		{name: "unmarked empty table", value: emptyObject, want: `{}`},
		{name: "array", value: array, want: `[1,"two"]`},
		{name: "sorted object and numbers", value: object, want: `{"a":2.5,"z":30}`},
		{name: "null", value: codec.null, want: `null`},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := codec.encode(test.value)
			if err != nil {
				t.Fatalf("encode: %v", err)
			}

			if string(got) != test.want {
				t.Fatalf("encode = %s, want %s", got, test.want)
			}
		})
	}
}

func TestJSONEncodeRejectsMixedTablesAndNonFiniteNumbers(t *testing.T) {
	state := lua.NewState()

	defer state.Close()

	codec := newJSONCodec(state)

	mixed := state.NewTable()

	mixed.RawSetInt(1, lua.LString("array"))
	mixed.RawSetString("key", lua.LString("object"))

	cyclic := state.NewTable()

	cyclic.RawSetString("self", cyclic)

	for _, test := range []struct {
		name  string
		value lua.LValue
	}{
		{name: "mixed table", value: mixed},
		{name: "cycle", value: cyclic},
		{name: "NaN", value: lua.LNumber(math.NaN())},
		{name: "infinity", value: lua.LNumber(math.Inf(1))},
		{name: "function", value: state.NewFunction(func(*lua.LState) int { return 0 })},
	} {
		t.Run(test.name, func(t *testing.T) {
			if _, err := codec.encode(test.value); err == nil {
				t.Fatalf("encode(%s) succeeded, want an error", test.value.Type())
			}
		})
	}
}
