package registry

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

func newRegistry(t *testing.T) (*Registry, *state.Store, string, string) {
	t.Helper()

	root := t.TempDir()
	userDir := filepath.Join(root, "user-plugins")
	builtinDir := filepath.Join(root, "builtin")
	store, err := state.Open(filepath.Join(root, "data", "state.json"))
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}

	return New(store, userDir, builtinDir), store, userDir, builtinDir
}

func TestResolveUserPlugin(t *testing.T) {
	reg, store, userDir, _ := newRegistry(t)
	m := `{"manifestVersion":1,"name":"svc","version":"1.0.0","type":"widget","label":"W","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"exec","routes":[{"id":"status","transport":"http","method":"GET","path":"status","access":"public","command":"backend/status.sh"}]}}`

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"] = &state.Plugin{Name: "svc", Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true, Manifest: json.RawMessage(m)}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	p, ok := reg.Resolve("svc")

	if !ok {
		t.Fatal("expected to resolve svc")
	}

	if p.Dir != filepath.Join(userDir, "svc") {
		t.Errorf("dir = %q", p.Dir)
	}

	if p.Source != state.SourceUpload || p.Approval != state.ApprovalApproved || !p.Enabled {
		t.Errorf("unexpected state: %+v", p)
	}
}

func TestResolveRemovalPendingPluginForcesDisabled(t *testing.T) {
	reg, store, _, _ := newRegistry(t)
	manifestJSON := `{"manifestVersion":1,"name":"svc","version":"1.0.0","type":"widget","label":"W","entry":"index.js","size":{"w":4,"h":3}}`

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["svc"] = &state.Plugin{
			Name:           "svc",
			Source:         state.SourceUpload,
			Approval:       state.ApprovalApproved,
			Enabled:        true,
			RemovalPending: true,
			Manifest:       json.RawMessage(manifestJSON),
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	plugin, ok := reg.Resolve("svc")

	if !ok {
		t.Fatal("expected to resolve removal-pending plugin")
	}

	if !plugin.RemovalPending || plugin.Enabled {
		t.Fatalf("resolved plugin = %+v, want removal pending and disabled", plugin)
	}
}

func TestResolveUserPluginNonLocalDirFallsBack(t *testing.T) {
	reg, store, userDir, _ := newRegistry(t)
	m := `{"manifestVersion":1,"name":"svc","version":"1.0.0","type":"widget","label":"W","entry":"index.js","size":{"w":4,"h":3}}`

	for _, test := range []struct {
		name      string
		activeDir string
	}{
		{name: "legacy absolute", activeDir: "/opt/share/www/mndw/user-plugins/svc"},
		{name: "parent traversal", activeDir: filepath.Join(userDir, "..", "outside")},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := store.Mutate(func(st *state.State) error {
				st.Plugins["svc"] = &state.Plugin{
					Name:             "svc",
					Source:           state.SourceUpload,
					Approval:         state.ApprovalApproved,
					Enabled:          true,
					Manifest:         json.RawMessage(m),
					ActiveVersionDir: test.activeDir,
				}

				return nil
			}); err != nil {
				t.Fatal(err)
			}

			plugin, ok := reg.Resolve("svc")

			if !ok {
				t.Fatal("expected to resolve svc")
			}

			if got, want := plugin.Dir, filepath.Join(userDir, "svc"); got != want {
				t.Fatalf("dir = %q, want %q", got, want)
			}
		})
	}
}

func TestPluginDirAcceptsInstalledActiveDirectory(t *testing.T) {
	userDir := filepath.Join(t.TempDir(), "user-plugins")
	activeDir := filepath.Join(userDir, "svc")

	if got := pluginDir(userDir, &state.Plugin{Name: "svc", ActiveVersionDir: activeDir}); got != activeDir {
		t.Errorf("pluginDir(%q) = %q, want active directory", activeDir, got)
	}
}

