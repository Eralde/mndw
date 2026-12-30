package mgmt

import (
	"bytes"
	"encoding/json"
	"flag"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

var updateWireGoldens = flag.Bool("update", false, "rewrite contracts/mgmt/fixtures goldens from handler output")

// canonicalWireFixtureDir is the contracts/ source of truth. Tests read the generated
// copy under fixtures/mgmt; -update writes only here, and pnpm generate-contracts
// refreshes the copies.
var canonicalWireFixtureDir = filepath.Join("..", "..", "..", "..", "contracts", "mgmt", "fixtures")

// goldenRuntime reports fixed statuses so list output is deterministic.
type goldenRuntime struct {
	lifecycleTestRuntime
	statuses map[string]backend.RuntimeStatus
}

func (r *goldenRuntime) Status(name string) backend.RuntimeStatus {
	if status, ok := r.statuses[name]; ok {
		return status
	}

	return backend.RuntimeStatus{State: backend.StateStopped}
}

const goldenAlphaPageManifest = `{"manifestVersion":1,"name":"alpha-page","version":"1.2.0","type":"page","label":"Alpha","removalNote":"Delete the saved server when it is no longer needed.","entry":"index.js","icon":"assets/icon.svg","route":"/alpha","i18n":{"defaultLocale":"en","locales":{"en":"i18n/en.json","ru":"i18n/ru.json"}}}`

const goldenAlphaUpdateManifest = `{"manifestVersion":1,"name":"alpha-page","version":"1.3.0","type":"page","label":"Alpha","entry":"index.js","icon":"assets/icon-next.svg","route":"/alpha","widget":{"size":{"w":3,"h":2,"minW":2,"minH":2}},"i18n":{"defaultLocale":"en","locales":{"en":"i18n/en.json","ru":"i18n/ru.json"}}}`

const goldenBetaServiceManifest = `{"manifestVersion":1,"name":"beta-service","version":"2.0.0","type":"widget","label":"Beta","entry":"index.js","size":{"w":6,"h":4,"minW":3,"minH":2},"capabilities":["events:wan"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","args":["--foreground"],"routes":[{"id":"health","transport":"http","method":"GET","path":"health","access":"public"},{"id":"status","transport":"http","method":"GET","path":"status"},{"id":"terminal","transport":"websocket","path":"terminal","protocols":["tty"]}]},"history":{"series":[{"id":"clients","kind":"gauge","step":"1m","fields":[{"name":"count"}]}]}}`

const goldenBetaUpdateManifest = `{"manifestVersion":1,"name":"beta-service","version":"2.1.0","type":"widget","label":"Beta","entry":"index.js","size":{"w":6,"h":4,"minW":3,"minH":2},"capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/next","removeCommand":"backend/remove.sh","args":["--foreground"],"routes":[{"id":"health","transport":"http","method":"GET","path":"health","access":"public"},{"id":"status","transport":"http","method":"GET","path":"status"},{"id":"terminal","transport":"websocket","path":"terminal","protocols":["tty"]}]},"history":{"series":[{"id":"clients","kind":"gauge","step":"1m","fields":[{"name":"count"}]},{"id":"joins","kind":"event","types":["join","leave"]}]}}`

const goldenDeltaRCIManifest = `{"manifestVersion":1,"name":"delta-rci","version":"1.0.0","type":"widget","label":"Delta","description":"Demonstrates approved RCI capabilities.","entry":"index.js","icon":"icon.svg","size":{"w":4,"h":3},"capabilities":["persistent-rci-session:read","persistent-rci-session:write","events:wan"]}`

const goldenGammaExecManifest = `{"manifestVersion":1,"name":"gamma-exec","version":"3.0.0","type":"widget","label":"Gamma","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"exec","packages":["curl"],"removeCommand":"backend/remove.sh","routes":[{"id":"run","transport":"http","method":"GET","path":"run","command":"backend/run.sh"}]}}`

// epsilon-backoff is the maximal runtime entry: every optional RuntimeStatus field is set.
const goldenEpsilonBackoffManifest = `{"manifestVersion":1,"name":"epsilon-backoff","version":"0.9.0","type":"widget","label":"Epsilon","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

// eta-hosted is a Lua plugin whose host services this mndwd lacks: the incompatible entry with its missing names.
const goldenEtaHostedManifest = `{"manifestVersion":1,"name":"eta-hosted","version":"1.1.0","type":"widget","label":"Eta","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"service","protocolVersion":1,"runtime":"embedded-lua","hostServices":{"dns":1,"process":2},"command":"backend/main.lua","routes":[{"id":"state","transport":"http","method":"GET","path":"state"}]}}`

// eta-blocked is a service backend whose persistent-RCI write activation is unmet: it carries
// both blocker shapes, with and without a prerequisite.
const goldenEtaBlockedManifest = `{"manifestVersion":1,"name":"eta-blocked","version":"1.1.0","type":"page","label":"Eta","entry":"index.js","route":"/eta","frame":false,"widget":{"size":{"w":3,"h":2,"minW":2,"minH":2}},"capabilities":["persistent-rci-session:write"],"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"status","transport":"http","method":"GET","path":"status"}]}}`

// theta-yanked is installed from the repository at a version the repository withdrew; the update it offers and the
// one staged for it keep its author, so the staged update needs only a plain confirmation.
const goldenThetaYankedManifest = `{"manifestVersion":1,"name":"theta-yanked","version":"2.0.0","type":"widget","label":"Theta","entry":"index.js","size":{"w":4,"h":3}}`

const goldenThetaUpdateManifest = `{"manifestVersion":1,"name":"theta-yanked","version":"2.0.1","type":"widget","label":"Theta","entry":"index.js","size":{"w":4,"h":3}}`

// iota-refused is an installed plugin whose stored manifest this mndwd refuses (a key it does not know). The list shows
// it from its record, with the reason, and offers no entry for it.
const goldenIotaRefusedManifest = `{"manifestVersion":1,"name":"iota-refused","version":"1.0.0","type":"widget","label":"Iota manifest","entry":"index.js","size":{"w":4,"h":3},"futureField":true}`

// kappa-static is a first install without a backend that waits for the person's confirmation: pending and not enabled,
// with what it asks for in the capabilities and no review, runtime or backend routes.
const goldenKappaStaticManifest = `{"manifestVersion":1,"name":"kappa-static","version":"1.0.0","type":"widget","label":"Kappa","entry":"index.js","size":{"w":4,"h":3},"capabilities":["events:wan"]}`

// goldenRepositoryIndex is what the stored repository index offers the plugins seeded below: a newer version by
// another author for alpha-page, and a fixed version for theta-yanked whose installed version is withdrawn.
func goldenRepositoryIndex() *pluginrepo.Index {
	thetaWithdrawn := repositoryVersion("theta-yanked", "2.0.0", "0.7", "any", goldenThetaYankedManifest, []byte("theta-2.0.0"))
	thetaWithdrawn.Yanked = &pluginrepo.Yanked{Reason: "Corrupts the saved settings", Security: true}

	return &pluginrepo.Index{Plugins: []pluginrepo.Plugin{
		{
			Name: "alpha-page", Author: pluginrepo.Author{ID: "a-p4q8r2", Name: "Other Team"},
			Source: "https://example.org/alpha", License: "MIT",
			Versions: []pluginrepo.Version{
				repositoryVersion("alpha-page", "1.3.0", "0.7", "any", goldenAlphaUpdateManifest, []byte("alpha-1.3.0")),
			},
		},
		{
			Name: "theta-yanked", Author: pluginrepo.Author{ID: "a-r5t9w3", Name: "Theta Team"},
			Source: "https://example.org/theta", License: "MIT",
			Versions: []pluginrepo.Version{
				thetaWithdrawn,
				repositoryVersion("theta-yanked", "2.0.1", "0.7", "any", goldenThetaUpdateManifest, []byte("theta-2.0.1")),
			},
		},
	}}
}

func seedGoldenPlugin(t *testing.T, store *state.Store, name string, approval state.Approval, enabled bool, manifestJSON string, installedAt time.Time) {
	t.Helper()

	err := store.Mutate(func(st *state.State) error {
		st.Plugins[name] = &state.Plugin{
			Name:        name,
			Source:      state.SourceUpload,
			Approval:    approval,
			Enabled:     enabled,
			Manifest:    json.RawMessage(manifestJSON),
			InstalledAt: installedAt,
		}

		return nil
	})
	if err != nil {
		t.Fatalf("seed %s: %v", name, err)
	}
}

func readWireFixture(t *testing.T, name string) []byte {
	t.Helper()

	raw, err := os.ReadFile(filepath.Join("fixtures", "mgmt", name))
	if err != nil {
		t.Fatalf("read fixture %s: %v (run with -update, then pnpm generate-contracts)", name, err)
	}

	return raw
}

func assertWireGolden(t *testing.T, name string, actual []byte) {
	t.Helper()

	if *updateWireGoldens {
		var indented bytes.Buffer

		if err := json.Indent(&indented, actual, "", "  "); err != nil {
			t.Fatalf("indent %s: %v\n%s", name, err, actual)
		}

		indented.WriteByte('\n')

		if err := os.WriteFile(filepath.Join(canonicalWireFixtureDir, name), indented.Bytes(), 0o644); err != nil {
			t.Fatalf("write golden %s: %v", name, err)
		}

		t.Logf("updated contracts/mgmt/fixtures/%s; run pnpm generate-contracts and review the diff", name)

		return
	}

	var want, got any

	if err := json.Unmarshal(readWireFixture(t, name), &want); err != nil {
		t.Fatalf("decode fixture %s: %v", name, err)
	}

	if err := json.Unmarshal(actual, &got); err != nil {
		t.Fatalf("decode response for %s: %v\n%s", name, err, actual)
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s drifted from contracts/mgmt/fixtures/%s (rerun with -update if intended)\n got: %s", name, name, actual)
	}
}

func readBody(t *testing.T, resp *http.Response, wantStatus int) []byte {
	t.Helper()

	defer resp.Body.Close()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}

	if resp.StatusCode != wantStatus {
		t.Fatalf("status = %d, want %d: %s", resp.StatusCode, wantStatus, body)
	}

	return body
}

func TestWireGoldenFixtures(t *testing.T) {
	startedAt := time.Date(2026, 9, 1, 10, 0, 0, 0, time.UTC)
	nextAttemptAt := time.Date(2026, 9, 1, 10, 5, 0, 0, time.UTC)
	compatible := true
	incompatible := false
	runtime := &goldenRuntime{statuses: map[string]backend.RuntimeStatus{
		"beta-service": {
			State:              backend.StateReady,
			StartedAt:          &startedAt,
			RestartCount:       1,
			RequiredProtocol:   1,
			Compatible:         &compatible,
			SupportedProtocols: []int{1},
		},
		"epsilon-backoff": {
			State:               backend.StateBackoff,
			StartedAt:           &startedAt,
			ConsecutiveFailures: 3,
			RestartCount:        3,
			NextAttemptAt:       &nextAttemptAt,
			LastExit:            "exit status 3",
			LastError:           `readiness request: Get "http://mndw/_mndw/ready": dial unix /opt/tmp/mndw/plugin-runtime/epsilon-backoff/backend.sock: connect: no such file or directory`,
			RecentStderr:        []string{"unsupported protocol 1", "exiting"},
			RequiredProtocol:    1,
			Compatible:          &compatible,
			SupportedProtocols:  []int{1},
		},
		"eta-hosted": {
			State:              backend.StateStopped,
			RequiredProtocol:   1,
			Compatible:         &incompatible,
			SupportedProtocols: []int{1},
			Missing: []backend.MissingService{
				{Name: "dns", Required: 1, Supported: 0},
				{Name: "process", Required: 2, Supported: 1},
			},
		},
	}}
	repositoryKey, repositoryKeyID := readRepositoryKey(t, "test.pub")
	srv, store, _, cfg := newLifecycleHarnessWith(t, runtime, &capabilityTestController{available: true}, func(cfg *Config) {
		cfg.ActivationGates = unmetWriteActivationGates()
		cfg.DefaultRepository = pluginrepo.Repo{URL: "https://plugins.example.org/", Keys: []string{repositoryKey}}
		cfg.DaemonVersion = "0.7.0"
		cfg.RepositoryTarget = "aarch64"
		cfg.RepositoryService = &fakeRepositoryService{
			index:  goldenRepositoryIndex(),
			status: pluginrepo.Status{Result: pluginrepo.ResultOK, KeyID: repositoryKeyID},
		}
	})

	installedAt := time.Date(2026, 9, 1, 9, 30, 0, 0, time.UTC)

	seedGoldenPlugin(t, store, "alpha-page", state.ApprovalApproved, true, goldenAlphaPageManifest, installedAt)
	seedGoldenPlugin(t, store, "beta-service", state.ApprovalApproved, true, goldenBetaServiceManifest, installedAt)
	seedGoldenPlugin(t, store, "delta-rci", state.ApprovalApproved, true, goldenDeltaRCIManifest, installedAt)
	seedGoldenPlugin(t, store, "gamma-exec", state.ApprovalPending, false, goldenGammaExecManifest, installedAt)
	seedGoldenPlugin(t, store, "epsilon-backoff", state.ApprovalApproved, true, goldenEpsilonBackoffManifest, installedAt)
	seedGoldenPlugin(t, store, "eta-hosted", state.ApprovalApproved, true, goldenEtaHostedManifest, installedAt)
	seedGoldenPlugin(t, store, "eta-blocked", state.ApprovalApproved, true, goldenEtaBlockedManifest, installedAt)
	seedGoldenPlugin(t, store, "theta-yanked", state.ApprovalApproved, true, goldenThetaYankedManifest, installedAt)
	seedGoldenPlugin(t, store, "iota-refused", state.ApprovalApproved, true, goldenIotaRefusedManifest, installedAt)
	seedGoldenPlugin(t, store, "kappa-static", state.ApprovalPending, false, goldenKappaStaticManifest, installedAt)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["kappa-static"].InstallDigest = strings.Repeat("d", 64)

		return nil
	}); err != nil {
		t.Fatalf("seed first-install digest: %v", err)
	}

	if err := store.Mutate(func(st *state.State) error {
		plugin := st.Plugins["alpha-page"]
		plugin.Source = state.SourceRegistry
		plugin.Origin = &state.PluginOrigin{
			KeyID: repositoryKeyID, AuthorID: "a-7k2m9x", AuthorName: "Alpha Team", SHA256: strings.Repeat("c", 64),
		}

		refusedRecord := st.Plugins["iota-refused"]
		refusedRecord.Version = "1.0.0"
		refusedRecord.Label = "Iota"

		theta := st.Plugins["theta-yanked"]
		theta.Source = state.SourceRegistry
		theta.Origin = &state.PluginOrigin{
			KeyID: repositoryKeyID, AuthorID: "a-r5t9w3", AuthorName: "Theta Team", SHA256: strings.Repeat("f", 64),
		}

		return nil
	}); err != nil {
		t.Fatalf("seed repository origin: %v", err)
	}

	updateDigest := strings.Repeat("a", 64)
	alphaUpdateDigest := strings.Repeat("b", 64)
	thetaUpdateDigest := strings.Repeat("c", 64)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["alpha-page"].PendingUpdate = &state.PendingUpdate{
			Digest: alphaUpdateDigest, Version: "1.3.0", Manifest: json.RawMessage(goldenAlphaUpdateManifest),
			UploadedAt: time.Date(2026, 9, 1, 10, 15, 0, 0, time.UTC), Size: 1536,
			Changes: json.RawMessage(`{"needsApproval":true,"backendFiles":false,"otherFiles":false,"authorChanged":true}`),
			Phase:   state.PendingUpdatePhaseStaged,
			Origin: &state.PluginOrigin{
				KeyID: repositoryKeyID, AuthorID: "a-p4q8r2", AuthorName: "Other Team", SHA256: strings.Repeat("d", 64),
			},
		}
		st.Plugins["theta-yanked"].PendingUpdate = &state.PendingUpdate{
			Digest: thetaUpdateDigest, Version: "2.0.1", Manifest: json.RawMessage(goldenThetaUpdateManifest),
			UploadedAt: time.Date(2026, 9, 1, 10, 30, 0, 0, time.UTC), Size: 1024,
			Changes: json.RawMessage(`{"needsApproval":false,"backendFiles":false,"otherFiles":true}`),
			Phase:   state.PendingUpdatePhaseStaged,
			Origin: &state.PluginOrigin{
				KeyID: repositoryKeyID, AuthorID: "a-r5t9w3", AuthorName: "Theta Team", SHA256: strings.Repeat("9", 64),
			},
		}
		st.Plugins["beta-service"].PendingUpdate = &state.PendingUpdate{
			Digest: updateDigest, Version: "2.1.0", Manifest: json.RawMessage(goldenBetaUpdateManifest),
			UploadedAt: time.Date(2026, 9, 1, 10, 0, 0, 0, time.UTC), Size: 2048,
			Changes: json.RawMessage(`{"needsApproval":true,"backendFiles":true,"otherFiles":false,"sourceChanged":true,"backendSettings":["command","removeCommand"],"addedCapabilities":["persistent-rci-session:write"],"removedCapabilities":["events:wan"],"historyChanged":true,"historyReset":true}`),
			Phase:   state.PendingUpdatePhaseStaged,
			Origin: &state.PluginOrigin{
				KeyID: "fedcba9876543210", AuthorID: "a-p4q8r2", AuthorName: "Other Team", SHA256: strings.Repeat("e", 64),
			},
		}

		return nil
	}); err != nil {
		t.Fatalf("seed pending update: %v", err)
	}

	for _, pluginDir := range []string{
		filepath.Join(cfg.UserPluginsDir, "alpha-page"),
		filepath.Join(cfg.StagingDir, "gamma-exec"),
		filepath.Join(cfg.StagingDir, installStageName("kappa-static", strings.Repeat("d", 64))),
	} {
		if err := os.MkdirAll(pluginDir, 0o755); err != nil {
			t.Fatalf("create golden plugin directory: %v", err)
		}

		if err := os.WriteFile(filepath.Join(pluginDir, "mndw.lock.json"), []byte(`{"lockVersion":1,"sdkVersion":"1.4.0","sharedDependencies":{"rxjs":"7.8.2"}}`), 0o644); err != nil {
			t.Fatalf("write golden plugin lock: %v", err)
		}
	}

	if err := os.WriteFile(filepath.Join(cfg.UserPluginsDir, "alpha-page", "index.css"), []byte("body{}"), 0o644); err != nil {
		t.Fatalf("write golden plugin stylesheet: %v", err)
	}

	if err := os.MkdirAll(filepath.Join(cfg.StagingDir, updateStageName("beta-service", updateDigest)), 0o755); err != nil {
		t.Fatalf("create staged update directory: %v", err)
	}

	if err := os.MkdirAll(filepath.Join(cfg.StagingDir, updateStageName("alpha-page", alphaUpdateDigest)), 0o755); err != nil {
		t.Fatalf("create staged page update directory: %v", err)
	}

	if err := os.MkdirAll(filepath.Join(cfg.StagingDir, updateStageName("theta-yanked", thetaUpdateDigest)), 0o755); err != nil {
		t.Fatalf("create staged plain update directory: %v", err)
	}

	// alpha-page's names: a nested and a flat catalog, one locale without a description or removal note.
	alphaDir := filepath.Join(cfg.UserPluginsDir, "alpha-page")

	writeCatalog(t, alphaDir, "en", `{"manifest":{"label":"Alpha","description":"The alpha page.","removalNote":"Remove the saved server in the router interface."}}`)
	writeCatalog(t, alphaDir, "ru", `{"manifest.label":"Альфа"}`)

	writeBuiltinFixture(t, cfg, "zeta-builtin")
	writeBuiltinFixture(t, cfg, "temperature-widget")

	if err := store.SetCapabilityGrant("delta-rci", "persistent-rci-session:read", true); err != nil {
		t.Fatalf("grant: %v", err)
	}

	for _, tc := range []struct{ path, fixture string }{
		{"/api/mgmt/list", "list.json"},
	} {
		resp, err := http.Get(srv.URL + tc.path)
		if err != nil {
			t.Fatalf("GET %s: %v", tc.path, err)
		}

		assertWireGolden(t, tc.fixture, readBody(t, resp, http.StatusOK))
	}

	resp := postCapability(t, srv, "delta-rci", "persistent-rci-session:write", true)

	assertWireGolden(t, "capability-entry.json", readBody(t, resp, http.StatusOK))
}

