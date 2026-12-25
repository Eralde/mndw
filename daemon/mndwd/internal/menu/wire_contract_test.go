package menu

import (
	"bytes"
	"encoding/json"
	"flag"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

var updateWireGoldens = flag.Bool("update", false, "rewrite contracts/mgmt/fixtures menu goldens from handler output")

var canonicalWireFixtureDir = filepath.Join("..", "..", "..", "..", "contracts", "mgmt", "fixtures")

func TestWireGoldenFixtures(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "menu.json"))
	if err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()

	NewHandler(store, nil).RegisterProtected(mux)

	svg := `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><title>router</title><path d="M0 0"/></svg>`
	requestBody, err := json.Marshal(iconUploadRequest{Name: "router", SVG: svg})
	if err != nil {
		t.Fatal(err)
	}

	created := performIconRequest(mux, http.MethodPost, "/api/mgmt/menu/icons", string(requestBody))

	if created.Code != http.StatusCreated {
		t.Fatalf("POST icon = %d %q", created.Code, created.Body.String())
	}

	assertWireGolden(t, "menu-icon-created.json", created.Body.Bytes())

	icons := performIconRequest(mux, http.MethodGet, "/api/mgmt/menu/icons", "")

	assertWireGolden(t, "menu-icons.json", icons.Body.Bytes())

	empty := requestGet(t, mux)

	assertWireGolden(t, "menu-get-empty.json", empty)

	network := group("g-network", "Network", item("plugin:router"))
	network.Icon = ptr("network")
	tools := group("g-tools", "Tools", separator("s-tools"))
	tools.Icon = ptr("upload:" + store.GetIcons()[0].ID)

	if err := store.Set(layout(item("host:dashboard"), separator("s-default"), network, tools)); err != nil {
		t.Fatal(err)
	}

	full := requestGet(t, mux)

	assertWireGolden(t, "menu-get.json", full)

	if *updateWireGoldens {
		t.Log("updated contracts/mgmt/fixtures menu goldens; run pnpm generate-contracts and review the diff")
	}
}

func requestGet(t *testing.T, handler http.Handler) []byte {
	t.Helper()

	request := httptest.NewRequest(http.MethodGet, "/api/mgmt/menu", nil)
	response := httptest.NewRecorder()

	handler.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("GET menu = %d %q", response.Code, response.Body.String())
	}

	return response.Body.Bytes()
}

func assertWireGolden(t *testing.T, name string, actual []byte) {
	t.Helper()

	if *updateWireGoldens {
		var indented bytes.Buffer

		if err := json.Indent(&indented, actual, "", "  "); err != nil {
			t.Fatalf("indent %s: %v", name, err)
		}

		indented.WriteByte('\n')

		if err := os.WriteFile(filepath.Join(canonicalWireFixtureDir, name), indented.Bytes(), 0o644); err != nil {
			t.Fatalf("write golden %s: %v", name, err)
		}

		return
	}

	wantPath := filepath.Join("..", "mgmt", "fixtures", "mgmt", name)
	wantBytes, err := os.ReadFile(wantPath)
	if err != nil {
		t.Fatalf("read fixture %s: %v (run with -update, then pnpm generate-contracts)", name, err)
	}

	var want any
	var got any

	if err := json.Unmarshal(wantBytes, &want); err != nil {
		t.Fatalf("decode fixture %s: %v", name, err)
	}

	if err := json.Unmarshal(actual, &got); err != nil {
		t.Fatalf("decode response for %s: %v", name, err)
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s drifted from contracts/mgmt/fixtures/%s\n got: %s", name, name, actual)
	}
}

func TestEveryMenuJSONFieldAppearsInGolden(t *testing.T) {
	for _, test := range []struct {
		name   string
		typeOf reflect.Type
	}{
		{name: "menu-get.json", typeOf: reflect.TypeOf(MenuLayoutV1{})},
		{name: "menu-icons.json", typeOf: reflect.TypeOf(iconListResponse{})},
		{name: "menu-icon-created.json", typeOf: reflect.TypeOf(iconCreatedResponse{})},
	} {
		data, err := os.ReadFile(filepath.Join("..", "mgmt", "fixtures", "mgmt", test.name))
		if err != nil {
			t.Fatalf("read %s: %v", test.name, err)
		}

		var value any

		if err := json.Unmarshal(data, &value); err != nil {
			t.Fatalf("decode %s: %v", test.name, err)
		}

		keys := make(map[string]bool)

		collectJSONKeys(value, keys)
		checkJSONFields(t, test.typeOf, keys, make(map[reflect.Type]bool))
	}
}

func collectJSONKeys(value any, keys map[string]bool) {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			keys[key] = true

			collectJSONKeys(child, keys)
		}
	case []any:
		for _, child := range typed {
			collectJSONKeys(child, keys)
		}
	}
}

func checkJSONFields(t *testing.T, typeOf reflect.Type, keys map[string]bool, seen map[reflect.Type]bool) {
	t.Helper()

	for typeOf.Kind() == reflect.Pointer || typeOf.Kind() == reflect.Slice {
		typeOf = typeOf.Elem()
	}

	if typeOf.Kind() != reflect.Struct {
		return
	}

	if seen[typeOf] {
		return
	}

	seen[typeOf] = true

	for index := 0; index < typeOf.NumField(); index++ {
		field := typeOf.Field(index)
		name := strings.Split(field.Tag.Get("json"), ",")[0]

		if name == "" {
			name = field.Name
		}

		if name != "-" && !keys[name] {
			t.Errorf("JSON field %s.%s does not appear in a menu golden", typeOf, name)
		}

		checkJSONFields(t, field.Type, keys, seen)
	}
}

func TestGoldenFixtureFilesAreValidJSON(t *testing.T) {
	for _, name := range []string{"menu-get.json", "menu-get-empty.json", "menu-icons.json", "menu-icon-created.json"} {
		data, err := os.ReadFile(filepath.Join("..", "mgmt", "fixtures", "mgmt", name))
		if err != nil {
			t.Fatal(err)
		}

		decoder := json.NewDecoder(bytes.NewReader(data))
		var value any

		if err := decoder.Decode(&value); err != nil {
			t.Fatalf("decode %s: %v", name, err)
		}

		if err := decoder.Decode(&value); err != io.EOF {
			t.Fatalf("trailing data in %s: %v", name, err)
		}
	}
}