func TestResolveBuiltin(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)
	dir := filepath.Join(builtinDir, "core")

	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	m := `{"manifestVersion":1,"name":"core","version":"2.0.0","type":"page","label":"C","entry":"index.js","route":"/core","size":{}}`

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(m), 0o644); err != nil {
		t.Fatal(err)
	}

	p, ok := reg.Resolve("core")

	if !ok {
		t.Fatal("expected to resolve builtin core")
	}

	if p.Source != state.SourceBuiltin || p.Approval != state.ApprovalApproved || !p.Enabled {
		t.Errorf("builtin should be approved+enabled, got %+v", p)
	}

	if p.Dir != dir {
		t.Errorf("dir = %q, want %q", p.Dir, dir)
	}

	if want := `{"manifestVersion":1,"name":"core","version":"2.0.0","type":"page","label":"C","entry":"index.js","route":"/core"}`; string(p.ManifestJSON) != want {
		t.Errorf("canonical manifest JSON = %s, want %s", p.ManifestJSON, want)
	}
}

func TestResolveDisabledBuiltinUsesShippedManifestAndDirectory(t *testing.T) {
	reg, store, userDir, builtinDir := newRegistry(t)
	dir := filepath.Join(builtinDir, "core")

	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	shippedManifest := `{"manifestVersion":1,"name":"core","version":"2.0.0","type":"page","label":"Current","entry":"index.js","route":"/core"}`

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(shippedManifest), 0o644); err != nil {
		t.Fatal(err)
	}

	staleManifest := `{"manifestVersion":1,"name":"core","version":"1.0.0","type":"page","label":"Old","entry":"index.js","route":"/core"}`

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["core"] = &state.Plugin{
			Name: "core", Source: state.SourceBuiltin, Approval: state.ApprovalApproved,
			Enabled: false, Manifest: json.RawMessage(staleManifest),
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	plugin, ok := reg.Resolve("core")

	if !ok {
		t.Fatal("expected disabled builtin to resolve for list and gates")
	}

	if plugin.Enabled || plugin.Source != state.SourceBuiltin {
		t.Fatalf("resolved state = %+v, want disabled builtin", plugin)
	}

	if plugin.Dir != dir || plugin.Dir == filepath.Join(userDir, "core") {
		t.Fatalf("resolved dir = %q, want shipped builtin dir %q", plugin.Dir, dir)
	}

	if got := plugin.Manifest.Version; got != "2.0.0" {
		t.Fatalf("resolved version = %q, want current shipped version", got)
	}
}

func TestListBuiltinsProjectsPersistedEnabledState(t *testing.T) {
	reg, store, _, builtinDir := newRegistry(t)
	dir := filepath.Join(builtinDir, "core")

	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	manifestJSON := `{"manifestVersion":1,"name":"core","version":"1.0.0","type":"widget","label":"Core","entry":"index.js","size":{"w":4,"h":3}}`

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(manifestJSON), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["core"] = &state.Plugin{
			Name: "core", Source: state.SourceBuiltin, Approval: state.ApprovalApproved,
			Enabled: false, Manifest: json.RawMessage(manifestJSON),
		}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	plugins, err := reg.ListBuiltins()
	if err != nil {
		t.Fatal(err)
	}

	if len(plugins) != 1 || plugins[0].Enabled {
		t.Fatalf("builtins = %+v, want one disabled builtin", plugins)
	}
}

func TestListBuiltinsIgnoresRenamedOldDirectory(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)

	writeRegistryBuiltin(t, builtinDir, "cpu-temp-widget", registryVersionManifest("cpu-temp-widget", "0.1.5"))
	writeRegistryBuiltin(t, builtinDir, "temperature-widget", registryVersionManifest("temperature-widget", "0.2.0"))

	plugins, err := reg.ListBuiltins()
	if err != nil {
		t.Fatalf("ListBuiltins: %v", err)
	}

	if len(plugins) != 1 || plugins[0].Name != "temperature-widget" {
		t.Fatalf("builtins = %+v, want only temperature-widget", plugins)
	}

	if _, ok := reg.Resolve("cpu-temp-widget"); ok {
		t.Fatal("resolved stale renamed builtin directory")
	}

	if _, ok := reg.Resolve("temperature-widget"); !ok {
		t.Fatal("did not resolve current renamed builtin")
	}
}

func TestResolveUnknown(t *testing.T) {
	reg, _, _, _ := newRegistry(t)

	if _, ok := reg.Resolve("nope"); ok {
		t.Errorf("expected miss for unknown plugin")
	}
}

