//go:build linux

package folder

import (
	"fmt"
	"io/fs"
	"syscall"
)

// deviceOf returns the device number of the file system that holds the file, as
// `major:minor` like /proc/self/mountinfo writes it.
func deviceOf(info fs.FileInfo) (string, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)

	if !ok {
		return "", false
	}

	// The field is 32 bits on mipsle and 64 on arm64; the kernel packs the numbers
	// the same way for every device a 32-bit stat can report.
	dev := uint64(stat.Dev)
	major := (dev>>8)&0xfff | (dev>>32)&^uint64(0xfff)
	minor := dev&0xff | (dev>>12)&^uint64(0xff)

	return fmt.Sprintf("%d:%d", major, minor), true
}