var jsonMarshalerType = reflect.TypeFor[json.Marshaler]()

// isWireLeaf reports whether t encodes as a JSON scalar or opaque value (time.Time
// and other json.Marshaler structs included), i.e. has no field names of its own.
func isWireLeaf(t reflect.Type) bool {
	switch t.Kind() {
	case reflect.Struct:
		return t.Implements(jsonMarshalerType) || reflect.PointerTo(t).Implements(jsonMarshalerType)
	case reflect.Map, reflect.Slice, reflect.Array, reflect.Pointer:
		return false
	default:
		return true
	}
}

// wireFieldName returns the JSON name of an encoded struct field, or "" when the
// field is not encoded. Embedded structs without a tag return "" and are flattened
// by the callers.
func wireFieldName(field reflect.StructField) string {
	if !field.IsExported() && !field.Anonymous {
		return ""
	}

	name, _, _ := strings.Cut(field.Tag.Get("json"), ",")

	if name == "-" || (name == "" && field.Anonymous) {
		return ""
	}

	if name == "" {
		return field.Name
	}

	return name
}

func joinWirePath(prefix, name string) string {
	if prefix == "" {
		return name
	}

	return prefix + "." + name
}

// declareWirePaths records every JSON path t can encode. Map values are "*". Ancestor tracking limits recursive wire
// types such as pendingUpdate.entry to one projection.
func declareWirePaths(t reflect.Type, prefix string, out map[string]bool) {
	declareWirePathsWithAncestors(t, prefix, out, make(map[reflect.Type]bool))
}

