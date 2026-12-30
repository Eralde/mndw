package jsondoc

import (
	"fmt"
	"runtime"
	"strings"
	"testing"
)

func TestCheckRejectsRepeatedMembersAtEveryDepth(t *testing.T) {
	tests := []struct {
		name string
		data string
		want string
	}{
		{name: "root", data: `{"name":"first","name":"second"}`, want: `$: "name" is written twice`},
		{name: "nested array", data: `{"a":[{"b":1,"b":2}]}`, want: `$.a.0: "b" is written twice`},
		{name: "escaped member", data: `{"back\u0065nd":{},"backend":{}}`, want: `$: "backend" is written twice`},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := Check([]byte(test.data)); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("Check() error = %v, want it to contain %q", err, test.want)
			}
		})
	}

	if err := Check([]byte(`{"first":{"kind":"service"},"second":{"kind":"exec"}}`)); err != nil {
		t.Fatalf("Check() rejected the same member in separate objects: %v", err)
	}
}

func TestPathUsesIndexContractSegments(t *testing.T) {
	data := []byte(`{"plugins":[{"versions":[{"manifest":{"backend":{"routes":[{"method":"GET","method":"POST"}]}}}]}]}`)
	err := Check(data)

	if got, want := Path(err), "plugins.0.versions.0.manifest.backend.routes.0.method"; got != want {
		t.Fatalf("Path() = %q, want %q", got, want)
	}
}

func TestCheckRejectsExcessiveDepth(t *testing.T) {
	data := strings.Repeat("[", maxDepth+1) + "0" + strings.Repeat("]", maxDepth+1)
	err := Check([]byte(data))

	if err == nil || !strings.Contains(err.Error(), "JSON nesting exceeds 256 levels") {
		t.Fatalf("Check() error = %v, want a depth-limit error", err)
	}
}

func TestCheckDoesNotBuildLongPathsForEveryArrayValue(t *testing.T) {
	const valueCount = 2048
	const maxAllocatedBytes = 2 << 20

	key := strings.Repeat("x", 16<<10)
	values := strings.TrimSuffix(strings.Repeat("0,", valueCount), ",")
	data := []byte(fmt.Sprintf("{%q:[%s]}", key, values))

	runtime.GC()

	var before runtime.MemStats
	var after runtime.MemStats

	runtime.ReadMemStats(&before)

	if err := Check(data); err != nil {
		t.Fatalf("Check() error = %v", err)
	}

	runtime.ReadMemStats(&after)

	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > maxAllocatedBytes {
		t.Fatalf("Check() allocated %d bytes for one long key and %d values, want at most %d", allocated, valueCount, maxAllocatedBytes)
	}
}
