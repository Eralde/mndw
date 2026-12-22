package manifest

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

func TestPageWidgetSizeIsPreserved(t *testing.T) {
	tests := []struct {
		name string
		data string
		want Size
	}{
		{
			name: "page-with-widget",
			data: `{"manifestVersion":1,"name":"page-with-widget","version":"1.0.0","type":"page","label":"Page with widget","entry":"index.js","route":"/page-with-widget","widget":{"size":{"w":3,"h":2}}}`,
			want: Size{W: 3, H: 2},
		},
		{
			name: "page-with-widget-min",
			data: `{"manifestVersion":1,"name":"page-with-widget-min","version":"1.0.0","type":"page","label":"Page with widget minimums","entry":"index.js","route":"/page-with-widget-min","widget":{"size":{"w":4,"h":3,"minW":2,"minH":2}}}`,
			want: Size{W: 4, H: 3, MinW: 2, MinH: 2},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			parsed, err := Validate([]byte(test.data))
			if err != nil {
				t.Fatalf("Validate() error = %v", err)
			}

			if parsed.Widget == nil || parsed.Widget.Size != test.want {
				t.Errorf("Widget = %+v, want size %+v", parsed.Widget, test.want)
			}

			if parsed.Size != (Size{}) {
				t.Errorf("page retained top-level size: %+v", parsed.Size)
			}
		})
	}
}

func TestValidateClassifiesUnsupportedManifestVersion(t *testing.T) {
	data := []byte(`{"manifestVersion":999,"name":"unsupported-version","version":"1.0.0","type":"widget","label":"Unsupported Version","entry":"index.js","size":{"w":2,"h":2}}`)

	_, err := Validate(data)
	var versionErr *UnsupportedVersionError

	if !errors.As(err, &versionErr) {
		t.Fatalf("Validate error = %v, want UnsupportedVersionError", err)
	}

	if versionErr.Version != 999 {
		t.Fatalf("Unsupported version = %d, want 999", versionErr.Version)
	}
}

func TestDescriptorReportsNativeStandaloneForAbsentAndExplicitRuntime(t *testing.T) {
	for _, test := range []struct {
		name string
		data string
	}{
		{
			name: "absent",
			data: `{"manifestVersion":1,"name":"service-plugin","version":"3.0.0","type":"page","label":"Service Backend","entry":"index.js","route":"/service","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`,
		},
		{
			name: "explicit",
			data: `{"manifestVersion":1,"name":"service-native-standalone","version":"3.0.0","type":"page","label":"Service Backend","entry":"index.js","route":"/service-native-standalone","backend":{"kind":"service","protocolVersion":1,"runtime":"native-standalone","command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			parsed, err := Validate([]byte(test.data))
			if err != nil {
				t.Fatalf("validate manifest: %v", err)
			}

			if got := Descriptor(parsed).Runtime; got != "native-standalone" {
				t.Fatalf("descriptor runtime = %q, want native-standalone", got)
			}
		})
	}
}

func TestDescriptorKeepsCoreAbsentWhenManifestOmitsIt(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"host-native-guest","version":"1.0.0","type":"page","label":"host-native-guest","entry":"index.js","route":"/host-native-guest","backend":{"kind":"service","protocolVersion":1,"runtime":"native-guest","hostServices":{"process":1,"storage":1},"command":"backend/probe","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`)

	parsed, err := Validate(data)
	if err != nil {
		t.Fatalf("validate manifest: %v", err)
	}

	if got := Descriptor(parsed).HostServices; got["core"] != 0 {
		t.Fatalf("descriptor host services = %v, want core to remain absent", got)
	}
}

func TestValidatePersistentRCICapabilityRoundTrips(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"persistent-session-widget","version":"0.1.0","type":"widget","label":"Persistent","entry":"index.js","size":{"w":4,"h":3},"capabilities":["persistent-rci-session:read"]}`)

	manifest, err := Validate(data)
	if err != nil {
		t.Fatalf("Validate persistent capability manifest: %v", err)
	}

	if len(manifest.Capabilities) != 1 || manifest.Capabilities[0] != "persistent-rci-session:read" {
		t.Fatalf("Capabilities = %#v, want persistent-rci-session:read", manifest.Capabilities)
	}
}

func TestValidateUnknownCapabilityRejects(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"unknown-capability-widget","version":"0.1.0","type":"widget","label":"Unknown","entry":"index.js","size":{"w":4,"h":3},"capabilities":["not-a-real-capability"]}`)

	if _, err := Validate(data); err == nil {
		t.Fatal("Validate unknown capability succeeded, want error")
	}
}

func TestValidateRouteDescriptorHidesRuntimeDetails(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"secure-backend-plugin","version":"1.0.0","type":"widget","label":"Secure","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"exec","routes":[{"id":"endpoint","transport":"http","method":"POST","path":"secure","command":"backend/script.sh"}]}}`)

	manifest, err := Validate(data)
	if err != nil {
		t.Fatalf("Validate security flags manifest: %v", err)
	}

	if len(manifest.Backend.Routes) != 1 {
		t.Fatalf("route count = %d, want 1", len(manifest.Backend.Routes))
	}

	route := manifest.Backend.Routes[0]

	if route.Method != "POST" || route.Path != "secure" {
		t.Fatalf("route = %#v, want normalized POST route", route)
	}

	descriptor := Descriptor(manifest)
	described := descriptor.Routes["endpoint"]

	if described.Transport != "http" || described.Method != "POST" || described.Path != "secure" {
		t.Fatalf("descriptor route = %#v, want command-free route", described)
	}
}

