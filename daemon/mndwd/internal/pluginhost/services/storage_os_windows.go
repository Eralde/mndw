package services

import (
	"fmt"
	"os"
)

// Windows cannot sync a directory handle, and the host does not run there (spec 6); the file's own sync stands.
func syncDirectory(string) error {
	return nil
}

func openDocument(path string, name string) (*os.File, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, mapFileError(err, name)
	}

	if !info.Mode().IsRegular() {
		return nil, newError(CodeNotPermitted, fmt.Sprintf("%q is not a regular file", name))
	}

	file, err := os.Open(path)
	if err != nil {
		return nil, mapFileError(err, name)
	}

	return file, nil
}
