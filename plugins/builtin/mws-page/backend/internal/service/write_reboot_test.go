package service

import (
	"context"
	"encoding/json"
	"io"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"mndw.local/rcisock"
	"mws-page/internal/config"
	"mws-page/internal/parenthistory"
	"mws-page/internal/persistent"
)

type rebootTestClock struct {
	mu  sync.Mutex
	now time.Time
}

func (clock *rebootTestClock) Now() time.Time {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	return clock.now
}

func (clock *rebootTestClock) Advance(duration time.Duration) {
	clock.mu.Lock()

	defer clock.mu.Unlock()

	clock.now = clock.now.Add(duration)
}

func TestWriteRebootSendsNativeCommandWithoutPowerRefresh(t *testing.T) {
	source := successfulRebootSource()
	service := New(config.Config{}, WithSource(source))

	result, err := service.Write(context.Background(), rebootWriteRequest(nil))
	if err != nil {
		t.Fatal(err)
	}

	if !result.OK || len(result.Steps) != 1 || result.Steps[0].Step != "reboot" || !result.Steps[0].OK || len(result.Steps[0].Status) != 1 || result.Steps[0].Status[0].Message != "rebooting" {
		t.Fatalf("result = %#v", result)
	}

	requests, nodeIDs, events := source.snapshot()

	if len(requests) != 1 || len(nodeIDs) != 1 || nodeIDs[0] != "cid-1" || requests[0].Method != "POST" || requests[0].Path != "rci/" {
		t.Fatalf("writes = %#v", requests)
	}

	if string(requests[0].Body) != `[{"system":{"reboot":{}}}]` || len(events) != 1 || events[0] != "send" {
		t.Fatalf("body = %s, events = %#v", requests[0].Body, events)
	}
}

func TestWriteRebootAcceptsEmptyParams(t *testing.T) {
	for _, params := range [][]byte{nil, []byte(`{}`)} {
		source := successfulRebootSource()
		service := New(config.Config{}, WithSource(source))

		if _, err := service.Write(context.Background(), rebootWriteRequest(params)); err != nil {
			t.Fatalf("params %q: Write() error = %v", params, err)
		}
	}
}

func TestWriteRebootRejectsNonemptyParams(t *testing.T) {
	for _, params := range [][]byte{[]byte(`null`), []byte(`[]`), []byte(`{"save":true}`), []byte(`"reboot"`), []byte(`{} {}`)} {
		source := successfulRebootSource()
		service := New(config.Config{}, WithSource(source))

		_, err := service.Write(context.Background(), rebootWriteRequest(params))

		assertOperationCode(t, err, "OPERATION_REJECTED")

		assertOperationStatus(t, err, 400)

		requests, _, _ := source.snapshot()

		if len(requests) != 0 {
			t.Fatalf("params %q sent writes: %#v", params, requests)
		}
	}
}

func TestWriteRebootRejectsControllerAndUnknownTarget(t *testing.T) {
	for _, test := range []struct {
		name   string
		nodeID string
		target bool
	}{
		{name: "controller", nodeID: "controller", target: true},
		{name: "invalid target", nodeID: "cid/1", target: true},
		{name: "unknown target", nodeID: "cid-missing"},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := successfulRebootSource()
			source.target = test.target
			service := New(config.Config{}, WithSource(source))
			request := rebootWriteRequest(nil)
			request.NodeID = test.nodeID

			_, err := service.Write(context.Background(), request)

			assertOperationCode(t, err, "OPERATION_REJECTED")

			assertOperationStatus(t, err, 400)

			requests, _, _ := source.snapshot()

			if len(requests) != 0 {
				t.Fatalf("writes = %#v", requests)
			}
		})
	}
}

func TestWriteRebootReturnsDeviceStatusAndLeavesErrorStatusUnguarded(t *testing.T) {
	source := &writeSource{
		target: true,
		response: persistent.Response{
			Status: 200,
			Body:   []byte(`[{"system":{"reboot":{"status":[{"status":"error","message":"denied"}]}}}]`),
		},
	}
	service := New(config.Config{}, WithSource(source))

	result, err := service.Write(context.Background(), rebootWriteRequest(nil))
	if err != nil || result.OK || len(result.Steps) != 1 || result.Steps[0].OK || result.Steps[0].Status[0].Message != "denied" {
		t.Fatalf("error status result = %#v, error = %v", result, err)
	}

	source.setResponse(successfulRebootResponse(), nil)

	if result, err = service.Write(context.Background(), rebootWriteRequest(nil)); err != nil || !result.OK {
		t.Fatalf("retry after device error status = %#v, error = %v", result, err)
	}
}

