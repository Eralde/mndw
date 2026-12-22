//go:build !windows

package services

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

func syncDirectory(dir string) error {
	handle, err := os.Open(dir)
	if err != nil {
		return err
	}

	defer func() {
		_ = handle.Close()
	}()

	return handle.Sync()
}

// openDocument opens a regular file for reading and refuses a link at the last component in the same call, so
// a link swapped in after a check cannot be followed. O_NONBLOCK keeps a FIFO that a helper placed in the data
// directory from blocking the open; it is refused below like any other file that is not regular.
func openDocument(path string, name string) (*os.File, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) || errors.Is(err, syscall.EMLINK) {
			return nil, newError(CodeNotPermitted, fmt.Sprintf("%q is not a regular file", name))
		}

		return nil, mapFileError(err, name)
	}

	info, err := file.Stat()
	if err != nil {
		_ = file.Close()

		return nil, mapFileError(err, name)
	}

	if !info.Mode().IsRegular() {
		_ = file.Close()

		return nil, newError(CodeNotPermitted, fmt.Sprintf("%q is not a regular file", name))
	}

	return file, nil
}
