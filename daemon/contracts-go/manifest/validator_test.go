package manifest

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestFixtureCorpusParity(t *testing.T) {
	tests := []struct {
		kind      string
		wantValid bool
	}{
		{kind: "valid", wantValid: true},
		{kind: "invalid", wantValid: false},
	}

	for _, test := range tests {
		t.Run(test.kind, func(t *testing.T) {
			directory := filepath.Join("..", "fixtures", "manifests", test.kind)
			entries, err := os.ReadDir(directory)
			if err != nil {
				t.Fatalf("read fixture directory: %v", err)
			}

			if len(entries) == 0 {
				t.Fatal("fixture directory is empty")
			}

			for _, entry := range entries {
				if entry.IsDir() {
					continue
				}

				data, err := os.ReadFile(filepath.Join(directory, entry.Name()))
				if err != nil {
					t.Fatalf("read %s: %v", entry.Name(), err)
				}

				_, validationErr := Validate(data)

				if (validationErr == nil) != test.wantValid {
					t.Errorf("Validate(%s) error = %v, want valid=%t", entry.Name(), validationErr, test.wantValid)
				}
			}
		})
	}
}

func TestRepeatedLabelFixtureIsOtherwiseValid(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", "repeated-label.json"))
	if err != nil {
		t.Fatalf("read repeated-label fixture: %v", err)
	}

	withoutDuplicate := strings.Replace(
		string(data),
		`"label": "Repeated label",
  "label": "Repeated label",`,
		`"label": "Repeated label",`,
		1,
	)

	if withoutDuplicate == string(data) {
		t.Fatal("repeated-label fixture did not contain the expected repeated member")
	}

	if _, err := Validate([]byte(withoutDuplicate)); err != nil {
		t.Fatalf("fixture without its repeated label is invalid: %v", err)
	}
}

func TestPageFrameFixturesPreserveBooleanAndDefault(t *testing.T) {
	tests := []struct {
		fixture string
		want    bool
	}{
		{fixture: "page-frame-false.json", want: false},
		{fixture: "page-frame-true.json", want: true},
		{fixture: "page-minimal.json", want: true},
	}

	for _, test := range tests {
		t.Run(test.fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", test.fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			validated, err := Validate(data)
			if err != nil {
				t.Fatalf("Validate() error = %v", err)
			}

			if validated.Frame != test.want {
				t.Errorf("Frame = %t, want %t", validated.Frame, test.want)
			}
		})
	}
}

func TestPageFrameInvalidFixturesFailForTheirOwnReason(t *testing.T) {
	tests := []struct {
		name    string
		fixture string
		data    string
		reason  string
	}{
		{
			name:    "widget",
			fixture: "widget-with-frame.json",
			reason:  `manifest contains unknown field "frame"`,
		},
		{
			name:    "string",
			fixture: "page-frame-not-boolean.json",
			reason:  "Invalid input: expected boolean, received string",
		},
		{
			name:   "object",
			data:   `{"manifestVersion":1,"name":"page-frame-object","version":"1.0.0","type":"page","label":"Page frame object","entry":"index.js","route":"/page-frame-object","frame":{}}`,
			reason: "Invalid input: expected boolean, received object",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data := []byte(test.data)

			if test.fixture != "" {
				fixtureData, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", test.fixture))
				if err != nil {
					t.Fatalf("read fixture: %v", err)
				}

				data = fixtureData
			}

			_, err := Validate(data)
			var validationErr *ValidationError

			if !errors.As(err, &validationErr) || validationErr.Reason != test.reason {
				t.Fatalf("Validate() error = %v, want reason %q", err, test.reason)
			}
		})
	}
}

