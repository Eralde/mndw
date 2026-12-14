//go:build !linux

package disk

import "errors"

// StatFS is only available on Linux, where the plugin runs.
func StatFS(string) (Stat, error) {
	return Stat{}, errors.New("disk: statfs needs Linux")
}
