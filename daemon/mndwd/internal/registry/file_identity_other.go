//go:build !linux

package registry

import "io/fs"

// fileIdentity is only available where the platform exposes an inode and ctime.
// Elsewhere the cache key falls back to modification time and size; a daemon
// upgrade restarts the process, which empties the cache.
type fileIdentity struct{}

func fileIdentityOf(fs.FileInfo) (fileIdentity, bool) {
	return fileIdentity{}, false
}