func TestValidateExecAndDescriptorHideRuntimeDetails(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"exec","version":"3.0.0","type":"widget","label":"Exec","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"exec","routes":[{"id":"echo","transport":"http","method":"post","path":"echo","command":"backend/echo.sh"}]}}`)

	parsed, err := Validate(data)
	if err != nil {
		t.Fatalf("Validate exec manifest: %v", err)
	}

	if parsed.ManifestVersion != 1 {
		t.Fatalf("ManifestVersion = %v, want 1", parsed.ManifestVersion)
	}

	if parsed.Backend.Kind != BackendKindExec {
		t.Fatalf("Backend.Kind = %#v, want exec", parsed.Backend)
	}

	descriptor := Descriptor(parsed)

	if len(descriptor.Routes) != 1 {
		t.Fatalf("route count = %d, want 1", len(descriptor.Routes))
	}

	route := descriptor.Routes["echo"]

	if route.Transport != "http" || route.Method != "POST" || route.Path != "echo" {
		t.Fatalf("route = %#v, want normalized command-free route", route)
	}

	encoded := string(mustJSON(t, descriptor))

	for _, forbidden := range []string{"command", "backend/echo.sh", "kind", "protocolVersion"} {
		if strings.Contains(encoded, forbidden) {
			t.Errorf("descriptor contains forbidden runtime field %q: %s", forbidden, encoded)
		}
	}
}

func TestReviewSummarizesBackendCapabilities(t *testing.T) {
	data := []byte(`{"manifestVersion":1,"name":"service","version":"1.0.0","type":"widget","label":"Service","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","args":["--foreground"],"packages":["ttyd"],"routes":[{"id":"health","transport":"http","method":"GET","path":"health","access":"public"},{"id":"status","transport":"http","method":"GET","path":"status"}]}}`)
	parsed, err := Validate(data)
	if err != nil {
		t.Fatalf("Validate service manifest: %v", err)
	}

	got := Review(parsed)
	want := &ApprovalReview{Kind: "service", Packages: []string{"ttyd"}, Args: []string{"--foreground"}, PublicRoutes: []string{"health"}}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("Review() = %#v, want %#v", got, want)
	}
}

func TestReviewIsNilWithoutBackend(t *testing.T) {
	parsed, err := Validate([]byte(`{"manifestVersion":1,"name":"static","version":"1.0.0","type":"widget","label":"Static","entry":"index.js","size":{"w":4,"h":3}}`))
	if err != nil {
		t.Fatalf("Validate static manifest: %v", err)
	}

	if got := Review(parsed); got != nil {
		t.Fatalf("Review() = %#v, want nil", got)
	}
}

func TestValidateServiceAndReservedRules(t *testing.T) {
	valid := []byte(`{"manifestVersion":1,"name":"service","version":"3.0.0","type":"page","label":"Service","entry":"index.js","route":"/service","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"},{"id":"term","transport":"websocket","path":"term"}]}}`)

	if _, err := Validate(valid); err != nil {
		t.Fatalf("Validate service manifest: %v", err)
	}

	for _, data := range []string{
		`{"manifestVersion":1,"name":"bad","version":"3","type":"widget","label":"Bad","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"exec","routes":[{"id":"ws","transport":"websocket","path":"ws","command":"backend/ws"}]}}`,
		`{"manifestVersion":1,"name":"bad","version":"3","type":"widget","label":"Bad","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"ready","transport":"http","method":"GET","path":"_mndw/ready"}]}}`,
	} {
		if _, err := Validate([]byte(data)); err == nil {
			t.Errorf("Validate accepted invalid manifest: %s", data)
		}
	}
}

func TestValidateBackendCommandsMustBeUnderBackendDirectory(t *testing.T) {
	tests := []struct {
		name  string
		data  string
		valid bool
	}{
		{
			name: "service command outside backend",
			data: `{"manifestVersion":1,"name":"service","version":"1.0.0","type":"widget","label":"Service","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"service","protocolVersion":1,"command":"bin/run.sh","routes":[{"id":"health","transport":"http","method":"GET","path":"health"}]}}`,
		},
		{
			name:  "service command inside backend",
			data:  `{"manifestVersion":1,"name":"service","version":"1.0.0","type":"widget","label":"Service","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"service","protocolVersion":1,"command":"backend/run.sh","routes":[{"id":"health","transport":"http","method":"GET","path":"health"}]}}`,
			valid: true,
		},
		{
			name: "exec route command outside backend",
			data: `{"manifestVersion":1,"name":"exec","version":"1.0.0","type":"widget","label":"Exec","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"exec","routes":[{"id":"run","transport":"http","method":"GET","path":"run","command":"bin/run.sh"}]}}`,
		},
		{
			name:  "exec route command inside backend",
			data:  `{"manifestVersion":1,"name":"exec","version":"1.0.0","type":"widget","label":"Exec","entry":"index.js","size":{"w":2,"h":2},"backend":{"kind":"exec","routes":[{"id":"run","transport":"http","method":"GET","path":"run","command":"backend/run.sh"}]}}`,
			valid: true,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			_, err := Validate([]byte(test.data))
			if (err == nil) != test.valid {
				t.Fatalf("Validate() error = %v, valid = %v", err, test.valid)
			}
		})
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()

	data, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	return data
}
