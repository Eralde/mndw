package mgmt

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
)

func elfHeader(class, data byte, machine uint16) string {
	h := make([]byte, 20)

	copy(h, "\x7fELF")

	h[4], h[5] = class, data

	if data == 2 {
		binary.BigEndian.PutUint16(h[18:], machine)
	} else {
		binary.LittleEndian.PutUint16(h[18:], machine)
	}

	return string(h)
}

func serviceManifestFor(command string) string {
	return fmt.Sprintf(`{
  "manifestVersion": 1, "name": "svc", "version": "1.0.0",
  "type": "widget", "label": "Service", "entry": "index.js",
  "size": {"w": 6, "h": 4},
  "backend": {
    "kind": "service", "protocolVersion": 1, "command": %q,
    "routes": [{"id": "e1", "transport": "http", "method": "GET", "path": "run"}]
  }
}`, command)
}

const execTwoRoutesManifest = `{
  "manifestVersion": 1, "name": "svc", "version": "1.0.0",
  "type": "widget", "label": "Exec", "entry": "index.js",
  "size": {"w": 6, "h": 4},
  "backend": {
    "kind": "exec",
    "routes": [
      {"id": "a", "transport": "http", "method": "GET", "path": "a", "command": "backend/a.sh"},
      {"id": "b", "transport": "http", "method": "GET", "path": "b", "command": "backend/b"}
    ]
  }
}`

// corruptEntryZip stores backend/svc as Deflate with undecodable data (a reserved block type), so
// opening succeeds and reading fails.
func corruptEntryZip(t *testing.T, manifestJSON string) []byte {
	t.Helper()

	var buf bytes.Buffer

	zw := zip.NewWriter(&buf)

	mf, err := zw.Create("manifest.json")
	if err != nil {
		t.Fatal(err)
	}

	if _, err := mf.Write([]byte(manifestJSON)); err != nil {
		t.Fatal(err)
	}

	raw, err := zw.CreateRaw(&zip.FileHeader{
		Name:               "backend/svc",
		Method:             zip.Deflate,
		CompressedSize64:   8,
		UncompressedSize64: 100,
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := raw.Write(bytes.Repeat([]byte{0xff}, 8)); err != nil {
		t.Fatal(err)
	}

	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}

	return buf.Bytes()
}

// namedEntriesZip writes entries in order with their names untouched, which makeZip's map cannot express.
func namedEntriesZip(t *testing.T, manifestJSON string, entries ...[2]string) []byte {
	t.Helper()

	var buf bytes.Buffer

	zw := zip.NewWriter(&buf)

	for _, entry := range append([][2]string{{"manifest.json", manifestJSON}}, entries...) {
		w, err := zw.Create(entry[0])
		if err != nil {
			t.Fatal(err)
		}

		if _, err := w.Write([]byte(entry[1])); err != nil {
			t.Fatal(err)
		}
	}

	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}

	return buf.Bytes()
}

func parseArchive(t *testing.T, data []byte) (*zip.Reader, *manifest.Manifest) {
	t.Helper()

	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}

	manifestBytes, err := readManifestFromZip(zr)
	if err != nil {
		t.Fatalf("readManifestFromZip: %v", err)
	}

	m, err := manifest.Validate(manifestBytes)
	if err != nil {
		t.Fatalf("manifest.Validate: %v", err)
	}

	return zr, m
}

func assertArchMismatch(t *testing.T, apiErr *httpx.APIError, wantDetail string) {
	t.Helper()

	if wantDetail == "" {
		if apiErr != nil {
			t.Fatalf("checkBackendArch = %v (detail %v), want accepted", apiErr, apiErr.Detail)
		}

		return
	}

	if apiErr == nil {
		t.Fatalf("checkBackendArch accepted, want mismatch %q", wantDetail)
	}

	if apiErr.Status != http.StatusBadRequest || apiErr.Code != httpx.CodeBackendArchMismatch {
		t.Errorf("error = %d %s, want 400 BACKEND_ARCH_MISMATCH", apiErr.Status, apiErr.Code)
	}

	if apiErr.Detail != wantDetail {
		t.Errorf("detail = %v, want %q", apiErr.Detail, wantDetail)
	}
}

