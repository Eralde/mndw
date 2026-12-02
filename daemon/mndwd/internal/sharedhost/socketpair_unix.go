//go:build !windows

package sharedhost

import (
	"fmt"
	"net"
	"os"
	"syscall"
)

// controlPair makes the control connection: the daemon's end as a connection
// with deadlines, and the end the host inherits as descriptor 3.
func controlPair() (*net.UnixConn, *os.File, error) {
	// The lock keeps a concurrent fork from inheriting the descriptors before
	// they are marked close-on-exec; SOCK_CLOEXEC does not exist on darwin.
	syscall.ForkLock.RLock()

	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.CloseOnExec(fds[0])
		syscall.CloseOnExec(fds[1])
	}

	syscall.ForkLock.RUnlock()

	if err != nil {
		return nil, nil, fmt.Errorf("create control socket pair: %w", err)
	}

	parentFile := os.NewFile(uintptr(fds[0]), "control-daemon")
	childFile := os.NewFile(uintptr(fds[1]), "control-host")

	defer parentFile.Close()

	conn, err := net.FileConn(parentFile)
	if err != nil {
		_ = childFile.Close()

		return nil, nil, fmt.Errorf("wrap control socket: %w", err)
	}

	unixConn, ok := conn.(*net.UnixConn)

	if !ok {
		_ = conn.Close()
		_ = childFile.Close()

		return nil, nil, fmt.Errorf("control socket is %T, want *net.UnixConn", conn)
	}

	return unixConn, childFile, nil
}
