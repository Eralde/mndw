//go:build windows

package run

import "os"

func SharedMain([]string) int {
	_, _ = os.Stderr.WriteString("shared host is not supported on Windows\n")

	return 2
}
