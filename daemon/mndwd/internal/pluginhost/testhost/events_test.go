package testhost

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/services"
)

func TestEventsUsesRingClockResyncAndRequestControl(t *testing.T) {
	scenario := `{
		"program":"unused",
		"ring":[
			{"id":"e1","ts":1,"topic":"wan.connected","source":"internal","payload":{"up":true}},
			{"id":"e2","ts":2,"topic":"wan.disconnected","source":"internal","payload":{"up":false}}
		],
		"events":[
			{"afterMs":10,"event":{"id":"e3","ts":3,"topic":"wan.connected","source":"internal","payload":{"up":true},"newField":{"v":1}}},
			{"afterMs":20,"resync":true},
			{"afterMs":30,"event":{"id":"e4","ts":4,"topic":"wan.disconnected","source":"internal","payload":{"up":false}}},
			{"afterMs":40,"closed":true}
		]
	}`
	service := newTestEvents(t, scenario, []string{"events:wan"})
	subscription, topics, dropped, err := service.Subscribe(context.Background(), []string{"wan", "wifi"}, "e1")
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = subscription.Close() }()

	if !reflect.DeepEqual(topics, []string{"wan"}) || !reflect.DeepEqual(dropped, []string{"wifi"}) {
		t.Fatalf("topics, dropped = %v, %v; want [wan], [wifi]", topics, dropped)
	}

	assertTestEvent(t, subscription, `{"type":"event","event":{"id":"e2","ts":2,"topic":"wan.disconnected","source":"internal","payload":{"up":false}}}`)

	if err := service.clock.Step(10 * time.Millisecond); err != nil {
		t.Fatal(err)
	}

	assertTestEvent(t, subscription, `{"type":"event","event":{"id":"e3","ts":3,"topic":"wan.connected","source":"internal","payload":{"up":true},"newField":{"v":1}}}`)

	if err := service.clock.Step(10 * time.Millisecond); err != nil {
		t.Fatal(err)
	}

	assertTestEvent(t, subscription, `{"reason":"cursor_expired","type":"resync"}`)

	if err := service.clock.Step(10 * time.Millisecond); err != nil {
		t.Fatal(err)
	}

	assertTestEvent(t, subscription, `{"type":"event","event":{"id":"e4","ts":4,"topic":"wan.disconnected","source":"internal","payload":{"up":false}}}`)

	if err := service.clock.Step(10 * time.Millisecond); err != nil {
		t.Fatal(err)
	}

	if _, err := subscription.Next(context.Background()); !errors.Is(err, io.EOF) {
		t.Fatalf("closed event stream = %v, want EOF", err)
	}

	handler := ControlHandler(service.clock, service.ControlHandler())
	request := httptest.NewRequest(http.MethodGet, EventsControlPath, nil)
	response := httptest.NewRecorder()

	handler.ServeHTTP(response, request)

	var got struct {
		Subscriptions []struct {
			Topics []string `json:"topics"`
			After  string   `json:"after"`
		} `json:"subscriptions"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil || response.Code != http.StatusOK {
		t.Fatalf("GET events = status %d, body %s, error %v", response.Code, response.Body.String(), err)
	}

	if len(got.Subscriptions) != 1 || !reflect.DeepEqual(got.Subscriptions[0].Topics, []string{"wan", "wifi"}) || got.Subscriptions[0].After != "e1" {
		t.Fatalf("subscription requests = %+v, want original topics and cursor", got.Subscriptions)
	}
}

func TestEventsWithoutCursorSendsOnlyLiveItems(t *testing.T) {
	service := newTestEvents(t, `{"program":"unused","ring":[{"id":"old","ts":1,"topic":"wan.connected","source":"internal","payload":{}}],"events":[{"afterMs":10,"event":{"id":"live","ts":2,"topic":"wan.connected","source":"internal","payload":{}}}]}`, []string{"events:wan"})
	subscription, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "")
	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = subscription.Close() }()

	assertTestEvent(t, subscription, `{"reason":"started","type":"resync"}`)

	if err := service.clock.Step(10 * time.Millisecond); err != nil {
		t.Fatal(err)
	}

	assertTestEvent(t, subscription, `{"type":"event","event":{"id":"live","ts":2,"topic":"wan.connected","source":"internal","payload":{}}}`)
}

func TestClosedScenarioSubscriptionCanSubscribeAgainAndReceiveLaterEvents(t *testing.T) {
	service := newTestEvents(t, `{"program":"unused","events":[{"afterMs":10,"closed":true},{"afterMs":20,"event":{"id":"e1","ts":1,"topic":"wan.connected","source":"test","payload":{}}}]}`, []string{"events:wan"})
	first, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "")
	if err != nil {
		t.Fatal(err)
	}

	assertTestEvent(t, first, `{"reason":"started","type":"resync"}`)

	if stepErr := service.clock.Step(10 * time.Millisecond); stepErr != nil {
		t.Fatal(stepErr)
	}

	if _, nextErr := first.Next(context.Background()); !errors.Is(nextErr, io.EOF) {
		t.Fatalf("closed scenario stream = %v, want EOF", nextErr)
	}

	if closeErr := first.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}

	second, _, _, err := service.Subscribe(context.Background(), []string{"wan"}, "missing")
	if err != nil {
		t.Fatalf("subscribe after scenario close: %v", err)
	}

	defer func() { _ = second.Close() }()

	assertTestEvent(t, second, `{"reason":"cursor_expired","type":"resync"}`)

	if err := service.clock.Step(10 * time.Millisecond); err != nil {
		t.Fatal(err)
	}

	assertTestEvent(t, second, `{"type":"event","event":{"id":"e1","ts":1,"topic":"wan.connected","source":"test","payload":{}}}`)
}

func TestEventsPublishUsesMndwdsRulesAndFailsOnRequest(t *testing.T) {
	// No grant at all: a notice does not need one.
	service := newTestEvents(t, `{"events":[{"afterMs":10,"publishFails":"limit"},{"afterMs":20,"publishFails":"closed"}]}`, nil)
	good := `{"key":"backup.failed","level":"error","text":"Backup failed","texts":{"ru":"Копия не сохранена"}}`

	if err := service.Publish(context.Background(), []byte(good)); err != nil {
		t.Fatal(err)
	}

	for _, refused := range []struct {
		notice  string
		message string
	}{
		{`{"key":"Bad","level":"error","text":"x"}`, "key must contain 1 to 64 lowercase ASCII letters and digits"},
		{`{"key":"k","level":"loud","text":"x"}`, "level must be info, warning or error"},
		{`{"key":"k","level":"info","text":"x","plugin":"other"}`, "plugin is supplied by mndwd"},
	} {
		if err := service.Publish(context.Background(), []byte(refused.notice)); services.CodeOf(err) != services.CodeBadRequest ||
			!strings.Contains(err.Error(), refused.message) {
			t.Fatalf("publish %s = %v, want bad_request with %q", refused.notice, err, refused.message)
		}
	}

	for _, want := range []struct {
		code    services.Code
		message string
	}{{services.CodeLimit, "rate limit exceeded"}, {services.CodeClosed, "not sent"}} {
		if err := service.clock.Step(10 * time.Millisecond); err != nil {
			t.Fatal(err)
		}

		if err := service.Publish(context.Background(), []byte(good)); services.CodeOf(err) != want.code ||
			!strings.Contains(err.Error(), want.message) {
			t.Fatalf("failing publish = %v, want %s", err, want.code)
		}

		// A failure is meant for one notice only.
		if err := service.Publish(context.Background(), []byte(good)); err != nil {
			t.Fatalf("publish after the failure: %v", err)
		}
	}

	response := httptest.NewRecorder()

	service.ControlHandler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, EventsControlPath, nil))

	var got struct {
		Notices []struct {
			Plugin string            `json:"plugin"`
			Label  string            `json:"label"`
			Key    string            `json:"key"`
			Texts  map[string]string `json:"texts"`
		} `json:"notices"`
	}

	if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil || len(got.Notices) != 3 {
		t.Fatalf("GET events = %s, %v; want three notices", response.Body.String(), err)
	}

	if first := got.Notices[0]; first.Plugin != "sample" || first.Label != "sample" || first.Key != "backup.failed" || first.Texts["ru"] == "" {
		t.Fatalf("recorded notice = %+v, want the daemon's enrichment", first)
	}
}

func TestEventScenarioPublishFailsMustNameACode(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scenario.json")

	if err := os.WriteFile(path, []byte(`{"events":[{"afterMs":0,"publishFails":"loud"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := NewEvents("sample", nil, path, NewClock()); err == nil || !strings.Contains(err.Error(), "publishFails") {
		t.Fatalf("scenario error = %v, want publishFails named", err)
	}
}

func TestEventScenarioRequiresEveryEventField(t *testing.T) {
	for _, field := range []string{"id", "ts", "topic", "source", "payload"} {
		t.Run(field, func(t *testing.T) {
			event := map[string]any{
				"id": "e1", "ts": 1, "topic": "wan.connected", "source": "test", "payload": map[string]any{},
			}

			delete(event, field)

			encoded, err := json.Marshal(map[string]any{"program": "unused", "events": []any{map[string]any{"afterMs": 0, "event": event}}})
			if err != nil {
				t.Fatal(err)
			}

			path := filepath.Join(t.TempDir(), "scenario.json")

			if writeErr := os.WriteFile(path, encoded, 0o600); writeErr != nil {
				t.Fatal(writeErr)
			}

			_, err = NewEvents("sample", []string{"events:wan"}, path, NewClock())
			if err == nil || !strings.Contains(err.Error(), field) {
				t.Fatalf("missing %s error = %v, want field name", field, err)
			}
		})
	}
}

func newTestEvents(t *testing.T, scenario string, capabilities []string) *Events {
	t.Helper()

	directory := t.TempDir()
	path := filepath.Join(directory, "scenario.json")

	if err := os.WriteFile(path, []byte(scenario), 0o600); err != nil {
		t.Fatal(err)
	}

	clock := NewClock()
	service, err := NewEvents("sample", capabilities, path, clock)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = service.Close() })

	return service
}

func assertTestEvent(t *testing.T, subscription interface {
	Next(context.Context) ([]byte, error)
}, want string) {
	t.Helper()

	got, err := subscription.Next(context.Background())
	if err != nil || string(got) != want {
		t.Fatalf("event stream item = %s, %v; want %s", got, err, want)
	}
}
