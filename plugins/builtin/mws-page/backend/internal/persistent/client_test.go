package persistent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"mndw.local/rcisock"
)

func TestConvertTargetsKeepsRetryMetadata(t *testing.T) {
	got := convertTargets([]rcisock.Target{{
		Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff", Firmware: "2.0", SessionEligible: true,
	}})
	want := []Target{{
		Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff", Firmware: "2.0", SessionEligible: true,
	}}

	if len(got) != 1 || got[0] != want[0] {
		t.Fatalf("converted targets = %#v, want %#v", got, want)
	}
}

func closeTestConnection(t *testing.T, connection interface{ Close() error }) {
	t.Helper()

	if err := connection.Close(); err != nil {
		t.Errorf("close test connection: %v", err)
	}
}

func TestClientSendReturnsRawResponseAndRejectsUnknownTarget(t *testing.T) {
	client := New(Config{PluginID: "mws-page"})

	if _, err := client.Send(context.Background(), "cid-1", Request{Method: "POST", Path: "rci/"}); !errors.Is(err, ErrNoSession) {
		t.Fatalf("Send without session error = %v", err)
	}

	if err := client.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	if _, err := client.Send(context.Background(), "churny-unknown", Request{Method: "POST", Path: "rci/"}); !errors.Is(err, ErrNoSession) {
		t.Fatalf("Send unknown target error = %v", err)
	}

	if len(client.store.locks) != 1 {
		t.Fatalf("target locks = %d, want one admitted identity", len(client.store.locks))
	}

	ready := make(chan struct{}, 1)
	client.config.Dial = func(context.Context) (net.Conn, error) {
		clientConn, serverConn := net.Pipe()

		go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if frame.Op == "targets" {
				select {
				case ready <- struct{}{}:
				default:
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}}
			}

			if frame.Method == "POST" {
				return rcisock.ResponseFrame{ID: responseID(frame), Status: 207, Body: json.RawMessage(`{"raw":true}`)}
			}

			return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
		})

		return clientConn, nil
	}
	client.config.PollInterval = time.Hour
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("target enumeration did not complete")
	}

	waitFor(t, func() bool { return client.HasTarget("cid-1") })

	response, err := client.Send(context.Background(), "cid-1", Request{Method: "POST", Path: "rci/", Body: []byte(`{}`)})
	if err != nil {
		t.Fatal(err)
	}

	if response.Status != 207 || string(response.Body) != `{"raw":true}` {
		t.Fatalf("response = %#v", response)
	}
}

func TestClientUsesIdentityForPollingAndEmitsMacAfterTwoMisses(t *testing.T) {
	var callsMu sync.Mutex
	callCount := 0
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: 10 * time.Millisecond,
		RetryDelay:   10 * time.Millisecond,
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if frame.Op == "targets" {
					return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "AA:BB:CC:DD:EE:FF"}}}
				}

				callsMu.Lock()

				callCount++
				current := callCount

				callsMu.Unlock()

				if frame.Target != "cid-1" || frame.Method != "GET" || frame.Path != "rci/show/version" {
					return rcisock.ResponseFrame{ID: responseID(frame), Error: &rcisock.Error{Code: "bad-request", Message: "bad poll"}}
				}

				if current == 1 {
					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Error: &rcisock.Error{Code: "target-unreachable", Message: "target-unreachable"}}
			})

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	waitFor(t, func() bool {
		sessions := client.Snapshot()

		return len(sessions) == 1 && sessions[0].Mac == "aa:bb:cc:dd:ee:ff" && sessions[0].Live
	})
	waitFor(t, func() bool {
		sessions := client.Snapshot()

		return len(sessions) == 1 && sessions[0].Mac == "aa:bb:cc:dd:ee:ff" && !sessions[0].Live
	})
	cancel()
}

