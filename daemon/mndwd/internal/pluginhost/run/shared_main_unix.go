//go:build unix

package run

import (
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"mndwd/internal/pluginhost/control"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/shared"
)

func SharedMain(args []string) int {
	return sharedMain(args, os.LookupEnv, os.Stderr, getDescriptorLimit, nil)
}

func sharedMain(args []string, getenv func(string) (string, bool), stderr io.Writer, getLimit func(*syscall.Rlimit) error, afterCloseOnExec func() error) int {
	if len(args) != 0 {
		writeLine(stderr, "usage: mndwd backend shared-host")

		return 2
	}

	if _, exists := getenv(control.RemoteRunnerEnv); exists {
		writeLine(stderr, "shared host: "+control.RemoteRunnerEnv+" is not supported")

		return 2
	}

	termination := make(chan os.Signal, 1)

	signal.Notify(termination, syscall.SIGTERM)

	defer signal.Stop(termination)

	setOomScoreAdj()

	// ExtraFiles does not mark fd 3 close-on-exec; close it in any child forked before FileConn duplicates it.
	syscall.CloseOnExec(3)

	if afterCloseOnExec != nil {
		if err := afterCloseOnExec(); err != nil {
			writeLine(stderr, "shared host: control descriptor is not close-on-exec: "+err.Error())

			return 1
		}
	}

	soft, limitLine, err := descriptorLimitLogLine(getLimit)
	if err != nil {
		writeLine(stderr, "shared host: descriptor limit unavailable: "+err.Error())
	} else {
		writeLine(stderr, limitLine)
	}

	file := os.NewFile(3, "mndw-shared-control")
	connection, err := net.FileConn(file)
	_ = file.Close()

	if err != nil {
		writeLine(stderr, "shared host: open control connection: "+err.Error())

		return 1
	}

	defer connection.Close()

	server := shared.New(sharedConfig(control.NewConn(connection), soft, stderr))
	serveContext, cancelServe := context.WithCancel(context.Background())

	defer cancelServe()

	serveDone := make(chan error, 1)

	go func() { serveDone <- server.Serve(serveContext) }()

	select {
	case serveErr := <-serveDone:
		return sharedServeStatus(serveErr, stderr)
	case <-termination:
		_ = server.Stop(context.Background())
		_ = connection.Close()

		cancelServe()
		<-serveDone

		return 0
	}
}

// sharedConfig is the shared host's server, with the descriptor cap that every tenant's limiter gets in newNativeGuestHost.
func sharedConfig(conn *control.Conn, soft uint64, stderr io.Writer) shared.Config {
	return shared.Config{
		Conn:              conn,
		NewTenant:         NewTenant,
		DescriptorLimit:   soft,
		TenantDescriptors: core.DefaultDescriptorLimit,
		Logf: func(line string) {
			writeLine(stderr, line)
		},
	}
}

func getDescriptorLimit(limit *syscall.Rlimit) error {
	return syscall.Getrlimit(syscall.RLIMIT_NOFILE, limit)
}

func descriptorLimitLogLine(get func(*syscall.Rlimit) error) (uint64, string, error) {
	var limit syscall.Rlimit

	if err := get(&limit); err != nil {
		return 0, "", err
	}

	soft := uint64(limit.Cur)
	hard := uint64(limit.Max)

	return soft, fmt.Sprintf("shared host: descriptor limit soft %d hard %d", soft, hard), nil
}

func sharedServeStatus(err error, stderr io.Writer) int {
	if err == nil {
		return 0
	}

	writeLine(stderr, "shared host: "+err.Error())

	return 1
}

func writeLine(writer io.Writer, line string) {
	line = strings.NewReplacer("\r", " ", "\n", " ").Replace(line)
	_, _ = fmt.Fprintln(writer, line)
}
