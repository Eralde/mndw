package events

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func FuzzHookHandler(f *testing.F) {
	f.Add([]byte(`{"hook":"button.d","payload":{"button":"reset","action":"short"}}`))
	f.Add([]byte(`{"hook":"wan.d","action":"start","payload":{"interface":"ppp0"}}`))
	f.Add([]byte(`{"hook":"unsupported.d","payload":{}}`))
	f.Add([]byte(`{"hook":"button.d","payload":{"button":"reset"}} {}`))
	f.Add([]byte("not json"))

	files, err := filepath.Glob("hookfixtures/*.json")
	if err != nil {
		f.Fatalf("glob hook fixtures: %v", err)
	}

	for _, file := range files {
		contents, err := os.ReadFile(file)
		if err != nil {
			f.Fatalf("read hook fixture %q: %v", file, err)
		}

		var fixture struct {
			Body json.RawMessage `json:"body"`
		}

		if err := json.Unmarshal(contents, &fixture); err != nil {
			f.Fatalf("decode hook fixture %q: %v", file, err)
		}

		if len(fixture.Body) == 0 {
			f.Fatalf("hook fixture %q has no body", file)
		}

		f.Add([]byte(fixture.Body))
	}

	f.Fuzz(func(t *testing.T, body []byte) {
		publisher := &hookEventPublisher{}
		handler := NewHookHandler(publisher, fixedNormalizer())
		request := httptest.NewRequest(http.MethodPost, "/_internal/hook", bytes.NewReader(body))
		request.RemoteAddr = "127.0.0.1:1234"
		recorder := httptest.NewRecorder()

		handler.ServeHTTP(recorder, request)

		if recorder.Code != http.StatusNoContent {
			if len(publisher.events) != 0 {
				t.Fatalf("rejected hook published %d events", len(publisher.events))
			}

			return
		}

		if len(publisher.events) != 1 {
			t.Fatalf("accepted hook published %d events, want one", len(publisher.events))
		}

		event := publisher.events[0]

		if event.ID == "" || event.Topic == "" || event.Source != contractEvents.SourceHook {
			t.Fatalf("accepted hook produced invalid envelope: %+v", event)
		}

		if len(event.Payload) > MaxEventPayloadBytes || !json.Valid(event.Payload) {
			t.Fatalf("accepted hook produced invalid payload: %q", event.Payload)
		}
	})
}
