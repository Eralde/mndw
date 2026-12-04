//go:build !unix

package guest

import (
	"errors"
	"io"
	"net"
	"os/exec"
)

func startGuestProcess(string, []string, io.Writer) (net.Conn, *exec.Cmd, error) {
	return nil, nil, errors.New("framed guests require Unix descriptor passing")
}