func TestResolveRejectsAliasedBuiltinNames(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)

	writeRegistryBuiltin(t, builtinDir, "core", registryPageManifest("core"))
	writeRegistryBuiltin(t, builtinDir, "alias", registryVersionManifest("core", "1.0.0"))

	for _, name := range []string{"x/../core", "../core", "core/", "alias"} {
		for range 2 {
			if _, ok := reg.Resolve(name); ok {
				t.Errorf("Resolve(%q) resolved through an alias", name)
			}
		}
	}
}

func TestListBuiltins(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)

	for _, name := range []string{"alpha", "beta"} {
		dir := filepath.Join(builtinDir, name)

		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}

		m := fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"widget","label":"W","entry":"index.js","size":{"w":4,"h":3}}`, name)

		if name == "alpha" {
			m = `{"manifestVersion":1,"name":"alpha","version":"1.0.0","type":"widget","label":"W","entry":"index.js","size":{"w":4,"h":3},"route":"/ignored","backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"health","transport":"http","method":"get","path":"health"}]}}`
		}

		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(m), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	plugins, err := reg.ListBuiltins()
	if err != nil {
		t.Fatal(err)
	}

	if len(plugins) != 2 {
		t.Fatalf("expected 2 builtins, got %d", len(plugins))
	}

	names := make(map[string]bool)

	for _, p := range plugins {
		names[p.Name] = true

		if p.Source != state.SourceBuiltin || p.Approval != state.ApprovalApproved || !p.Enabled {
			t.Errorf("builtin %s has wrong state: source=%s approval=%s enabled=%v", p.Name, p.Source, p.Approval, p.Enabled)
		}

		if p.Name == "alpha" {
			want := `{"manifestVersion":1,"name":"alpha","version":"1.0.0","type":"widget","label":"W","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"service","protocolVersion":1,"command":"backend/server","routes":[{"id":"health","transport":"http","method":"GET","path":"health","access":"session"}]}}`

			if string(p.ManifestJSON) != want {
				t.Errorf("canonical manifest JSON = %s, want %s", p.ManifestJSON, want)
			}
		}
	}

	if !names["alpha"] || !names["beta"] {
		t.Errorf("expected alpha and beta, got %v", names)
	}
}

func TestListBuiltinsIncludesDirectorySymlink(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)

	if err := os.MkdirAll(builtinDir, 0o755); err != nil {
		t.Fatal(err)
	}

	sourceDir := filepath.Join(t.TempDir(), "clients-widget")

	if err := os.MkdirAll(sourceDir, 0o755); err != nil {
		t.Fatal(err)
	}

	manifest := `{"manifestVersion":1,"name":"clients-widget","version":"1.0.0","type":"widget","label":"Clients","entry":"index.js","size":{"w":4,"h":3}}`

	if err := os.WriteFile(filepath.Join(sourceDir, "manifest.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}

	linkPath := filepath.Join(builtinDir, "clients-widget")

	if err := os.Symlink(sourceDir, linkPath); err != nil {
		t.Fatal(err)
	}

	plugins, err := reg.ListBuiltins()
	if err != nil {
		t.Fatal(err)
	}

	if len(plugins) != 1 {
		t.Fatalf("expected 1 builtin, got %d", len(plugins))
	}

	if plugins[0].Name != "clients-widget" || plugins[0].Dir != linkPath {
		t.Errorf("unexpected symlinked builtin: %+v", plugins[0])
	}
}

func TestListBuiltinsSkipsInvalidManifest(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)

	goodDir := filepath.Join(builtinDir, "good")

	if err := os.MkdirAll(goodDir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(goodDir, "manifest.json"), []byte(`{"manifestVersion":1,"name":"good","version":"1.0.0","type":"widget","label":"W","entry":"index.js","size":{"w":4,"h":3}}`), 0o644); err != nil {
		t.Fatal(err)
	}

	badDir := filepath.Join(builtinDir, "bad")

	if err := os.MkdirAll(badDir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(badDir, "manifest.json"), []byte(`not json`), 0o644); err != nil {
		t.Fatal(err)
	}

	plugins, err := reg.ListBuiltins()
	if err != nil {
		t.Fatal(err)
	}

	if len(plugins) != 1 {
		t.Fatalf("expected 1 builtin (bad skipped), got %d", len(plugins))
	}

	if plugins[0].Name != "good" {
		t.Errorf("expected good, got %s", plugins[0].Name)
	}
}

