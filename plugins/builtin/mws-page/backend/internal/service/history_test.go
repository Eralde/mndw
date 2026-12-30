package service

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"mndw.local/rcisock"
	"mws-page/internal/config"
	"mws-page/internal/parenthistory"
	"mws-page/internal/persistent"
)

type historyWriter struct {
	target   string
	request  persistent.Request
	response persistent.Response
}

func (writer *historyWriter) Run(context.Context)            {}
func (writer *historyWriter) Snapshot() []persistent.Session { return nil }
func (writer *historyWriter) Diagnostics() persistent.Diagnostics {
	return persistent.Diagnostics{}
}
func (writer *historyWriter) Send(_ context.Context, target string, request persistent.Request) (persistent.Response, error) {
	writer.target = target
	writer.request = request
	return writer.response, nil
}
func (writer *historyWriter) HasTarget(string) bool                { return true }
func (writer *historyWriter) RefreshPower(context.Context, string) {}

func TestParentHistoryPollRequestsControllerMemberList(t *testing.T) {
	when := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	history := parenthistory.New()
	service := New(config.Config{}, WithHistory(history), WithClock(testClock{now: when}.Now))
	requester := &batchPersistentRequester{response: persistent.Response{
		Status: http.StatusOK,
		Body:   []byte(`{"show":{"mws":{"member":[{"mac":"02:7d:4a:91:c3:21","backhaul":{"bridge":"8000.02:7d:4a:91:c3:10","root":"8000.02:7d:4a:91:c3:10","ap":"WifiMaster1/Backhaul0","rssi":-35,"txrate":1201,"uptime":300}}]}}}`),
	}}

	if err := service.pollParentHistory(context.Background(), requester); err != nil {
		t.Fatalf("pollParentHistory: %v", err)
	}
	if len(requester.requests) != 1 || requester.requests[0].Method != http.MethodGet || requester.requests[0].Path != "rci/show/mws/member" {
		t.Fatalf("requests = %#v, want GET rci/show/mws/member", requester.requests)
	}
	if snapshot := history.Snapshot(); snapshot.State != "ok" || len(snapshot.Nodes) != 1 {
		t.Fatalf("history snapshot = %#v", snapshot)
	}
}

func TestParentHistoryPollFailureTracksUnavailableAndStarting(t *testing.T) {
	history := parenthistory.New()
	service := New(config.Config{}, WithHistory(history))
	requester := &batchPersistentRequester{err: persistent.ErrNoSession}
	if err := service.pollParentHistory(context.Background(), requester); !errors.Is(err, persistent.ErrNoSession) {
		t.Fatalf("poll error = %v, want ErrNoSession", err)
	}
	if got := history.Snapshot().State; got != "starting" {
		t.Fatalf("state = %q, want starting before first successful poll", got)
	}

	withoutSource := New(config.Config{}, WithHistory(parenthistory.New()))
	response, err := withoutSource.History(context.Background())
	if err != nil || response.State != "unavailable" {
		t.Fatalf("History without source = %#v, %v; want unavailable", response, err)
	}
}

func TestParentHistoryNoSessionStartupRetrySchedule(t *testing.T) {
	started := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	for _, test := range []struct {
		name        string
		now         time.Time
		succeeded   bool
		err         error
		wantDelay   time.Duration
		unavailable bool
	}{
		{name: "startup retry", now: started.Add(59 * time.Second), err: persistent.ErrNoSession, wantDelay: 5 * time.Second},
		{name: "startup expires", now: started.Add(time.Minute), err: persistent.ErrNoSession, wantDelay: time.Minute, unavailable: true},
		{name: "normal poll", now: started.Add(time.Second), succeeded: true, wantDelay: time.Minute},
		{name: "other startup failure", now: started, err: errors.New("temporary failure"), wantDelay: time.Minute},
	} {
		t.Run(test.name, func(t *testing.T) {
			delay, unavailable := historyPollDelay(started, test.now, test.succeeded, test.err)
			if delay != test.wantDelay || unavailable != test.unavailable {
				t.Fatalf("schedule = %s, unavailable %v; want %s, %v", delay, unavailable, test.wantDelay, test.unavailable)
			}
		})
	}
}

