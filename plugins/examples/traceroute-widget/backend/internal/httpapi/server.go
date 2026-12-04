// Package httpapi serves the traceroute-widget API on the daemon-provided Unix socket. It exposes readiness, state,
// and a WebSocket stream of trace events, and reports process RSS.
package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
	"mndw.local/httpsocket"
	"traceroute-widget/internal/trace"
)

type Options struct {
	SocketPath string
	PluginID   string
	StatusPath string
}

type Server struct {
	manager   *trace.Manager
	options   Options
	startedAt time.Time
	handlers  sync.WaitGroup
}

type stateResponse struct {
	UptimeSeconds float64       `json:"uptimeSeconds"`
	ActiveRuns    int           `json:"activeRuns"`
	TotalRuns     int           `json:"totalRuns"`
	RSSKB         *int64        `json:"rssKb"`
	Last          *trace.Result `json:"last"`
}

func New(manager *trace.Manager, options Options) (*Server, error) {
	if options.SocketPath == "" {
		return nil, errors.New("backend socket path is required")
	}

	return &Server{
		manager:   manager,
		options:   options,
		startedAt: time.Now(),
	}, nil
}

func (server *Server) Run(ctx context.Context) error {
	serverCtx, cancel := context.WithCancel(ctx)
	serveErr := httpsocket.Serve(serverCtx, server.options.SocketPath, server.handler(serverCtx))

	cancel()

	server.manager.Shutdown()
	server.handlers.Wait()

	if ctx.Err() != nil {
		return nil
	}

	return serveErr
}

func (server *Server) handler(ctx context.Context) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /_mndw/ready", server.ready)
	mux.HandleFunc("GET /state", server.state)
	mux.HandleFunc("GET /trace", func(writer http.ResponseWriter, request *http.Request) {
		server.serveTrace(ctx, writer, request)
	})

	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		server.handlers.Add(1)

		defer server.handlers.Done()

		mux.ServeHTTP(writer, request)
	})
}

func (server *Server) ready(writer http.ResponseWriter, _ *http.Request) {
	writeJSON(writer, map[string]any{
		"pluginId":        server.options.PluginID,
		"protocolVersion": 1,
	})
}

func (server *Server) state(writer http.ResponseWriter, _ *http.Request) {
	snapshot := server.manager.Snapshot()

	writeJSON(writer, stateResponse{
		UptimeSeconds: time.Since(server.startedAt).Seconds(),
		ActiveRuns:    snapshot.ActiveRuns,
		TotalRuns:     snapshot.TotalRuns,
		RSSKB:         readRSS(server.options.StatusPath),
		Last:          snapshot.Last,
	})
}

func writeJSON(writer http.ResponseWriter, value any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.Header().Set("Cache-Control", "no-store")
	writer.WriteHeader(http.StatusOK)

	_ = json.NewEncoder(writer).Encode(value)
}

func (server *Server) serveTrace(ctx context.Context, writer http.ResponseWriter, request *http.Request) {
	connection, err := websocket.Accept(writer, request, nil)
	if err != nil {
		return
	}

	connection.SetReadLimit(4096)

	defer connection.CloseNow()

	connectionCtx, cancelConnection := context.WithCancel(ctx)
	var run *trace.Run

	defer func() {
		cancelConnection()

		if run != nil {
			run.Stop()
		}
	}()

	write := func(value any) {
		data, marshalErr := json.Marshal(value)

		if marshalErr != nil {
			return
		}

		writeCtx, cancel := context.WithTimeout(connectionCtx, 2*time.Second)

		defer cancel()

		_ = connection.Write(writeCtx, websocket.MessageText, data)
	}

	for {
		kind, data, readErr := connection.Read(connectionCtx)

		if readErr != nil {
			return
		}

		messageType, request, valid := decodeRequest(kind, data)

		if !valid {
			fail(write, "INVALID_INPUT", "Invalid message")

			continue
		}

		if messageType == "stop" {
			if run != nil {
				run.Stop()
			}

			continue
		}

		if run != nil {
			select {
			case <-run.Done():
				run = nil
			default:
			}
		}

		if run != nil {
			fail(write, "BUSY", "A run is already active")

			continue
		}

		startedRun, startErr := server.manager.Start(request, func(event any) {
			writeEvent(write, event)
		})

		if errors.Is(startErr, trace.ErrBusy) {
			fail(write, "BUSY", "A run is already active")

			continue
		}

		if startErr != nil {
			fail(write, "MISSING_TOOL", "The traceroute program was not found")

			continue
		}

		run = startedRun
	}
}

func fail(write func(any), code string, message string) {
	write(map[string]any{"type": "error", "code": code, "message": message})
}

func decodeRequest(kind websocket.MessageType, data []byte) (string, trace.Request, bool) {
	if kind != websocket.MessageText {
		return "", trace.Request{}, false
	}

	var message map[string]json.RawMessage

	if err := json.Unmarshal(data, &message); err != nil || message == nil {
		return "", trace.Request{}, false
	}

	var messageType string

	if raw, ok := message["type"]; !ok || json.Unmarshal(raw, &messageType) != nil {
		return "", trace.Request{}, false
	}

	if messageType == "stop" {
		return messageType, trace.Request{}, true
	}

	if messageType != "start" {
		return "", trace.Request{}, false
	}

	var host string
	rawHost, ok := message["host"]

	if !ok || json.Unmarshal(rawHost, &host) != nil || !trace.ValidHost(host) {
		return "", trace.Request{}, false
	}

	maxHops, ok := parseMaxHops(message["maxHops"])

	if !ok {
		return "", trace.Request{}, false
	}

	return messageType, trace.Request{Host: host, MaxHops: maxHops}, true
}

func parseMaxHops(raw json.RawMessage) (int, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return 30, true
	}

	value, err := json.Number(string(raw)).Float64()
	if err != nil || value < 1 || value > 30 || math.Trunc(value) != value {
		return 0, false
	}

	return int(value), true
}

func writeEvent(write func(any), event any) {
	switch value := event.(type) {
	case trace.Started:
		write(map[string]any{"type": "started", "host": value.Host, "maxHops": value.MaxHops})
	case trace.Hop:
		write(map[string]any{"type": "hop", "ttl": value.TTL, "probes": value.Probes})
	case trace.Tick:
		write(map[string]any{"type": "tick", "elapsedMs": value.Elapsed.Milliseconds()})
	case trace.Done:
		message := map[string]any{
			"type":       "done",
			"status":     value.Result.Status,
			"hops":       len(value.Result.Hops),
			"durationMs": value.Result.DurationMs,
		}

		if value.Result.Message != "" {
			message["message"] = value.Result.Message
		}

		write(message)
	}
}
