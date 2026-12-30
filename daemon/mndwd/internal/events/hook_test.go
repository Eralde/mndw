package events

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"mndwd/internal/rcisession/proxy"
)

type hookEventPublisher struct{ events []Event }

func (p *hookEventPublisher) Publish(event Event) { p.events = append(p.events, event) }

func TestHookHandlerRejectsNonLoopback(t *testing.T) {
	handler := NewHookHandler(NewBus(), fixedNormalizer())
	request := httptest.NewRequest("POST", "/_internal/hook", strings.NewReader(`{"hook":"button.d","payload":{"button":"reset","action":"click"}}`))
	request.RemoteAddr = "192.0.2.10:1234"
	recorder := httptest.NewRecorder()

	handler.ServeHTTP(recorder, request)

	if recorder.Code != 403 {
		t.Fatalf("status = %d, want 403", recorder.Code)
	}
}

func TestHookHandlerPublishesLoopbackRequestAndRejectsTrailingJSON(t *testing.T) {
	publisher := &hookEventPublisher{}
	handler := NewHookHandler(publisher, fixedNormalizer())

	request := httptest.NewRequest("POST", "/_internal/hook", strings.NewReader(`{"hook":"button.d","payload":{"button":"reset","action":"click"}}`))
	request.RemoteAddr = "127.0.0.1:1234"
	recorder := httptest.NewRecorder()

	handler.ServeHTTP(recorder, request)

	if recorder.Code != 204 || len(publisher.events) != 1 {
		t.Fatalf("valid hook response = %d, events = %d", recorder.Code, len(publisher.events))
	}

	trailing := httptest.NewRequest("POST", "/_internal/hook", strings.NewReader(`{"hook":"button.d","payload":{"button":"reset","action":"click"}} {}`))
	trailing.RemoteAddr = "127.0.0.1:1234"
	trailingRecorder := httptest.NewRecorder()

	handler.ServeHTTP(trailingRecorder, trailing)

	if trailingRecorder.Code != 400 || len(publisher.events) != 1 {
		t.Fatalf("trailing JSON response = %d, events = %d", trailingRecorder.Code, len(publisher.events))
	}
}

func TestHookHandlerIgnoresNonBlockUSBCalls(t *testing.T) {
	publisher := &hookEventPublisher{}
	handler := NewHookHandler(publisher, fixedNormalizer())
	request := httptest.NewRequest(http.MethodPost, "/_internal/hook", strings.NewReader(
		`{"hook":"usb.d","action":"start","payload":{"usb_subsystem":"usb"}}`,
	))
	request.RemoteAddr = "127.0.0.1:1234"
	recorder := httptest.NewRecorder()

	handler.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNoContent || len(publisher.events) != 0 {
		t.Fatalf("ignored USB hook response = %d, events = %d; want 204 and none", recorder.Code, len(publisher.events))
	}
}

func TestHookHandlerDeduplicatesRepeatedTimeHooks(t *testing.T) {
	seen := &hookEventPublisher{}
	publisher := NewDeduplicatingPublisher(seen, NewDeduplicator(func() time.Time {
		return time.Date(2026, time.September, 5, 10, 0, 0, 0, time.UTC)
	}))
	handler := NewHookHandler(publisher, fixedNormalizer())

	for range 2 {
		request := httptest.NewRequest(http.MethodPost, "/_internal/hook", strings.NewReader(
			`{"hook":"time.d","payload":{"offset_ms":500}}`,
		))
		request.RemoteAddr = "127.0.0.1:1234"
		recorder := httptest.NewRecorder()

		handler.ServeHTTP(recorder, request)

		if recorder.Code != http.StatusNoContent {
			t.Fatalf("time hook response = %d; want 204", recorder.Code)
		}
	}

	if len(seen.events) != 1 || seen.events[0].Topic != "clock.synced" {
		t.Fatalf("time hook events = %#v; want one clock event", seen.events)
	}
}

