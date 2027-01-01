package services

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"mndwd/internal/events"
	"mndwd/internal/eventsocket"
)

const goodNotice = `{"key":"backup.failed","level":"error","text":"Backup failed: disk not found"}`

// startDaemonSocket runs mndwd's own event socket server for one plugin and returns its path and bus.
func startDaemonSocket(t *testing.T) (string, *events.Bus) {
	t.Helper()

	path := filepath.Join(t.TempDir(), "e.sock")
	bus := events.NewBus()
	server := eventsocket.NewServer(path, "backup", []string{"plugin"}, bus, nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	return path, bus
}

func publishedNotices(t *testing.T, bus *events.Bus) []string {
	t.Helper()

	filter, err := events.ParseTopicFilter([]string{"plugin.notice"})
	if err != nil {
		t.Fatal(err)
	}

	retained, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	texts := make([]string, 0, len(retained))

	for _, event := range retained {
		var payload struct {
			Plugin string `json:"plugin"`
			Text   string `json:"text"`
		}

		if err := json.Unmarshal(event.Payload, &payload); err != nil || payload.Plugin != "backup" {
			t.Fatalf("notice payload %s: plugin %q, %v", event.Payload, payload.Plugin, err)
		}

		texts = append(texts, payload.Text)
	}

	return texts
}

func wantCode(t *testing.T, err error, code Code, message string) {
	t.Helper()

	if CodeOf(err) != code || err == nil || !strings.Contains(err.Error(), message) {
		t.Fatalf("error = %v, want code %s with %q", err, code, message)
	}
}

// A notice goes out while the plugin reads nothing and while it has no subscription or no grant at all.
func TestPublishWorksWithAStalledSubscriptionAndWithoutAnyGrant(t *testing.T) {
	path, bus := startDaemonSocket(t)
	granted := NewEvents(EventsConfig{SocketPath: path, Capabilities: []string{"events:plugin"}})

	subscription, _, _, err := granted.Subscribe(context.Background(), []string{"plugin"}, "")
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = subscription.Close() }()

	// Nobody calls Next: the subscription waits for the plugin, as it does when its credit is used up.
	if err := granted.Publish(context.Background(), []byte(goodNotice)); err != nil {
		t.Fatalf("publish beside a stalled subscription: %v", err)
	}

	bare := NewEvents(EventsConfig{SocketPath: path})

	if err := bare.Publish(context.Background(), []byte(`{"key":"k","level":"info","text":"second"}`)); err != nil {
		t.Fatalf("publish without a grant: %v", err)
	}

	if got := strings.Join(publishedNotices(t, bus), "|"); got != "Backup failed: disk not found|second" {
		t.Fatalf("published notices = %q", got)
	}

	if _, _, _, err := bare.Subscribe(context.Background(), []string{"plugin"}, ""); CodeOf(err) != CodeNotPermitted {
		t.Fatalf("subscribe without a grant = %v, want not_permitted", err)
	}
}

// The rules are mndwd's: the host passes its refusal and its message on, and does not judge a notice itself.
func TestPublishPassesMndwdsRefusalsOn(t *testing.T) {
	path, bus := startDaemonSocket(t)
	service := NewEvents(EventsConfig{SocketPath: path})

	wantCode(t, service.Publish(context.Background(), []byte(`{"key":"Bad Key","level":"info","text":"x"}`)),
		CodeBadRequest, "key must contain 1 to 64 lowercase ASCII letters and digits")
	wantCode(t, service.Publish(context.Background(), []byte(`{"key":"k","level":"info","text":"x","plugin":"other"}`)),
		CodeBadRequest, "plugin is supplied by mndwd")

	for index := 0; index < 10; index++ {
		if err := service.Publish(context.Background(), []byte(goodNotice)); err != nil {
			t.Fatalf("notice %d: %v", index+1, err)
		}
	}

	wantCode(t, service.Publish(context.Background(), []byte(goodNotice)), CodeLimit, "plugin notice rate limit exceeded")

	if got := len(publishedNotices(t, bus)); got != 10 {
		t.Fatalf("published notices = %d, want 10", got)
	}
}

