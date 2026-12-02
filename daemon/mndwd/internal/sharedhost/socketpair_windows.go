//go:build windows

package sharedhost

import (
	"errors"
	"net"
	"os"
)

// controlPair reports that native hosted backends are unavailable on Windows,
// where the daemon never starts them.
func controlPair() (*net.UnixConn, *os.File, error) {
	return nil, nil, errors.New("the shared host is not supported on Windows")
}