func TestCheckBackendArch(t *testing.T) {
	aarch64, mips, mipsel := elfHeader(2, 1, 183), elfHeader(1, 2, 8), elfHeader(1, 1, 8)
	linux := func(arch string) Platform { return Platform{GOOS: "linux", GOARCH: arch} }
	cases := []struct {
		name, binary string
		platform     Platform
		wantDetail   string // "" = accepted
	}{
		{"aarch64 on aarch64", aarch64, linux("arm64"), ""},
		{"mips on mips", mips, linux("mips"), ""},
		{"mipsel on mipsel", mipsel, linux("mipsle"), ""},
		{"mipsel on mips", mipsel, linux("mips"), "backend/svc: built for mipsel, device is mips"},
		{"mips on mipsel", mips, linux("mipsle"), "backend/svc: built for mips, device is mipsel"},
		{"aarch64 on mipsel", aarch64, linux("mipsle"), "backend/svc: built for aarch64, device is mipsel"},
		{"x86_64 on aarch64", elfHeader(2, 1, 62), linux("arm64"), "backend/svc: built for x86_64, device is aarch64"},
		{"arm on aarch64", elfHeader(1, 1, 40), linux("arm64"), "backend/svc: built for arm, device is aarch64"},
		{"unnamed machine", elfHeader(1, 1, 243), linux("arm64"), "backend/svc: built for ELF machine 243, device is aarch64"},
		{"aarch64 32-bit", elfHeader(1, 1, 183), linux("arm64"), "backend/svc: built for aarch64 32-bit, device is aarch64"},
		{"mach-o", "\xcf\xfa\xed\xfe" + strings.Repeat("\x00", 16), linux("mipsle"), "backend/svc: built for macOS, device is mipsel"},
		{"pe", "MZ" + strings.Repeat("\x00", 18), linux("arm64"), "backend/svc: built for Windows, device is aarch64"},
		{"truncated elf", "\x7fELF\x01", linux("mipsle"), "backend/svc: built for truncated ELF, device is mipsel"},
		{"invalid data byte 0", elfHeader(1, 0, 8), linux("mipsle"), "backend/svc: built for invalid ELF header, device is mipsel"},
		{"invalid data byte 3", elfHeader(1, 3, 8), linux("mipsle"), "backend/svc: built for invalid ELF header, device is mipsel"},
		{"invalid class byte 3", elfHeader(3, 1, 8), linux("mipsle"), "backend/svc: built for invalid ELF header, device is mipsel"},
		// Guard: keeps #! scripts skipped if a magic that starts with '#' is ever added; it cannot fail today.
		{"script", "#!/bin/sh\necho ok\n", linux("mipsle"), ""},
		{"non-linux daemon", mipsel, Platform{GOOS: "darwin", GOARCH: "arm64"}, ""},
		{"unknown device arch", mipsel, linux("riscv64"), ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			zr, m := parseArchive(t, makeZip(t, map[string]string{
				"manifest.json": serviceManifestFor("backend/svc"),
				"backend/svc":   tc.binary,
			}))

			assertArchMismatch(t, checkBackendArch(zr, m, tc.platform), tc.wantDetail)
		})
	}
}

func TestCheckBackendArchExecRoutesAndSkippedEntries(t *testing.T) {
	mipsLinux := Platform{GOOS: "linux", GOARCH: "mipsle"}

	t.Run("exec routes report the first mismatching command", func(t *testing.T) {
		zr, m := parseArchive(t, makeZip(t, map[string]string{
			"manifest.json": execTwoRoutesManifest,
			"backend/a.sh":  "#!/bin/sh\n",
			"backend/b":     elfHeader(1, 2, 8),
		}))

		assertArchMismatch(t, checkBackendArch(zr, m, mipsLinux), "backend/b: built for mips, device is mipsel")
	})

	t.Run("the last duplicate entry is the one checked", func(t *testing.T) {
		zr, m := parseArchive(t, namedEntriesZip(t, serviceManifestFor("backend/svc"),
			[2]string{"backend/svc", elfHeader(1, 1, 8)},
			[2]string{"backend/svc", elfHeader(2, 1, 183)},
		))

		assertArchMismatch(t, checkBackendArch(zr, m, mipsLinux), "backend/svc: built for aarch64, device is mipsel")
	})

	t.Run("an entry with a non-clean name is checked as the cleaned path", func(t *testing.T) {
		zr, m := parseArchive(t, namedEntriesZip(t, serviceManifestFor("backend/svc"),
			[2]string{"./backend/svc", elfHeader(2, 1, 183)},
		))

		assertArchMismatch(t, checkBackendArch(zr, m, mipsLinux), "backend/svc: built for aarch64, device is mipsel")
	})

	t.Run("a command without an archive entry is left to validation", func(t *testing.T) {
		zr, m := parseArchive(t, makeZip(t, map[string]string{"manifest.json": serviceManifestFor("backend/svc")}))

		assertArchMismatch(t, checkBackendArch(zr, m, mipsLinux), "")
	})

	t.Run("frontend-only plugin", func(t *testing.T) {
		zr, m := parseArchive(t, makeZip(t, map[string]string{"manifest.json": noBackendManifest}))

		assertArchMismatch(t, checkBackendArch(zr, m, mipsLinux), "")
	})

	t.Run("corrupt entry", func(t *testing.T) {
		zr, m := parseArchive(t, corruptEntryZip(t, serviceManifestFor("backend/svc")))

		assertArchMismatch(t, checkBackendArch(zr, m, mipsLinux), "")
	})
}

