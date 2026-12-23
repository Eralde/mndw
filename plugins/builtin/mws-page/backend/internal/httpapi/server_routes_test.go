package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"mws-page/internal/config"
	"mws-page/internal/parenthistory"
	"mws-page/internal/persistent"
	"mws-page/internal/service"
)

type historyRouteSource struct{}

func (historyRouteSource) Run(context.Context)            {}
func (historyRouteSource) Snapshot() []persistent.Session { return nil }
func (historyRouteSource) Diagnostics() persistent.Diagnostics {
	return persistent.Diagnostics{}
}

func TestHandlerExposesPersistentNodesAndRemovesCredentialRoutes(t *testing.T) {
	server := &Server{service: service.New(config.Config{})}
	handler := server.handler()

	response := httptest.NewRecorder()

	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/nodes", nil))

	if response.Code != http.StatusOK {
		t.Fatalf("GET /nodes status = %d, body = %s", response.Code, response.Body.String())
	}

	var envelope map[string]any

	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}

	if envelope["lastRefreshAt"] != nil || envelope["persistentAvailable"] != false {
		t.Fatalf("nodes envelope = %#v", envelope)
	}

	if sessions, ok := envelope["persistentSessions"].([]any); !ok || len(sessions) != 0 {
		t.Fatalf("persistentSessions = %#v", envelope["persistentSessions"])
	}

	for _, route := range []string{"/credentials", "/forget", "/snapshot"} {
		response := httptest.NewRecorder()

		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, route, nil))

		if response.Code != http.StatusNotFound {
			t.Fatalf("GET %s status = %d, want 404", route, response.Code)
		}
	}

	historyResponse := httptest.NewRecorder()
	handler.ServeHTTP(historyResponse, httptest.NewRequest(http.MethodGet, "/history", nil))
	if historyResponse.Code != http.StatusOK {
		t.Fatalf("GET /history status = %d, body = %s", historyResponse.Code, historyResponse.Body.String())
	}
	var history map[string]any
	if err := json.Unmarshal(historyResponse.Body.Bytes(), &history); err != nil {
		t.Fatal(err)
	}
	if history["state"] != "unavailable" || len(history["events"].([]any)) != 0 {
		t.Fatalf("history response = %#v, want empty unavailable envelope", history)
	}
}

func TestHandlerKeepsWriteRoute(t *testing.T) {
	server := &Server{service: service.New(config.Config{})}
	handler := server.handler()
	response := httptest.NewRecorder()

	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/write", nil).WithContext(context.Background()))

	if response.Code != http.StatusBadRequest {
		t.Fatalf("POST /write status = %d, want 400", response.Code)
	}
}

func TestHistoryRouteReturnsRecordedNodeShape(t *testing.T) {
	history := parenthistory.New()
	when := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	if err := history.Observe([]byte(`[{"mac":"02:7d:4a:91:c3:21","backhaul":{"bridge":"8000.02:7d:4a:91:c3:10","root":"8000.02:7d:4a:91:c3:10","ap":"WifiMaster1/Backhaul0","rssi":-35,"txrate":1201,"uptime":300}}]`), when); err != nil {
		t.Fatal(err)
	}
	server := &Server{service: service.New(config.Config{}, service.WithSource(historyRouteSource{}), service.WithHistory(history))}
	response := httptest.NewRecorder()
	server.handler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/history", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("GET /history status = %d, body = %s", response.Code, response.Body.String())
	}
	var envelope struct {
		State  string                        `json:"state"`
		Since  *int64                        `json:"since"`
		Events []parenthistory.Event         `json:"events"`
		Nodes  map[string]parenthistory.Node `json:"nodes"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	node, ok := envelope.Nodes["02:7d:4a:91:c3:21"]
	if envelope.State != "ok" || envelope.Since == nil || !ok || node.Parent != "02:7d:4a:91:c3:10" || node.LinkType != "wireless" || node.Recent.Samples != 1 {
		t.Fatalf("history envelope = %#v", envelope)
	}
}