func TestHostServicesReportTheFirstBadNameInOrder(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"order","version":"1.0.0","type":"page","label":"Order","entry":"index.js","route":"/order",` +
		`"backend":{"kind":"service","protocolVersion":1,"runtime":"native-guest","hostServices":{"Zeta":1,"Alpha":1,"Mid":1},` +
		`"command":"backend/probe","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`)

	for range 20 {
		if _, err := Validate(data); err == nil || !strings.Contains(err.Error(), `"Alpha"`) {
			t.Fatalf("Validate() error = %v, want the first bad name in sorted order, \"Alpha\"", err)
		}
	}
}

func TestValidateKeepsHostFields(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", "backend-host-unknown-service.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	validated, canonical, err := ValidateCanonical(data)
	if err != nil {
		t.Fatalf("ValidateCanonical() error = %v", err)
	}

	backend := validated.Backend

	if backend.Runtime != "native-guest" || backend.HostServices["dns"] != 3 || backend.HostServices["futureservice2"] != 12 {
		t.Errorf("validated host fields = %q/%v", backend.Runtime, backend.HostServices)
	}

	if !strings.Contains(string(canonical), `"hostServices":{"dns":3,"futureservice2":12}`) {
		t.Errorf("canonical JSON lost hostServices: %s", canonical)
	}
}

func TestHostFixturesFailForTheirOwnReason(t *testing.T) {
	tests := []struct {
		fixture string
		want    string
	}{
		{fixture: "backend-host-services-without-runtime.json", want: "backend.hostServices is not allowed when backend.runtime is native-standalone"},
		{fixture: "backend-host-api-present.json", want: `unknown field "hostApi"`},
		{fixture: "backend-host-native-standalone-with-services.json", want: "backend.hostServices is not allowed when backend.runtime is native-standalone"},
		{fixture: "backend-host-core-zero.json", want: `version for "core" must be positive`},
		{fixture: "backend-host-embedded-lua-command-not-lua.json", want: "must be a .lua file when runtime is embedded-lua"},
		{fixture: "backend-host-service-bad-name.json", want: `invalid service name "Process"`},
		{fixture: "backend-host-service-proto-name.json", want: `invalid service name "__proto__"`},
		{fixture: "backend-host-service-version-zero.json", want: `version for "process" must be positive`},
		{fixture: "backend-host-unknown-runtime.json", want: `backend.runtime must be 'native-standalone', 'native-guest', or 'embedded-lua'`},
		{fixture: "backend-host-old-framed.json", want: `backend.runtime must be 'native-standalone', 'native-guest', or 'embedded-lua'`},
		{fixture: "backend-host-old-lua.json", want: `backend.runtime must be 'native-standalone', 'native-guest', or 'embedded-lua'`},
		{fixture: "backend-host-exec-kind.json", want: "exec backend cannot declare host fields"},
		{fixture: "backend-route-body-above-ceiling.json", want: "maxBodyBytes must be from 1 to 1048576"},
		{fixture: "backend-route-message-above-ceiling.json", want: "maxMessageBytes must be from 1 to 4194240"},
		{fixture: "backend-route-body-on-websocket.json", want: "maxBodyBytes is only for HTTP routes"},
		{fixture: "backend-route-message-on-http.json", want: "maxMessageBytes is only for WebSocket routes"},
		{fixture: "backend-route-limit-zero.json", want: "maxBodyBytes must be from 1 to 1048576"},
		{fixture: "backend-route-message-zero.json", want: "maxMessageBytes must be from 1 to 4194240"},
		{fixture: "backend-route-limit-fraction.json", want: "maxMessageBytes"},
		{fixture: "backend-exec-no-routes.json", want: "backend.routes must contain at least one route unless backend.removeCommand"},
		{fixture: "backend-exec-empty-routes.json", want: "backend.routes must contain at least one route unless backend.removeCommand"},
		{fixture: "backend-service-remove-command-no-routes.json", want: "backend.routes must contain at least one route"},
		{fixture: "backend-service-remove-command-empty-routes.json", want: "backend.routes must contain at least one route"},
		{fixture: "backend-remove-command-outside-directory.json", want: "backend.removeCommand must be a safe path under backend/"},
		{fixture: "backend-service-remove-command-outside-directory.json", want: "backend.removeCommand must be a safe path under backend/"},
		{fixture: "backend-remove-command-absolute.json", want: "backend.removeCommand must be a safe path under backend/"},
		{fixture: "backend-remove-command-traversal.json", want: "backend.removeCommand must be a safe path under backend/"},
		{fixture: "backend-remove-command-dot-segment.json", want: "backend.removeCommand must be a safe path under backend/"},
		{fixture: "backend-remove-command-backslash.json", want: "backend.removeCommand must be a safe path under backend/"},
		{fixture: "backend-remove-command-empty.json", want: "backend.removeCommand must be a safe path under backend/"},
		{fixture: "backend-remove-command-not-a-string.json", want: "expected shape"},
		{fixture: "backend-exec-remove-command-routes-null.json", want: "backend.routes must not be null"},
		{fixture: "backend-remove-command-null.json", want: "backend.removeCommand must not be null"},
		{fixture: "backend-exec-remove-command-unknown-sibling.json", want: `unknown field "removeCommands"`},
	}

	for _, test := range tests {
		t.Run(test.fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", test.fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			if _, err := Validate(data); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Validate() error = %v, want it to contain %q", err, test.want)
			}
		})
	}
}

func TestRemoveCommandOnlyExecBackendHasNoRoutes(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", "backend-exec-remove-command-only.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	validated, err := Validate(data)
	if err != nil {
		t.Fatalf("Validate() error = %v", err)
	}

	if validated.Backend.Kind != BackendKindExec || validated.Backend.RemoveCommand != "backend/remove.sh" || len(validated.Backend.Routes) != 0 {
		t.Fatalf("Backend = %+v, want an exec backend with the script and no routes", validated.Backend)
	}
}

