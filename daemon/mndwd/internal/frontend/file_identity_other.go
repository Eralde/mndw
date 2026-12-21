//go:build !linux

package frontend

import "io/fs"

type fileIdentity struct{}

func fileIdentityOf(fs.FileInfo) (fileIdentity, bool) {
	return fileIdentity{}, false
}