func TestHookHandlerRefreshesWANDescriptionsWithoutWaitingForRCI(t *testing.T) {
	refreshStarted := make(chan struct{})
	releaseRefresh := make(chan struct{})
	reader := NewPortLabelReader(func(context.Context, proxy.Request) (proxy.Response, error) {
		select {
		case <-refreshStarted:
		default:
			close(refreshStarted)
			<-releaseRefresh
		}

		return proxy.Response{Status: http.StatusOK, Body: []byte(portLabelResponse)}, nil
	}, "controller")

	base := time.Now().Add(-PortLabelReadInterval)
	reader.attempted = true
	reader.lastAttempt = base
	reader.table, _ = ParsePortLabels([]byte(portLabelResponse))
	reader.loaded = true

	normalizer := fixedNormalizer()

	normalizer.SetPortLabelReader(reader)
	normalizer.SetPortLabelRefreshContext(context.Background())

	publisher := &hookEventPublisher{}
	handler := NewHookHandler(publisher, normalizer)
	request := httptest.NewRequest(http.MethodPost, "/_internal/hook", strings.NewReader(
		`{"hook":"wan.d","action":"stop","payload":{"interface":"GigabitEthernet0/0"}}`,
	))
	request.RemoteAddr = "127.0.0.1:1234"
	recorder := httptest.NewRecorder()

	startedAt := time.Now()

	handler.ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNoContent || time.Since(startedAt) > 200*time.Millisecond {
		t.Fatalf("WAN hook response = %d after %s; refresh must not delay it", recorder.Code, time.Since(startedAt))
	}

	select {
	case <-refreshStarted:
	case <-time.After(time.Second):
		t.Fatal("WAN event did not schedule an interface refresh")
	}

	if len(publisher.events) != 1 || !strings.Contains(string(publisher.events[0].Payload), `"label":"WAN connection"`) {
		t.Fatalf("published WAN event = %#v; want cached description", publisher.events)
	}

	close(releaseRefresh)
}

func TestHookHandlerMatchesContractGoldens(t *testing.T) {
	files, err := filepath.Glob("hookfixtures/*.json")
	if err != nil {
		t.Fatal(err)
	}

	if len(files) == 0 {
		t.Fatal("hook contract fixtures are missing")
	}

	for _, file := range files {
		t.Run(filepath.Base(file), func(t *testing.T) {
			contents, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}

			var golden struct {
				Name  string          `json:"name"`
				Body  json.RawMessage `json:"body"`
				Event struct {
					Topic   string          `json:"topic"`
					Payload json.RawMessage `json:"payload"`
				} `json:"event"`
			}

			if err := json.Unmarshal(contents, &golden); err != nil {
				t.Fatal(err)
			}

			publisher := &hookEventPublisher{}
			handler := NewHookHandler(publisher, fixedNormalizer())
			request := httptest.NewRequest(http.MethodPost, "/_internal/hook", bytes.NewReader(golden.Body))
			request.RemoteAddr = "127.0.0.1:1234"
			recorder := httptest.NewRecorder()

			handler.ServeHTTP(recorder, request)

			if recorder.Code != http.StatusNoContent || len(publisher.events) != 1 {
				t.Fatalf("hook %q response = %d, published events = %d", golden.Name, recorder.Code, len(publisher.events))
			}

			event := publisher.events[0]

			if string(event.Topic) != golden.Event.Topic {
				t.Fatalf("hook %q topic = %q, want %q", golden.Name, event.Topic, golden.Event.Topic)
			}

			var actualPayload any
			var expectedPayload any

			if err := json.Unmarshal(event.Payload, &actualPayload); err != nil {
				t.Fatal(err)
			}

			if err := json.Unmarshal(golden.Event.Payload, &expectedPayload); err != nil {
				t.Fatal(err)
			}

			if !reflect.DeepEqual(actualPayload, expectedPayload) {
				t.Fatalf("hook %q payload = %#v, want %#v", golden.Name, actualPayload, expectedPayload)
			}
		})
	}
}
