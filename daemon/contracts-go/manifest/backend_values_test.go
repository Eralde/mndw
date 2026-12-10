package manifest

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestBackendValueConstantsFollowGeneratedAuthority(t *testing.T) {
	tests := []struct {
		name string
		got  string
		want string
	}{
		{"runtime native standalone", string(BackendRuntimeNativeStandalone), "native-standalone"},
		{"runtime native guest", string(BackendRuntimeNativeGuest), "native-guest"},
		{"runtime embedded lua", string(BackendRuntimeEmbeddedLua), "embedded-lua"},
		{"transport http", string(BackendTransportHTTP), "http"},
		{"transport websocket", string(BackendTransportWebSocket), "websocket"},
		{"access session", string(BackendAccessSession), "session"},
		{"access public", string(BackendAccessPublic), "public"},
	}

	for _, test := range tests {
		if test.got != test.want {
			t.Errorf("%s = %q, want %q", test.name, test.got, test.want)
		}
	}
}

func TestBackendValueConstantsMatchManifestSchema(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "contracts", "manifest", "manifest.schema.json"))
	if err != nil {
		t.Fatalf("read manifest schema: %v", err)
	}

	var document any

	if err := json.Unmarshal(raw, &document); err != nil {
		t.Fatalf("decode manifest schema: %v", err)
	}

	tests := []struct {
		field     string
		constants []string
	}{
		{
			field: "runtime",
			constants: []string{
				string(BackendRuntimeNativeStandalone),
				string(BackendRuntimeNativeGuest),
				string(BackendRuntimeEmbeddedLua),
			},
		},
		{
			field:     "transport",
			constants: []string{string(BackendTransportHTTP), string(BackendTransportWebSocket)},
		},
		{
			field:     "access",
			constants: []string{string(BackendAccessSession), string(BackendAccessPublic)},
		},
	}

	for _, test := range tests {
		schemaValues := make(map[string]struct{})

		collectSchemaPropertyValues(document, test.field, schemaValues)

		constantValues := make(map[string]struct{}, len(test.constants))

		for _, value := range test.constants {
			constantValues[value] = struct{}{}
		}

		if !maps.Equal(schemaValues, constantValues) {
			t.Errorf("schema %s values = %v, constants = %v", test.field, slices.Sorted(maps.Keys(schemaValues)),
				slices.Sorted(maps.Keys(constantValues)))
		}
	}
}

func collectSchemaPropertyValues(node any, property string, values map[string]struct{}) {
	switch typed := node.(type) {
	case map[string]any:
		if properties, ok := typed["properties"].(map[string]any); ok {
			if schema, ok := properties[property].(map[string]any); ok {
				if constant, ok := schema["const"].(string); ok {
					values[constant] = struct{}{}
				}

				if enum, ok := schema["enum"].([]any); ok {
					for _, value := range enum {
						if literal, ok := value.(string); ok {
							values[literal] = struct{}{}
						}
					}
				}
			}
		}

		for _, child := range typed {
			collectSchemaPropertyValues(child, property, values)
		}
	case []any:
		for _, child := range typed {
			collectSchemaPropertyValues(child, property, values)
		}
	}
}
