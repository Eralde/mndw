//go:build windows

package run

import (
	"fmt"
	"os"
)

// Main reports that hosted backends are unavailable on Windows.
func Main([]string) int {
	_, _ = fmt.Fprintln(os.Stderr, "hosted backends are not supported on Windows")

	return 2
}
