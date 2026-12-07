package luabind

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/pluginhost/core"
)

func TestTracerouteFixtureLoadsAndRegistersRoutes(t *testing.T) {
	script, err := os.ReadFile("../run/testdata/traceroute.lua")
	if err != nil {
		t.Fatalf("read traceroute fixture: %v", err)
	}

	rules, err := os.ReadFile("../run/testdata/rules.lua")
	if err != nil {
		t.Fatalf("read rules fixture: %v", err)
	}

	fakeProgram := filepath.Join(t.TempDir(), "fake-traceroute")

	if err := os.WriteFile(fakeProgram, []byte("#!/bin/sh\nexec /bin/sleep 30\n"), 0o700); err != nil {
		t.Fatalf("write fake traceroute: %v", err)
	}

	var permitFake atomic.Bool
	harness := startRuntimeWith(t, string(script), map[string]string{"rules.lua": string(rules)}, []string{"--traceroute", fakeProgram}, nil, func(config *core.Config) {
		config.ProcessResolve = func(program string) (string, error) {
			if program != fakeProgram || !permitFake.Load() {
				return "", errors.New("process is not permitted")
			}

			return program, nil
		}
	})

	type fixtureState struct {
		ActiveRuns int             `json:"activeRuns"`
		TotalRuns  int             `json:"totalRuns"`
		Last       json.RawMessage `json:"last"`
	}

	readState := func(test testing.TB) fixtureState {
		test.Helper()

		response, err := harness.client.Get("http://unix/state")
		if err != nil {
			test.Fatalf("GET /state: %v", err)
		}

		defer response.Body.Close()

		if response.StatusCode != http.StatusOK {
			test.Fatalf("GET /state status = %d, want %d", response.StatusCode, http.StatusOK)
		}

		var state fixtureState

		if err := json.NewDecoder(response.Body).Decode(&state); err != nil {
			test.Fatalf("decode /state response: %v", err)
		}

		return state
	}

	initial := readState(t)

	if initial.ActiveRuns != 0 || initial.TotalRuns != 0 || !bytes.Equal(bytes.TrimSpace(initial.Last), []byte("null")) {
		t.Fatalf("initial /state = %+v, want zero runs and last=null", initial)
	}

	response, err := harness.client.Get("http://unix/trace")
	if err != nil {
		t.Fatalf("GET /trace: %v", err)
	}

	_ = response.Body.Close()

	if response.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("GET /trace status = %d, want %d for the registered WebSocket route", response.StatusCode, http.StatusUpgradeRequired)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "ws://unix/trace", &websocket.DialOptions{HTTPClient: harness.client})
	if err != nil {
		t.Fatalf("dial /trace: %v", err)
	}

	defer connection.CloseNow()

	type fixtureMessage struct {
		Type    string `json:"type"`
		Code    string `json:"code"`
		Message string `json:"message"`
		Host    string `json:"host"`
		MaxHops int    `json:"maxHops"`
	}

	writeMessage := func(data string) {
		t.Helper()

		if err := connection.Write(ctx, websocket.MessageText, []byte(data)); err != nil {
			t.Fatalf("write WebSocket message: %v", err)
		}
	}
	readMessage := func() fixtureMessage {
		t.Helper()

		kind, data, err := connection.Read(ctx)
		if err != nil {
			t.Fatalf("read WebSocket message: %v", err)
		}

		if kind != websocket.MessageText {
			t.Fatalf("WebSocket message kind = %s, want text", kind)
		}

		var message fixtureMessage

		if err := json.Unmarshal(data, &message); err != nil {
			t.Fatalf("decode WebSocket message %q: %v", data, err)
		}

		return message
	}

	writeMessage("bad")

	if message := readMessage(); message.Type != "error" || message.Code != "INVALID_INPUT" || message.Message != "Invalid message" {
		t.Fatalf("invalid-input response = %+v", message)
	}

	writeMessage(`{"type":"start","host":"a.test"}`)

	if message := readMessage(); message.Type != "error" || message.Code != "MISSING_TOOL" || message.Message != "The traceroute program was not found" {
		t.Fatalf("refused-process response = %+v", message)
	}

	permitFake.Store(true)
	writeMessage(`{"type":"start","host":"a.test"}`)

	if message := readMessage(); message.Type != "started" || message.Host != "a.test" || message.MaxHops != 30 {
		t.Fatalf("started response = %+v", message)
	}

	t.Run("closed connection reports its canceled run as stopped", func(t *testing.T) {
		connection.CloseNow()

		deadline := time.NewTimer(time.Second)

		defer deadline.Stop()

		ticker := time.NewTicker(5 * time.Millisecond)

		defer ticker.Stop()

		for {
			state := readState(t)

			if len(state.Last) > 0 && !bytes.Equal(bytes.TrimSpace(state.Last), []byte("null")) {
				var last struct {
					Status string `json:"status"`
				}

				if err := json.Unmarshal(state.Last, &last); err != nil {
					t.Fatalf("decode last run in /state: %v", err)
				}

				if last.Status != "stopped" || state.ActiveRuns != 0 || state.TotalRuns != 1 {
					t.Fatalf("/state after connection close = %+v, want stopped with no active run and one total run", state)
				}

				return
			}

			select {
			case <-deadline.C:
				t.Fatalf("run did not finish after connection close; last state = %+v", state)
			case <-ticker.C:
			}
		}
	})
}