func TestResolveTamperedManifestIsMiss(t *testing.T) {
	reg, store, _, _ := newRegistry(t)

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["bad"] = &state.Plugin{Name: "bad", Source: state.SourceUpload, Approval: state.ApprovalApproved, Enabled: true, Manifest: json.RawMessage(`{"name":"bad"}`)}

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if _, ok := reg.Resolve("bad"); ok {
		t.Errorf("a state entry with an invalid manifest must not resolve")
	}
}

func TestResolveReloadsUserManifestAfterStoreMutation(t *testing.T) {
	reg, store, _, _ := newRegistry(t)

	setUserManifest(t, store, "svc", registryVersionManifest("svc", "1.0.0"))

	if got := resolvedVersion(t, reg, "svc"); got != "1.0.0" {
		t.Fatalf("version before mutation = %q, want 1.0.0", got)
	}

	setUserManifest(t, store, "svc", registryVersionManifest("svc", "2.0.0"))

	if got := resolvedVersion(t, reg, "svc"); got != "2.0.0" {
		t.Fatalf("version after mutation = %q, want 2.0.0", got)
	}
}

func TestResolveNeverCachesInvalidStoredManifest(t *testing.T) {
	reg, store, _, _ := newRegistry(t)

	setUserManifest(t, store, "bad", registryVersionManifest("bad", "1.0.0"))

	if _, ok := reg.Resolve("bad"); !ok {
		t.Fatal("expected the valid stored manifest to resolve")
	}

	setUserManifest(t, store, "bad", `{"name":"bad"}`)

	for range 2 {
		if _, ok := reg.Resolve("bad"); ok {
			t.Fatal("a stored manifest that stopped validating resolved from the cache")
		}
	}
}

func TestResolveReloadsBuiltinManifestWhenFileChanges(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)
	path := filepath.Join(builtinDir, "core", "manifest.json")

	writeRegistryBuiltin(t, builtinDir, "core", registryVersionManifest("core", "1.0.0"))

	if got := resolvedVersion(t, reg, "core"); got != "1.0.0" {
		t.Fatalf("version before rewrite = %q, want 1.0.0", got)
	}

	writeRegistryBuiltin(t, builtinDir, "core", registryVersionManifest("core", "2.0.0"))
	touchBuiltin(t, builtinDir, "core")

	if got := resolvedVersion(t, reg, "core"); got != "2.0.0" {
		t.Fatalf("version after rewrite = %q, want 2.0.0", got)
	}

	writeRegistryBuiltin(t, builtinDir, "core", `{"name":"core"}`)
	touchBuiltin(t, builtinDir, "core")

	if _, ok := reg.Resolve("core"); ok {
		t.Fatal("an invalid builtin manifest served the previous cached entry")
	}

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	if _, ok := reg.Resolve("core"); ok {
		t.Fatal("a removed builtin manifest served the previous cached entry")
	}
}

func TestResolveReloadsBuiltinAfterAtomicReplacementWithSameMtimeAndSize(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)

	writeRegistryBuiltin(t, builtinDir, "core", registryVersionManifest("core", "1.0.0"))

	path := filepath.Join(builtinDir, "core", "manifest.json")

	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	if _, ok := fileIdentityOf(before); !ok {
		t.Skip("file identity is not available on this platform")
	}

	if got := resolvedVersion(t, reg, "core"); got != "1.0.0" {
		t.Fatalf("version before replacement = %q, want 1.0.0", got)
	}

	replacement := filepath.Join(builtinDir, "core", "replacement.json")

	if err := os.WriteFile(replacement, []byte(registryVersionManifest("core", "2.0.0")), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.Chtimes(replacement, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}

	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}

	if got := resolvedVersion(t, reg, "core"); got != "2.0.0" {
		t.Fatalf("version after same-metadata replacement = %q, want 2.0.0", got)
	}
}