func declareWirePathsWithAncestors(t reflect.Type, prefix string, out map[string]bool, ancestors map[reflect.Type]bool) {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}

	if isWireLeaf(t) {
		return
	}

	if ancestors[t] {
		return
	}

	ancestors[t] = true

	defer delete(ancestors, t)

	switch t.Kind() {
	case reflect.Slice, reflect.Array:
		declareWirePathsWithAncestors(t.Elem(), prefix, out, ancestors)
	case reflect.Map:
		declareWirePathsWithAncestors(t.Elem(), prefix+".*", out, ancestors)
	case reflect.Struct:
		for i := range t.NumField() {
			field := t.Field(i)

			if field.Anonymous && field.Tag.Get("json") == "" {
				declareWirePathsWithAncestors(field.Type, prefix, out, ancestors)

				continue
			}

			name := wireFieldName(field)

			if name == "" {
				continue
			}

			path := joinWirePath(prefix, name)
			out[path] = true

			declareWirePathsWithAncestors(field.Type, path, out, ancestors)
		}
	}
}

// coverWirePaths records every JSON path of t that is present in value (decoded JSON).
func coverWirePaths(t reflect.Type, value any, prefix string, out map[string]bool) {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}

	if isWireLeaf(t) {
		return
	}

	switch t.Kind() {
	case reflect.Slice, reflect.Array:
		items, _ := value.([]any)

		for _, item := range items {
			coverWirePaths(t.Elem(), item, prefix, out)
		}
	case reflect.Map:
		object, _ := value.(map[string]any)

		for _, item := range object {
			coverWirePaths(t.Elem(), item, prefix+".*", out)
		}
	case reflect.Struct:
		object, _ := value.(map[string]any)

		for i := range t.NumField() {
			field := t.Field(i)

			if field.Anonymous && field.Tag.Get("json") == "" {
				coverWirePaths(field.Type, value, prefix, out)

				continue
			}

			name := wireFieldName(field)
			item, ok := object[name]

			if name == "" || !ok {
				continue
			}

			path := joinWirePath(prefix, name)
			out[path] = true

			coverWirePaths(field.Type, item, path, out)
		}
	}
}

