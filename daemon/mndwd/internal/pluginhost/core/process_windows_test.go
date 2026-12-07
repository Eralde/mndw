//go:build windows

package core

import "testing"

func assertProcessGone(t *testing.T, _ int) {
	t.Skip("process exit polling uses Unix signal 0")
}