// fakeDaemon answers the first frame of every connection with the frames of answer, one per line, or with nothing
// when answer is empty, and counts the frames it received. A hold channel keeps the answer back until it is closed.
func fakeDaemon(t *testing.T, answer string, hold <-chan struct{}) (string, *atomic.Int32) {
	t.Helper()

	var frames atomic.Int32

	path := serveEventSocket(t, func(connection *websocket.Conn) {
		if _, _, err := connection.Read(context.Background()); err != nil {
			return
		}

		frames.Add(1)

		if hold != nil {
			<-hold
		}

		for _, line := range strings.Split(answer, "\n") {
			if line != "" {
				_ = connection.Write(context.Background(), websocket.MessageText, []byte(line))
			}
		}
	})

	return path, &frames
}

func TestPublishNamesWhatMndwdAnswered(t *testing.T) {
	for _, test := range []struct {
		name    string
		answer  string
		code    Code
		message string
	}{
		{"published", `{"type":"published"}`, "", ""},
		{"skips a frame it does not know", "{\"type\":\"future\"}\n{\"type\":\"published\"}", "", ""},
		{"daemon closing", `{"type":"error","code":"` + events.SocketCodeClosed + `","message":"plugin event socket is closed"}`, CodeClosed, "not sent"},
		{"another code", `{"type":"error","code":"BOOM","message":"x"}`, CodeInternal, "BOOM"},
		{"connection ends", "", CodeTimeout, "may or may not have been published"},
	} {
		t.Run(test.name, func(t *testing.T) {
			path, frames := fakeDaemon(t, test.answer, nil)
			service := NewEvents(EventsConfig{SocketPath: path, PublishTimeout: 200 * time.Millisecond})
			err := service.Publish(context.Background(), []byte(goodNotice))

			if test.code == "" {
				if err != nil {
					t.Fatal(err)
				}
			} else {
				wantCode(t, err, test.code, test.message)
			}

			// Whatever came back, the host sent the notice once and did not try again.
			if got := frames.Load(); got != 1 {
				t.Fatalf("frames received = %d, want 1", got)
			}
		})
	}
}

// mndwd closes a connection beyond the plugin's eight with code 4100 before it reads a frame: nothing was taken.
func TestPublishToldThatAllConnectionsAreTakenIsNotSent(t *testing.T) {
	path := serveEventSocket(t, func(connection *websocket.Conn) {
		_ = connection.Close(websocket.StatusCode(events.CloseSubscriberLimit), events.CloseReasonSubscriberLimit)
	})

	wantCode(t, NewEvents(EventsConfig{SocketPath: path}).Publish(context.Background(), []byte(goodNotice)), CodeBusy,
		"the notice was not sent")
}

// A failed connection gives its turn back: the next notice goes out once the socket exists.
func TestPublishAfterAFailedConnectionStillGetsItsTurn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "e.sock")
	bus := events.NewBus()
	service := NewEvents(EventsConfig{SocketPath: path, PublishTimeout: time.Second})

	wantCode(t, service.Publish(context.Background(), []byte(goodNotice)), CodeClosed, "the notice was not sent")

	server := eventsocket.NewServer(path, "backup", []string{"plugin"}, bus, nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	defer func() { _ = server.Close() }()

	if err := service.Publish(context.Background(), []byte(goodNotice)); err != nil {
		t.Fatalf("publish after a failed connection: %v", err)
	}
}

// A call canceled before anything was written says so and does not claim that the socket failed.
func TestPublishCanceledBeforeTheWriteIsCanceledAndNotSent(t *testing.T) {
	path, frames := fakeDaemon(t, `{"type":"published"}`, nil)
	ctx, cancel := context.WithCancel(context.Background())

	cancel()

	wantCode(t, NewEvents(EventsConfig{SocketPath: path}).Publish(ctx, []byte(goodNotice)), CodeCanceled,
		"before the notice was sent")

	if got := frames.Load(); got != 0 {
		t.Fatalf("frames received = %d, want 0", got)
	}
}