// TestWireGoldensCoverEveryListEntryField fails when ListEntry (or a nested wire type)
// gains a JSON field that no golden exercises — typically a new omitempty field no
// seed sets. Seed a plugin that produces it, rerun -update, and the host's lossless
// decode test then forces the Zod schema to model it.
func TestWireGoldensCoverEveryListEntryField(t *testing.T) {
	entryType := reflect.TypeFor[ListEntry]()
	declared := make(map[string]bool)
	covered := make(map[string]bool)

	declareWirePaths(entryType, "", declared)

	for _, name := range []string{"list.json"} {
		var body struct {
			Plugins []any `json:"plugins"`
		}

		if err := json.Unmarshal(readWireFixture(t, name), &body); err != nil {
			t.Fatalf("decode %s: %v", name, err)
		}

		for _, entry := range body.Plugins {
			coverWirePaths(entryType, entry, "", covered)
		}
	}

	refusedType := reflect.TypeFor[RefusedEntry]()
	declaredRefused := make(map[string]bool)
	coveredRefused := make(map[string]bool)

	declareWirePaths(refusedType, "", declaredRefused)

	var listBody struct {
		Refused []any `json:"refused"`
	}

	if err := json.Unmarshal(readWireFixture(t, "list.json"), &listBody); err != nil {
		t.Fatalf("decode list.json: %v", err)
	}

	for _, entry := range listBody.Refused {
		coverWirePaths(refusedType, entry, "", coveredRefused)
	}

	for path := range declaredRefused {
		if !coveredRefused[path] {
			t.Errorf("RefusedEntry wire field %q never exercised by the list.json golden", path)
		}
	}

	var capabilityEntry any

	if err := json.Unmarshal(readWireFixture(t, "capability-entry.json"), &capabilityEntry); err != nil {
		t.Fatalf("decode capability-entry.json: %v", err)
	}

	coverWirePaths(entryType, capabilityEntry, "", covered)

	missing := make([]string, 0)

	for path := range declared {
		if !covered[path] {
			missing = append(missing, path)
		}
	}

	slices.Sort(missing)

	if len(missing) > 0 {
		t.Fatalf("ListEntry wire fields never exercised by contracts/mgmt/fixtures goldens: %v\n"+
			"seed a plugin in TestWireGoldenFixtures that produces them, then rerun with -update", missing)
	}
}

