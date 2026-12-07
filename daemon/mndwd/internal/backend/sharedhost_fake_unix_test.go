//go:build (darwin || linux) && !realhost

package backend

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"mndwd/internal/pluginhost/control"
)

func init() {
	sharedHostMain = runBackendSharedHostFake
}

type backendFakeGuest struct {
	id       string
	command  *exec.Cmd
	server   *http.Server
	listener net.Listener
	done     chan struct{}
}

type backendFakeGuestExit struct {
	guest *backendFakeGuest
	err   error
}

type backendFakeControlRead struct {
	message control.Message
	err     error
}

func runBackendSharedHostFake(args []string) int {
	flags := flag.NewFlagSet("shared-host", flag.ContinueOnError)
	events := flags.String("events", "", "file that receives start, unload and term events")

	if err := flags.Parse(args); err != nil {
		return 2
	}

	if *events != "" {
		if err := appendBackendFakeEvent(*events, "start"); err != nil {
			return 2
		}

		if err := os.WriteFile(*events+".pid", []byte(strconv.Itoa(os.Getpid())+"\n"), 0o600); err != nil {
			return 2
		}
	}

	selfExit := time.AfterFunc(60*time.Second, func() { os.Exit(3) })

	defer selfExit.Stop()

	controlFile := os.NewFile(3, "control")

	if controlFile == nil {
		return 2
	}

	conn := control.NewConn(controlFile)

	if err := conn.Send(control.Hello{Version: control.Version}); err != nil {
		return 2
	}

	if err := conn.ExpectHello(); err != nil {
		return 2
	}

	terms := make(chan os.Signal, 1)

	signal.Notify(terms, syscall.SIGTERM)

	defer signal.Stop(terms)

	reads := make(chan backendFakeControlRead, 8)

	go func() {
		for {
			message, err := conn.Receive()
			reads <- backendFakeControlRead{message: message, err: err}

			if err != nil {
				return
			}
		}
	}()

	guestExits := make(chan backendFakeGuestExit, 16)
	guests := make(map[string]*backendFakeGuest)
	guestsByPID := make(map[int]*backendFakeGuest)

	for {
		select {
		case <-terms:
			stopBackendFakeGuests(guests, *events)

			_ = appendBackendFakeEvent(*events, "term")

			// os.Exit(0) runs racefini's one-second shutdown delay and can outlast StopAll's test bound.
			syscall.Exit(0)
		case read := <-reads:
			if read.err != nil {
				return 0
			}

			switch message := read.message.(type) {
			case control.Load:
				mode := backendFakeLoadMode(message.Args)

				if mode == "refuse" {
					_ = conn.Send(control.Loaded{Plugin: message.Plugin, Reason: "fake refusal"})

					continue
				}

				if mode == "crash-on-load" {
					return 3
				}

				if _, exists := guests[message.Plugin]; exists {
					_ = conn.Send(control.Loaded{Plugin: message.Plugin, Reason: "already loaded"})

					continue
				}

				guest, err := startBackendFakeGuest(message)
				if err != nil {
					_ = conn.Send(control.Loaded{Plugin: message.Plugin, Reason: err.Error()})

					continue
				}

				guests[message.Plugin] = guest
				guestsByPID[guest.command.Process.Pid] = guest

				go waitBackendFakeGuest(guest, guestExits)

				_ = conn.Send(control.Loaded{Plugin: message.Plugin, Pid: guest.command.Process.Pid})
			case control.Unload:
				if guest := guests[message.Plugin]; guest != nil {
					_ = appendBackendFakeEvent(*events, "unload "+message.Plugin)
					_ = guest.command.Process.Signal(syscall.SIGTERM)
				}
			case control.Kill:
				if guest := guests[message.Plugin]; guest != nil {
					_ = guest.command.Process.Kill()
				}
			}
		case exit := <-guestExits:
			delete(guests, exit.guest.id)
			delete(guestsByPID, exit.guest.command.Process.Pid)

			code, signalName := backendFakeExitStatus(exit.err)
			_ = conn.Send(control.Exited{Plugin: exit.guest.id, Code: code, Signal: signalName})
		}
	}
}

