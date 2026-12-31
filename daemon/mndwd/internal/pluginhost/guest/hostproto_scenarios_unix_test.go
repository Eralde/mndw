//go:build unix

package guest

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
	"mndwd/internal/pluginhost/testhost"
)

func stateRoute(method string) []manifest.BackendRoute {
	return []manifest.BackendRoute{{ID: "state", Transport: "http", Method: method, Path: "/state"}}
}

var traceRoute = []manifest.BackendRoute{{ID: "trace", Transport: "websocket", Path: "/trace"}}

// openTrace dials the trace route and runs use on the open connection. The connection stays open until the host
// closes it at shutdown.
func openTrace(use func(context.Context, *websocket.Conn) error) func(*replay) {
	return func(r *replay) {
		r.async(func(ctx context.Context) error {
			connection, err := r.dialSocket(ctx, "/trace")
			if err != nil {
				return err
			}

			r.keepOpen(func() { _ = connection.CloseNow() })

			if err := use(ctx, connection); err != nil {
				return err
			}

			// Keep reading, so the browser answers the host's close at shutdown as a browser does; the host then
			// passes the close code on instead of finding a dead connection.
			connection.CloseRead(r.taskCtx)

			return nil
		})
	}
}

func writeMessages(kind websocket.MessageType, messages ...string) func(context.Context, *websocket.Conn) error {
	return func(ctx context.Context, connection *websocket.Conn) error {
		for _, message := range messages {
			if err := connection.Write(ctx, kind, []byte(message)); err != nil {
				return err
			}
		}

		return nil
	}
}

func getState(r *replay) {
	r.async(func(ctx context.Context) error {
		return r.expect(ctx, http.MethodGet, "/state", http.Header{"User-Agent": {""}}, "", http.StatusOK, "", nil)
	})
}

func programLine(text string) runner.ScenarioOutput { return runner.ScenarioOutput{Stdout: text} }

func cancelRunAfterServing(r *replay) {
	if err := r.waitServing(); err != nil {
		r.t.Fatal(err)
	}

	r.cancelRun()
}

