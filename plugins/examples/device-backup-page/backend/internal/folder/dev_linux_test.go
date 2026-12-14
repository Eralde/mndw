//go:build linux

package folder

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The device number must be written the way the kernel's mount list writes it,
// or a disk would never match its own mount.
func TestTheDeviceNumberMatchesTheMountList(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		t.Skip("no mount list")
	}

	best, dev := "", ""

	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)

		if len(fields) < 5 {
			continue
		}

		point := strings.ReplaceAll(fields[4], `\040`, " ")

		if (dir == point || strings.HasPrefix(dir, strings.TrimSuffix(point, "/")+"/")) && len(point) >= len(best) {
			best, dev = point, fields[2]
		}
	}

	if best == "" {
		t.Skip("no mount holds the temporary directory")
	}

	if got, err := DeviceOf(dir); err != nil || got != dev {
		t.Fatalf("got %q, %v; the mount list says %q for %s", got, err, dev, best)
	}
}