func TestHistoryFlushLoopRetriesAfterFailureAndLogsOncePerStreak(t *testing.T) {
	root := t.TempDir()
	dataDir := filepath.Join(root, "history")
	history, err := parenthistory.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	when := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	if err := history.Observe([]byte(`[{"mac":"02:7d:4a:91:c3:21","backhaul":{"bridge":"8000.02:7d:4a:91:c3:10","root":"8000.02:7d:4a:91:c3:10","rssi":-35}}]`), when); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(dataDir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dataDir, []byte("blocks directory"), 0o600); err != nil {
		t.Fatal(err)
	}

	var attempts atomic.Int32
	logs := make(chan error, 2)
	succeeded := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go runHistoryFlushLoop(ctx, time.Millisecond, 10*time.Millisecond, func() error {
		attempts.Add(1)
		wrote, err := history.FlushIfDue(when.Add(5 * time.Minute))
		if wrote {
			succeeded <- struct{}{}
		}
		return err
	}, func(err error) { logs <- err })
	select {
	case err := <-logs:
		if err == nil {
			t.Fatal("first flush failure was nil")
		}
	case <-time.After(time.Second):
		t.Fatal("flush loop did not report initial failure")
	}
	time.Sleep(35 * time.Millisecond)
	if got := attempts.Load(); got < 2 {
		t.Fatalf("flush attempts after failure = %d, want retry", got)
	}
	select {
	case err := <-logs:
		t.Fatalf("failure streak logged more than once: %v", err)
	default:
	}

	if err := os.Remove(dataDir); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dataDir, 0o700); err != nil {
		t.Fatal(err)
	}
	select {
	case <-succeeded:
	case <-time.After(time.Second):
		t.Fatal("flush loop did not recover after Store directory became writable")
	}
	cancel()
}

func TestControllerHistoryRequesterUsesControllerDispatcherTarget(t *testing.T) {
	writer := &historyWriter{response: persistent.Response{Status: http.StatusOK, Body: []byte("[]")}}
	requester := controllerRequester{writer: writer}
	if _, err := requester.Do(context.Background(), persistent.Request{Method: http.MethodGet, Path: "rci/show/mws/member"}); err != nil {
		t.Fatal(err)
	}
	if writer.target != "controller" || writer.request.Method != http.MethodGet || writer.request.Path != "rci/show/mws/member" {
		t.Fatalf("dispatch target/request = %q %#v", writer.target, writer.request)
	}
}

func TestParentHistorySnapshotStartsBeforeFirstSuccessfulPoll(t *testing.T) {
	service := New(config.Config{}, WithHistory(parenthistory.New()), WithSource(fakePersistentSource{}))
	response, err := service.History(context.Background())
	if err != nil || response.State != "starting" {
		t.Fatalf("History before poll = %#v, %v; want starting", response, err)
	}
}

func TestServiceRunFlushesHistoryOnStop(t *testing.T) {
	dir := t.TempDir()
	history, err := parenthistory.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	when := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	if err := history.Observe([]byte(`[{"mac":"02:7d:4a:91:c3:21","backhaul":{"bridge":"8000.02:7d:4a:91:c3:10","root":"8000.02:7d:4a:91:c3:10","rssi":-35,"uptime":300}}]`), when); err != nil {
		t.Fatal(err)
	}
	service := New(config.Config{}, WithSource(fakePersistentSource{}), WithHistory(history), WithClock(testClock{now: when}.Now))
	service.Run(context.Background())
	if _, err := os.Stat(filepath.Join(dir, "parent-history.json")); err != nil {
		t.Fatalf("stop flush did not write parent history: %v", err)
	}
}

func TestParentHistoryIsOkThroughTheRealClientWhoseTargetListHasNoController(t *testing.T) {
	client := persistent.New(persistent.Config{
		PluginID:     "mws-page",
		PollInterval: time.Hour,
		Dial: func(context.Context) (net.Conn, error) {
			clientConn, serverConn := net.Pipe()

			go serveHistorySocket(serverConn)

			return clientConn, nil
		},
	})
	ctx, cancel := context.WithCancel(context.Background())

	defer cancel()

	go client.Run(ctx)

	deadline := time.Now().Add(time.Second)

	for !client.HasTarget("cid-1") {
		if time.Now().After(deadline) {
			t.Fatal("the target list did not arrive")
		}

		time.Sleep(2 * time.Millisecond)
	}

	history := parenthistory.New()
	service := New(config.Config{}, WithSource(client), WithHistory(history))

	if err := service.pollParentHistory(ctx, controllerRequester{writer: client}); err != nil {
		t.Fatalf("pollParentHistory: %v", err)
	}

	if snapshot := history.Snapshot(); snapshot.State != "ok" || len(snapshot.Nodes) != 1 {
		t.Fatalf("history snapshot = %#v", snapshot)
	}
}

// serveHistorySocket answers like the daemon's session socket: the target list holds one extender, a request to the
// controller gets the member list.
func serveHistorySocket(connection net.Conn) {
	defer connection.Close()

	reader := rcisock.NewReader[rcisock.RequestFrame](connection, 64<<10)

	if _, err := reader.Next(); err != nil {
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

		id := frame.ID
		response := rcisock.ResponseFrame{ID: &id, Status: 200, Body: json.RawMessage(`{}`)}

		switch {
		case frame.Op == "targets":
			response.Targets = []rcisock.Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}
		case frame.Target == "controller":
			response.Body = json.RawMessage(`{"show":{"mws":{"member":[{"mac":"02:7d:4a:91:c3:21","backhaul":{"bridge":"8000.02:7d:4a:91:c3:10","root":"8000.02:7d:4a:91:c3:10","ap":"WifiMaster1/Backhaul0","rssi":-35,"txrate":1201,"uptime":300}}]}}}`)
		}

		if rcisock.WriteFrame(connection, response) != nil {
			return
		}
	}
}