func TestClientSendKeepsRPCAliveAfterCallerCancellation(t *testing.T) {
	requestStarted := make(chan struct{})
	releaseResponse := make(chan struct{})
	rpc := newTestRPC(t, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
		close(requestStarted)
		<-releaseResponse

		return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{"ok":true}`)}
	})

	defer rpc.Close()

	client := New(Config{PluginID: "mws-page", IOTimeout: time.Second})

	if err := client.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	client.dispatch.setRPC(rpc)

	ctx, cancel := context.WithCancel(context.Background())
	responseCh := make(chan struct {
		response Response
		err      error
	}, 1)

	go func() {
		response, err := client.Send(ctx, "cid-1", Request{Method: "POST", Path: "rci/"})
		responseCh <- struct {
			response Response
			err      error
		}{response: response, err: err}
	}()

	select {
	case <-requestStarted:
	case <-time.After(time.Second):
		t.Fatal("RPC request did not start")
	}

	cancel()
	close(releaseResponse)

	select {
	case result := <-responseCh:
		if result.err != nil || result.response.Status != 200 || string(result.response.Body) != `{"ok":true}` {
			t.Fatalf("Send result = %#v, err = %v", result.response, result.err)
		}
	case <-time.After(time.Second):
		t.Fatal("Send did not finish after RPC response")
	}
}

func TestClientPollTargetPropagatesContextCancellationToRPC(t *testing.T) {
	requestStarted := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	rpc := newTestRPC(t, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
		close(requestStarted)
		<-ctx.Done()

		return rcisock.ResponseFrame{ID: responseID(frame), Status: 200}
	})

	defer rpc.Close()

	client := New(Config{PluginID: "mws-page"})

	if err := client.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)

	go func() {
		done <- client.pollTarget(ctx, rpc, Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}, time.Time{})
	}()

	select {
	case <-requestStarted:
	case <-time.After(time.Second):
		t.Fatal("poll request did not start")
	}

	cancel()

	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("pollTarget did not stop after cancellation")
	}

	diagnostics := client.Diagnostics()

	if len(diagnostics.Targets) != 1 || diagnostics.Targets[0].Misses != 0 {
		t.Fatalf("target diagnostics after cancellation = %#v, want zero misses", diagnostics.Targets)
	}
}

func TestClientPollTargetCancellationDuringTelemetryDoesNotRecordFailure(t *testing.T) {
	frames := make(chan rcisock.RequestFrame, 8)
	telemetryStarted := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	rpc := newTestRPC(t, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
		frames <- frame

		return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
	})

	defer rpc.Close()

	client := New(Config{
		PluginID: "mws-page",
		TelemetryPoll: func(ctx context.Context, _ Target, _ Requester) error {
			close(telemetryStarted)
			<-ctx.Done()

			return ctx.Err()
		},
	})
	target := Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := client.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)

	go func() {
		done <- client.pollTarget(ctx, rpc, target, time.Time{})
	}()

	select {
	case <-telemetryStarted:
	case <-time.After(time.Second):
		t.Fatal("telemetry poll did not start after successful probe")
	}

	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("pollTarget() error = %v, want nil after cancellation", err)
		}
	case <-time.After(time.Second):
		t.Fatal("pollTarget did not stop after telemetry cancellation")
	}

	assertNoTelemetryFailure(t, client)
	assertOnlyVersionProbe(t, frames)
}

func TestClientPollTargetCancellationBeforePowerDoesNotReadPower(t *testing.T) {
	frames := make(chan rcisock.RequestFrame, 8)
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	rpc := newTestRPC(t, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
		frames <- frame

		return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
	})

	defer rpc.Close()

	client := New(Config{
		PluginID: "mws-page",
		TelemetryPoll: func(context.Context, Target, Requester) error {
			cancel()

			return nil
		},
	})
	target := Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := client.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	seededAt := time.Now().Add(-2 * time.Minute)

	if !client.store.applyPowerRead(target.Identity, seededAt, [2]*PowerState{powerPointer(40), powerPointer(60)}, true) {
		t.Fatal("seed power state was not applied")
	}

	if err := client.pollTarget(ctx, rpc, target, time.Now()); err != nil {
		t.Fatalf("pollTarget() error = %v, want nil after cancellation", err)
	}

	assertNoTelemetryFailure(t, client)
	assertOnlyVersionProbe(t, frames)

	sessions := client.Snapshot()

	if len(sessions) != 1 {
		t.Fatalf("sessions = %#v, want one session", sessions)
	}

	for index, want := range []int{40, 60} {
		power := sessions[0].Power2G

		if index == 1 {
			power = sessions[0].Power5G
		}

		if !power.Available {
			t.Fatalf("power state %d available = false, want true", index)
		}

		if power.Value == nil || *power.Value != want {
			t.Fatalf("power state %d value = %v, want %d", index, power.Value, want)
		}
	}
}

func TestClientPollTargetUsesSlotTimeForPowerDue(t *testing.T) {
	t0 := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	frames := make(chan rcisock.RequestFrame, 8)
	rpc := newTestRPC(t, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
		frames <- frame

		return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
	})

	defer rpc.Close()

	client := New(Config{
		PluginID: "mws-page",
		Now:      func() time.Time { return t0.Add(61 * time.Second) },
	})
	target := Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := client.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	if !client.store.applyPowerRead(target.Identity, t0, [2]*PowerState{powerPointer(40), powerPointer(60)}, true) {
		t.Fatal("seed power state was not applied")
	}

	if err := client.pollTarget(context.Background(), rpc, target, t0.Add(30*time.Second)); err != nil {
		t.Fatalf("pollTarget() error = %v", err)
	}

	assertOnlyVersionProbe(t, frames)
}

func TestClientReadsPowerOncePerMinute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		_, events, cancel, done, _ := startPowerReadLoopTest(t, 5*time.Second, nil, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		time.Sleep(59 * time.Second)
		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{0})
		assertPowerProbeCount(t, events, 12)

		time.Sleep(time.Second)
		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{0, 60 * time.Second})
		assertPowerProbeCount(t, events, 13)
	})
}

func TestClientReadsPowerEveryIdleRound(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		versionPoll := 0
		versionDelay := func(int) time.Duration {
			versionPoll++

			if versionPoll == 1 {
				return 300 * time.Millisecond
			}

			return 200 * time.Millisecond
		}
		_, events, cancel, done, _ := startPowerReadLoopTest(t, time.Minute, versionDelay, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		time.Sleep(125 * time.Second)
		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{
			300 * time.Millisecond,
			60*time.Second + 200*time.Millisecond,
			120*time.Second + 200*time.Millisecond,
		})
	})
}

func TestClientRetriesFailedPowerReadNextPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		powerReply := func(call int, frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if call == 1 {
				return rcisock.ResponseFrame{ID: responseID(frame), Error: &rcisock.Error{Code: "power-failed"}}
			}

			return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: interfacePowerResponse()}
		}
		client, events, cancel, done, _ := startPowerReadLoopTest(t, 5*time.Second, nil, powerReply)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{0})

		sessions := client.Snapshot()

		if len(sessions) != 1 || sessions[0].Power2G.Available || sessions[0].Power5G.Available {
			t.Fatalf("power state after remote error = %#v, want both unavailable", sessions)
		}

		time.Sleep(5 * time.Second)
		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{0, 5 * time.Second})

		sessions = client.Snapshot()

		if len(sessions) != 1 || !sessions[0].Power2G.Available || !sessions[0].Power5G.Available {
			t.Fatalf("power state after retry = %#v, want both available", sessions)
		}

		time.Sleep(59 * time.Second)
		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{0, 5 * time.Second})
		time.Sleep(time.Second)
		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{0, 5 * time.Second, 65 * time.Second})
	})
}

func TestClientRefreshPowerReadsAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		powerReply := func(call int, frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if call == 1 {
				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: interfacePowerResponseWithValues(75, 100)}
			}

			return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: interfacePowerResponseWithValues(42, 43)}
		}
		client, events, cancel, done, connections := startPowerReadLoopTest(t, time.Hour, nil, powerReply)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		assertPowerReadTimes(t, events, []time.Duration{0})
		client.RefreshPower(context.Background(), "cid-1")
		assertPowerReadTimes(t, events, []time.Duration{0, 0})
		assertStorePower(t, client.store, 42, 43, true, true)

		client.RefreshPower(context.Background(), "unknown")
		assertPowerReadTimes(t, events, []time.Duration{0, 0})

		serverConnection := <-connections

		if err := serverConnection.Close(); err != nil {
			t.Fatal(err)
		}

		client.RefreshPower(context.Background(), "cid-1")
		assertPowerReadTimes(t, events, []time.Duration{0, 0})
		assertStorePower(t, client.store, 42, 43, true, true)
	})
}

func TestClientRefreshPowerNilReceiver(t *testing.T) {
	var client *Client

	client.RefreshPower(context.Background(), "cid-1")
}

func assertNoTelemetryFailure(t *testing.T, client *Client) {
	t.Helper()

	diagnostics := client.Diagnostics()

	if len(diagnostics.Targets) != 1 {
		t.Fatalf("target diagnostics count = %d, want one", len(diagnostics.Targets))
	}

	if diagnostics.Targets[0].LastTelemetryError != nil {
		t.Fatalf("target LastTelemetryError = %q, want nil", diagnostics.Targets[0].LastTelemetryError.Code)
	}

	if diagnostics.LastError != nil && diagnostics.LastError.Code == "TELEMETRY_FAILED" {
		t.Fatalf("diagnostics last error = %#v, want no TELEMETRY_FAILED error", diagnostics.LastError)
	}
}

func assertOnlyVersionProbe(t *testing.T, frames <-chan rcisock.RequestFrame) {
	t.Helper()

	if len(frames) != 1 {
		t.Fatalf("server received %d request frames, want only successful version probe", len(frames))
	}

	frame := <-frames

	if frame.Method != "GET" || frame.Path != "rci/show/version" {
		t.Fatalf("server request = %s %s, want GET rci/show/version only", frame.Method, frame.Path)
	}
}

func TestRunStaggersNodesEvenly(t *testing.T) {
	for _, test := range []struct {
		name     string
		interval time.Duration
		slot     time.Duration
	}{
		{name: "idle", interval: 60 * time.Second, slot: 15 * time.Second},
		{name: "active", interval: 5 * time.Second, slot: 1250 * time.Millisecond},
	} {
		t.Run(test.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				targets := []rcisock.Target{
					{Identity: "cid-4", MAC: "aa:bb:cc:dd:ee:04"},
					{Identity: "cid-2", MAC: "aa:bb:cc:dd:ee:02"},
					{Identity: "cid-3", MAC: "aa:bb:cc:dd:ee:03"},
					{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01"},
				}
				_, events, cancel, done := startLoopTest(t, test.interval, targets, nil)

				defer stopLoopTest(t, cancel, done)

				synctest.Wait()
				time.Sleep(7*test.slot + time.Nanosecond)
				synctest.Wait()

				wantTargets := []string{"cid-1", "cid-2", "cid-3", "cid-4", "cid-1", "cid-2", "cid-3", "cid-4"}
				wantOffsets := []time.Duration{0, test.slot, 2 * test.slot, 3 * test.slot, 4 * test.slot, 5 * test.slot, 6 * test.slot, 7 * test.slot}

				assertLoopProbes(t, events, wantTargets, wantOffsets)
			})
		})
	}
}

func TestRunPollsSoonAfterWake(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		pace, events, cancel, done := startLoopTest(t, time.Hour, []rcisock.Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01"}}, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		assertLoopProbes(t, events, []string{"cid-1"}, []time.Duration{0})

		time.Sleep(10 * time.Second)
		pace.setIntervalAndWake(5 * time.Second)
		synctest.Wait()
		assertLoopProbes(t, events, []string{"cid-1", "cid-1"}, []time.Duration{0, 10 * time.Second})

		time.Sleep(5 * time.Second)
		synctest.Wait()
		assertLoopProbes(t, events, []string{"cid-1", "cid-1", "cid-1"}, []time.Duration{0, 10 * time.Second, 15 * time.Second})
	})
}

func TestRunNoticesDroppedConnectionDuringIdleWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		dialCalls := make(chan struct{}, 2)
		connections := make(chan net.Conn, 1)
		client := New(Config{
			PluginID:   "mws-page",
			Pace:       newTestPace(60 * time.Second),
			RetryDelay: time.Second,
			Dial: func(context.Context) (net.Conn, error) {
				dialCalls <- struct{}{}

				if len(dialCalls) > 1 {
					return nil, errors.New("test reconnect failure")
				}

				clientConnection, serverConnection := net.Pipe()
				connections <- serverConnection

				go serveTestConnection(t, serverConnection, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
					if frame.Op == "targets" {
						return rcisock.ResponseFrame{
							ID:      responseID(frame),
							Targets: []rcisock.Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01"}},
						}
					}

					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				})

				return clientConnection, nil
			},
		})
		ctx, cancel := context.WithCancel(context.Background())
		runDone := make(chan struct{})
		var serverConnection net.Conn

		defer func() {
			cancel()

			if serverConnection != nil {
				_ = serverConnection.Close()
			}

			synctest.Wait()
		}()

		go func() {
			client.Run(ctx)
			close(runDone)
		}()

		synctest.Wait()

		serverConnection = <-connections

		if !client.Diagnostics().Connected {
			t.Fatal("diagnostics report disconnected before peer closes")
		}

		if err := serverConnection.Close(); err != nil {
			t.Fatal(err)
		}

		synctest.Wait()

		diagnostics := client.Diagnostics()

		if diagnostics.Connected || diagnostics.LastDisconnectReason != "connection-error" {
			t.Fatalf("diagnostics after peer disconnect = %#v, want disconnected with connection-error", diagnostics)
		}

		if diagnostics.LastError == nil || diagnostics.LastError.Phase != "connection" || diagnostics.LastError.Code != "SOCKET_CLOSED" {
			t.Fatalf("LastError after idle peer disconnect = %#v, want connection/SOCKET_CLOSED", diagnostics.LastError)
		}

		time.Sleep(time.Second)
		synctest.Wait()

		if len(dialCalls) != 2 {
			t.Fatalf("dial calls after retry delay = %d, want reconnect attempt", len(dialCalls))
		}

		cancel()
		synctest.Wait()

		select {
		case <-runDone:
		default:
			t.Fatal("Client.Run did not stop after cancellation")
		}
	})
}

func TestRunSkipsNodeWithPollInFlight(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		releaseTelemetry := make(chan struct{})
		telemetryPoll := func(ctx context.Context, _ Target, _ Requester) error {
			select {
			case <-releaseTelemetry:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		_, events, cancel, done := startLoopTest(
			t,
			10*time.Second,
			[]rcisock.Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01"}},
			telemetryPoll,
		)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		time.Sleep(35 * time.Second)
		synctest.Wait()
		assertLoopProbes(t, events, []string{"cid-1"}, []time.Duration{0})

		close(releaseTelemetry)
		synctest.Wait()
		time.Sleep(5 * time.Second)
		synctest.Wait()
		assertLoopProbes(t, events, []string{"cid-1", "cid-1"}, []time.Duration{0, 40 * time.Second})
	})
}

func TestRunEnumeratesTargetsOncePerRound(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		targets := []rcisock.Target{
			{Identity: "cid-3", MAC: "aa:bb:cc:dd:ee:03"},
			{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01"},
			{Identity: "cid-2", MAC: "aa:bb:cc:dd:ee:02"},
		}
		_, events, cancel, done := startLoopTest(t, 30*time.Second, targets, nil)

		defer stopLoopTest(t, cancel, done)

		synctest.Wait()
		time.Sleep(95*time.Second + time.Nanosecond)
		synctest.Wait()

		wantTargets := []string{"cid-1", "cid-2", "cid-3", "cid-1", "cid-2", "cid-3", "cid-1", "cid-2", "cid-3", "cid-1"}
		wantOffsets := []time.Duration{0, 10 * time.Second, 20 * time.Second, 30 * time.Second, 40 * time.Second, 50 * time.Second, 60 * time.Second, 70 * time.Second, 80 * time.Second, 90 * time.Second}

		assertLoopProbes(t, events, wantTargets, wantOffsets)
		assertTargetOffsets(t, events, []time.Duration{0, 30 * time.Second, 60 * time.Second, 90 * time.Second})
	})
}

func TestClientDiagnosticsReportsCurrentPace(t *testing.T) {
	pace := newTestPace(5 * time.Second)
	client := New(Config{PluginID: "mws-page", Pace: pace})

	if got := client.Diagnostics().PollInterval; got != "5s" {
		t.Fatalf("PollInterval = %q, want 5s", got)
	}

	pace.setInterval(60 * time.Second)

	if got := client.Diagnostics().PollInterval; got != "1m0s" {
		t.Fatalf("PollInterval = %q, want 1m0s", got)
	}
}

type testPace struct {
	mu       sync.Mutex
	interval time.Duration
	wake     chan struct{}
}

func newTestPace(interval time.Duration) *testPace {
	return &testPace{interval: interval, wake: make(chan struct{}, 1)}
}

func (p *testPace) Interval() time.Duration {
	p.mu.Lock()

	defer p.mu.Unlock()

	return p.interval
}

func (p *testPace) Wake() <-chan struct{} {
	return p.wake
}

func (p *testPace) setInterval(interval time.Duration) {
	p.mu.Lock()

	p.interval = interval

	p.mu.Unlock()
}

func (p *testPace) setIntervalAndWake(interval time.Duration) {
	p.setInterval(interval)

	select {
	case p.wake <- struct{}{}:
	default:
	}
}

type loopTestEvent struct {
	target string
	at     time.Duration
}

type loopTestEvents struct {
	mu      sync.Mutex
	targets []time.Duration
	probes  []loopTestEvent
	powers  []time.Duration
}

func startLoopTest(
	t *testing.T,
	interval time.Duration,
	targets []rcisock.Target,
	telemetryPoll TelemetryPoll,
) (*testPace, *loopTestEvents, context.CancelFunc, <-chan struct{}) {
	_, pace, events, cancel, done := startLoopTestWithEvents(t, interval, targets, telemetryPoll, nil, nil)

	return pace, events, cancel, done
}

func startLoopTestWithEvents(
	t *testing.T,
	interval time.Duration,
	targets []rcisock.Target,
	telemetryPoll TelemetryPoll,
	eventRunner eventStreamRunner,
	respond func(rcisock.RequestFrame) (rcisock.ResponseFrame, bool),
) (*Client, *testPace, *loopTestEvents, context.CancelFunc, <-chan struct{}) {
	return startLoopTestWithTargetProvider(t, interval, func() []rcisock.Target { return targets }, telemetryPoll, eventRunner, respond)
}

func startLoopTestWithTargetProvider(
	t *testing.T,
	interval time.Duration,
	targetProvider func() []rcisock.Target,
	telemetryPoll TelemetryPoll,
	eventRunner eventStreamRunner,
	respond func(rcisock.RequestFrame) (rcisock.ResponseFrame, bool),
	adjust ...func(*Config),
) (*Client, *testPace, *loopTestEvents, context.CancelFunc, <-chan struct{}) {
	t.Helper()

	start := time.Now()
	pace := newTestPace(interval)
	events := &loopTestEvents{}
	config := Config{
		PluginID:      "mws-page",
		Pace:          pace,
		TelemetryPoll: telemetryPoll,
	}

	for _, change := range adjust {
		change(&config)
	}

	if eventRunner != nil {
		config.EventSocket = "test-events.sock"
		config.eventRunner = eventRunner
	}

	config.Dial = func(context.Context) (net.Conn, error) {
		clientConnection, serverConnection := net.Pipe()

		go serveTestConnection(t, serverConnection, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if frame.Op == "targets" {
				events.mu.Lock()

				events.targets = append(events.targets, time.Since(start))

				events.mu.Unlock()

				return rcisock.ResponseFrame{ID: responseID(frame), Targets: targetProvider()}
			}

			if frame.Method == "GET" && frame.Path == "rci/show/version" {
				events.mu.Lock()

				events.probes = append(events.probes, loopTestEvent{target: frame.Target, at: time.Since(start)})

				events.mu.Unlock()
			}

			if respond != nil {
				if response, handled := respond(frame); handled {
					if response.ID == nil {
						response.ID = responseID(frame)
					}

					return response
				}
			}

			if eventRunner != nil && frame.Method == "POST" {
				events.mu.Lock()

				events.powers = append(events.powers, time.Since(start))

				events.mu.Unlock()

				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: interfacePowerResponse()}
			}

			return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
		})

		return clientConnection, nil
	}
	client := New(config)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	go func() {
		client.Run(ctx)
		close(done)
	}()

	return client, pace, events, cancel, done
}

type powerReadLoopEvents struct {
	mu      sync.Mutex
	probes  []time.Duration
	powerAt []time.Duration
}

func startPowerReadLoopTest(
	t *testing.T,
	interval time.Duration,
	versionDelay func(int) time.Duration,
	powerReply func(int, rcisock.RequestFrame) rcisock.ResponseFrame,
) (*Client, *powerReadLoopEvents, context.CancelFunc, <-chan struct{}, <-chan net.Conn) {
	t.Helper()

	start := time.Now()
	events := &powerReadLoopEvents{}
	connections := make(chan net.Conn, 4)
	versionPoll := 0
	powerReads := 0
	dialAttempts := 0
	client := New(Config{
		PluginID: "mws-page",
		Pace:     newTestPace(interval),
		Dial: func(context.Context) (net.Conn, error) {
			dialAttempts++

			if dialAttempts > 1 {
				return nil, errors.New("test dial failure after first connection")
			}

			clientConnection, serverConnection := net.Pipe()
			connections <- serverConnection

			go serveTestConnection(t, serverConnection, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if frame.Op == "targets" {
					return rcisock.ResponseFrame{
						ID:      responseID(frame),
						Targets: []rcisock.Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01"}},
					}
				}

				if frame.Method == "GET" && frame.Path == "rci/show/version" {
					versionPoll++

					events.mu.Lock()

					events.probes = append(events.probes, time.Since(start))

					events.mu.Unlock()

					if versionDelay != nil {
						if delay := versionDelay(versionPoll); delay > 0 {
							time.Sleep(delay)
						}
					}

					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				}

				if frame.Method == "POST" && frame.Path == "rci/" {
					powerReads++

					events.mu.Lock()

					events.powerAt = append(events.powerAt, time.Since(start))

					events.mu.Unlock()

					if powerReply != nil {
						return powerReply(powerReads, frame)
					}

					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: interfacePowerResponse()}
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
			})

			return clientConnection, nil
		},
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	go func() {
		client.Run(ctx)
		close(done)
	}()

	return client, events, cancel, done, connections
}

func assertPowerReadTimes(t *testing.T, events *powerReadLoopEvents, want []time.Duration) {
	t.Helper()
	events.mu.Lock()

	got := append([]time.Duration(nil), events.powerAt...)

	events.mu.Unlock()

	if len(got) != len(want) {
		t.Fatalf("power read count = %d, want %d; times = %#v", len(got), len(want), got)
	}

	for index, at := range want {
		if got[index] != at {
			t.Fatalf("power read %d at %s, want %s", index, got[index], at)
		}
	}
}

func assertPowerProbeCount(t *testing.T, events *powerReadLoopEvents, want int) {
	t.Helper()
	events.mu.Lock()

	got := len(events.probes)

	events.mu.Unlock()

	if got != want {
		t.Fatalf("version probe count = %d, want %d", got, want)
	}
}

func interfacePowerResponseWithValues(twoG, fiveG int) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`[
		{"show":{"sc":{"interface":{"WifiMaster0":{"power":"%d"}}}}},
		{"show":{"sc":{"interface":{"WifiMaster1":{"power":"%d"}}}}}
	]`, twoG, fiveG))
}

func assertLoopProbes(t *testing.T, events *loopTestEvents, targets []string, offsets []time.Duration) {
	t.Helper()

	events.mu.Lock()

	defer events.mu.Unlock()

	if len(events.probes) != len(targets) {
		t.Fatalf("probe count = %d, want %d; probes = %#v", len(events.probes), len(targets), events.probes)
	}

	for index, wantTarget := range targets {
		probe := events.probes[index]

		if probe.target != wantTarget || probe.at != offsets[index] {
			t.Fatalf("probe %d = (%q, %s), want (%q, %s)", index, probe.target, probe.at, wantTarget, offsets[index])
		}
	}
}

func assertTargetOffsets(t *testing.T, events *loopTestEvents, offsets []time.Duration) {
	t.Helper()
	events.mu.Lock()

	defer events.mu.Unlock()

	if len(events.targets) != len(offsets) {
		t.Fatalf("targets count = %d, want %d; offsets = %#v", len(events.targets), len(offsets), events.targets)
	}

	for index, offset := range offsets {
		if events.targets[index] != offset {
			t.Fatalf("targets frame %d at %s, want %s", index, events.targets[index], offset)
		}
	}
}

func stopLoopTest(t *testing.T, cancel context.CancelFunc, done <-chan struct{}) {
	t.Helper()
	cancel()
	synctest.Wait()

	select {
	case <-done:
	default:
		t.Fatal("Client.Run did not return after cancellation")
	}

	synctest.Wait()
}

func TestClientSnapshotUsesVisibilityPredicateAndMacOrdering(t *testing.T) {
	client := New(Config{PluginID: "mws-page"})
	now := time.Now().UTC()
	client.store.records = map[string]targetRecord{
		"live":  {target: Target{Identity: "live", MAC: "cc:cc:cc:cc:cc:cc"}, session: &sessionState{live: true, lastSeenAt: now}},
		"miss1": {target: Target{Identity: "miss1", MAC: "dd:dd:dd:dd:dd:dd"}, session: &sessionState{misses: 1, lastSeenAt: now}},
		"miss2": {target: Target{Identity: "miss2", MAC: "aa:aa:aa:aa:aa:aa"}, session: &sessionState{misses: 2, lastSeenAt: now}},
	}

	sessions := client.Snapshot()

	if len(sessions) != 2 {
		t.Fatalf("sessions = %#v, want live and two-miss sessions", sessions)
	}

	if sessions[0].Identity != "miss2" || sessions[0].Live || sessions[1].Identity != "live" || !sessions[1].Live {
		t.Fatalf("sessions = %#v, want MAC order with one-miss session omitted", sessions)
	}
}

func TestClientRetainsStateWhenSocketCloses(t *testing.T) {
	var attemptsMu sync.Mutex
	attempts := 0
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: 10 * time.Millisecond,
		RetryDelay:   10 * time.Millisecond,
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			attemptsMu.Lock()

			attempts++
			attempt := attempts

			attemptsMu.Unlock()

			go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if attempt == 1 && frame.Op == "targets" {
					return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}}}
				}

				if attempt == 1 {
					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Error: &rcisock.Error{Code: "not-permitted", Message: "not-permitted"}}
			})

			if attempt == 1 {
				go func() {
					time.Sleep(20 * time.Millisecond)

					_ = serverConn.Close()
				}()
			}

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	waitFor(t, func() bool { return len(client.Snapshot()) == 1 })
	waitFor(t, func() bool {
		sessions := client.Snapshot()

		return len(sessions) == 1 && !sessions[0].Live
	})
	cancel()
}

func TestClientReconnectsAfterServerRestart(t *testing.T) {
	var attemptsMu sync.Mutex
	attempts := 0
	firstTargets := make(chan struct{}, 1)
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: 5 * time.Millisecond,
		RetryDelay:   5 * time.Millisecond,
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			attemptsMu.Lock()

			attempts++
			attempt := attempts

			attemptsMu.Unlock()

			go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if frame.Op == "targets" {
					if attempt == 1 {
						select {
						case firstTargets <- struct{}{}:
						default:
						}
					}

					return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}}}
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
			})

			if attempt == 1 {
				go func() {
					<-firstTargets
					time.Sleep(time.Millisecond)

					_ = serverConn.Close()
				}()
			}

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	waitFor(t, func() bool {
		diagnostics := client.Diagnostics()
		sessions := client.Snapshot()

		return diagnostics.ConnectionAttempts >= 2 && diagnostics.ReconnectCount >= 1 && diagnostics.Connected &&
			diagnostics.TargetCount == 1 && diagnostics.SessionCount == 1 && len(sessions) == 1 && sessions[0].Live
	})

	if sessions := client.Snapshot(); len(sessions) != 1 || !sessions[0].Live {
		t.Fatalf("sessions after reconnect = %#v, want one live session", sessions)
	}
}

func TestClientKeepsConnectionAfterOneTargetTimeout(t *testing.T) {
	telemetryFinished := make(chan error, 1)
	controlledCalls := make(chan controlledCall, 8)
	var client *Client
	var telemetryOnce sync.Once
	client = New(Config{
		PluginID:     "mws-page",
		PollInterval: 10 * time.Millisecond,
		IOTimeout:    20 * time.Millisecond,
		RetryDelay:   5 * time.Millisecond,
		TelemetryPoll: func(ctx context.Context, target Target, requester Requester) error {
			if target.Identity != "cid-1" {
				return nil
			}

			shouldTimeout := false

			telemetryOnce.Do(func() { shouldTimeout = true })

			if !shouldTimeout {
				return nil
			}

			_, err := requester.Do(ctx, Request{Method: "POST", Path: "rci/", Body: []byte(`{"query":"cpu"}`)})

			client.RecordTelemetryPhase(target.Identity, "system", 0, err)

			telemetryFinished <- err

			return err
		},
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			startControlledTestConnection(t, serverConn, controlledCalls, []Target{
				{Identity: "cid-1", Name: "Router", MAC: "aa:bb:cc:dd:ee:01"},
				{Identity: "cid-2", Name: "Extender", MAC: "aa:bb:cc:dd:ee:02"},
			})

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	probe := nextControlledCall(t, controlledCalls)

	if probe.frame.Target != "cid-1" || probe.frame.Path != "rci/show/version" {
		t.Fatalf("first request = %#v, want cid-1 probe", probe.frame)
	}

	probe.reply()

	telemetry := nextControlledCall(t, controlledCalls)

	if telemetry.frame.Target != "cid-1" || telemetry.frame.Method != "POST" {
		t.Fatalf("stalled request = %#v, want cid-1 telemetry", telemetry.frame)
	}

	select {
	case err := <-telemetryFinished:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("telemetry error = %v, want deadline exceeded", err)
		}
	case <-time.After(time.Second):
		t.Fatal("stalled telemetry request was not bounded")
	}

	telemetry.reply()

	for {
		call := nextControlledCall(t, controlledCalls)

		if call.frame.Method == "POST" && call.frame.Path == "rci/" {
			call.replyWithBody(interfacePowerResponse())
		} else {
			call.reply()
		}

		if call.frame.Target == "cid-2" && call.frame.Path == "rci/show/version" {
			break
		}
	}

	waitFor(t, func() bool {
		diagnostics := client.Diagnostics()
		other, ok := targetDiagnostics(diagnostics, "cid-2")

		return diagnostics.ConnectionAttempts == 1 && diagnostics.Connected && ok && other.Live
	})

	first, ok := targetDiagnostics(client.Diagnostics(), "cid-1")

	if !ok || first.Telemetry.System.LastError == nil || first.Telemetry.System.LastError.Code != "REQUEST_TIMEOUT" {
		t.Fatalf("timed-out telemetry diagnostic = %#v, want REQUEST_TIMEOUT", first.Telemetry.System.LastError)
	}
}

func TestClientReconnectsAfterThreeConsecutiveTimeouts(t *testing.T) {
	dialAttempts := 0
	firstConnectionCalls := make(chan controlledCall, 8)
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Millisecond,
		RetryDelay:   30 * time.Millisecond,
		IOTimeout:    20 * time.Millisecond,
		Dial: func(context.Context) (net.Conn, error) {
			dialAttempts++
			clientConn, serverConn := net.Pipe()

			if dialAttempts == 1 {
				startControlledTestConnection(t, serverConn, firstConnectionCalls, testRCITargets())
			} else {
				go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
					if frame.Op == "targets" {
						return testTargetResponse(frame)
					}

					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				})
			}

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	for misses := 1; misses <= maxConsecutiveCallTimeouts; misses++ {
		call := nextControlledCall(t, firstConnectionCalls)

		if call.frame.Method != "GET" || call.frame.Path != "rci/show/version" {
			t.Fatalf("timed-out request = %#v, want probe", call.frame)
		}

		waitForProbeTimeouts(t, client, misses)
		call.reply()

		if misses < maxConsecutiveCallTimeouts && client.Diagnostics().ConnectionAttempts != 1 {
			t.Fatalf("connection attempts after timeout %d = %d, want 1", misses, client.Diagnostics().ConnectionAttempts)
		}
	}

	waitFor(t, func() bool {
		diagnostics := client.Diagnostics()

		return diagnostics.ConnectionAttempts >= 2 && diagnostics.ReconnectCount >= 1 && diagnostics.Connected
	})

	waitFor(t, func() bool {
		target, ok := targetDiagnostics(client.Diagnostics(), "cid-1")

		return ok && target.Live
	})
}

func TestClientIgnoresLateOldRPCResultForTimeoutStreak(t *testing.T) {
	client := New(Config{PluginID: "mws-page"})
	oldConnection, oldPeer := net.Pipe()
	newConnection, newPeer := net.Pipe()
	oldRPC := rcisock.NewClient(oldConnection)
	newRPC := rcisock.NewClient(newConnection)

	defer closeTestConnection(t, oldPeer)

	defer closeTestConnection(t, newPeer)

	defer closeTestConnection(t, oldRPC)

	defer closeTestConnection(t, newRPC)

	client.dispatch.setRPC(oldRPC)
	client.dispatch.setRPC(newRPC)
	client.dispatch.observeCallResult(newRPC, context.DeadlineExceeded)
	client.dispatch.observeCallResult(newRPC, context.DeadlineExceeded)

	select {
	case <-newRPC.Done():
		t.Fatal("new RPC closed before third timeout")
	default:
	}

	_ = oldRPC.Close()

	client.dispatch.observeCallResult(oldRPC, rcisock.ErrClosed)
	client.dispatch.observeCallResult(newRPC, context.DeadlineExceeded)

	select {
	case <-newRPC.Done():
	case <-time.After(time.Second):
		t.Fatal("new RPC stayed open after its third timeout")
	}
}

func TestClientSuccessfulReplyResetsTimeoutStreak(t *testing.T) {
	dialAttempts := 0
	firstConnectionCalls := make(chan controlledCall, 8)
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Millisecond,
		RetryDelay:   30 * time.Millisecond,
		IOTimeout:    20 * time.Millisecond,
		Dial: func(context.Context) (net.Conn, error) {
			dialAttempts++
			clientConn, serverConn := net.Pipe()

			if dialAttempts == 1 {
				startControlledTestConnection(t, serverConn, firstConnectionCalls, testRCITargets())
			} else {
				go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
					if frame.Op == "targets" {
						return testTargetResponse(frame)
					}

					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				})
			}

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	firstTimeout := nextControlledCall(t, firstConnectionCalls)

	waitForProbeTimeouts(t, client, 1)
	firstTimeout.reply()

	success := nextControlledCall(t, firstConnectionCalls)

	success.reply()

	powerRead := nextControlledCall(t, firstConnectionCalls)

	powerRead.replyWithBody(interfacePowerResponse())

	waitFor(t, func() bool {
		target, ok := targetDiagnostics(client.Diagnostics(), "cid-1")

		return ok && target.Live && target.Misses == 0 && target.LastProbeError == nil
	})

	for misses := 1; misses <= 2; misses++ {
		call := nextControlledCall(t, firstConnectionCalls)

		waitForProbeTimeouts(t, client, misses)
		call.reply()

		if client.Diagnostics().ConnectionAttempts != 1 {
			t.Fatalf("connection attempts after post-success timeout %d = %d, want 1", misses, client.Diagnostics().ConnectionAttempts)
		}
	}

	thirdTimeout := nextControlledCall(t, firstConnectionCalls)

	waitForProbeTimeouts(t, client, 3)
	thirdTimeout.reply()

	waitFor(t, func() bool {
		diagnostics := client.Diagnostics()

		return diagnostics.ConnectionAttempts >= 2 && diagnostics.ReconnectCount >= 1 && diagnostics.Connected
	})
}

func TestClientTreatsUnavailableSocketAsEmpty(t *testing.T) {
	client := New(Config{Dial: func(context.Context) (net.Conn, error) {
		return nil, errors.New("socket absent")
	}, RetryDelay: 5 * time.Millisecond})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)

	defer cancel()

	client.Run(ctx)

	if sessions := client.Snapshot(); len(sessions) != 0 {
		t.Fatalf("sessions = %#v, want empty", sessions)
	}
}

func TestClientDiagnosticsReportsSocketDialFailure(t *testing.T) {
	client := New(Config{
		PluginID: "mws-page",
		Path:     "/run/mws-page/rci-session.sock",
		Dial: func(context.Context) (net.Conn, error) {
			return nil, errors.New("socket absent")
		},
		RetryDelay: 5 * time.Millisecond,
	})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)

	defer cancel()

	client.Run(ctx)

	diagnostics := client.Diagnostics()

	if !diagnostics.PluginIDPresent || diagnostics.SocketPath != "/run/mws-page/rci-session.sock" {
		t.Fatalf("configuration diagnostics = %#v", diagnostics)
	}

	if diagnostics.Connected || diagnostics.TargetCount != 0 || diagnostics.SessionCount != 0 {
		t.Fatalf("connection diagnostics = %#v", diagnostics)
	}

	if diagnostics.LastError == nil || diagnostics.LastError.Phase != "connection" || diagnostics.LastError.Code != "SOCKET_UNAVAILABLE" {
		t.Fatalf("last error = %#v", diagnostics.LastError)
	}

	encoded, err := json.Marshal(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	if strings.Contains(string(encoded), "socket absent") {
		t.Fatalf("diagnostics leaked transport error: %s", encoded)
	}
}

func TestClientDiagnosticsReportsTargetProbeFailure(t *testing.T) {
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Hour,
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if frame.Op == "targets" {
					return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}}}
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Error: &rcisock.Error{Code: "target-unreachable", Message: "target-unreachable"}}
			})

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	waitFor(t, func() bool {
		diagnostics := client.Diagnostics()

		return diagnostics.LastError != nil && diagnostics.LastError.Phase == "target-probe"
	})

	diagnostics := client.Diagnostics()

	if !diagnostics.Connected || diagnostics.TargetCount != 1 || diagnostics.SessionCount != 0 {
		t.Fatalf("target diagnostics = %#v", diagnostics)
	}

	if diagnostics.LastError.Identity != "cid-1" || diagnostics.LastError.Code != "TARGET_UNREACHABLE" {
		t.Fatalf("last error = %#v", diagnostics.LastError)
	}
}

func TestClientDiagnosticsReportsTelemetryFailure(t *testing.T) {
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Hour,
		TelemetryPoll: func(context.Context, Target, Requester) error {
			return errors.New("response parse failed")
		},
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if frame.Op == "targets" {
					return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}}}
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
			})

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	waitFor(t, func() bool {
		diagnostics := client.Diagnostics()

		return diagnostics.LastError != nil && diagnostics.LastError.Phase == "telemetry"
	})

	diagnostics := client.Diagnostics()

	if diagnostics.TargetCount != 1 || diagnostics.SessionCount != 1 || !diagnostics.LastTelemetryAt.IsZero() {
		t.Fatalf("telemetry diagnostics = %#v", diagnostics)
	}

	if diagnostics.LastError.Identity != "cid-1" || diagnostics.LastError.Code != "TELEMETRY_FAILED" {
		t.Fatalf("last error = %#v", diagnostics.LastError)
	}

	encoded, err := json.Marshal(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	if strings.Contains(string(encoded), "response parse failed") {
		t.Fatalf("diagnostics leaked telemetry error: %s", encoded)
	}
}

func TestClientDiagnosticsTracksTargetLifecycleDetails(t *testing.T) {
	client := New(Config{PluginID: "mws-page"})
	working := Target{Identity: "cid-1", Name: "Working", MAC: "aa:bb:cc:dd:ee:ff"}
	missing := Target{Identity: "cid-2", Name: "Missing", MAC: "11:22:33:44:55:66"}

	if err := client.updateTargets([]Target{working, missing}); err != nil {
		t.Fatal(err)
	}

	client.applyResult(working, rcisock.ResponseFrame{Status: 200}, nil)
	client.applyResult(missing, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: "no-session-for-target"})

	diagnostics := client.Diagnostics()
	encoded, err := json.Marshal(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	var state map[string]any

	if err := json.Unmarshal(encoded, &state); err != nil {
		t.Fatal(err)
	}

	targets, ok := state["targets"].([]any)

	if !ok || len(targets) != 2 {
		t.Fatalf("targets = %#v, want two target diagnostics", state["targets"])
	}

	workingState := targetDiagnosticMap(t, targets, "cid-1")

	if workingState["present"] != true || workingState["sessionPresent"] != true || workingState["live"] != true || workingState["lastProbeStatus"] != float64(200) {
		t.Fatalf("working target diagnostics = %#v", workingState)
	}

	missingState := targetDiagnosticMap(t, targets, "cid-2")

	if missingState["present"] != true || missingState["sessionPresent"] != false || missingState["sessionReason"] != "evicted:no-session-for-target" {
		t.Fatalf("missing target diagnostics = %#v", missingState)
	}

	client.clear()

	diagnostics = client.Diagnostics()
	encoded, err = json.Marshal(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	if err := json.Unmarshal(encoded, &state); err != nil {
		t.Fatal(err)
	}

	workingState = targetDiagnosticMap(t, state["targets"].([]any), "cid-1")

	if workingState["present"] != false || workingState["sessionPresent"] != false || workingState["sessionReason"] != "connection-reset" {
		t.Fatalf("reset target diagnostics = %#v", workingState)
	}

	change, ok := state["lastTargetChange"].(map[string]any)

	if !ok || change["reason"] != "connection-reset" {
		t.Fatalf("last target change = %#v", state["lastTargetChange"])
	}
}

func TestClientDiagnosticsTracksConnectionLifecycle(t *testing.T) {
	client := New(Config{
		PluginID:   "mws-page",
		RetryDelay: 5 * time.Millisecond,
		Dial: func(context.Context) (net.Conn, error) {
			return nil, errors.New("socket absent")
		},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)

	defer cancel()

	client.Run(ctx)

	diagnostics := client.Diagnostics()

	if diagnostics.ConnectionAttempts == 0 || diagnostics.LastDisconnectedAt.IsZero() || diagnostics.LastDisconnectReason == "" {
		t.Fatalf("connection lifecycle diagnostics = %#v", diagnostics)
	}
}

func TestClientDiagnosticsTracksTelemetryPhases(t *testing.T) {
	client := New(Config{PluginID: "mws-page"})
	target := Target{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := client.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	client.RecordTelemetryPhase(target.Identity, "cpuRrd", 503, errors.New("secret transport detail"))
	client.RecordTelemetryPhase(target.Identity, "memoryRrd", 200, nil)

	diagnostics := client.Diagnostics()
	encoded, err := json.Marshal(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	if strings.Contains(string(encoded), "secret transport detail") {
		t.Fatalf("diagnostics leaked telemetry error: %s", encoded)
	}

	var state map[string]any

	if err := json.Unmarshal(encoded, &state); err != nil {
		t.Fatal(err)
	}

	targetState := targetDiagnosticMap(t, state["targets"].([]any), target.Identity)
	telemetryState, ok := targetState["telemetry"].(map[string]any)

	if !ok {
		t.Fatalf("telemetry diagnostics = %#v", targetState["telemetry"])
	}

	cpu, ok := telemetryState["cpuRrd"].(map[string]any)

	if !ok || cpu["lastError"] == nil || cpu["lastAttemptAt"] == nil {
		t.Fatalf("cpu telemetry diagnostics = %#v", telemetryState["cpuRrd"])
	}

	memory, ok := telemetryState["memoryRrd"].(map[string]any)

	if !ok || memory["lastSuccessAt"] == nil || memory["lastError"] != nil {
		t.Fatalf("memory telemetry diagnostics = %#v", telemetryState["memoryRrd"])
	}
}

func TestClientRequiresTwoConsecutiveFailuresBeforeFalse(t *testing.T) {
	for _, code := range []string{"target-unreachable", "session-invalid", "redirect-rejected", "resolver-unavailable", "secure-endpoint-unavailable", "tls-verification-failed"} {
		t.Run(code, func(t *testing.T) {
			client := New(Config{PluginID: "mws-page"})
			target := Target{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}

			if err := client.updateTargets([]Target{target}); err != nil {
				t.Fatal(err)
			}

			client.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: code})

			if sessions := client.Snapshot(); len(sessions) != 0 {
				t.Fatalf("after one miss sessions = %#v, want empty", sessions)
			}

			client.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: code})

			if sessions := client.Snapshot(); len(sessions) != 1 || sessions[0] != (Session{Identity: target.Identity, Mac: target.MAC, Live: false}) {
				t.Fatalf("after two misses sessions = %#v, want configured failure", sessions)
			}
		})
	}
}

func TestClientRetainsLastKnownSessionDuringConnectionReset(t *testing.T) {
	client := New(Config{PluginID: "mws-page", SessionRetention: time.Minute})
	target := Target{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := client.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	client.applyResult(target, rcisock.ResponseFrame{Status: 200}, nil)

	client.markDisconnected("connection-reset")

	sessions := client.Snapshot()

	if len(sessions) != 1 || sessions[0].Identity != target.Identity || sessions[0].Mac != target.MAC || sessions[0].Live {
		t.Fatalf("sessions during reconnect = %#v, want one non-live retained session", sessions)
	}
}

func TestClientExpiresRetainedSessionAfterConnectionRetention(t *testing.T) {
	client := New(Config{PluginID: "mws-page", SessionRetention: time.Minute})
	target := Target{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := client.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	client.store.mu.Lock()

	record := client.store.records[target.Identity]
	record.session.lastSeenAt = time.Now().UTC().Add(-2 * time.Minute)
	client.store.records[target.Identity] = record

	client.store.mu.Unlock()

	client.store.expireStaleSessions()

	if sessions := client.Snapshot(); len(sessions) != 0 {
		t.Fatalf("expired sessions = %#v, want empty", sessions)
	}
}

func TestClientRunsTelemetryPollThroughAuthenticatedRequester(t *testing.T) {
	requests := make(chan Request, 3)
	polled := make(chan struct{})
	var pollOnce sync.Once
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Hour,
		TelemetryPoll: func(ctx context.Context, target Target, requester Requester) error {
			if target.Identity != "cid-1" {
				t.Fatalf("target = %#v", target)
			}

			for _, request := range []Request{
				{Method: "POST", Path: "rci/", Body: []byte(`{"query":"system"}`)},
				{Method: "POST", Path: "rci/", Body: []byte(`{"query":"cpu"}`)},
				{Method: "POST", Path: "rci/", Body: []byte(`{"query":"memory"}`)},
			} {
				response, err := requester.Do(ctx, request)
				if err != nil || response.Status != 200 {
					t.Fatalf("telemetry response = %#v, err = %v", response, err)
				}
			}

			pollOnce.Do(func() { close(polled) })

			return nil
		},
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if frame.Op == "targets" {
					return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}}}
				}

				if frame.Target != "cid-1" {
					t.Errorf("telemetry target = %q, want cid-1", frame.Target)
				}

				if frame.Method == "GET" && frame.Path == "rci/show/version" {
					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				}

				requests <- Request{Method: frame.Method, Path: frame.Path, Body: append([]byte(nil), frame.Body...)}

				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
			})

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	select {
	case <-polled:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("telemetry poll did not run")
	}

	for index, want := range []string{"{\"query\":\"system\"}", "{\"query\":\"cpu\"}", "{\"query\":\"memory\"}"} {
		select {
		case request := <-requests:
			if request.Method != "POST" || request.Path != "rci/" || string(request.Body) != want {
				t.Fatalf("request %d = %#v, want POST rci/ %s", index, request, want)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatalf("request %d missing", index)
		}
	}

	diagnostics := client.Diagnostics()

	if !diagnostics.Connected || diagnostics.TargetCount != 1 || diagnostics.SessionCount != 1 || diagnostics.LastTelemetryAt.IsZero() {
		t.Fatalf("successful telemetry diagnostics = %#v", diagnostics)
	}
}

func TestClientPollsBothInterfacePowersWithoutTelemetryPoll(t *testing.T) {
	requestBody := make(chan []byte, 1)
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Hour,
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
				if frame.Op == "targets" {
					return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}}}
				}

				if frame.Method == "GET" && frame.Path == "rci/show/version" {
					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
				}

				if frame.Method == "POST" && frame.Path == "rci/" {
					requestBody <- append([]byte(nil), frame.Body...)

					return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: interfacePowerResponse()}
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
			})

			return clientConn, nil
		},
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	select {
	case body := <-requestBody:
		assertInterfacePowerRequest(t, body)
	case <-time.After(500 * time.Millisecond):
		t.Fatal("interface power request did not run without telemetry poll")
	}

	waitFor(t, func() bool {
		sessions := client.Snapshot()

		return len(sessions) == 1 && sessions[0].Power2G.Available && sessions[0].Power5G.Available &&
			sessions[0].Power2G.Value != nil && *sessions[0].Power2G.Value == 75 &&
			sessions[0].Power5G.Value != nil && *sessions[0].Power5G.Value == 100
	})
}

func TestClientPowerReadFailureDoesNotAffectTelemetry(t *testing.T) {
	telemetryDone := make(chan struct{}, 1)
	powerAttempt := make(chan struct{}, 1)
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Hour,
		TelemetryPoll: func(ctx context.Context, _ Target, requester Requester) error {
			response, err := requester.Do(ctx, Request{Method: "POST", Path: "rci/", Body: []byte(`{"telemetry":true}`)})
			if err != nil || response.Status != 200 {
				return errors.New("telemetry request failed")
			}

			telemetryDone <- struct{}{}

			return nil
		},
		Dial: powerTestDial(t, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if frame.Method == "POST" && frame.Path == "rci/" && string(frame.Body) != `{"telemetry":true}` {
				powerAttempt <- struct{}{}

				return rcisock.ResponseFrame{ID: responseID(frame), Error: &rcisock.Error{Code: "power-failed", Message: "power-failed"}}
			}

			return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
		}),
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	select {
	case <-telemetryDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("telemetry poll did not succeed")
	}

	select {
	case <-powerAttempt:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("power poll did not run")
	}

	waitFor(t, func() bool {
		diagnostics := client.Diagnostics()

		return !diagnostics.LastTelemetryAt.IsZero() && diagnostics.ConnectionAttempts == 1 && diagnostics.LastError == nil
	})
}

func TestClientPollsPowerAfterTelemetryFailure(t *testing.T) {
	powerAttempt := make(chan struct{}, 1)
	client := New(Config{
		PluginID:     "mws-page",
		PollInterval: time.Hour,
		TelemetryPoll: func(context.Context, Target, Requester) error {
			return errors.New("telemetry failed")
		},
		Dial: powerTestDial(t, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if frame.Method == "POST" && frame.Path == "rci/" {
				powerAttempt <- struct{}{}

				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: interfacePowerResponse()}
			}

			return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
		}),
	})

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	select {
	case <-powerAttempt:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("power poll did not run after telemetry failure")
	}
}

func powerTestDial(t *testing.T, respond func(rcisock.RequestFrame) rcisock.ResponseFrame) func(context.Context) (net.Conn, error) {
	t.Helper()

	return func(context.Context) (net.Conn, error) {
		clientConn, serverConn := net.Pipe()

		go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if frame.Op == "targets" {
				return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff"}}}
			}

			if frame.Method == "GET" && frame.Path == "rci/show/version" {
				return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
			}

			return respond(frame)
		})

		return clientConn, nil
	}
}

func interfacePowerResponse() json.RawMessage {
	return json.RawMessage(`[
		{"show":{"sc":{"interface":{"WifiMaster0":{"power":"75"}}}}},
		{"show":{"sc":{"interface":{"WifiMaster1":{}}}}}
	]`)
}

func assertInterfacePowerRequest(t *testing.T, body []byte) {
	t.Helper()

	var queries []map[string]any

	if err := json.Unmarshal(body, &queries); err != nil {
		t.Fatalf("power request body = %s: %v", body, err)
	}

	if len(queries) != 2 {
		t.Fatalf("power query count = %d, want 2", len(queries))
	}

	for index, name := range []string{"WifiMaster0", "WifiMaster1"} {
		show, ok := queries[index]["show"].(map[string]any)

		if !ok {
			t.Fatalf("query %d show = %#v", index, queries[index]["show"])
		}

		sc, ok := show["sc"].(map[string]any)

		if !ok {
			t.Fatalf("query %d sc = %#v", index, show["sc"])
		}

		interfaceQuery, ok := sc["interface"].(map[string]any)

		if !ok || interfaceQuery["name"] != name {
			t.Fatalf("query %d interface = %#v, want name %s", index, sc["interface"], name)
		}
	}
}

type controlledCall struct {
	frame    rcisock.RequestFrame
	response chan rcisock.ResponseFrame
}

func (call controlledCall) reply() {
	call.replyWithBody(json.RawMessage(`{}`))
}

func (call controlledCall) replyWithBody(body json.RawMessage) {
	call.response <- rcisock.ResponseFrame{
		ID: responseID(call.frame), Status: 200, Body: body,
	}
}

func startControlledTestConnection(
	t *testing.T,
	connection net.Conn,
	calls chan<- controlledCall,
	targets []Target,
) {
	t.Helper()

	stop := make(chan struct{})
	var stopOnce sync.Once

	t.Cleanup(func() {
		stopOnce.Do(func() { close(stop) })

		_ = connection.Close()
	})

	go serveTestConnection(t, connection, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
		if frame.Op == "targets" {
			converted := make([]rcisock.Target, len(targets))

			for index, target := range targets {
				converted[index] = rcisock.Target{Identity: target.Identity, Name: target.Name, MAC: target.MAC}
			}

			return rcisock.ResponseFrame{ID: responseID(frame), Targets: converted}
		}

		call := controlledCall{frame: frame, response: make(chan rcisock.ResponseFrame, 1)}

		select {
		case calls <- call:
		case <-stop:
			return rcisock.ResponseFrame{}
		}

		select {
		case response := <-call.response:
			return response
		case <-stop:
			return rcisock.ResponseFrame{}
		}
	})
}

func testRCITargets() []Target {
	return []Target{{Identity: "cid-1", Name: "Router", MAC: "aa:bb:cc:dd:ee:01"}}
}

func testTargetResponse(frame rcisock.RequestFrame) rcisock.ResponseFrame {
	targets := testRCITargets()
	converted := make([]rcisock.Target, len(targets))

	for index, target := range targets {
		converted[index] = rcisock.Target{Identity: target.Identity, Name: target.Name, MAC: target.MAC}
	}

	return rcisock.ResponseFrame{ID: responseID(frame), Targets: converted}
}

func nextControlledCall(t *testing.T, calls <-chan controlledCall) controlledCall {
	t.Helper()

	select {
	case call := <-calls:
		return call
	case <-time.After(time.Second):
		t.Fatal("server did not receive the next request")

		return controlledCall{}
	}
}

func waitForProbeTimeouts(t *testing.T, client *Client, misses int) {
	t.Helper()

	waitFor(t, func() bool {
		target, ok := targetDiagnostics(client.Diagnostics(), "cid-1")

		return ok && target.Misses >= misses && target.LastProbeError != nil && target.LastProbeError.Code == "REQUEST_TIMEOUT"
	})
}

func targetDiagnostics(diagnostics Diagnostics, identity string) (TargetDiagnostics, bool) {
	for _, target := range diagnostics.Targets {
		if target.Identity == identity {
			return target, true
		}
	}

	return TargetDiagnostics{}, false
}

func serveTestConnection(t *testing.T, connection net.Conn, respond func(rcisock.RequestFrame) rcisock.ResponseFrame) {
	t.Helper()

	defer connection.Close()

	reader := rcisock.NewReader[rcisock.RequestFrame](connection, 64<<10)
	hello, err := reader.Next()
	if err != nil {
		return
	}

	if hello.Hello == nil || hello.Hello.PluginID != "mws-page" || hello.Hello.Proto != 1 {
		t.Errorf("hello = %#v, want mws-page protocol 1", hello.Hello)

		return
	}

	if err := rcisock.WriteFrame(connection, rcisock.ResponseFrame{Hello: &rcisock.ServerHello{Proto: rcisock.ProtocolVersion, OK: true}}); err != nil {
		return
	}

	for {
		frame, err := reader.Next()
		if err != nil {
			return
		}

		response := respond(frame)

		if err := rcisock.WriteFrame(connection, response); err != nil {
			return
		}
	}
}

func newTestRPC(t *testing.T, respond func(rcisock.RequestFrame) rcisock.ResponseFrame) *rcisock.Client {
	t.Helper()

	clientConn, serverConn := net.Pipe()

	go serveTestConnection(t, serverConn, respond)

	rpc := rcisock.NewClient(clientConn, rcisock.WithIOTimeout(time.Second), rcisock.WithHandshakeTimeout(time.Second))

	if err := rpc.Handshake(context.Background(), rcisock.ClientHello{PluginID: "mws-page", Proto: rcisock.ProtocolVersion}); err != nil {
		rpc.Close()
		t.Fatalf("test RPC handshake: %v", err)
	}

	return rpc
}

func responseID(frame rcisock.RequestFrame) *int64 {
	id := frame.ID

	return &id
}

func waitFor(t *testing.T, predicate func() bool) {
	t.Helper()

	deadline := time.Now().Add(500 * time.Millisecond)

	for time.Now().Before(deadline) {
		if predicate() {
			return
		}

		time.Sleep(2 * time.Millisecond)
	}

	t.Fatal("condition did not become true")
}

func targetDiagnosticMap(t *testing.T, targets []any, identity string) map[string]any {
	t.Helper()

	for _, item := range targets {
		target, ok := item.(map[string]any)

		if ok && target["identity"] == identity {
			return target
		}
	}

	t.Fatalf("target %q not found in %#v", identity, targets)

	return nil
}

func TestRunExpiresStaleSessionsWhileDisconnectedWithNoReader(t *testing.T) {
	var clockMu sync.Mutex

	current := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	now := func() time.Time {
		clockMu.Lock()

		defer clockMu.Unlock()

		return current
	}
	dials := make(chan struct{}, 1)
	client := New(Config{
		PluginID:         "mws-page",
		SessionRetention: time.Minute,
		RetryDelay:       time.Millisecond,
		Now:              now,
		Dial: func(context.Context) (net.Conn, error) {
			select {
			case dials <- struct{}{}:
			default:
			}

			return nil, errors.New("socket down")
		},
	})

	if err := client.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	client.applyResult(Target{Identity: "cid-1"}, rcisock.ResponseFrame{Status: 200}, nil)

	clockMu.Lock()

	current = current.Add(2 * time.Minute)

	clockMu.Unlock()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	go func() {
		client.Run(ctx)
		close(done)
	}()

	<-dials

	cancel()
	<-done

	diagnostics := client.Diagnostics()

	if len(diagnostics.Targets) != 1 || diagnostics.Targets[0].SessionReason != "retention-expired" {
		t.Fatalf("diagnostics after run = %#v, want the stale node expired by the run loop", diagnostics.Targets)
	}
}

func TestClientSendsToTheControllerWhichIsNotInTheTargetList(t *testing.T) {
	client := New(Config{PluginID: "mws-page", PollInterval: time.Hour})

	if err := client.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var targets []string
	var running, peak int

	ready := make(chan struct{}, 1)

	client.config.Dial = func(context.Context) (net.Conn, error) {
		clientConn, serverConn := net.Pipe()

		go serveTestConnection(t, serverConn, func(frame rcisock.RequestFrame) rcisock.ResponseFrame {
			if frame.Op == "targets" {
				select {
				case ready <- struct{}{}:
				default:
				}

				return rcisock.ResponseFrame{ID: responseID(frame), Targets: []rcisock.Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}}
			}

			mu.Lock()

			targets = append(targets, frame.Target)
			running++
			peak = max(peak, running)

			mu.Unlock()

			time.Sleep(5 * time.Millisecond)

			mu.Lock()

			running--

			mu.Unlock()

			return rcisock.ResponseFrame{ID: responseID(frame), Status: 200, Body: json.RawMessage(`{}`)}
		})

		return clientConn, nil
	}

	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	select {
	case <-ready:
	case <-time.After(time.Second):
		t.Fatal("target enumeration did not complete")
	}

	waitFor(t, func() bool { return client.HasTarget("cid-1") })

	var calls sync.WaitGroup

	for range 3 {
		calls.Add(1)

		go func() {
			defer calls.Done()

			response, err := client.Send(ctx, ControllerTarget, Request{Method: "GET", Path: "rci/show/mws/member"})

			if err != nil || response.Status != 200 {
				t.Errorf("controller send = %#v, %v", response, err)
			}
		}()
	}

	calls.Wait()

	mu.Lock()

	defer mu.Unlock()

	controllerCalls := 0

	for _, target := range targets {
		if target == ControllerTarget {
			controllerCalls++
		}
	}

	if controllerCalls != 3 {
		t.Fatalf("requests to the controller = %d, want 3 (targets %v)", controllerCalls, targets)
	}

	if peak != 1 {
		t.Fatalf("requests in flight at once = %d, want 1 per target", peak)
	}

	if _, err := client.Send(ctx, "cid-gone", Request{Method: "GET", Path: "rci/show/version"}); !errors.Is(err, ErrNoSession) {
		t.Fatalf("send to an extender that is not listed = %v, want ErrNoSession", err)
	}
}