func TestUploadRejectsBackendArchMismatch(t *testing.T) {
	srv, cfg := newTestServerWithConfig(t, func(c *Config) {
		c.Platform = Platform{GOOS: "linux", GOARCH: "mipsle"}
	})

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": serviceManifestFor("backend/svc"),
		"index.js":      "export function createInstance(){}",
		"backend/svc":   elfHeader(2, 1, 183),
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}

	assertCode(t, resp, httpx.CodeBackendArchMismatch)

	if entries, err := os.ReadDir(cfg.StagingDir); err == nil && len(entries) > 0 {
		t.Errorf("staging holds %d entries after a rejected upload", len(entries))
	}

	if _, ok := findEntry(listPlugins(t, srv, "/api/mgmt/list"), "svc"); ok {
		t.Error("rejected plugin appears in the list")
	}
}

func TestUploadAcceptsMatchingBackendArch(t *testing.T) {
	srv, _ := newTestServerWithConfig(t, func(c *Config) {
		c.Platform = Platform{GOOS: "linux", GOARCH: "mipsle"}
	})

	resp := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json": serviceManifestFor("backend/svc"),
		"index.js":      "export function createInstance(){}",
		"backend/svc":   elfHeader(1, 1, 8),
	}))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("status = %d, want 202 (backend awaiting approval)", resp.StatusCode)
	}
}

func TestUploadCorruptBackendEntryIsInvalidZip(t *testing.T) {
	srv, _ := newTestServerWithConfig(t, func(c *Config) {
		c.Platform = Platform{GOOS: "linux", GOARCH: "mipsle"}
	})

	resp := upload(t, srv, corruptEntryZip(t, serviceManifestFor("backend/svc")))

	defer resp.Body.Close()

	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}

	assertCode(t, resp, httpx.CodeInvalidZip)
}

func TestUploadRejectsWrongArchitectureForInstalledUpdate(t *testing.T) {
	runtime := &lifecycleTestRuntime{}
	srv, store, _, cfg := newLifecycleHarnessWith(t, runtime, nil, func(config *Config) {
		config.Platform = Platform{GOOS: "linux", GOARCH: "arm64"}
	})
	runtime.store = store

	installApprovedService(t, srv)

	runtime.calls = nil
	manifestJSON := strings.Replace(serviceBackendManifest, `"1.0.0"`, `"2.0.0"`, 1)
	response := upload(t, srv, makeZip(t, map[string]string{
		"manifest.json":  manifestJSON,
		"index.js":       "new",
		"backend/run.sh": elfHeader(1, 2, 8),
	}))

	defer response.Body.Close()

	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("update upload status = %d, want 400", response.StatusCode)
	}

	assertCode(t, response, httpx.CodeBackendArchMismatch)

	record, _ := store.Get("svc")

	if record.Version != "1.0.0" || record.PendingUpdate != nil || len(runtime.calls) != 0 {
		t.Fatalf("plugin after wrong-architecture update = %+v, lifecycle calls=%+v", record, runtime.calls)
	}

	if entries, err := os.ReadDir(cfg.StagingDir); err == nil && len(entries) != 0 {
		t.Fatalf("staging after wrong-architecture update = %v", entries)
	}
}