func TestRemovalNoteFixturesFailForTheirOwnReason(t *testing.T) {
	for _, fixture := range []string{"removal-note-empty.json", "removal-note-401-emoji.json"} {
		t.Run(fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			_, err = Validate(data)
			var validationErr *ValidationError

			if !errors.As(err, &validationErr) || validationErr.Reason != "removalNote must contain between 1 and 400 characters" {
				t.Fatalf("Validate() error = %v, want the removal note length reason", err)
			}
		})
	}
}

func TestPageWidgetFixturesFailForTheirOwnReason(t *testing.T) {
	tests := []struct {
		fixture string
		reason  string
	}{
		{fixture: "page-widget-missing-size.json", reason: "Invalid input: expected object, received undefined"},
		{fixture: "page-widget-unknown-field.json", reason: `widget contains unknown field "extra"`},
		{fixture: "page-widget-size-over-grid.json", reason: "gridColumns must be at most 12"},
	}

	for _, test := range tests {
		t.Run(test.fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", test.fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			_, err = Validate(data)
			var validationErr *ValidationError

			if !errors.As(err, &validationErr) || validationErr.Reason != test.reason {
				t.Fatalf("Validate() error = %v, want reason %q", err, test.reason)
			}
		})
	}
}

func TestWidgetBlockIsAllowedOnlyOnPages(t *testing.T) {
	pageData, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", "page-with-widget.json"))
	if err != nil {
		t.Fatalf("read page fixture: %v", err)
	}

	if _, validateErr := Validate(pageData); validateErr != nil {
		t.Fatalf("Validate(page widget block) error = %v", validateErr)
	}

	widgetData, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", "widget-with-widget-block.json"))
	if err != nil {
		t.Fatalf("read widget fixture: %v", err)
	}

	_, err = Validate(widgetData)
	var validationErr *ValidationError

	if !errors.As(err, &validationErr) || validationErr.Reason != `manifest contains unknown field "widget"` {
		t.Fatalf("Validate(widget with widget block) error = %v, want unknown field reason", err)
	}
}

func TestPageWidgetValidFixturesKeepWidgetBlock(t *testing.T) {
	for _, fixture := range []string{"page-with-widget.json", "page-with-widget-min.json"} {
		t.Run(fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			_, canonical, err := ValidateCanonical(data)
			if err != nil {
				t.Fatalf("ValidateCanonical() error = %v", err)
			}

			if !strings.Contains(string(canonical), `"widget":{"size":`) {
				t.Errorf("canonical manifest lost widget block: %s", canonical)
			}
		})
	}
}

