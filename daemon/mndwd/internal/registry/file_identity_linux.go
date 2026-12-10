//go:build linux

package registry

import (
	"io/fs"
	"syscall"
)

// fileIdentity identifies a file version beyond its modification time and size.
// Packaged builtins carry mtime 0 and can keep the same size across a version
// bump; an atomic replacement also changes the inode, and any write changes ctime,
// which tar cannot set.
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
