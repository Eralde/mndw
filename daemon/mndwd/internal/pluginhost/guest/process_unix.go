//go:build unix

package guest

import (
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func startGuestProcess(path string, args []string, output io.Writer, environment []string, directory string) (net.Conn, *exec.Cmd, error) {
	syscall.ForkLock.RLock()

	descriptors, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err == nil {
		syscall.CloseOnExec(descriptors[0])
		syscall.CloseOnExec(descriptors[1])
	}

	syscall.ForkLock.RUnlock()

	if err != nil {
		return nil, nil, fmt.Errorf("create guest socket pair: %w", err)
	}

	hostFile := os.NewFile(uintptr(descriptors[0]), "mndw-guest-host")
	guestFile := os.NewFile(uintptr(descriptors[1]), "mndw-guest-child")

	command := exec.Command(path, args...)
	command.Env = environment
	command.Dir = directory
	command.ExtraFiles = []*os.File{guestFile}
	stdin, err := os.Open(os.DevNull)
	if err != nil {
		_ = hostFile.Close()
		_ = guestFile.Close()

		return nil, nil, fmt.Errorf("open guest stdin: %w", err)
	}

	command.Stdin = stdin
	command.Stdout = output
	command.Stderr = output
	command.WaitDelay = time.Second

	if startErr := command.Start(); startErr != nil {
		_ = stdin.Close()
		_ = hostFile.Close()
		_ = guestFile.Close()

		return nil, nil, startErr
	}

	_ = stdin.Close()
	_ = guestFile.Close()

	connection, err := net.FileConn(hostFile)
	_ = hostFile.Close()

	if err != nil {
		_ = command.Process.Kill()
		_ = command.Wait()

		return nil, nil, fmt.Errorf("open host side of guest socket: %w", err)
	}

	return connection, command, nil
}