// The host's own time bounds the wait for a turn, with a caller that sets no deadline.
func TestPublishWaitForItsTurnEndsWithTheHostsTime(t *testing.T) {
	service := NewEvents(EventsConfig{SocketPath: "unused", PublishTimeout: 50 * time.Millisecond})

	service.publishSlot <- struct{}{}

	done := make(chan error, 1)

	go func() { done <- service.Publish(context.Background(), []byte(goodNotice)) }()

	select {
	case err := <-done:
		wantCode(t, err, CodeBusy, "the notice was not sent")
	case <-time.After(2 * time.Second):
		t.Fatal("the wait for a turn has no bound")
	}
}

func TestPublishBeforeTheSocketExistsDoesNotClaimItWasSent(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "none.sock")

	wantCode(t, NewEvents(EventsConfig{SocketPath: missing}).Publish(context.Background(), []byte(goodNotice)), CodeClosed, "the notice was not sent")
	wantCode(t, NewEvents(EventsConfig{}).Publish(context.Background(), []byte(goodNotice)), CodeClosed, "the notice was not sent")
}

func TestPublishStopsWaitingForAnAnswerAfterItsTime(t *testing.T) {
	release := make(chan struct{})
	path, frames := fakeDaemon(t, "", release)

	defer close(release)

	service := NewEvents(EventsConfig{SocketPath: path, PublishTimeout: 100 * time.Millisecond})

	wantCode(t, service.Publish(context.Background(), []byte(goodNotice)), CodeTimeout, "no answer from mndwd")

	if got := frames.Load(); got != 1 {
		t.Fatalf("frames received = %d, want 1", got)
	}
}

func TestPublishEndsWithItsCallAndSaysTheNoticeMayBeOut(t *testing.T) {
	release := make(chan struct{})
	path, frames := fakeDaemon(t, "", release)

	defer close(release)

	service := NewEvents(EventsConfig{SocketPath: path})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)

	go func() { done <- service.Publish(ctx, []byte(goodNotice)) }()

	for frames.Load() == 0 {
		time.Sleep(time.Millisecond)
	}

	cancel()

	select {
	case err := <-done:
		wantCode(t, err, CodeCanceled, "may have been published")
	case <-time.After(2 * time.Second):
		t.Fatal("the call did not end with its context")
	}
}

// One notice at a time uses the connection, and a call that waits for its turn gives up within its own time.
func TestPublishSendsOneNoticeAtATimeAndBoundsTheWait(t *testing.T) {
	release := make(chan struct{})
	path, frames := fakeDaemon(t, `{"type":"published"}`, release)
	service := NewEvents(EventsConfig{SocketPath: path})

	var first sync.WaitGroup

	first.Add(1)

	go func() {
		defer first.Done()

		_ = service.Publish(context.Background(), []byte(goodNotice))
	}()

	for frames.Load() == 0 {
		time.Sleep(time.Millisecond)
	}

	waiting, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)

	defer cancel()

	wantCode(t, service.Publish(waiting, []byte(goodNotice)), CodeBusy, "the notice was not sent")

	if got := frames.Load(); got != 1 {
		t.Fatalf("the second notice reached the daemon: frames = %d", got)
	}

	close(release)
	first.Wait()
}

func TestNoticeFrameChecksOnlyTheShape(t *testing.T) {
	for _, notice := range []string{``, `[]`, `"text"`, `{"key":`, `{"key":"` + strings.Repeat("a", MaxNoticeFrameBytes) + `"}`} {
		if _, err := NoticeFrame([]byte(notice)); CodeOf(err) != CodeBadRequest || err == nil {
			t.Fatalf("NoticeFrame(%.20q) = %v, want bad_request", notice, err)
		}
	}

	// A missing key or an unknown level is mndwd's to refuse, so the host lets it through.
	frame, err := NoticeFrame([]byte(`{"level":"loud"}`))
	if err != nil || string(frame) != `{"type":"publish","notice":{"level":"loud"}}` {
		t.Fatalf("frame = %s, %v", frame, err)
	}
}
