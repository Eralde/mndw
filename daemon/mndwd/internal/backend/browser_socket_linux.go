//go:build linux

package backend

import (
	"errors"
	"net"
	"syscall"

	"golang.org/x/sys/unix"
)

func browserSocketGone(connection net.Conn) bool {
	socket, ok := connection.(syscall.Conn)

	if !ok {
		return false
	}

	rawConnection, err := socket.SyscallConn()
	if err != nil {
		return false
	}

	var gone bool
	controlErr := rawConnection.Control(func(fd uintptr) {
		// POLLRDHUP catches a peer FIN even when browser data is still unread.
		pollFD := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLRDHUP | unix.POLLHUP | unix.POLLERR}}

		for {
			_, err := unix.Poll(pollFD, 0)
			if errors.Is(err, unix.EINTR) {
				continue
			}

			if err != nil {
				return
			}

			gone = pollFD[0].Revents&(unix.POLLRDHUP|unix.POLLHUP|unix.POLLERR) != 0

			return
		}
	})

	return controlErr == nil && gone
}