// declaredStringConsts parses the non-test Go files in dir and returns the values of
// every constant declared with an explicit typeName type, e.g. `X ServiceState = "x"`.
// Parsing (not a hand-kept list) means a newly added constant fails the parity test.
func declaredStringConsts(t *testing.T, dir, typeName string) []string {
	t.Helper()

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read %s: %v", dir, err)
	}

	fset := token.NewFileSet()
	values := make([]string, 0)

	for _, entry := range entries {
		name := entry.Name()

		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}

		file, err := parser.ParseFile(fset, filepath.Join(dir, name), nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}

		for _, decl := range file.Decls {
			gen, ok := decl.(*ast.GenDecl)

			if !ok || gen.Tok != token.CONST {
				continue
			}

			for _, spec := range gen.Specs {
				valueSpec, ok := spec.(*ast.ValueSpec)

				if !ok {
					continue
				}

				ident, ok := valueSpec.Type.(*ast.Ident)

				if !ok || ident.Name != typeName {
					continue
				}

				for _, value := range valueSpec.Values {
					literal, ok := value.(*ast.BasicLit)

					if !ok || literal.Kind != token.STRING {
						t.Fatalf("%s constant in %s/%s must be a string literal", typeName, dir, name)
					}

					unquoted, err := strconv.Unquote(literal.Value)
					if err != nil {
						t.Fatalf("unquote %s: %v", literal.Value, err)
					}

					values = append(values, unquoted)
				}
			}
		}
	}

	if len(values) == 0 {
		t.Fatalf("no %s constants found in %s; did the type move?", typeName, dir)
	}

	slices.Sort(values)

	return values
}

