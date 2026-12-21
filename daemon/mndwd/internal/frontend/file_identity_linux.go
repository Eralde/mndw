//go:build linux

package frontend

import (
	"io/fs"
	"syscall"
)

// Packaged assets can keep their size and timestamp across upgrades. The inode and ctime identify writes that
// preserve both values, including an in-place replacement from a reproducible package.
type fileIdentity struct {
	device    uint64
	inode     uint64
	ctimeSec  int64
	ctimeNsec int64
}

func fileIdentityOf(info fs.FileInfo) (fileIdentity, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)

	if !ok {
		return fileIdentity{}, false
	}

	return fileIdentity{
		device:    uint64(stat.Dev),
		inode:     uint64(stat.Ino),
		ctimeSec:  int64(stat.Ctim.Sec),
		ctimeNsec: int64(stat.Ctim.Nsec),
	}, true
}
