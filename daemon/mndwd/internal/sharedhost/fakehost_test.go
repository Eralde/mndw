//go:build !windows

package sharedhost

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"sort"
	"sync"
	"syscall"
	"testing"
	"time"

	"mndwd/internal/pluginhost/control"
)

const fakeHostArg = "fake-shared-host"

// TestMain lets the test binary stand in for `mndwd backend shared-host`: the
// manager is configured to start it with fakeHostArg.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == fakeHostArg {
		os.Exit(runFakeHost(os.Args[2:]))
	}

	os.Exit(m.Run())
}

// runFakeHost speaks control on descriptor 3. How a plugin loads is chosen by
// its id and its first argument:
//
//	id starts with "refuse"  the load is refused
//	args[0] == "crash"       the host exits with status 3 right after loading
//	args[0] == "die-on-load" the host exits with status 3 without answering
//	args[0] == "crash-with-child" the host answers with a child holding fd 3, then exits
//	args[0] == "slow"        the host answers the load after 300 ms, and drops
//	                         any unload or kill that arrives before that
//	args[0] == "deaf"        the host stops reading after loading, and keeps running
//	args[0] == "drop"        the host closes the connection and keeps running
//	args[0] == "exit"        the guest exits with code 5 on its own
//
// Before it answers a load it logs two lines for that plugin: its id, and the
// host's environment as JSON. With -events it appends what it sees (start,
// unload, term) to a file, so a test can read the order.
func runFakeHost(args []string) int {
	flags := flag.NewFlagSet(fakeHostArg, flag.ContinueOnError)
	hello := flags.String("hello", "ok", "ok, none or old")
	events := flags.String("events", "", "file that receives one line per event")
	dieAfterHello := flags.Bool("die-after-hello-with-child", false, "start a child holding fd 3, then exit after hello")
	childPIDFile := flags.String("child-pid-file", "", "file that receives the child PID")

	if err := flags.Parse(args); err != nil {
		return 2
	}

	record := func(line string) {
		if *events == "" {
			return
		}

		file, err := os.OpenFile(*events, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err == nil {
			_, _ = fmt.Fprintln(file, line)
			_ = file.Close()
		}
	}

	record("start")

	terms := make(chan os.Signal, 1)

	signal.Notify(terms, syscall.SIGTERM)

	go func() {
		<-terms
		record("term")
		os.Exit(0)
	}()

	file := os.NewFile(3, "control")
	conn := control.NewConn(file)

	if *dieAfterHello {
		if _, err := startFakeDrainChild(file, *childPIDFile); err != nil {
			return 2
		}
	}

	switch *hello {
	case "none":
		select {}
	case "old":
		_ = conn.Send(control.Hello{Version: control.Version + 1})

		select {}
	}

	if conn.Send(control.Hello{Version: control.Version}) != nil {
		return 2
	}

	if *dieAfterHello {
		return 3
	}

	if conn.ExpectHello() != nil {
		return 2
	}

	var (
		sendMu  sync.Mutex
		loading sync.Map
	)

	send := func(message control.Message) {
		sendMu.Lock()

		defer sendMu.Unlock()

		_ = conn.Send(message)
	}

	for {
		message, err := conn.Receive()
		if err != nil {
			return 0
		}

		switch message := message.(type) {
		case control.Load:
			environ := os.Environ()

			sort.Strings(environ)

			encoded, _ := json.Marshal(environ)

			send(control.Log{Plugin: message.Plugin, Line: "plugin " + message.Plugin})
			send(control.Log{Plugin: message.Plugin, Line: string(encoded)})

			if len(message.Plugin) >= 6 && message.Plugin[:6] == "refuse" {
				send(control.Loaded{Plugin: message.Plugin, Reason: "descriptor budget exhausted"})

				continue
			}

			mode := ""

			if len(message.Args) > 0 {
				mode = message.Args[0]
			}

			switch mode {
			case "die-on-load":
				return 3
			case "crash-with-child":
				child, err := startFakeDrainChild(file, *childPIDFile)
				if err != nil {
					return 2
				}

				if err := conn.Send(control.Loaded{Plugin: message.Plugin, Pid: child.Process.Pid}); err != nil {
					_ = child.Process.Kill()
					_ = child.Wait()

					return 3
				}

				return 3
			case "slow":
				loading.Store(message.Plugin, true)

				go func() {
					time.Sleep(300 * time.Millisecond)
					loading.Delete(message.Plugin)
					send(control.Loaded{Plugin: message.Plugin, Pid: os.Getpid()})
				}()

				continue
			}

			if mode == "log-load-crash" {
				send(control.Log{Plugin: message.Plugin, Line: "last log before crash"})
			}

			send(control.Loaded{Plugin: message.Plugin, Pid: os.Getpid()})

			switch mode {
			case "crash", "log-load-crash":
				return 3
			case "deaf":
				time.Sleep(time.Hour)
			case "drop":
				_ = file.Close()

				time.Sleep(time.Hour)
			case "exit":
				send(control.Exited{Plugin: message.Plugin, Code: 5})
			}
		case control.Unload:
			if _, busy := loading.Load(message.Plugin); busy {
				continue
			}

			record("unload " + message.Plugin)
			send(control.Exited{Plugin: message.Plugin})
		case control.Kill:
			if _, busy := loading.Load(message.Plugin); busy {
				continue
			}

			record("kill " + message.Plugin)
			send(control.Exited{Plugin: message.Plugin, Code: -1, Signal: "killed"})
		}
	}
}

func startFakeDrainChild(controlFile *os.File, pidFile string) (*exec.Cmd, error) {
	child := exec.Command("sh", "-c", "exec sleep 30")
	child.ExtraFiles = []*os.File{controlFile}

	if err := child.Start(); err != nil {
		return nil, err
	}

	if pidFile != "" {
		if err := os.WriteFile(pidFile, []byte(fmt.Sprintf("%d\n", child.Process.Pid)), 0o600); err != nil {
			_ = child.Process.Kill()
			_ = child.Wait()

			return nil, err
		}
	}

	return child, nil
}