func TestResolveConcurrentCallersShareValidatedManifests(t *testing.T) {
	reg, store, _, builtinDir := newRegistry(t)

	setUserManifest(t, store, "svc", registryBackendManifest("svc", false))
	writeRegistryBuiltin(t, builtinDir, "core", registryPageManifest("core"))

	const callers = 8

	start := make(chan struct{})
	results := make(chan error, callers)

	var wg sync.WaitGroup

	for range callers {
		wg.Add(1)

		go func() {
			defer wg.Done()

			<-start

			for range 10 {
				userPlugin, ok := reg.Resolve("svc")

				if !ok || userPlugin.Manifest.Backend.Kind != manifest.BackendKindExec {
					results <- fmt.Errorf("user plugin resolve = (%+v, %v)", userPlugin, ok)

					return
				}

				builtinPlugin, ok := reg.Resolve("core")

				if !ok || builtinPlugin.Manifest.Version != "1.0.0" {
					results <- fmt.Errorf("builtin plugin resolve = (%+v, %v)", builtinPlugin, ok)

					return
				}
			}

			results <- nil
		}()
	}

	close(start)
	wg.Wait()
	close(results)

	for err := range results {
		if err != nil {
			t.Error(err)
		}
	}
}

func TestBackendServable(t *testing.T) {
	approvedEnabled := &Plugin{Approval: state.ApprovalApproved, Enabled: true}

	if err := approvedEnabled.BackendServable(); err != nil {
		t.Fatalf("approved+enabled should serve, got %v", err)
	}

	notApproved := &Plugin{Approval: state.ApprovalPending, Enabled: true}

	if err := notApproved.BackendServable(); err == nil || err.Status != http.StatusForbidden || err.Code != httpx.CodeNotApproved {
		t.Fatalf("pending plugin should be forbidden/not-approved, got %v", err)
	}

	disabled := &Plugin{Approval: state.ApprovalApproved, Enabled: false}

	if err := disabled.BackendServable(); err == nil || err.Status != http.StatusForbidden || err.Code != httpx.CodeDisabled {
		t.Fatalf("disabled plugin should be forbidden/disabled, got %v", err)
	}
}

func TestResolveApplyingExecBackendBlocksTraffic(t *testing.T) {
	reg, store, _, _ := newRegistry(t)

	if err := store.Mutate(func(st *state.State) error {
		record := registryStatePlugin("exec-recovery", state.ApprovalApproved, true,
			registryBackendManifest("exec-recovery", false))
		record.PendingUpdate = &state.PendingUpdate{Phase: state.PendingUpdatePhaseApplying}
		st.Plugins[record.Name] = record

		return nil
	}); err != nil {
		t.Fatalf("seed applying exec plugin: %v", err)
	}

	plugin, ok := reg.Resolve("exec-recovery")

	if !ok || plugin.Manifest.Backend.Kind != manifest.BackendKindExec {
		t.Fatalf("resolved applying exec plugin = %+v, %t", plugin, ok)
	}

	apiErr := plugin.BackendServable()

	if apiErr == nil || apiErr.Status != http.StatusServiceUnavailable || apiErr.Code != httpx.CodeBackendBlocked ||
		apiErr.Message != "plugin update recovery failed; delete the plugin to restore availability" {
		t.Fatalf("applying exec backend servability error = %v, want blocked recovery failure", apiErr)
	}
}

func TestAllBackendPluginsMergesActiveUsersAndBuiltins(t *testing.T) {
	reg, store, _, builtinDir := newRegistry(t)

	writeRegistryBuiltin(t, builtinDir, "builtin-backend", registryBackendManifest("builtin-backend", false))

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["user-backend"] = registryStatePlugin("user-backend", state.ApprovalApproved, true, registryBackendManifest("user-backend", false))

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	plugins := reg.AllBackendPlugins()

	if len(plugins) != 2 {
		t.Fatalf("backend plugins = %d, want 2", len(plugins))
	}

	if got := plugins[0].Name; got != "user-backend" {
		t.Errorf("first backend plugin = %q, want user-backend", got)
	}

	if got := plugins[1].Name; got != "builtin-backend" {
		t.Errorf("second backend plugin = %q, want builtin-backend", got)
	}
}

func TestAllBackendPluginsReservesPendingAndDisabledNames(t *testing.T) {
	for _, testCase := range []struct {
		name     string
		approval state.Approval
		enabled  bool
	}{
		{name: "pending", approval: state.ApprovalPending, enabled: false},
		{name: "disabled", approval: state.ApprovalApproved, enabled: false},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			reg, store, _, builtinDir := newRegistry(t)

			writeRegistryBuiltin(t, builtinDir, "collision", registryBackendManifest("collision", false))

			if err := store.Mutate(func(st *state.State) error {
				st.Plugins["collision"] = registryStatePlugin("collision", testCase.approval, testCase.enabled, registryBackendManifest("collision", false))

				return nil
			}); err != nil {
				t.Fatal(err)
			}

			if plugins := reg.AllBackendPlugins(); len(plugins) != 0 {
				t.Fatalf("backend plugins = %#v, want no collision builtin", plugins)
			}
		})
	}
}

