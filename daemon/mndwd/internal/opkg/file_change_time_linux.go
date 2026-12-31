//go:build linux

package opkg

import (
	"io/fs"
	"syscall"
	"time"
)

func fileChangeTime(info fs.FileInfo) (time.Time, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return info.ModTime(), false
	}

	return time.Unix(int64(stat.Ctim.Sec), int64(stat.Ctim.Nsec)), true
}
