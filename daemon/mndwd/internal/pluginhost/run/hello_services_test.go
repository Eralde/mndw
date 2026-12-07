package run

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGuestHelloAdvertisesCoreService(t *testing.T) {
	dir := t.TempDir()
	eventsPath := filepath.Join(dir, "events.jsonl")
	manifestPath := writeTestHostManifest(t, dir, "native-guest", nil, nil, nil)
	scriptPath := filepath.Join(dir, "guest-script.json")
	script := fmt.Sprintf("{\"eventFile\":%q}", eventsPath)

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, `{"program":"unused"}`)
	args := []string{"--test", scenarioPath, "--manifest", manifestPath, "--guest", testGuestPath(t), scriptPath}
	_ = startMainForTest(t, args, testHostEnvironment(dir))

	waitForTestEvent(t, eventsPath, `"type":"hello"`)

	for _, line := range strings.Split(strings.TrimSpace(readTestEvents(t, eventsPath)), "\n") {
		var event struct {
			Type   string          `json:"type"`
			Header json.RawMessage `json:"header"`
		}

		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("decode guest event: %v", err)
		}

		if event.Type != "hello" {
			continue
		}

		var hello struct {
			Type     string         `json:"t"`
			Services map[string]int `json:"services"`
		}

		if err := json.Unmarshal(event.Header, &hello); err != nil {
			t.Fatalf("decode hello header: %v", err)
		}

		if hello.Type != "hello" {
			t.Fatalf("hello header type = %q, want hello", hello.Type)
		}

		if got := hello.Services["core"]; got != 1 {
			t.Fatalf("hello.services.core = %d, want 1; header=%s", got, event.Header)
		}

		return
	}

	t.Fatalf("guest event log has no hello event: %s", readTestEvents(t, eventsPath))
}
