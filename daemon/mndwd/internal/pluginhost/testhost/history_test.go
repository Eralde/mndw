package testhost

import (
	"context"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/pluginhost/services"
)

func TestHistoryUsesDaemonValidationQueriesAndVirtualRateClock(t *testing.T) {
	clock := NewClock()
	history, err := NewHistory("plugin", []manifest.HistorySeries{
		{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up", Unit: "ratio"}, {Name: "rtt", Unit: "ms"}}},
		{ID: "outages", Kind: manifest.HistoryKindEvent, Types: []string{"down"}},
	}, clock.Now)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = history.Close() })

	ctx := context.Background()

	if writeErr := history.WriteSamples(ctx, "wan", []byte(`[{"values":{"up":1,"rtt":null}}]`)); writeErr != nil {
		t.Fatal(writeErr)
	}

	if writeErr := history.WriteSamples(ctx, "wan", []byte(`[{"values":{"up":1,"rtt":null,"extra":2}}]`)); services.CodeOf(writeErr) != services.CodeBadRequest {
		t.Fatalf("undeclared sample field error = %v, want bad_request from daemon validation", writeErr)
	}

	base := clock.Now().UnixMilli()
	query := url.Values{"from": {"0"}, "to": {"60000"}, "step": {"1m"}}
	answer, err := history.Query(ctx, "wan", []byte(query.Encode()))
	if err != nil {
		t.Fatal(err)
	}

	var result struct {
		Times []int64 `json:"times"`
		Keys  map[string]map[string]struct {
			Avg []json.RawMessage `json:"avg"`
		} `json:"keys"`
	}

	if err := json.Unmarshal(answer, &result); err != nil {
		t.Fatal(err)
	}

	if len(result.Times) != 1 || result.Times[0] != base || string(result.Keys[""]["rtt"].Avg[0]) != "null" {
		t.Fatalf("daemon query answer = %s", answer)
	}

	for index := 0; index < 60; index++ {
		if index > 0 && index%6 == 0 {
			if err := clock.Step(1100 * time.Millisecond); err != nil {
				t.Fatal(err)
			}
		}

		if err := history.WriteEvent(ctx, "outages", []byte(`{"type":"down","agoMs":0}`)); err != nil {
			t.Fatalf("event %d: %v", index+1, err)
		}
	}

	if err := history.WriteEvent(ctx, "outages", []byte(`{"type":"down","agoMs":0}`)); services.CodeOf(err) != services.CodeBusy {
		t.Fatalf("61st event error = %v, want busy from daemon rate limit", err)
	}
}

func TestHistoryUsesShortSocketIDForLongPluginAndTMPDIR(t *testing.T) {
	tempRoot, err := os.MkdirTemp("", "tbh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tempRoot) })

	longTempDir := filepath.Join(tempRoot, strings.Repeat("t", 39))
	if mkdirErr := os.MkdirAll(longTempDir, 0o700); mkdirErr != nil {
		t.Fatal(mkdirErr)
	}
	t.Setenv("TMPDIR", longTempDir)

	history, err := NewHistory(strings.Repeat("p", 36), []manifest.HistorySeries{
		{ID: "wan", Kind: manifest.HistoryKindGauge, Step: "1m", Fields: []manifest.HistoryField{{Name: "up"}}},
	}, NewClock().Now)
	if err != nil {
		t.Fatalf("NewHistory() with long plugin id and TMPDIR error = %v", err)
	}

	if err := history.Close(); err != nil {
		t.Fatalf("History.Close() error = %v", err)
	}
}