func TestAllBackendPluginsSkipsInvalidAndNonBackendPlugins(t *testing.T) {
	reg, store, _, builtinDir := newRegistry(t)

	writeRegistryBuiltin(t, builtinDir, "builtin-page", registryPageManifest("builtin-page"))

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["invalid"] = registryStatePlugin("invalid", state.ApprovalApproved, true, `{"name":"invalid"}`)
		st.Plugins["page"] = registryStatePlugin("page", state.ApprovalApproved, true, registryPageManifest("page"))
		st.Plugins["pending"] = registryStatePlugin("pending", state.ApprovalPending, false, registryBackendManifest("pending", false))

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if plugins := reg.AllBackendPlugins(); len(plugins) != 0 {
		t.Fatalf("backend plugins = %#v, want none", plugins)
	}
}

// The reconcile list keeps every approved backend plugin, a disabled or removal-pending one included, because the
// backend runtime reads a plugin missing from it as removed. AllBackendPlugins keeps only the active ones.
func TestReconcileBackendPluginsKeepsDisabledAndRemovalPendingPlugins(t *testing.T) {
	reg, store, _, builtinDir := newRegistry(t)

	writeRegistryBuiltin(t, builtinDir, "builtin-enabled", registryBackendManifest("builtin-enabled", false))
	writeRegistryBuiltin(t, builtinDir, "builtin-disabled", registryBackendManifest("builtin-disabled", false))
	writeRegistryBuiltin(t, builtinDir, "builtin-page", registryPageManifest("builtin-page"))
	writeRegistryBuiltin(t, builtinDir, "shadowed", registryBackendManifest("shadowed", false))

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins["user-enabled"] = registryStatePlugin("user-enabled", state.ApprovalApproved, true, registryBackendManifest("user-enabled", false))
		st.Plugins["user-disabled"] = registryStatePlugin("user-disabled", state.ApprovalApproved, false, registryBackendManifest("user-disabled", false))
		st.Plugins["user-removing"] = registryStatePlugin("user-removing", state.ApprovalApproved, false, registryBackendManifest("user-removing", false))
		st.Plugins["user-removing"].RemovalPending = true
		st.Plugins["user-recovery-failed"] = registryStatePlugin("user-recovery-failed", state.ApprovalApproved, true, registryBackendManifest("user-recovery-failed", false))
		st.Plugins["user-recovery-failed"].PendingUpdate = &state.PendingUpdate{Phase: state.PendingUpdatePhaseApplying}
		st.Plugins["user-pending"] = registryStatePlugin("user-pending", state.ApprovalPending, false, registryBackendManifest("user-pending", false))
		st.Plugins["user-page"] = registryStatePlugin("user-page", state.ApprovalApproved, false, registryPageManifest("user-page"))
		st.Plugins["user-invalid"] = registryStatePlugin("user-invalid", state.ApprovalApproved, false, `{"name":"user-invalid"}`)
		st.Plugins["builtin-disabled"] = &state.Plugin{
			Name: "builtin-disabled", Source: state.SourceBuiltin, Approval: state.ApprovalApproved, Enabled: false,
			Manifest: json.RawMessage(registryBackendManifest("builtin-disabled", false)),
		}
		// A disabled user plugin keeps its name reserved: the same-name builtin is not listed in its place.
		st.Plugins["shadowed"] = registryStatePlugin("shadowed", state.ApprovalApproved, false, registryBackendManifest("shadowed", false))

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	type entry struct {
		name                    string
		source                  state.Source
		enabled, removalPending bool
	}

	project := func(plugins []*Plugin) []entry {
		entries := make([]entry, 0, len(plugins))

		for _, plugin := range plugins {
			entries = append(entries, entry{plugin.Name, plugin.Source, plugin.Enabled, plugin.RemovalPending})
		}

		return entries
	}

	wantReconcile := []entry{
		{"builtin-disabled", state.SourceBuiltin, false, false},
		{"shadowed", state.SourceUpload, false, false},
		{"user-disabled", state.SourceUpload, false, false},
		{"user-enabled", state.SourceUpload, true, false},
		{"user-recovery-failed", state.SourceUpload, false, false},
		{"user-removing", state.SourceUpload, false, true},
		{"builtin-enabled", state.SourceBuiltin, true, false},
	}

	if got := project(reg.ReconcileBackendPlugins()); !slices.Equal(got, wantReconcile) {
		t.Errorf("ReconcileBackendPlugins = %+v, want %+v", got, wantReconcile)
	}

	wantActive := []entry{
		{"user-enabled", state.SourceUpload, true, false},
		{"builtin-enabled", state.SourceBuiltin, true, false},
	}

	if got := project(reg.AllBackendPlugins()); !slices.Equal(got, wantActive) {
		t.Errorf("AllBackendPlugins = %+v, want %+v", got, wantActive)
	}
}

