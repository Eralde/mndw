//go:build !linux && !darwin

package opkg

import (
	"io/fs"
	"time"
)

func fileChangeTime(info fs.FileInfo) (time.Time, bool) {
	return info.ModTime(), false
}