func backendFakeLoadMode(args []string) string {
	separator := slices.Index(args, "--")

	if separator < 0 || separator+1 >= len(args) {
		return ""
	}

	return args[separator+1]
}

func startBackendFakeGuest(message control.Load) (*backendFakeGuest, error) {
	// Guests inherit fd 3 on purpose: these tests exercise sharedhost's bounded crash drain.
	command := exec.Command("sh", "-c", "exec sleep 30")
	command.Env = make([]string, 0, len(message.Env))

	for key, value := range message.Env {
		command.Env = append(command.Env, key+"="+value)
	}

	slices.Sort(command.Env)

	command.Dir = message.Env["MNDW_PLUGIN_DIR"]

	if err := command.Start(); err != nil {
		return nil, fmt.Errorf("start fake guest %s: %w", message.Plugin, err)
	}

	socket := message.Env["MNDW_BACKEND_SOCKET"]
	listener, err := net.Listen("unix", socket)
	if err != nil {
		_ = command.Process.Kill()
		_ = command.Wait()

		return nil, fmt.Errorf("listen for fake guest %s: %w", message.Plugin, err)
	}

	server := &http.Server{Handler: http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/_mndw/ready" {
			http.NotFound(writer, request)

			return
		}

		writer.Header().Set("Content-Type", "application/json")

		_ = json.NewEncoder(writer).Encode(map[string]any{"pluginId": message.Plugin, "protocolVersion": 1})
	})}

	go func() { _ = server.Serve(listener) }()

	guest := &backendFakeGuest{id: message.Plugin, command: command, server: server, listener: listener, done: make(chan struct{})}
	pidFile := filepath.Join(message.Env["MNDW_PLUGIN_RUNTIME_DIR"], "shared-host-guest.pid")

	if err := os.WriteFile(pidFile, []byte(strconv.Itoa(command.Process.Pid)+"\n"), 0o600); err != nil {
		_ = command.Process.Kill()
		_ = command.Wait()
		_ = server.Close()
		_ = listener.Close()

		return nil, fmt.Errorf("write fake guest pid: %w", err)
	}

	return guest, nil
}

func waitBackendFakeGuest(guest *backendFakeGuest, exits chan<- backendFakeGuestExit) {
	err := guest.command.Wait()
	_ = guest.server.Close()
	_ = guest.listener.Close()

	close(guest.done)

	exits <- backendFakeGuestExit{guest: guest, err: err}
}

func backendFakeExitStatus(err error) (int, string) {
	if err == nil {
		return 0, ""
	}

	var exitErr *exec.ExitError

	if errors.As(err, &exitErr) {
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return -1, status.Signal().String()
		}

		return exitErr.ExitCode(), ""
	}

	return 1, ""
}

func stopBackendFakeGuests(guests map[string]*backendFakeGuest, events string) {
	all := make([]*backendFakeGuest, 0, len(guests))

	for id, guest := range guests {
		_ = appendBackendFakeEvent(events, "unload "+id)
		_ = guest.command.Process.Signal(syscall.SIGTERM)
		all = append(all, guest)
	}

	timer := time.NewTimer(250 * time.Millisecond)

	defer timer.Stop()

	for _, guest := range all {
		select {
		case <-guest.done:
		case <-timer.C:
			for _, pending := range all {
				_ = pending.command.Process.Kill()
			}

			for _, pending := range all {
				select {
				case <-pending.done:
				case <-time.After(time.Second):
				}
			}

			return
		}
	}
}

func appendBackendFakeEvent(path, event string) error {
	if path == "" {
		return nil
	}

	file, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}

	_, writeErr := fmt.Fprintln(file, strings.TrimSpace(event))
	closeErr := file.Close()

	return errors.Join(writeErr, closeErr)
}
