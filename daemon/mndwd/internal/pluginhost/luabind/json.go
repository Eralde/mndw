package luabind

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"sort"
	"strings"

	lua "github.com/yuin/gopher-lua"
)

type jsonCodec struct {
	state     *lua.LState
	null      *lua.LUserData
	arrayMeta *lua.LTable
}

func newJSONCodec(state *lua.LState) *jsonCodec {
	null := state.NewUserData()
	null.Value = struct{}{}

	return &jsonCodec{state: state, null: null, arrayMeta: state.NewTable()}
}

func (codec *jsonCodec) markArray(table *lua.LTable) {
	codec.state.SetMetatable(table, codec.arrayMeta)
}

func (codec *jsonCodec) decode(source string) (lua.LValue, error) {
	decoder := json.NewDecoder(strings.NewReader(source))
	var value any

	if err := decoder.Decode(&value); err != nil {
		return lua.LNil, err
	}

	var extra any
	err := decoder.Decode(&extra)
	if !errors.Is(err, io.EOF) {
		if err == nil {
			return lua.LNil, errors.New("unexpected trailing JSON value")
		}

		return lua.LNil, err
	}

	return codec.fromJSON(value), nil
}

func (codec *jsonCodec) fromJSON(value any) lua.LValue {
	switch value := value.(type) {
	case nil:
		return codec.null
	case bool:
		return lua.LBool(value)
	case float64:
		return lua.LNumber(value)
	case string:
		return lua.LString(value)
	case []any:
		table := codec.state.NewTable()

		codec.markArray(table)

		for _, item := range value {
			table.Append(codec.fromJSON(item))
		}

		return table
	case map[string]any:
		table := codec.state.NewTable()

		for key, item := range value {
			table.RawSetString(key, codec.fromJSON(item))
		}

		return table
	default:
		panic(fmt.Sprintf("unsupported JSON value %T", value))
	}
}

func (codec *jsonCodec) encode(value lua.LValue) ([]byte, error) {
	converted, err := codec.toJSON(value, make(map[*lua.LTable]bool))
	if err != nil {
		return nil, err
	}

	return json.Marshal(converted)
}

func (codec *jsonCodec) toJSON(value lua.LValue, active map[*lua.LTable]bool) (any, error) {
	switch value := value.(type) {
	case lua.LBool:
		return bool(value), nil
	case lua.LNumber:
		number := float64(value)

		if math.IsNaN(number) || math.IsInf(number, 0) {
			return nil, errors.New("JSON cannot encode NaN or infinity")
		}

		return number, nil
	case lua.LString:
		return string(value), nil
	case *lua.LUserData:
		if value == codec.null {
			return nil, nil
		}
	case *lua.LTable:
		if active[value] {
			return nil, errors.New("JSON cannot encode a cyclic table")
		}

		active[value] = true

		defer delete(active, value)

		return codec.tableToJSON(value, active)
	}

	return nil, fmt.Errorf("JSON cannot encode Lua %s", value.Type())
}

func (codec *jsonCodec) tableToJSON(table *lua.LTable, active map[*lua.LTable]bool) (any, error) {
	type entry struct {
		key   lua.LValue
		value lua.LValue
	}

	entries := make([]entry, 0, table.Len())
	arrayKeys := true
	stringKeys := true
	maxIndex := 0

	table.ForEach(func(key, value lua.LValue) {
		entries = append(entries, entry{key: key, value: value})

		switch key := key.(type) {
		case lua.LNumber:
			index := float64(key)

			if index < 1 || math.Trunc(index) != index || index > float64(math.MaxInt) {
				arrayKeys = false
				stringKeys = false

				return
			}

			if int(index) > maxIndex {
				maxIndex = int(index)
			}

			stringKeys = false
		case lua.LString:
			arrayKeys = false
		default:
			arrayKeys = false
			stringKeys = false
		}
	})

	markedArray := codec.state.GetMetatable(table) == codec.arrayMeta

	if markedArray || arrayKeys && len(entries) > 0 {
		if !arrayKeys || maxIndex != len(entries) {
			return nil, errors.New("JSON array must contain only contiguous positive integer keys")
		}

		items := make([]any, len(entries))

		for _, item := range entries {
			index := int(item.key.(lua.LNumber)) - 1
			converted, err := codec.toJSON(item.value, active)
			if err != nil {
				return nil, err
			}

			items[index] = converted
		}

		return items, nil
	}

	if len(entries) == 0 {
		return map[string]any{}, nil
	}

	if !stringKeys {
		return nil, errors.New("JSON cannot encode a mixed table")
	}

	keys := make([]string, 0, len(entries))
	values := make(map[string]lua.LValue, len(entries))

	for _, item := range entries {
		key, ok := item.key.(lua.LString)

		if !ok {
			return nil, errors.New("JSON object keys must be strings")
		}

		keys = append(keys, string(key))
		values[string(key)] = item.value
	}

	sort.Strings(keys)

	object := make(map[string]any, len(entries))

	for _, key := range keys {
		converted, err := codec.toJSON(values[key], active)
		if err != nil {
			return nil, err
		}

		object[key] = converted
	}

	return orderedJSON{keys: keys, values: object}, nil
}

type orderedJSON struct {
	keys   []string
	values map[string]any
}

func (value orderedJSON) MarshalJSON() ([]byte, error) {
	var buffer bytes.Buffer

	buffer.WriteByte('{')

	for index, key := range value.keys {
		if index > 0 {
			buffer.WriteByte(',')
		}

		encodedKey, err := json.Marshal(key)
		if err != nil {
			return nil, err
		}

		encodedValue, err := json.Marshal(value.values[key])
		if err != nil {
			return nil, err
		}

		buffer.Write(encodedKey)
		buffer.WriteByte(':')
		buffer.Write(encodedValue)
	}

	buffer.WriteByte('}')

	return buffer.Bytes(), nil
}