func TestListBuiltinsReportsUnreadableDirectory(t *testing.T) {
	reg, _, _, _ := newRegistry(t)
	file := filepath.Join(t.TempDir(), "builtin-file")

	if err := os.WriteFile(file, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}

	reg.builtinDir = file

	if _, err := reg.ListBuiltins(); err == nil {
		t.Fatal("ListBuiltins succeeded for regular file")
	}
}

func TestListBuiltinsLogsInvalidManifest(t *testing.T) {
	reg, _, _, builtinDir := newRegistry(t)
	var logs bytes.Buffer
	reg = NewWithLogger(reg.store, reg.userDir, reg.builtinDir, slog.New(slog.NewTextHandler(&logs, nil)))
	badDir := filepath.Join(builtinDir, "bad")

	if err := os.MkdirAll(badDir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(badDir, "manifest.json"), []byte("not json"), 0o644); err != nil {
		t.Fatal(err)
	}

	if _, err := reg.ListBuiltins(); err != nil {
		t.Fatal(err)
	}

	if !bytes.Contains(logs.Bytes(), []byte("builtin plugin has invalid manifest, skipping")) {
		t.Fatalf("invalid-manifest warning missing: %s", logs.String())
	}
}

func writeRegistryBuiltin(t *testing.T, builtinDir, name, manifest string) {
	t.Helper()

	dir := filepath.Join(builtinDir, name)

	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(manifest), 0o644); err != nil {
		t.Fatal(err)
	}
}

// touchBuiltin moves the manifest's modification time forward so the test does
// not depend on the filesystem clock advancing between two writes.
func touchBuiltin(t *testing.T, builtinDir, name string) {
	t.Helper()

	path := filepath.Join(builtinDir, name, "manifest.json")
	touched := time.Now().Add(time.Hour)

	if err := os.Chtimes(path, touched, touched); err != nil {
		t.Fatal(err)
	}
}

func setUserManifest(t *testing.T, store *state.Store, name, manifestJSON string) {
	t.Helper()

	if err := store.Mutate(func(st *state.State) error {
		st.Plugins[name] = registryStatePlugin(name, state.ApprovalApproved, true, manifestJSON)

		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func resolvedVersion(t *testing.T, reg *Registry, name string) string {
	t.Helper()

	plugin, ok := reg.Resolve(name)

	if !ok {
		t.Fatalf("expected %q to resolve", name)
	}

	return plugin.Manifest.Version
}

func registryVersionManifest(name, version string) string {
	return fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"%s","type":"widget","label":"%s","entry":"index.js","size":{"w":4,"h":3}}`, name, version, name)
}

func registryStatePlugin(name string, approval state.Approval, enabled bool, manifest string) *state.Plugin {
	return &state.Plugin{
		Name:     name,
		Source:   state.SourceUpload,
		Approval: approval,
		Enabled:  enabled,
		Manifest: json.RawMessage(manifest),
	}
}

func registryPageManifest(name string) string {
	return fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"page","label":"%s","entry":"index.js","route":"/%s"}`, name, name, name)
}

func registryBackendManifest(name string, daemon bool) string {
	access := "session"

	if daemon {
		access = "public"
	}

	return fmt.Sprintf(`{"manifestVersion":1,"name":"%s","version":"1.0.0","type":"widget","label":"%s","entry":"index.js","size":{"w":4,"h":3},"backend":{"kind":"exec","routes":[{"id":"run","transport":"http","method":"GET","path":"run","access":"%s","command":"backend/run.sh"}]}}`, name, name, access)
}
