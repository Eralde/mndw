package core

import (
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLastLineArrivesBeforeClose(t *testing.T) {
	const runs = 1000

	done := make(chan struct{})
	failures := make(chan error, 1)
	states := make(map[Handle]struct {
		line bool
		end  bool
	})
	var completed atomic.Int32
	var finishOnce sync.Once
	finish := func(err error) {
		if err != nil {
			select {
			case failures <- err:
			default:
			}
		}

		finishOnce.Do(func() { close(done) })
	}

	guest := &testGuest{}
	var startNext func() error
	guest.load = func(host *Host) error {
		return host.Route(http.MethodGet, "/run", 1, RouteOptions{})
	}
	startNext = func() error {
		handle, err := guest.host.StartProcess(ProcessSpec{Path: "sh", Args: []string{"-c", "printf 'last\\n'"}})
		if err != nil {
			return err
		}

		states[handle] = struct {
			line bool
			end  bool
		}{}

		if !guest.host.ReadLine(handle) {
			return fmt.Errorf("ReadLine refused process %d", handle)
		}

		return nil
	}
	guest.request = func(route int, request Handle) {
		if route != 1 {
			guest.host.Respond(request, Response{Status: http.StatusNotFound})

			return
		}

		if err := startNext(); err != nil {
			guest.host.Respond(request, Response{Status: http.StatusInternalServerError, Body: []byte(err.Error())})
			finish(err)

			return
		}

		guest.host.Respond(request, Response{Status: http.StatusAccepted})
	}
	guest.event = func(event Event) {
		state, ok := states[event.Handle]

		if !ok {
			finish(fmt.Errorf("event for unknown process %d: %d", event.Handle, event.Kind))

			return
		}

		switch event.Kind {
		case EventProcessLine:
			if state.line || event.Line != "last" {
				finish(fmt.Errorf("line event = %#v, want one final line", event))

				return
			}

			state.line = true
			states[event.Handle] = state

			if !guest.host.ReadLine(event.Handle) {
				finish(fmt.Errorf("second ReadLine refused process %d", event.Handle))
			}
		case EventProcessEnd:
			if !state.line || state.end {
				finish(fmt.Errorf("process %d closed before its last line", event.Handle))

				return
			}

			state.end = true
			states[event.Handle] = state

			guest.host.Wait(event.Handle)
		case EventProcessExited:
			if !state.line || !state.end {
				finish(fmt.Errorf("process %d exited before its last line and close", event.Handle))

				return
			}

			delete(states, event.Handle)

			if completed.Add(1) == runs {
				finish(nil)

				return
			}

			if err := startNext(); err != nil {
				finish(err)
			}
		}
	}
	client, stop := startTestHost(t, Config{}, guest)

	defer stop()

	response, err := client.Get("http://unix/run")
	if err != nil {
		t.Fatal(err)
	}

	response.Body.Close()

	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("start response status = %d, want 202", response.StatusCode)
	}

	select {
	case <-done:
		select {
		case err := <-failures:
			t.Fatal(err)
		default:
		}
	case <-time.After(30 * time.Second):
		t.Fatalf("completed %d of %d last-line runs", completed.Load(), runs)
	}
}
