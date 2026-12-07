//go:build windows

package luabind

import "testing"

func waitForProcessExit(t *testing.T, _ int) bool {
	t.Skip("process existence check uses Unix signal 0")

	return false
}