func TestValidatePreservesUnmarshalErrorText(t *testing.T) {
	tests := []struct {
		name string
		data string
		want string
	}{
		{
			name: "size shape",
			data: `{"manifestVersion":1,"name":"bad-size","version":"1.0.0","type":"widget","label":"Bad size","entry":"index.js","size":"wrong"}`,
			want: `invalid manifest for "bad-size": manifest is not valid JSON of the expected shape: json: cannot unmarshal string into Go struct field Manifest.size of type manifest.Size`,
		},
		{
			name: "backend shape",
			data: `{"manifestVersion":1,"name":"bad-backend","version":"1.0.0","type":"widget","label":"Bad backend","entry":"index.js","size":{"w":4,"h":3},"backend":"wrong"}`,
			want: `invalid manifest for "bad-backend": manifest is not valid JSON of the expected shape: json: cannot unmarshal string into Go struct field Manifest.backend of type manifest.Backend`,
		},
		{
			name: "i18n shape",
			data: `{"manifestVersion":1,"name":"bad-i18n","version":"1.0.0","type":"widget","label":"Bad i18n","entry":"index.js","size":{"w":4,"h":3},"i18n":"wrong"}`,
			want: `invalid manifest for "bad-i18n": manifest is not valid JSON of the expected shape: json: cannot unmarshal string into Go struct field Manifest.i18n of type manifest.I18n`,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Validate([]byte(test.data))
			if err == nil || err.Error() != test.want {
				t.Fatalf("Validate() error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestValidateRejectsRemovedFixedHeight(t *testing.T) {
	tests := []struct {
		name   string
		type_  string
		fields string
	}{
		{
			name:   "widget boolean",
			type_:  "widget",
			fields: `"size":{"w":4,"h":3},"fixedHeight":true`,
		},
		{
			name:   "widget object",
			type_:  "widget",
			fields: `"size":{"w":4,"h":3},"fixedHeight":{"value":true}`,
		},
		{
			name:   "page string",
			type_:  "page",
			fields: `"route":"/removed","fixedHeight":"ignored"`,
		},
		{
			name:   "page null",
			type_:  "page",
			fields: `"route":"/removed","fixedHeight":null`,
		},
		{
			name:   "page array",
			type_:  "page",
			fields: `"route":"/removed","fixedHeight":[]`,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data := []byte(`{"manifestVersion":1,"name":"removed-fixed-height","version":"1.0.0","type":"` + test.type_ + `","label":"Removed","entry":"index.js",` + test.fields + `}`)
			_, err := Validate(data)
			want := `invalid manifest for "removed-fixed-height": fixedHeight was removed in 0.3`

			if err == nil || err.Error() != want {
				t.Fatalf("Validate() error = %v, want %q", err, want)
			}
		})
	}
}

func TestValidateRejectsUnknownManifestFields(t *testing.T) {
	tests := []struct {
		name string
		data string
		want string
	}{
		{
			name: "unknown top-level field",
			data: `{"manifestVersion":1,"name":"unknown-top-level","version":"1.0.0","type":"widget","label":"Unknown","entry":"index.js","size":{"w":4,"h":3},"capabilites":[]}`,
			want: `invalid manifest for "unknown-top-level": manifest contains unknown field "capabilites"`,
		},
		{
			name: "unknown page field",
			data: `{"manifestVersion":1,"name":"unknown-page-field","version":"1.0.0","type":"page","label":"Unknown","entry":"index.js","route":"/unknown","analytics":true}`,
			want: `invalid manifest for "unknown-page-field": manifest contains unknown field "analytics"`,
		},
		{
			name: "unknown size field",
			data: `{"manifestVersion":1,"name":"unknown-size-field","version":"1.0.0","type":"widget","label":"Unknown","entry":"index.js","size":{"w":4,"h":3,"extra":true}}`,
			want: `invalid manifest for "unknown-size-field": size contains unknown field "extra"`,
		},
		{
			name: "removed field precedes unknown field",
			data: `{"manifestVersion":1,"name":"removed-precedes-unknown","version":"1.0.0","type":"widget","label":"Unknown","entry":"index.js","size":{"w":4,"h":3},"capabilites":[],"permissions":[]}`,
			want: `invalid manifest for "removed-precedes-unknown": permissions was renamed to capabilities in 0.3`,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Validate([]byte(test.data))
			if err == nil || err.Error() != test.want {
				t.Fatalf("Validate() error = %v, want %q", err, test.want)
			}
		})
	}
}

func TestValidateRejectsRepeatedAndWrongCaseRouteFields(t *testing.T) {
	tests := []struct {
		name    string
		data    string
		wantErr string
	}{
		{
			name:    "repeated nested backend field",
			data:    `{"manifestVersion":1,"name":"repeat-key","version":"1.0.0","type":"page","label":"Repeat","entry":"index.js","route":"/repeat","backend":{"kind":"service","kind":"exec","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`,
			wantErr: `manifest.json: "kind" is written twice at backend`,
		},
		{
			name:    "single route field with wrong case",
			data:    `{"manifestVersion":1,"name":"wrong-case","version":"1.0.0","type":"page","label":"Wrong case","entry":"index.js","route":"/wrong-case","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"state","transport":"http","Method":"GET","path":"state"}]}}`,
			wantErr: `manifest.json: "Method" uses the wrong case at backend.routes.0; use "method"`,
		},
		{
			name:    "long s folds to known field",
			data:    `{"manifestVersion":1,"name":"wrong-case","version":"1.0.0","type":"page","label":"Wrong case","entry":"index.js","route":"/wrong-case","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"state","transport":"http","method":"GET","path":"state","acceſs":"public"}]}}`,
			wantErr: `manifest.json: "acceſs" uses the wrong case at backend.routes.0; use "access"`,
		},
		{
			name: "Kelvin sign remains an unknown route field",
			data: `{"manifestVersion":1,"name":"unknown-route-key","version":"1.0.0","type":"page","label":"Unknown route key","entry":"index.js","route":"/unknown-route-key","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"state","transport":"http","method":"GET","path":"state","pathK":"ignored"}]}}`,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Validate([]byte(test.data))

			if test.wantErr == "" {
				if err != nil {
					t.Fatalf("Validate() error = %v, want valid route with ignored unknown field", err)
				}

				return
			}

			if err == nil || !strings.Contains(err.Error(), test.wantErr) {
				t.Fatalf("Validate() error = %v, want it to contain %q", err, test.wantErr)
			}
		})
	}
}

func TestValidateNamesManifestFileForRepeatedRootKey(t *testing.T) {
	_, err := Validate([]byte(`{"backend":{},"backend":{}}`))

	if err == nil || !strings.Contains(err.Error(), `manifest.json: "backend" is written twice`) {
		t.Fatalf("Validate() error = %v; want a manifest.json repeated-key message", err)
	}
}

func TestValidateSchemaHintAcceptsOnlyStrings(t *testing.T) {
	tests := []struct {
		name    string
		schema  string
		wantErr string
	}{
		{name: "empty string", schema: `""`},
		{name: "arbitrary string", schema: `"custom://editor/schema"`},
		{name: "null", schema: `null`, wantErr: `invalid manifest for "schema-hint": $schema must be a string`},
		{name: "number", schema: `42`, wantErr: `invalid manifest for "schema-hint": $schema must be a string`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data := []byte(`{"$schema":` + test.schema + `,"manifestVersion":1,"name":"schema-hint","version":"1.0.0","type":"widget","label":"Schema hint","entry":"index.js","size":{"w":4,"h":3}}`)
			_, canonical, err := ValidateCanonical(data)

			if test.wantErr != "" {
				if err == nil || err.Error() != test.wantErr {
					t.Fatalf("ValidateCanonical() error = %v, want %q", err, test.wantErr)
				}

				return
			}

			if err != nil {
				t.Fatalf("ValidateCanonical() error = %v", err)
			}

			if strings.Contains(string(canonical), `"$schema"`) {
				t.Errorf("canonical manifest retained editor schema metadata: %s", canonical)
			}
		})
	}
}

