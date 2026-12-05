package core

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"testing"
	"time"
)

func TestDiagnosticsShowsMemoryAndCounters(t *testing.T) {
	socketPath := filepath.Join(shortTempDir(t), "runtime", "backend.sock")
	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	loaded := make(chan *Host, 1)
	guest := &testGuest{load: func(host *Host) error {
		loaded <- host

		return nil
	}}

	go func() {
		runDone <- Run(ctx, Config{SocketPath: socketPath}, guest)
	}()

	t.Cleanup(func() {
		cancel()

		select {
		case err := <-runDone:
			if err != nil {
				t.Errorf("Run() error = %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Error("Run() did not stop")
		}
	})

	waitForSocket(t, socketPath)

	var host *Host

	select {
	case host = <-loaded:
	case <-time.After(time.Second):
		t.Fatal("guest loading did not finish")
	}

	host.counters.recordWebSocketClose1013(websocket1013Queue)
	host.counters.recordBudgetRefusedAnswer()

	response, err := unixHTTPClient(socketPath).Get("http://unix/_mndw/diagnostics")
	if err != nil {
		t.Fatalf("GET diagnostics: %v", err)
	}

	defer response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("diagnostics status = %d, want 200", response.StatusCode)
	}

	var result struct {
		Memory struct {
			RSSKb          *int64 `json:"rss_kb"`
			HeapAllocBytes uint64 `json:"heap_alloc_bytes"`
			HeapSysBytes   uint64 `json:"heap_sys_bytes"`
		} `json:"memory"`
		Goroutines int `json:"goroutines"`
		Counters   struct {
			WebSocket1013Queue  uint64  `json:"websocket_1013_queue"`
			BudgetRefusedAnswer uint64  `json:"budget_refused_answers"`
			LogLinesDropped     *uint64 `json:"log_lines_dropped"`
		} `json:"counters"`
	}

	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatalf("decode diagnostics: %v", err)
	}

	if result.Memory.HeapAllocBytes == 0 || result.Memory.HeapSysBytes == 0 || result.Goroutines == 0 {
		t.Fatalf("diagnostics memory = %#v goroutines = %d, want nonzero process measurements", result.Memory, result.Goroutines)
	}

	if result.Memory.RSSKb != nil && *result.Memory.RSSKb <= 0 {
		t.Fatalf("diagnostics RSS = %d KiB, want a positive value when available", *result.Memory.RSSKb)
	}

	if result.Counters.WebSocket1013Queue != 1 || result.Counters.BudgetRefusedAnswer != 1 {
		t.Fatalf("diagnostics counters = %#v, want the host's recorded values", result.Counters)
	}

	if result.Counters.LogLinesDropped == nil || *result.Counters.LogLinesDropped != 0 {
		t.Fatalf("diagnostics log_lines_dropped = %v, want present zero counter", result.Counters.LogLinesDropped)
	}
}