func TestWriteRebootGuardUsesAcceptedTimeAt59And60Seconds(t *testing.T) {
	clock := &rebootTestClock{now: time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)}
	source := successfulRebootSource()
	service := New(config.Config{}, WithSource(source), WithClock(clock.Now))

	if _, err := service.Write(context.Background(), rebootWriteRequest(nil)); err != nil {
		t.Fatal(err)
	}

	clock.Advance(59 * time.Second)

	_, err := service.Write(context.Background(), rebootWriteRequest(nil))

	assertOperationCode(t, err, "REBOOT_IN_PROGRESS")
	assertOperationStatus(t, err, 409)

	requests, _, _ := source.snapshot()

	if len(requests) != 1 {
		t.Fatalf("writes at 59 seconds = %d, want 1", len(requests))
	}

	clock.Advance(time.Second)

	if _, err := service.Write(context.Background(), rebootWriteRequest(nil)); err != nil {
		t.Fatalf("Write() at 60 seconds error = %v", err)
	}

	requests, _, _ = source.snapshot()

	if len(requests) != 2 {
		t.Fatalf("writes at 60 seconds = %d, want 2", len(requests))
	}
}

func TestNodesReportsAcceptedRebootsWithoutSessionEntries(t *testing.T) {
	clock := &rebootTestClock{now: time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)}
	source := successfulRebootSource()

	// The rebooting node has no session entry: its session was evicted after the reboot.
	source.diagnostics.Targets = []persistent.TargetDiagnostics{
		{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01", Present: true},
		{Identity: "cid-2", MAC: "aa:bb:cc:dd:ee:02", Present: true},
	}

	service := New(config.Config{}, WithSource(source), WithClock(clock.Now))

	assertReboots(t, service, nil)

	acceptedAt := clock.Now()

	if _, err := service.Write(context.Background(), rebootWriteRequest(nil)); err != nil {
		t.Fatal(err)
	}

	clock.Advance(rebootStateWindow - time.Second)

	want := []Reboot{{
		Mac:        "aa:bb:cc:dd:ee:01",
		AcceptedAt: acceptedAt,
		AgeMs:      (rebootStateWindow - time.Second).Milliseconds(),
	}}

	assertReboots(t, service, want)

	response, err := service.Nodes(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	encoded, err := json.Marshal(response)
	if err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(encoded), `"reboots":[{"mac":"aa:bb:cc:dd:ee:01","acceptedAt":"2026-01-01T00:00:00Z","ageMs":299000}]`) {
		t.Fatalf("nodes body = %s", encoded)
	}

	if strings.Contains(string(encoded), "rebootAcceptedAt") {
		t.Fatalf("nodes body keeps the per-session field: %s", encoded)
	}

	source.diagnostics.Targets = source.diagnostics.Targets[1:]

	assertReboots(t, service, nil)

	source.diagnostics.Targets = append([]persistent.TargetDiagnostics{
		{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01", Present: true},
	}, source.diagnostics.Targets...)

	assertReboots(t, service, want)

	clock.Advance(time.Second)
	assertReboots(t, service, nil)
}

func assertReboots(t *testing.T, service *Service, want []Reboot) {
	t.Helper()

	response, err := service.Nodes(context.Background())
	if err != nil {
		t.Fatal(err)
	}

	got := response.(NodesResponse).Reboots

	if got == nil || len(got) != len(want) {
		t.Fatalf("Reboots = %#v, want %#v", got, want)
	}

	for index := range want {
		if got[index].Mac != want[index].Mac || !got[index].AcceptedAt.Equal(want[index].AcceptedAt) ||
			got[index].AgeMs != want[index].AgeMs {
			t.Fatalf("Reboots[%d] = %#v, want %#v", index, got[index], want[index])
		}
	}
}

func TestWriteRebootMapsDefiniteFailuresWithoutStartingGuard(t *testing.T) {
	for _, test := range []struct {
		name       string
		response   persistent.Response
		transport  error
		wantCode   string
		wantStatus int
	}{
		{name: "no session", transport: persistent.ErrNoSession, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "no target session", transport: &rcisock.RemoteError{Code: "no-session-for-target"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "invalid session", transport: &rcisock.RemoteError{Code: "session-invalid"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "bad request", transport: &rcisock.RemoteError{Code: "bad-request"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "unsupported firmware", transport: &rcisock.RemoteError{Code: "unsupported-firmware"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "resolver unavailable", transport: &rcisock.RemoteError{Code: "resolver-unavailable"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "secure endpoint unavailable", transport: &rcisock.RemoteError{Code: "secure-endpoint-unavailable"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "redirect rejected", transport: &rcisock.RemoteError{Code: "redirect-rejected"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "TLS verification failed", transport: &rcisock.RemoteError{Code: "tls-verification-failed"}, wantCode: "PERSISTENT_SESSION_UNAVAILABLE", wantStatus: 503},
		{name: "write denied", transport: &rcisock.RemoteError{Code: "write-not-permitted"}, wantCode: "WRITE_NOT_PERMITTED", wantStatus: 403},
		{name: "device HTTP failure", response: persistent.Response{Status: 503}, wantCode: "DEVICE_WRITE_FAILED", wantStatus: 502},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := &writeSource{target: true, response: test.response, err: test.transport}
			service := New(config.Config{}, WithSource(source))

			_, err := service.Write(context.Background(), rebootWriteRequest(nil))

			assertOperationCode(t, err, test.wantCode)
			assertOperationStatus(t, err, test.wantStatus)

			source.setResponse(successfulRebootResponse(), nil)

			if result, err := service.Write(context.Background(), rebootWriteRequest(nil)); err != nil || !result.OK {
				t.Fatalf("retry after %s = %#v, error = %v", test.name, result, err)
			}
		})
	}
}

func TestWriteRebootMapsUnavailableSource(t *testing.T) {
	service := New(config.Config{}, WithSource(fakePersistentSource{}))

	_, err := service.Write(context.Background(), rebootWriteRequest(nil))

	assertOperationCode(t, err, "PERSISTENT_SESSION_UNAVAILABLE")
	assertOperationStatus(t, err, 503)
}

func TestWriteRebootMapsTransportFailureAndStartsGuard(t *testing.T) {
	for _, test := range []struct {
		name string
		err  error
	}{
		{name: "EOF", err: io.EOF},
		{name: "timeout", err: context.DeadlineExceeded},
		{name: "target unreachable", err: &rcisock.RemoteError{Code: "target-unreachable"}},
		{name: "internal error", err: &rcisock.RemoteError{Code: "internal-error"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := &writeSource{target: true, err: test.err}
			service := New(config.Config{}, WithSource(source))

			_, err := service.Write(context.Background(), rebootWriteRequest(nil))

			assertOperationCode(t, err, "DEVICE_UNCONFIRMED")
			assertOperationStatus(t, err, 502)

			_, err = service.Write(context.Background(), rebootWriteRequest(nil))

			assertOperationCode(t, err, "REBOOT_IN_PROGRESS")

			requests, _, _ := source.snapshot()

			if len(requests) != 1 {
				t.Fatalf("writes after unconfirmed reboot = %d, want 1", len(requests))
			}
		})
	}
}

func TestWriteRebootInvalidResponseStartsGuard(t *testing.T) {
	source := &writeSource{
		target: true,
		response: persistent.Response{
			Status: 200,
			Body:   []byte(`{}`),
		},
	}
	service := New(config.Config{}, WithSource(source))

	_, err := service.Write(context.Background(), rebootWriteRequest(nil))

	assertOperationCode(t, err, "DEVICE_RESPONSE_INVALID")
	assertOperationStatus(t, err, 502)

	source.setResponse(successfulRebootResponse(), nil)

	_, err = service.Write(context.Background(), rebootWriteRequest(nil))

	assertOperationCode(t, err, "REBOOT_IN_PROGRESS")
	assertOperationStatus(t, err, 409)

	requests, _, _ := source.snapshot()

	if len(requests) != 1 {
		t.Fatalf("writes after unreadable HTTP 200 = %d, want 1", len(requests))
	}
}

func TestWriteRebootConcurrentRequestsSendOnce(t *testing.T) {
	source := successfulRebootSource()
	source.entered = make(chan struct{}, 1)
	source.release = make(chan struct{})

	defer func() {
		select {
		case <-source.release:
		default:
			close(source.release)
		}
	}()

	service := New(config.Config{}, WithSource(source))
	firstResult := make(chan error, 1)

	go func() {
		_, err := service.Write(context.Background(), rebootWriteRequest(nil))
		firstResult <- err
	}()

	<-source.entered

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)

	defer cancel()

	_, err := service.Write(ctx, rebootWriteRequest(nil))

	assertOperationCode(t, err, "REBOOT_IN_PROGRESS")
	assertOperationStatus(t, err, 409)

	close(source.release)

	if err := <-firstResult; err != nil {
		t.Fatalf("first Write() error = %v", err)
	}

	requests, _, _ := source.snapshot()

	if len(requests) != 1 {
		t.Fatalf("concurrent writes = %d, want 1", len(requests))
	}
}

func rebootWriteRequest(params []byte) WriteRequest {
	return WriteRequest{Operation: "system.reboot", NodeID: "cid-1", Params: params}
}

func successfulRebootSource() *writeSource {
	return &writeSource{target: true, response: successfulRebootResponse()}
}

func successfulRebootResponse() persistent.Response {
	return persistent.Response{
		Status: 200,
		Body:   []byte(`[{"system":{"reboot":{"status":[{"status":"message","message":"rebooting"}]}}}]`),
	}
}

func TestNodesForgetsRebootOnceTheNodeAnswersAfterTheGuardWindow(t *testing.T) {
	clock := &rebootTestClock{now: time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)}
	source := successfulRebootSource()
	service := New(config.Config{}, WithSource(source), WithClock(clock.Now))
	acceptedAt := clock.Now()

	if _, err := service.Write(context.Background(), rebootWriteRequest(nil)); err != nil {
		t.Fatal(err)
	}

	target := func(live bool, answeredAt time.Time) []persistent.TargetDiagnostics {
		return []persistent.TargetDiagnostics{
			{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01", Present: true, Live: live, LastProbeOKAt: answeredAt},
		}
	}
	want := []Reboot{{Mac: "aa:bb:cc:dd:ee:01", AcceptedAt: acceptedAt, AgeMs: (2 * time.Minute).Milliseconds()}}

	clock.Advance(2 * time.Minute)

	// The last good probe is from before the accept: the node has not answered since.
	source.diagnostics.Targets = target(true, acceptedAt.Add(-time.Second))

	assertReboots(t, service, want)

	// An answer inside the guard window can still come from a node that has not shut down yet.
	source.diagnostics.Targets = target(true, acceptedAt.Add(rebootGuardWindow))

	assertReboots(t, service, want)

	// The session never dropped, and the node answers later than the guard window: it is up.
	source.diagnostics.Targets = target(true, acceptedAt.Add(rebootGuardWindow+time.Second))

	assertReboots(t, service, nil)

	// The session is lost again, for another reason: the finished reboot does not come back.
	source.diagnostics.Targets = target(false, acceptedAt.Add(rebootGuardWindow+time.Second))

	assertReboots(t, service, nil)
}

func TestNodesForgetsRebootThatTheNodeEndedBeforeAnyoneAsked(t *testing.T) {
	clock := &rebootTestClock{now: time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)}
	source := successfulRebootSource()
	service := New(config.Config{}, WithSource(source), WithClock(clock.Now))
	acceptedAt := clock.Now()

	if _, err := service.Write(context.Background(), rebootWriteRequest(nil)); err != nil {
		t.Fatal(err)
	}

	clock.Advance(3 * time.Minute)

	// The node answered at 90 seconds and its session was gone again by the time the page asked.
	source.diagnostics.Targets = []persistent.TargetDiagnostics{
		{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01", Present: true, LastProbeOKAt: acceptedAt.Add(90 * time.Second)},
	}

	assertReboots(t, service, nil)
}

func TestWriteRebootRecordsEveryRebootThatWasSentInTheHistory(t *testing.T) {
	sentAt := time.Date(2026, time.December, 30, 12, 0, 0, 0, time.UTC)

	for _, test := range []struct {
		name     string
		source   *writeSource
		recorded bool
	}{
		{name: "confirmed", source: successfulRebootSource(), recorded: true},
		{name: "unconfirmed", source: &writeSource{target: true, err: io.EOF}, recorded: true},
		{name: "unreadable answer", source: &writeSource{target: true, response: persistent.Response{Status: 200, Body: []byte(`{}`)}}, recorded: true},
		{name: "not sent", source: &writeSource{target: true, err: persistent.ErrNoSession}},
		{name: "device refused", source: &writeSource{target: true, response: persistent.Response{Status: 503}}},
	} {
		t.Run(test.name, func(t *testing.T) {
			test.source.diagnostics.Targets = []persistent.TargetDiagnostics{
				{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:01", Present: true},
			}
			history := parenthistory.New()
			service := New(config.Config{}, WithSource(test.source), WithHistory(history), WithClock(testClock{now: sentAt}.Now))

			_, _ = service.Write(context.Background(), rebootWriteRequest(nil))

			snapshot := history.Snapshot()
			want := []parenthistory.Reboot{}

			if test.recorded {
				want = []parenthistory.Reboot{{T: sentAt.Unix(), MAC: "aa:bb:cc:dd:ee:01"}}
			}

			if !slices.Equal(snapshot.Reboots, want) || len(snapshot.Events) != 0 {
				t.Fatalf("history reboots = %#v, events = %#v; want reboots %#v and no events", snapshot.Reboots, snapshot.Events, want)
			}
		})
	}
}
