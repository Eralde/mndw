//go:build !linux

package folder

import "io/fs"

// deviceOf: the plugin runs on Linux only, where mountinfo and stat agree on
// device numbers; elsewhere the check is skipped.
func deviceOf(fs.FileInfo) (string, bool) {
	return "", false
}
