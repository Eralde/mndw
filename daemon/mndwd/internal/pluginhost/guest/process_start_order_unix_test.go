//go:build unix

package guest

import (
	"encoding/json"
	"sync"
	"testing"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/runner"
)

// TestProcessStartOkPrecedesStreamFrames holds process.start after the process has started and before the host
// has its pid, lets the process end in that gap, and checks the wire: the ok that gives the guest the stream id
// comes before the stream's close. A guest drops a frame for a sid it was never given, so its stream would never close.
func TestProcessStartOkPrecedesStreamFrames(t *testing.T) {
	tests := []struct {
		name    string
		call    string
		program runner.Scenario
		reason  string
	}{
		{
			name:    "discard process exits at once",
			call:    `{"id":1,"op":"process.start","path":"traceroute","scope":"plugin","stdout":"discard","t":"call"}`,
			program: runner.Scenario{Program: "traceroute", Exit: &runner.ScenarioExit{}},
			reason:  "exit",
		},
		{
			name:    "lines process times out",
			call:    `{"id":1,"op":"process.start","path":"traceroute","scope":"plugin","stdout":"lines","t":"call","timeoutMs":20}`,
			program: runner.Scenario{Program: "traceroute"},
			reason:  "timeout",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			gate := &pidGate{asked: make(chan struct{}), open: make(chan struct{})}
			earlyEvent := make(chan struct{})
			var earlyOnce sync.Once

			r := startReplay(t, &protoFixture{Name: "process-start-order"}, replayScenario{
				program: &test.program,
				prepare: func(guest *Guest, config *core.Config) {
					config.ProcessRunner = gatedRunner{Runner: config.ProcessRunner, gate: gate}
					guest.processEventWaiting = func() { earlyOnce.Do(func() { close(earlyEvent) }) }
				},
			})

			r.release = gate.release

			select {
			case <-r.launched:
			case <-time.After(replayStep):
				t.Fatal("the host did not start the guest")
			}

			if _, _, err := r.readRaw(); err != nil {
				t.Fatalf("read hello: %v", err)
			}

			r.writeRaw(protoWire(`{"proto":1,"t":"ready"}`, nil))
			r.writeRaw(protoWire(test.call, nil))

			select {
			case <-gate.asked:
			case <-time.After(replayStep):
				t.Fatal("process.start did not ask for the pid")
			}

			// The fixed host makes the process's first event wait for the stream; without the fix the event finds
			// the stream and its close is already on the wire, which the reads below report.
			select {
			case <-earlyEvent:
			case <-time.After(time.Second):
			}

			gate.release()

			first := readOrderHeader(t, r)

			if first.T != "ok" || first.ID != 1 || first.SID == 0 {
				t.Fatalf("first frame after process.start = %+v, want the ok with a sid", first)
			}

			second := readOrderHeader(t, r)

			if second.T != "close" || second.SID != first.SID || second.Reason != test.reason {
				t.Fatalf("second frame = %+v, want close of sid %d with reason %s", second, first.SID, test.reason)
			}

			select {
			case <-earlyEvent:
			default:
				t.Fatal("no process event came before the stream was registered; the race was not exercised")
			}
		})
	}
}

type orderHeader struct {
	T      string `json:"t"`
	ID     uint64 `json:"id"`
	SID    uint64 `json:"sid"`
	Reason string `json:"reason"`
}

func readOrderHeader(t *testing.T, r *replay) orderHeader {
	t.Helper()

	header, _, err := r.readRaw()
	if err != nil {
		t.Fatalf("read host frame: %v", err)
	}

	var value orderHeader

	if err := json.Unmarshal([]byte(header), &value); err != nil {
		t.Fatalf("host frame header %s: %v", header, err)
	}

	return value
}

// pidGate holds the host's pid lookup, the last step of process.start before its answer.
type pidGate struct {
	asked     chan struct{}
	open      chan struct{}
	askedOnce sync.Once
	openOnce  sync.Once
}

func (gate *pidGate) release() { gate.openOnce.Do(func() { close(gate.open) }) }

type gatedRunner struct {
	runner.Runner
	gate *pidGate
}

func (gated gatedRunner) Start(program runner.Program) (runner.Process, error) {
	process, err := gated.Runner.Start(program)
	if err != nil {
		return nil, err
	}

	return gatedProcess{Process: process, gate: gated.gate}, nil
}

type gatedProcess struct {
	runner.Process
	gate *pidGate
}

func (process gatedProcess) PID() int {
	process.gate.askedOnce.Do(func() { close(process.gate.asked) })
	<-process.gate.open

	return process.Process.PID()
}
