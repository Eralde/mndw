package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

func main() {
	socketPath := os.Getenv("MNDW_BACKEND_SOCKET")
	pluginID := os.Getenv("MNDW_PLUGIN_ID")
	protocol, _ := strconv.Atoi(os.Getenv("MNDW_BACKEND_PROTOCOL"))

	if pluginID == "event-history-check" {
		captureStartupHistory(os.Getenv("MNDW_PLUGIN_DIR"), os.Getenv("MNDW_EVENTS_SOCKET"))
	}

	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		panic(err)
	}

	defer listener.Close()

	mux := http.NewServeMux()

	mux.HandleFunc("GET /_mndw/ready", func(writer http.ResponseWriter, _ *http.Request) {
		writeJSON(writer, http.StatusOK, map[string]any{"pluginId": pluginID, "protocolVersion": protocol})
	})
	mux.HandleFunc("GET /_mndw/diagnostics", func(writer http.ResponseWriter, _ *http.Request) {
		writeJSON(writer, http.StatusOK, map[string]any{"status": "ready", "token": "SERVICE_SECRET", "nested": map[string]any{"authorization": "AUTH_SECRET"}})
	})
	mux.HandleFunc("GET /status", func(writer http.ResponseWriter, _ *http.Request) {
		writeJSON(writer, http.StatusOK, map[string]any{"pluginId": pluginID, "protocolVersion": protocol})
	})
	mux.HandleFunc("POST /consume", func(writer http.ResponseWriter, request *http.Request) {
		body, err := io.ReadAll(request.Body)
		if err != nil {
			return
		}

		_, _ = writer.Write(body)
	})
	mux.HandleFunc("POST /slow", func(writer http.ResponseWriter, request *http.Request) {
		if _, err := io.Copy(io.Discard, request.Body); err != nil {
			return
		}

		time.Sleep(200 * time.Millisecond)
		writer.WriteHeader(http.StatusOK)
	})

	server := &http.Server{Handler: mux}

	go func() { _ = server.Serve(listener) }()

	// By its path: a device-like daemon gives this helper Entware's directories only, which a test machine lacks.
	child := exec.Command("/bin/sleep", "60")

	if err := child.Start(); err != nil {
		panic(fmt.Sprintf("start descendant: %v", err))
	}

	signals := make(chan os.Signal, 1)

	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	<-signals
	signal.Stop(signals)

	shutdownContext, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	_ = server.Shutdown(shutdownContext)

	cancel()

	_ = child.Process.Signal(syscall.SIGTERM)
	_, _ = child.Process.Wait()
}

func captureStartupHistory(pluginDir, eventsSocket string) {
	if eventsSocket == "" {
		panic("event history check has no event socket")
	}

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", eventsSocket)
		},
	}

	defer transport.CloseIdleConnections()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)

	defer cancel()

	connection, _, err := websocket.Dial(ctx, "http://events/ws/events", &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: transport},
	})
	if err != nil {
		panic(fmt.Sprintf("dial startup event history: %v", err))
	}

	defer connection.Close(websocket.StatusNormalClosure, "")

	write := func(value any) {
		encoded, marshalErr := json.Marshal(value)

		if marshalErr != nil {
			panic(marshalErr)
		}

		if writeErr := connection.Write(ctx, websocket.MessageText, encoded); writeErr != nil {
			panic(writeErr)
		}
	}
	read := func() []byte {
		_, message, readErr := connection.Read(ctx)

		if readErr != nil {
			panic(readErr)
		}

		return message
	}

	write(map[string]any{"type": "subscribe", "topics": []string{"daemon"}})

	_ = read()

	write(map[string]any{"type": "history", "id": 1, "last": 100, "topics": []string{"daemon"}})

	history := read()

	if err := os.WriteFile(filepath.Join(pluginDir, "startup-history.json"), history, 0o600); err != nil {
		panic(err)
	}

}

func writeJSON(writer http.ResponseWriter, status int, value any) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(status)

	_ = json.NewEncoder(writer).Encode(value)
}