func TestValidateReturnsValueManifestWithDefaults(t *testing.T) {
	tests := []struct {
		name              string
		backend           string
		wantKind          BackendKind
		wantProtocol      int
		wantCommand       string
		wantI18n          bool
		wantDefaultLocale string
	}{
		{
			name: "no backend",
		},
		{
			name:     "exec backend",
			backend:  `,"backend":{"kind":"exec","routes":[{"id":"echo","transport":"http","method":"GET","path":"echo","command":"backend/echo.sh"}]}`,
			wantKind: BackendKindExec,
		},
		{
			name:              "service backend and i18n",
			backend:           `,"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]},"i18n":{"defaultLocale":"en","locales":{"en":"i18n/en.json"}}`,
			wantKind:          BackendKindService,
			wantProtocol:      1,
			wantCommand:       "backend/server",
			wantI18n:          true,
			wantDefaultLocale: "en",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data := []byte(`{"manifestVersion":1,"name":"defaults","version":"1.0.0","type":"widget","label":"Defaults","entry":"index.js","size":{"w":4,"h":3}` + test.backend + `}`)

			got, err := Validate(data)
			if err != nil {
				t.Fatalf("Validate() error = %v", err)
			}

			if got.ManifestVersion != 1 || got.Name != "defaults" || got.Version != "1.0.0" || got.Type != TypeWidget || got.Label != "Defaults" || got.Entry != "index.js" {
				t.Fatalf("validated required fields = %+v", got)
			}

			if got.Size != (Size{W: 4, H: 3}) {
				t.Errorf("validated size = %+v, want {W:4 H:3}", got.Size)
			}

			if got.Backend.Kind != test.wantKind || got.Backend.ProtocolVersion != test.wantProtocol || got.Backend.Command != test.wantCommand {
				t.Errorf("validated backend = %+v, want kind=%q protocol=%d command=%q", got.Backend, test.wantKind, test.wantProtocol, test.wantCommand)
			}

			if (got.I18n.DefaultLocale != "") != test.wantI18n || got.I18n.DefaultLocale != test.wantDefaultLocale {
				t.Errorf("validated i18n = %+v, want present=%t defaultLocale=%q", got.I18n, test.wantI18n, test.wantDefaultLocale)
			}
		})
	}
}

