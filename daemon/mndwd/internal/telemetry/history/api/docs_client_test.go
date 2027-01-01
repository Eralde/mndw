package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/telemetry/history/store"
)

// The service guide shows testdata/history-client as its example of a service that writes history. This builds the
// program and runs it against a real history socket, as mndwd gives it to a service backend.
func TestHistoryGuideGoClientRuns(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)

	if !ok {
		t.Fatal("runtime.Caller failed")
	}

	root, err := os.MkdirTemp("", "hc")
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = os.RemoveAll(root) })

	binary := filepath.Join(root, "client")
	build := exec.Command("go", "build", "-o", binary, "./testdata/history-client")
	build.Dir = filepath.Dir(file)

	if built, buildErr := build.CombinedOutput(); buildErr != nil {
		t.Fatalf("build the client: %v\n%s", buildErr, built)
	}

	ctx := context.Background()
	dataStore, err := store.Open(store.Config{
		Dir: filepath.Join(root, "data"), BootID: [16]byte{1}, BootNowMs: func() int64 { return 600_000 },
	})

	if err != nil {
		t.Fatalf("open history store: %v", err)
	}

	service := NewService(filepath.Join(root, "run"), true, nil)

	t.Cleanup(func() { _ = service.Close() })

	if err = service.SetStore(ctx, dataStore); err != nil {
		t.Fatal(err)
	}

	if err = service.SetClockAnchor(ctx, true, time.Now().UnixMilli()-600_000); err != nil {
		t.Fatal(err)
	}

	series := []manifest.HistorySeries{
		{
			ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m",
			Fields: []manifest.HistoryField{{Name: "up"}, {Name: "rtt", Unit: "ms"}},
		},
		{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down", "up"}},
	}

	if err = service.ConfigurePlugin(ctx, "monitor", series, true); err != nil {
		t.Fatal(err)
	}

	command := exec.Command(binary)
	command.Env = append(os.Environ(), "MNDW_HISTORY_SOCKET="+filepath.Join(root, "run", "monitor", "history.sock"))
	output, err := command.CombinedOutput()

	if err != nil || strings.TrimSpace(string(output)) != "minutes down in the last hour: 1" {
		t.Fatalf("client: %v\n%s", err, output)
	}

	// The event is in the store, as the program wrote it.
	socketPath := filepath.Join(root, "run", "monitor", "history.sock")
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		},
	}}
	now := time.Now().UnixMilli()
	response, err := client.Get(fmt.Sprintf("http://history/v1/series/outages/events?from=%d&to=%d", now-3_600_000, now+60_000))

	if err != nil {
		t.Fatal(err)
	}

	defer func() { _ = response.Body.Close() }()

	var answer struct {
		Events []struct {
			Type string `json:"type"`
		} `json:"events"`
	}

	if err = json.NewDecoder(response.Body).Decode(&answer); err != nil {
		t.Fatal(err)
	}

	if len(answer.Events) != 1 || answer.Events[0].Type != "down" {
		t.Fatalf("events = %+v; want one down event", answer.Events)
	}

	// With Background telemetry off every call fails with HISTORY_DISABLED. The program logs it and ends in order.
	if err = service.SetBackgroundEnabled(false); err != nil {
		t.Fatal(err)
	}

	command = exec.Command(binary)
	command.Env = append(os.Environ(), "MNDW_HISTORY_SOCKET="+socketPath)
	output, err = command.CombinedOutput()

	if err != nil || !strings.Contains(string(output), "history: HISTORY_DISABLED: ") {
		t.Fatalf("client with telemetry off: %v\n%s", err, output)
	}
}
