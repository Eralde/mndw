//go:build !unix

package guest

import (
	"errors"
	"io"
	"net"
	"os/exec"
)

func startGuestProcess(string, []string, io.Writer, []string, string) (net.Conn, *exec.Cmd, error) {
	return nil, nil, errors.New("native guests require Unix descriptor passing")
}