func TestValidateDropsForeignTypeFieldsAndReturnsCanonicalJSON(t *testing.T) {
	tests := []struct {
		name          string
		fixture       string
		manifestType  Type
		wantCanonical string
		wantRoute     string
	}{
		{
			name:          "page with empty foreign size",
			fixture:       "foreign-page-size-empty.json",
			manifestType:  TypePage,
			wantRoute:     "/foreign-empty",
			wantCanonical: `{"manifestVersion":1,"name":"foreign-page-empty","version":"1.0.0","type":"page","label":"Foreign empty","entry":"index.js","route":"/foreign-empty"}`,
		},
		{
			name:          "page with partial foreign size and invalid minimums",
			fixture:       "foreign-page-size-partial.json",
			manifestType:  TypePage,
			wantRoute:     "/foreign-partial",
			wantCanonical: `{"manifestVersion":1,"name":"foreign-page-partial","version":"1.0.0","type":"page","label":"Foreign partial","entry":"index.js","route":"/foreign-partial"}`,
		},
		{
			name:          "widget with foreign route",
			fixture:       "foreign-widget-route.json",
			manifestType:  TypeWidget,
			wantCanonical: `{"manifestVersion":1,"name":"foreign-widget-route","version":"1.0.0","type":"widget","label":"Foreign route","entry":"index.js","size":{"w":4,"h":3}}`,
		},
		{
			name:          "page with incompatible foreign size",
			fixture:       "foreign-page-size-string.json",
			manifestType:  TypePage,
			wantRoute:     "/foreign-size-string",
			wantCanonical: `{"manifestVersion":1,"name":"foreign-page-size-string","version":"1.0.0","type":"page","label":"Foreign size string","entry":"index.js","route":"/foreign-size-string"}`,
		},
		{
			name:          "page with nested incompatible foreign size",
			fixture:       "foreign-page-size-nested-invalid.json",
			manifestType:  TypePage,
			wantRoute:     "/foreign-size-nested-invalid",
			wantCanonical: `{"manifestVersion":1,"name":"foreign-page-size-nested-invalid","version":"1.0.0","type":"page","label":"Foreign nested size","entry":"index.js","route":"/foreign-size-nested-invalid"}`,
		},
		{
			name:          "widget with incompatible foreign route",
			fixture:       "foreign-widget-route-object.json",
			manifestType:  TypeWidget,
			wantCanonical: `{"manifestVersion":1,"name":"foreign-widget-route-object","version":"1.0.0","type":"widget","label":"Foreign route object","entry":"index.js","size":{"w":4,"h":3}}`,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", test.fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			validated, canonical, err := ValidateCanonical(data)
			if err != nil {
				t.Fatalf("ValidateCanonical() error = %v", err)
			}

			if validated.Type != test.manifestType || validated.Route != test.wantRoute {
				t.Fatalf("validated type/route = %q/%q, want %q/%q", validated.Type, validated.Route, test.manifestType, test.wantRoute)
			}

			if test.manifestType == TypePage {
				if validated.Size != (Size{}) {
					t.Errorf("page retained foreign size: %+v", validated)
				}
			} else if validated.Route != "" {
				t.Errorf("widget retained foreign route %q", validated.Route)
			}

			if string(canonical) != test.wantCanonical {
				t.Errorf("canonical JSON = %s, want %s", canonical, test.wantCanonical)
			}
		})
	}
}

func TestPersistentRCICapabilities(t *testing.T) {
	base := `{"manifestVersion":1,"name":"capable","version":"1.0.0","type":"widget","label":"Capable","entry":"index.js","size":{"w":2,"h":2},"capabilities":%s}`

	for _, test := range []struct {
		name         string
		capabilities string
		valid        bool
	}{
		{name: "read", capabilities: `["persistent-rci-session:read"]`, valid: true},
		{name: "write", capabilities: `["persistent-rci-session:write"]`, valid: true},
		{name: "both", capabilities: `["persistent-rci-session:read","persistent-rci-session:write"]`, valid: true},
		{name: "duplicate read", capabilities: `["persistent-rci-session:read","persistent-rci-session:read"]`},
		{name: "duplicate write", capabilities: `["persistent-rci-session:write","persistent-rci-session:write"]`},
		{name: "retired", capabilities: `["persistent-rci-session"]`},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := Validate([]byte(fmt.Sprintf(base, test.capabilities)))
			if (err == nil) != test.valid {
				t.Fatalf("Validate() error = %v, valid = %v", err, test.valid)
			}
		})
	}
}