func sortedCopy(values []string) []string {
	out := slices.Clone(values)

	slices.Sort(out)

	return out
}

func TestWireEnumsMatchContract(t *testing.T) {
	var enums struct {
		Source                        []string `json:"source"`
		Approval                      []string `json:"approval"`
		RuntimeState                  []string `json:"runtimeState"`
		RuntimeReason                 []string `json:"runtimeReason"`
		ActivationBlockerReason       []string `json:"activationBlockerReason"`
		ActivationBlockerPrerequisite []string `json:"activationBlockerPrerequisite"`
		ReviewReason                  []string `json:"reviewReason"`
		RefusedReason                 []string `json:"refusedReason"`
		ErrorCodes                    []string `json:"errorCodes"`
	}

	if err := json.Unmarshal(readWireFixture(t, "enums.json"), &enums); err != nil {
		t.Fatalf("decode enums.json: %v", err)
	}

	for _, tc := range []struct {
		dir, typeName string
		contract      []string
	}{
		{filepath.Join("..", "state"), "Source", enums.Source},
		{filepath.Join("..", "state"), "Approval", enums.Approval},
		{filepath.Join("..", "backend"), "BackendState", enums.RuntimeState},
		{filepath.Join("..", "backend"), "BackendStateReason", enums.RuntimeReason},
		{filepath.Join("..", "backend"), "BlockerReason", enums.ActivationBlockerReason},
		{filepath.Join("..", "backend"), "BlockerPrerequisite", enums.ActivationBlockerPrerequisite},
		{".", "reviewReason", enums.ReviewReason},
		{".", "refusedReason", enums.RefusedReason},
	} {
		declared := declaredStringConsts(t, tc.dir, tc.typeName)

		if !slices.Equal(declared, sortedCopy(tc.contract)) {
			t.Fatalf("%s constants %v differ from contracts/mgmt/fixtures/enums.json %v", tc.typeName, declared, tc.contract)
		}
	}

	if !slices.Contains(enums.ErrorCodes, httpx.CodeStorageFull) {
		t.Fatalf("errorCodes %v do not include %s", enums.ErrorCodes, httpx.CodeStorageFull)
	}
}
