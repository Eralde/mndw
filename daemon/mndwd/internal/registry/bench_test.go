package registry

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"mndwd/internal/state"
)

// benchBuiltinDir holds copies of the shipped builtin manifests. The default
// works under `go test`; a compiled test binary run from another directory (the
// router) passes -bench-builtin-dir explicitly.
var benchBuiltinDir = flag.String("bench-builtin-dir", filepath.Join("testdata", "bench-builtin"), "directory of copied builtin plugin manifests")

// benchRequiredPlugins makes a wrong -bench-builtin-dir fail loudly instead of
// benchmarking an empty or partial directory.
var benchRequiredPlugins = []string{"clients-widget", "mws-page", "terminal-page"}

type benchManifest struct {
	name string
	data []byte
}

// BenchmarkResolve measures the per-request Resolve cost: reading and validating
// a builtin manifest from disk, or validating a stored user manifest.
func BenchmarkResolve(b *testing.B) {
	manifests := readBenchManifests(b)
	builtinDir := *benchBuiltinDir

	builtinRegistry := New(newBenchStore(b), filepath.Join(b.TempDir(), "user-plugins"), builtinDir)

	b.Run("builtin", func(b *testing.B) {
		for _, m := range manifests {
			b.Run(m.name, func(b *testing.B) {
				b.ReportAllocs()

				for b.Loop() {
					if plugin, ok := builtinRegistry.Resolve(m.name); !ok || plugin.Manifest == nil {
						b.Fatalf("resolve builtin %q failed", m.name)
					}
				}
			})
		}
	})

	userRegistry := New(newBenchUserStore(b, manifests), filepath.Join(b.TempDir(), "user-plugins"), "")

	b.Run("user", func(b *testing.B) {
		for _, m := range manifests {
			b.Run(m.name, func(b *testing.B) {
				b.ReportAllocs()

				for b.Loop() {
					if plugin, ok := userRegistry.Resolve(m.name); !ok || plugin.Manifest == nil {
						b.Fatalf("resolve user plugin %q failed", m.name)
					}
				}
			})
		}
	})
}

func readBenchManifests(b *testing.B) []benchManifest {
	b.Helper()

	entries, err := os.ReadDir(*benchBuiltinDir)
	if err != nil {
		b.Fatalf("read -bench-builtin-dir %s: %v (copy testdata/bench-builtin next to the test binary)", *benchBuiltinDir, err)
	}

	manifests := make([]benchManifest, 0, len(entries))

	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}

		data, readErr := os.ReadFile(filepath.Join(*benchBuiltinDir, entry.Name(), "manifest.json"))

		if readErr != nil {
			b.Fatalf("read %s manifest: %v", entry.Name(), readErr)
		}

		manifests = append(manifests, benchManifest{name: entry.Name(), data: data})
	}

	names := make([]string, 0, len(manifests))

	for _, m := range manifests {
		names = append(names, m.name)
	}

	for _, name := range benchRequiredPlugins {
		if !slices.Contains(names, name) {
			b.Fatalf("plugin %q missing from -bench-builtin-dir %s (got %v)", name, *benchBuiltinDir, names)
		}
	}

	return manifests
}

func newBenchStore(b *testing.B) *state.Store {
	b.Helper()

	store, err := state.Open(filepath.Join(b.TempDir(), "data", "state.json"))
	if err != nil {
		b.Fatalf("state.Open: %v", err)
	}

	return store
}

func newBenchUserStore(b *testing.B, manifests []benchManifest) *state.Store {
	b.Helper()

	store := newBenchStore(b)

	err := store.Mutate(func(st *state.State) error {
		for _, m := range manifests {
			st.Plugins[m.name] = &state.Plugin{
				Name:     m.name,
				Source:   state.SourceUpload,
				Approval: state.ApprovalApproved,
				Enabled:  true,
				Manifest: json.RawMessage(m.data),
			}
		}

		return nil
	})
	if err != nil {
		b.Fatalf("store.Mutate: %v", err)
	}

	return store
}
