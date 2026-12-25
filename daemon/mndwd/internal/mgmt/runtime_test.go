package mgmt

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"mndwd/internal/backend"
)

// The host reads the upload limit and the install budget from here, so the numbers must be the ones the handlers
// enforce: the configured upload cap and the opkg timeout.
func TestRuntimeReportsTheEnforcedUploadLimitAndOpkgTimeout(t *testing.T) {
	srv, _, _, _ := newLifecycleHarnessWith(t, &lifecycleTestRuntime{}, nil, func(cfg *Config) {
		cfg.MaxUploadBytes = 12345
	})

	resp, err := http.Get(srv.URL + "/api/mgmt/runtime")
	if err != nil {
		t.Fatal(err)
	}

	defer resp.Body.Close()

	var body map[string]any

	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}

	if got := body["maxUploadBytes"]; got != float64(12345) {
		t.Errorf("maxUploadBytes = %v, want 12345", got)
	}

	if got, want := body["opkgTimeoutMs"], float64(backend.DefaultOpkgTimeout/time.Millisecond); got != want {
		t.Errorf("opkgTimeoutMs = %v, want %v", got, want)
	}

	if _, ok := body["maxSupervisedServices"]; !ok {
		t.Error("the capacity fields are gone from the runtime response")
	}
}

func TestRuntimeReportsBackendTargetFromUploadPlatform(t *testing.T) {
	tests := []struct {
		name     string
		platform Platform
		want     string
	}{
		{name: "aarch64", platform: Platform{GOOS: "linux", GOARCH: "arm64"}, want: "aarch64"},
		{name: "mips", platform: Platform{GOOS: "linux", GOARCH: "mips"}, want: "mips"},
		{name: "mipsel", platform: Platform{GOOS: "linux", GOARCH: "mipsle"}, want: "mipsel"},
		{name: "dev host", platform: Platform{GOOS: "linux", GOARCH: "amd64"}, want: "x86_64"},
		{name: "unknown architecture", platform: Platform{GOOS: "linux", GOARCH: "riscv64"}},
		{name: "unsupported OS", platform: Platform{GOOS: "darwin", GOARCH: "arm64"}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			srv, _, _, _ := newLifecycleHarnessWith(t, &lifecycleTestRuntime{}, nil, func(cfg *Config) {
				cfg.Platform = test.platform
			})

			defer srv.Close()

			resp, err := http.Get(srv.URL + "/api/mgmt/runtime")
			if err != nil {
				t.Fatal(err)
			}

			defer closeTestBody(t, resp.Body)

			var body map[string]any

			if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
				t.Fatal(err)
			}

			got, present := body["backendTarget"]

			if test.want == "" {
				if present {
					t.Errorf("backendTarget = %v, want omitted for %+v", got, test.platform)
				}

				return
			}

			if got != test.want {
				t.Errorf("backendTarget = %v, want %q", got, test.want)
			}
		})
	}
}