func TestLegacyPermissionsFieldRequiresCapabilities(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"legacy-permissions","version":"1.0.0","type":"widget","label":"Legacy","entry":"index.js","size":{"w":2,"h":2},"permissions":["events:*"]}`)

	_, err := Validate(data)
	if err == nil || !strings.Contains(err.Error(), "permissions was renamed to capabilities in 0.3") {
		t.Fatalf("Validate() error = %v, want rename guidance", err)
	}
}

func TestIconFixturesFailForTheirOwnReason(t *testing.T) {
	const unsafe = "icon must be a safe relative path"
	const notSVG = "icon path must end with .svg"

	tests := []struct {
		fixture string
		reason  string
	}{
		{fixture: "icon-traversal.json", reason: unsafe},
		{fixture: "icon-dot-segment.json", reason: unsafe},
		{fixture: "icon-empty.json", reason: unsafe},
		{fixture: "icon-empty-segment.json", reason: unsafe},
		{fixture: "icon-uppercase-extension.json", reason: notSVG},
		{fixture: "legacy-icon.json", reason: notSVG},
		{fixture: "icon-in-backend.json", reason: "icon must not be inside backend/"},
		{fixture: "icon-not-a-string.json", reason: "Invalid input: expected string, received null"},
		{fixture: "page-widget-icon.json", reason: `widget contains unknown field "icon"`},
	}

	for _, test := range tests {
		t.Run(test.fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", test.fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			_, err = Validate(data)
			var validationErr *ValidationError

			if !errors.As(err, &validationErr) || validationErr.Reason != test.reason {
				t.Fatalf("Validate() error = %v, want reason %q", err, test.reason)
			}
		})
	}
}

func TestValidIconFixturesKeepTheirPath(t *testing.T) {
	tests := []struct {
		fixture string
		want    string
	}{
		{fixture: "widget-with-icon.json", want: "assets/icon.svg"},
		{fixture: "page-with-icon.json", want: "icon.svg"},
		{fixture: "widget-minimal.json", want: ""},
	}

	for _, test := range tests {
		t.Run(test.fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", test.fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			manifest, canonical, err := ValidateCanonical(data)
			if err != nil {
				t.Fatalf("ValidateCanonical() error = %v", err)
			}

			if manifest.Icon != test.want {
				t.Fatalf("Icon = %q, want %q", manifest.Icon, test.want)
			}

			if hasIcon := strings.Contains(string(canonical), `"icon"`); hasIcon != (test.want != "") {
				t.Fatalf("canonical manifest %s: icon present = %t, want %t", canonical, hasIcon, test.want != "")
			}
		})
	}
}

func TestI18nManifestValidation(t *testing.T) {
	base := func(i18n string) []byte {
		return []byte(fmt.Sprintf(`{"manifestVersion":1,"name":"i18n-plugin","version":"1.0.0","type":"widget","label":"I18n plugin","entry":"index.js","size":{"w":2,"h":2},"i18n":%s}`, i18n))
	}

	tests := []struct {
		name  string
		i18n  string
		valid bool
	}{
		{
			name:  "default and alternate locales",
			i18n:  `{"defaultLocale":"en","locales":{"en":"i18n/en.json","ru":"i18n/ru.json"}}`,
			valid: true,
		},
		{
			name: "default locale missing",
			i18n: `{"defaultLocale":"de","locales":{"en":"i18n/en.json"}}`,
		},
		{
			name: "empty locales",
			i18n: `{"defaultLocale":"en","locales":{}}`,
		},
		{
			name: "unsafe path",
			i18n: `{"defaultLocale":"en","locales":{"en":"../en.json"}}`,
		},
		{
			name: "non-json path",
			i18n: `{"defaultLocale":"en","locales":{"en":"i18n/en.txt"}}`,
		},
		{
			name: "malformed locale",
			i18n: `{"defaultLocale":"en","locales":{"not a tag":"i18n/en.json"}}`,
		},
		{
			name: "non-canonical locale",
			i18n: `{"defaultLocale":"en","locales":{"EN-us":"i18n/en-us.json"}}`,
		},
		{
			name: "canonical collision",
			i18n: `{"defaultLocale":"en","locales":{"en":"i18n/en.json","EN-us":"i18n/en-us.json","en-US":"i18n/en-us-2.json"}}`,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Validate(base(test.i18n))

			if (err == nil) != test.valid {
				t.Fatalf("Validate() error = %v, valid = %v", err, test.valid)
			}
		})
	}
}

func TestValidateKeepsRouteLimits(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", "backend-route-limits.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	validated, canonical, err := ValidateCanonical(data)
	if err != nil {
		t.Fatalf("ValidateCanonical() error = %v", err)
	}

	got := make(map[string][2]int64)

	for _, route := range validated.Backend.Routes {
		got[route.ID] = [2]int64{route.MaxBodyBytes, route.MaxMessageBytes}
	}

	want := map[string][2]int64{"upload": {1 << 20, 0}, "small": {1, 0}, "stream": {0, 4<<20 - 64}, "tiny": {0, 1}}

	for id, limits := range want {
		if got[id] != limits {
			t.Errorf("route %q limits = %v, want %v", id, got[id], limits)
		}
	}

	if !strings.Contains(string(canonical), `"maxBodyBytes":1048576`) || !strings.Contains(string(canonical), `"maxMessageBytes":4194240`) {
		t.Errorf("canonical JSON lost the limits: %s", canonical)
	}
}

func TestHistoryFixturesFailForTheirOwnReason(t *testing.T) {
	tests := []struct {
		fixture string
		want    string
	}{
		{fixture: "history-no-backend.json", want: "history requires a service backend"},
		{fixture: "history-exec-backend.json", want: "history requires a service backend"},
		{fixture: "history-null.json", want: "history must be an object"},
		{fixture: "history-unknown-field.json", want: `history contains unknown field "retention"`},
		{fixture: "history-series-empty.json", want: "history.series must contain at least one series"},
		{fixture: "history-series-over-cap.json", want: "history.series may contain at most 16 series"},
		{fixture: "history-series-duplicate-id.json", want: "history.series contains duplicate id"},
		{fixture: "history-series-kind-unknown.json", want: "history.series[].kind must be"},
		{fixture: "history-series-id-uppercase.json", want: "history.series[].id must start with a lowercase letter"},
		{fixture: "history-series-id-too-long.json", want: "history.series[].id must start with a lowercase letter"},
		{fixture: "history-step-unknown.json", want: "history.series[].step must be '1m' or '5m'"},
		{fixture: "history-fields-empty.json", want: "a series must declare at least one field"},
		{fixture: "history-fields-over-cap.json", want: "a series may declare at most 8 fields"},
		{fixture: "history-field-duplicate-name.json", want: "history series contains duplicate field name"},
		{fixture: "history-field-name-hyphen.json", want: "history.series[].fields[].name must start with a lowercase letter"},
		{fixture: "history-field-unknown-field.json", want: `history.series[].fields[] contains unknown field "scale"`},
		{fixture: "history-unit-too-long.json", want: "unit must contain between 1 and 16 Unicode code points"},
		{fixture: "history-unit-17-emoji.json", want: "unit must contain between 1 and 16 Unicode code points"},
		{fixture: "history-max-keys-over-ceiling.json", want: "maxKeys must be an integer from 1 to 1024"},
		{fixture: "history-max-keys-fraction.json", want: "maxKeys must be an integer from 1 to 1024"},
		{fixture: "history-max-keys-without-keyed.json", want: "maxKeys requires keyed: true"},
		{fixture: "history-max-keys-keyed-false.json", want: "maxKeys requires keyed: true"},
		{fixture: "history-event-types-empty.json", want: "an event series must declare at least one type"},
		{fixture: "history-event-types-over-cap.json", want: "an event series may declare at most 32 types"},
		{fixture: "history-event-type-duplicate.json", want: "history series contains duplicate event type"},
		{fixture: "history-event-with-step.json", want: `history.series[] contains unknown field "step"`},
		{fixture: "history-event-keyed.json", want: `history.series[] contains unknown field "keyed"`},
		{fixture: "history-gauge-with-types.json", want: `history.series[] contains unknown field "types"`},
	}

	for _, test := range tests {
		t.Run(test.fixture, func(t *testing.T) {
			data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "invalid", test.fixture))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}

			if _, err := Validate(data); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Validate() error = %v, want it to contain %q", err, test.want)
			}
		})
	}
}

func TestValidateKeepsHistory(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", "history-service.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	validated, canonical, err := ValidateCanonical(data)
	if err != nil {
		t.Fatalf("ValidateCanonical() error = %v", err)
	}

	got := validated.History.Series

	if len(got) != 3 {
		t.Fatalf("history series = %d, want 3", len(got))
	}

	if wan := got[0]; wan.ID != "wan" || wan.Kind != HistoryKindGauge || wan.Step != "1m" || wan.Keyed || wan.MaxKeys != 0 ||
		len(wan.Fields) != 2 || wan.Fields[1] != (HistoryField{Name: "rtt", Unit: "ms"}) {
		t.Errorf("wan series = %+v", wan)
	}

	if outages := got[1]; outages.Kind != HistoryKindEvent || len(outages.Types) != 2 || outages.Types[1] != "up" {
		t.Errorf("outages series = %+v", outages)
	}

	if traffic := got[2]; traffic.Kind != HistoryKindCounter || traffic.Step != "5m" || !traffic.Keyed || traffic.MaxKeys != 256 {
		t.Errorf("traffic series = %+v", traffic)
	}

	if !strings.Contains(string(canonical), `"history":{"series":[`) || !strings.Contains(string(canonical), `"maxKeys":256`) {
		t.Errorf("canonical JSON lost the history block: %s", canonical)
	}
}

func TestValidateAppliesTheDefaultMaxKeysToKeyedSeries(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "fixtures", "manifests", "valid", "history-keyed-gauge.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}

	validated, err := Validate(data)
	if err != nil {
		t.Fatalf("Validate() error = %v", err)
	}

	if series := validated.History.Series[0]; !series.Keyed || series.MaxKeys != DefaultHistoryMaxKeys {
		t.Errorf("keyed series = %+v, want keyed with maxKeys %d", series, DefaultHistoryMaxKeys)
	}
}