// replayScenarios is what surrounds each transcript. A transcript without an entry fails the replay, unless
// its file says why the Go host cannot produce it.
var replayScenarios = map[string]replayScenario{
	"handshake": {
		routes: stateRoute("GET"),
		// The routes are registered while the adapter loads; ending the run earlier would race that.
		after: map[int]func(*replay){1: cancelRunAfterServing},
	},
	"shutdown-calls": {
		routes: stateRoute("GET"), storage: true, fakeClock: true,
		after: map[int]func(*replay){
			1: cancelRunAfterServing,
			6: func(r *replay) {
				if err := r.clock.Step(time.Second); err != nil {
					r.t.Fatal(err)
				}
			},
		},
	},
	"host-timers": {
		routes: stateRoute("GET"), fakeClock: true,
		after: map[int]func(*replay){3: func(r *replay) {
			if err := r.clock.Step(time.Second); err != nil {
				r.t.Fatal(err)
			}
		}},
	},
	"http-call": {
		routes: stateRoute("POST"),
		begin: func(r *replay) {
			r.async(func(ctx context.Context) error {
				header := http.Header{"Content-Type": {"application/json"}, "X-Trace-Id": {"a", "b"}, "User-Agent": {""}}

				// The guest answers with two values for x-reply: the browser must get both.
				return r.expect(ctx, http.MethodPost, "/state?limit=5&debug=1", header, `{"limit":5}`, http.StatusOK,
					`{"activeRuns":0}`, map[string][]string{"X-Reply": {"1", "2"}})
			})
		},
	},
	"cancel-call": {
		routes: stateRoute("GET"),
		begin: func(r *replay) {
			var requestCtx context.Context

			requestCtx, r.cancelRequest = context.WithCancel(context.Background())

			r.async(func(ctx context.Context) error {
				request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, "http://unix/state", nil)
				if err != nil {
					return err
				}

				request.Header.Set("User-Agent", "")

				response, err := r.client.Do(request)
				if err == nil {
					_ = response.Body.Close()

					return fmt.Errorf("the canceled request was answered %d", response.StatusCode)
				}

				return nil
			})
		},
		after: map[int]func(*replay){0: func(r *replay) { r.cancelRequest() }},
	},
	"ping": {
		routes: stateRoute("GET"), pingAfter: 30 * time.Millisecond, begin: getState,
	},
	"diagnostics-unsupported": {
		begin: func(r *replay) {
			r.async(func(ctx context.Context) error {
				return r.expect(ctx, http.MethodGet, "/_mndw/diagnostics", http.Header{"User-Agent": {""}}, "", http.StatusOK, "", nil)
			})
		},
	},
	"busy-payload": {
		storage: true,
		begin:   func(r *replay) { r.holdBudget() },
	},
	"large-call":    {storage: true},
	"storage-calls": {storage: true},
	"rci-calls":     {rci: true},
	"history-calls": {
		prepare: func(guest *Guest, _ *core.Config) {
			history, err := testhost.NewHistory("traceroute-nim", []manifest.HistorySeries{
				{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "5m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}}},
				{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down"}},
			}, func() time.Time { return time.UnixMilli(1_800_000_000_000) })
			if err != nil {
				panic(err)
			}

			guest.config.History = history
			guest.config.HistoryDeclared = true
		},
	},
	"events-stream": {
		fakeClock:         true,
		events:            true,
		eventCapabilities: []string{"events:wan"},
		eventScenario:     `{"ring":[{"id":"01J5KZ00000000000000000000","ts":1725552000123,"topic":"wan.connected","source":"hook","payload":{"interface":"ppp0","address":"192.0.2.1","mask":"255.255.255.0","gateway":"192.0.2.254"}},{"id":"01J5KZ00000000000000000001","ts":1725552001123,"topic":"wan.connected","source":"hook","payload":{"interface":"ppp0","address":"192.0.2.1","mask":"255.255.255.0","gateway":"192.0.2.254","future":true}}]}`,
	},
	"events-publish": {
		fakeClock: true,
		events:    true,
		// The limit comes from the scenario: the test host does not count notices as mndwd does.
		eventScenario: `{"events":[{"afterMs":1000,"publishFails":"limit"}]}`,
		after: map[int]func(*replay){5: func(r *replay) {
			if err := r.clock.Step(time.Second); err != nil {
				r.t.Fatal(err)
			}
		}},
	},
	"large-answer": {rci: true},
	"capture-outputs": {
		program: &runner.Scenario{
			Program: "traceroute",
			Output:  []runner.ScenarioOutput{programLine("version 1\n"), {Stderr: "warning\n"}},
			Exit:    &runner.ScenarioExit{},
		},
	},
	"process-stream": {
		program: &runner.Scenario{
			Program: "traceroute",
			Output: []runner.ScenarioOutput{
				programLine("hop 1\n"), programLine("hop 2\n"), programLine("\n"),
				// Two lines above the 64 KiB default of maxLineBytes: the host drops them and counts them.
				programLine(strings.Repeat("x", 70000) + "\n"), programLine(strings.Repeat("y", 70000) + "\n"),
				{Stderr: "stderr tail"},
			},
			Exit: &runner.ScenarioExit{},
		},
	},
	"unknown-type":            {failure: "trace.debug"},
	"unknown-guest-operation": {},
	"credit-per-message": {
		routes: traceRoute,
		begin:  openTrace(writeMessages(websocket.MessageText, "0123456789", "abcdefghijkl")),
	},
	"websocket-credits": {
		routes: traceRoute,
		begin: openTrace(func(ctx context.Context, connection *websocket.Conn) error {
			if err := connection.Write(ctx, websocket.MessageBinary, []byte{0x00, 0xff, 'A'}); err != nil {
				return err
			}

			for _, message := range []string{"hi", ""} {
				if err := connection.Write(ctx, websocket.MessageText, []byte(message)); err != nil {
					return err
				}
			}

			kind, data, err := connection.Read(ctx)
			if err != nil || kind != websocket.MessageText || string(data) != "ok" {
				return fmt.Errorf("guest message = %d %q, %v; want text ok", kind, data, err)
			}

			if _, _, err := connection.Read(ctx); websocket.CloseStatus(err) != websocket.StatusNormalClosure {
				return fmt.Errorf("close after the guest's 1000 = %v", err)
			}

			return nil
		}),
	},
	"route-limits": {
		routes: []manifest.BackendRoute{{ID: "trace", Transport: "websocket", Path: "/trace", MaxMessageBytes: 4096}},
		begin: openTrace(func(ctx context.Context, connection *websocket.Conn) error {
			if err := connection.Write(ctx, websocket.MessageText, []byte(strings.Repeat("x", 5000))); err != nil {
				return err
			}

			if _, _, err := connection.Read(ctx); websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
				return fmt.Errorf("close after an oversized message = %v, want 1009", err)
			}

			return nil
		}),
	},
	"websocket-route-direction": {
		routes: []manifest.BackendRoute{{ID: "trace", Transport: "websocket", Path: "/trace", MaxMessageBytes: 65536}},
		begin: openTrace(func(ctx context.Context, connection *websocket.Conn) error {
			if _, data, err := connection.Read(ctx); err != nil || len(data) != 204800 {
				return fmt.Errorf("guest message = %d bytes, %v; want 204800", len(data), err)
			}

			return nil
		}),
	},
}

func (r *replay) holdBudget() {
	release, accepted := r.guest.host.Budget().Hold(maxHeldBytes)

	if !accepted {
		r.t.Fatal("could not fill the plugin budget")
	}

	r.release = release
}
