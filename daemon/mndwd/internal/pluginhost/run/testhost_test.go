package run

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mndwd/internal/pluginhost/services"
)

func TestTestHostServesRoutesFromManifest(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, nil, []map[string]any{
		{"id": "state", "transport": "http", "method": "GET", "path": "state"},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/state\", function() return {body = \"manifest route\"} end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	environment := testHostEnvironment(dir)
	environment[services.DeclarationsEnv] = "not-json"
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, environment)

	connection, err := net.Dial("unix", environment["MNDW_BACKEND_SOCKET"])
	if err != nil {
		t.Fatalf("empty readiness connection: %v", err)
	}

	_ = connection.Close()

	response, err := harness.client.Get("http://unix/state")
	if err != nil {
		t.Fatalf("GET /state: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "manifest route" {
		t.Fatalf("manifest route response status=%d body=%q err=%v", response.StatusCode, body, readErr)
	}

	if got := harness.stderr.String(); got != "" {
		t.Fatalf("empty readiness connection logged or produced a request: %q", got)
	}
}

func TestTestHostUsesRealStorage(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, map[string]int{"storage": 1}, []map[string]any{
		{"id": "store", "transport": "http", "method": "GET", "path": "store"},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/store\", function()\n" +
		"  assert(mndw.storage.write(\"state.txt\", \"real storage\"))\n" +
		"  return {body = mndw.storage.read(\"state.txt\")}\n" +
		"end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	environment := testHostEnvironment(dir)
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, environment)
	response, err := harness.client.Get("http://unix/store")
	if err != nil {
		t.Fatalf("GET /store: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()
	stored, storageErr := os.ReadFile(filepath.Join(environment["MNDW_PLUGIN_DATA_DIR"], "state.txt"))

	if readErr != nil || storageErr != nil || response.StatusCode != http.StatusOK || string(body) != "real storage" || string(stored) != "real storage" {
		t.Fatalf("storage response status=%d body=%q disk=%q readErr=%v storageErr=%v", response.StatusCode, body, stored, readErr, storageErr)
	}
}

func TestTestHostHistoryReadsItsOwnWritesAndPreservesNull(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostHistoryManifest(t, dir, []map[string]any{
		{
			"id": "wan", "kind": "gauge", "step": "1m",
			"fields": []map[string]any{{"name": "up", "unit": "ratio"}, {"name": "rtt", "unit": "ms"}},
		},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/history\", function()\n" +
		"  assert(mndw.history.write_samples(\"wan\", {{values = {up = 1, rtt = mndw.json.null}}}))\n" +
		"  local result = mndw.history.query(\"wan\", {fromMs = 0, toMs = 60000, step = \"1m\"})\n" +
		"  local status = mndw.history.status()\n" +
		"  return {json = {up = result.keys[\"\"].up.last[1], rtt = result.keys[\"\"].rtt.avg[1], enabled = status.enabled}}\n" +
		"end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, testHostEnvironment(dir))
	response, err := harness.client.Get("http://unix/history")
	if err != nil {
		t.Fatalf("GET /history: %v", err)
	}

	var got struct {
		Up      float64 `json:"up"`
		RTT     any     `json:"rtt"`
		Enabled bool    `json:"enabled"`
	}
	decodeErr := json.NewDecoder(response.Body).Decode(&got)
	_ = response.Body.Close()

	if decodeErr != nil || response.StatusCode != http.StatusOK || got.Up != 1 || got.RTT != nil || !got.Enabled {
		t.Fatalf("test host history status=%d value=%+v err=%v", response.StatusCode, got, decodeErr)
	}
}

func TestRciUnderTestHostIsUnsupported(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, map[string]int{"rci": 1}, []map[string]any{
		{"id": "rci", "transport": "http", "method": "GET", "path": "rci"},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/rci\", function()\n" +
		"  local _, targetsCode, targetsMessage = mndw.rci.targets()\n" +
		"  local _, requestCode, requestMessage = mndw.rci.request({target = \"router\", method = \"GET\", path = \"/ndm\"})\n" +
		"  return {json = {targetsCode = targetsCode, targetsMessage = targetsMessage, requestCode = requestCode, requestMessage = requestMessage}}\n" +
		"end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	environment := testHostEnvironment(dir)
	environment["MNDW_RCI_SESSION_SOCKET"] = filepath.Join(dir, "missing-rci.sock")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, environment)
	response, err := harness.client.Get("http://unix/rci")
	if err != nil {
		t.Fatalf("GET /rci: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()
	var got map[string]string
	decodeErr := json.Unmarshal(body, &got)

	if readErr != nil || decodeErr != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("RCI response status=%d body=%q readErr=%v decodeErr=%v", response.StatusCode, body, readErr, decodeErr)
	}

	for _, operation := range []string{"targets", "request"} {
		if got[operation+"Code"] != "unsupported" || got[operation+"Message"] != "RCI is not available under the test host" {
			t.Errorf("rci.%s result = %#v, want unsupported with the test-host message", operation, got)
		}
	}
}

func TestNativeGuestRciUnderTestHostIsUnsupported(t *testing.T) {
	dir := t.TempDir()
	eventsPath := filepath.Join(dir, "events.jsonl")
	manifestPath := writeTestHostManifest(t, dir, "native-guest", nil, map[string]int{"rci": 1}, []map[string]any{
		{"id": "state", "transport": "http", "method": "GET", "path": "state"},
	})
	scriptPath := filepath.Join(dir, "guest-script.json")
	script := fmt.Sprintf("{\"rciCalls\":true,\"eventFile\":%q}", eventsPath)

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	args := []string{"--test", scenarioPath, "--manifest", manifestPath, "--guest", testGuestPath(t), scriptPath}
	_ = startMainForTest(t, args, testHostEnvironment(dir))

	waitForTestEventCount(t, eventsPath, "\"type\":\"rci.result\"", 2)

	events := readTestEvents(t, eventsPath)

	if strings.Count(events, "\"type\":\"rci.result\"") != 2 ||
		strings.Count(events, "\"code\":\"unsupported\"") != 2 ||
		strings.Count(events, "\"message\":\"RCI is not available under the test host\"") != 2 {
		t.Fatalf("native-guest RCI results = %s, want both calls unsupported with the test-host message", events)
	}
}

func TestControlRouteStepsClock(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, nil, []map[string]any{
		{"id": "now", "transport": "http", "method": "GET", "path": "now"},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/now\", function() return {json = {now = mndw.now()}} end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, testHostEnvironment(dir))

	stepTestHostClock(t, harness.client, 90_000)

	response, err := harness.client.Get("http://unix/now")
	if err != nil {
		t.Fatalf("GET /now: %v", err)
	}

	var got struct {
		Now float64
	}
	decodeErr := json.NewDecoder(response.Body).Decode(&got)
	_ = response.Body.Close()

	if decodeErr != nil || response.StatusCode != http.StatusOK || got.Now != 90 {
		t.Fatalf("mndw.now after control step = %v, status=%d err=%v, want 90 seconds", got.Now, response.StatusCode, decodeErr)
	}
}

func TestEventsControlRouteThroughRunningHost(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", []string{"events:wan"}, map[string]int{"events": 1}, nil)
	scriptPath := filepath.Join(dir, "main.lua")

	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/test\", function() return {body = \"ready\"} end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, `{"program":"unused","ring":[{"id":"e1","ts":1,"topic":"wan.connected","source":"test","payload":{}}]}`)
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, testHostEnvironment(dir))

	response, err := harness.client.Get("http://unix/_mndw/test/events")
	if err != nil {
		t.Fatalf("GET test events control: %v", err)
	}

	defer func() { _ = response.Body.Close() }()

	var got struct {
		Subscriptions []json.RawMessage `json:"subscriptions"`
	}

	if err := json.NewDecoder(response.Body).Decode(&got); err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("GET test events control status=%d body decode error=%v", response.StatusCode, err)
	}

	if len(got.Subscriptions) != 0 {
		t.Fatalf("initial test event subscription history = %s, want empty", got.Subscriptions)
	}
}

func TestTestHostMndwNowUsesFakeClock(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, nil, []map[string]any{
		{"id": "now", "transport": "http", "method": "GET", "path": "now"},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/now\", function() return {json = {now = mndw.now()}} end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, testHostEnvironment(dir))

	stepTestHostClock(t, harness.client, 7_000)

	response, err := harness.client.Get("http://unix/now")
	if err != nil {
		t.Fatalf("GET /now: %v", err)
	}

	var got struct {
		Now float64
	}
	decodeErr := json.NewDecoder(response.Body).Decode(&got)
	_ = response.Body.Close()

	if decodeErr != nil || response.StatusCode != http.StatusOK || got.Now != 7 {
		t.Fatalf("mndw.now = %v, status=%d err=%v, want fake time 7 seconds", got.Now, response.StatusCode, decodeErr)
	}
}

func TestGuestTimersFollowHostClock(t *testing.T) {
	dir := t.TempDir()
	eventsPath := filepath.Join(dir, "events.jsonl")
	manifestPath := writeTestHostManifest(t, dir, "native-guest", nil, nil, []map[string]any{
		{"id": "state", "transport": "http", "method": "GET", "path": "state"},
	})
	scriptPath := filepath.Join(dir, "guest-script.json")
	script := fmt.Sprintf("{\"hostTimerAfterMs\":1000,\"hostTimerEveryMs\":1000,\"eventFile\":%q}", eventsPath)

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--guest", testGuestPath(t), scriptPath}, testHostEnvironment(dir))

	waitForTestEvent(t, eventsPath, "\"type\":\"timer.set\"")
	stepTestHostClock(t, harness.client, 1_000)
	waitForTestEvent(t, eventsPath, "\"type\":\"timer.cancelled\"")

	events := readTestEvents(t, eventsPath)

	if !strings.Contains(events, "\"type\":\"timer.fired\"") ||
		!strings.Contains(events, "\"atMs\":1000") {
		t.Fatalf("guest timer events = %s, want a firing at 1000 ms fake time", events)
	}
}

func TestGuestRepeatingTimerCanBeCancelled(t *testing.T) {
	dir := t.TempDir()
	eventsPath := filepath.Join(dir, "events.jsonl")
	manifestPath := writeTestHostManifest(t, dir, "native-guest", nil, nil, []map[string]any{
		{"id": "state", "transport": "http", "method": "GET", "path": "state"},
	})
	scriptPath := filepath.Join(dir, "guest-script.json")
	script := fmt.Sprintf("{\"hostTimerAfterMs\":1000,\"hostTimerEveryMs\":1000,\"cancelHostTimerAfter\":2,\"eventFile\":%q}", eventsPath)

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--guest", testGuestPath(t), scriptPath}, testHostEnvironment(dir))

	waitForTestEvent(t, eventsPath, `"type":"timer.set"`)
	stepTestHostClock(t, harness.client, 1_000)
	waitForTestEventCount(t, eventsPath, `"type":"timer.fired"`, 1)
	stepTestHostClock(t, harness.client, 1_000)
	waitForTestEventCount(t, eventsPath, `"type":"timer.fired"`, 2)
	waitForTestEvent(t, eventsPath, `"type":"timer.cancelled"`)

	events := readTestEvents(t, eventsPath)

	if strings.Count(events, `"type":"timer.fired"`) != 2 ||
		!strings.Contains(events, `"atMs":1000`) || !strings.Contains(events, `"atMs":2000`) ||
		!strings.Contains(events, `"type":"timer.cancelled"`) || !strings.Contains(events, `"cancelled":true`) {
		t.Fatalf("repeating timer events = %s, want fires at 1000 and 2000 ms then a successful cancel", events)
	}

	stepTestHostClock(t, harness.client, 5_000)
	assertTestEventCountRemains(t, eventsPath, `"type":"timer.fired"`, 2, 100*time.Millisecond)
}

func TestGuestImmediateTimerSetAckPrecedesFire(t *testing.T) {
	dir := t.TempDir()
	eventsPath := filepath.Join(dir, "events.jsonl")
	manifestPath := writeTestHostManifest(t, dir, "native-guest", nil, nil, []map[string]any{
		{"id": "state", "transport": "http", "method": "GET", "path": "state"},
	})
	scriptPath := filepath.Join(dir, "guest-script.json")
	script := fmt.Sprintf("{\"startHostTimer\":true,\"hostTimerCount\":32,\"hostTimerAfterMs\":0,\"eventFile\":%q}", eventsPath)

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	_ = startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--guest", testGuestPath(t), scriptPath}, testHostEnvironment(dir))

	waitForTestEventCount(t, eventsPath, `"type":"timer.fired"`, 32)
	waitForTestEventCount(t, eventsPath, `"type":"timer.set"`, 32)
	waitForTestEventLineCount(t, eventsPath, 65)

	lines := strings.Split(strings.TrimSpace(readTestEvents(t, eventsPath)), "\n")
	setPosition := make(map[int]int)
	firedPosition := make(map[int]int)

	for index, line := range lines {
		var event struct {
			Type    string `json:"type"`
			TimerID int    `json:"timerId"`
		}

		if err := json.Unmarshal([]byte(line), &event); err != nil {
			t.Fatalf("decode event %q: %v", line, err)
		}

		switch event.Type {
		case "timer.set":
			setPosition[event.TimerID] = index
		case "timer.fired":
			firedPosition[event.TimerID] = index
		}
	}

	for timerID := 1; timerID <= 32; timerID++ {
		setAt, hasSet := setPosition[timerID]
		firedAt, hasFired := firedPosition[timerID]

		if !hasSet || !hasFired {
			t.Fatalf("timer %d produced neither set ack nor fire: %s", timerID, lines)
		}

		if setAt >= firedAt {
			t.Fatalf("timer %d fired at event %d before its set ack at event %d", timerID, firedAt, setAt)
		}
	}
}

func TestGuestProcessTimeoutKeepsGuestAvailable(t *testing.T) {
	dir := t.TempDir()
	eventsPath := filepath.Join(dir, "events.jsonl")
	manifestPath := writeTestHostManifest(t, dir, "native-guest", []string{"exec:mndw-test-missing-program"}, map[string]int{"process": 1}, []map[string]any{
		{"id": "state", "transport": "http", "method": "GET", "path": "state"},
	})
	scriptPath := filepath.Join(dir, "guest-script.json")
	script := fmt.Sprintf("{\"startProcess\":true,\"processPath\":\"mndw-test-missing-program\",\"processTimeoutMs\":90000,\"eventFile\":%q,\"replyBody\":\"guest stayed ready\"}", eventsPath)

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"mndw-test-missing-program\"}")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--guest", testGuestPath(t), scriptPath}, testHostEnvironment(dir))

	waitForTestEvent(t, eventsPath, "\"type\":\"process.start\"")
	stepTestHostClock(t, harness.client, 90_000)
	waitForTestEvent(t, eventsPath, "\"type\":\"close\"")

	if events := readTestEvents(t, eventsPath); !strings.Contains(events, "\"reason\":\"timeout\"") {
		t.Fatalf("process close events = %s, want timeout reason", events)
	}

	response, err := harness.client.Get("http://unix/state")
	if err != nil {
		t.Fatalf("GET /state after timeout: %v", err)
	}

	body, readErr := io.ReadAll(response.Body)
	_ = response.Body.Close()

	if readErr != nil || response.StatusCode != http.StatusOK || string(body) != "guest stayed ready" {
		t.Fatalf("guest response after timeout status=%d body=%q err=%v", response.StatusCode, body, readErr)
	}
}

func TestTestHostPreListenFailuresAreOneLine(t *testing.T) {
	dir := t.TempDir()
	scriptPath := filepath.Join(dir, "main.lua")

	if err := os.WriteFile(scriptPath, []byte("local mndw = require(\"mndw\")\nerror(\"host load failed\")\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, nil, nil)
	validScenario := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	missingScenario := filepath.Join(dir, "missing-scenario.json")
	badManifest := filepath.Join(dir, "bad-manifest.json")

	if err := os.WriteFile(badManifest, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name         string
		scenarioPath string
		manifestPath string
		scriptPath   string
		wantStatus   int
	}{
		{name: "unreadable scenario", scenarioPath: missingScenario, manifestPath: manifestPath, scriptPath: scriptPath, wantStatus: 1},
		{name: "bad manifest", scenarioPath: validScenario, manifestPath: badManifest, scriptPath: scriptPath, wantStatus: 1},
		{name: "load failure", scenarioPath: validScenario, manifestPath: manifestPath, scriptPath: scriptPath, wantStatus: 1},
	} {
		t.Run(test.name, func(t *testing.T) {
			environment := testHostEnvironment(dir)
			var stderr strings.Builder
			status := mainWith(context.Background(), []string{"--test", test.scenarioPath, "--manifest", test.manifestPath, "--lua", test.scriptPath}, mainConfig{lookup: lookupMap(environment), stderr: &stderr})

			if status != test.wantStatus || strings.Count(stderr.String(), "\n") != 1 {
				t.Fatalf("mainWith status=%d stderr=%q, want status %d and one line", status, stderr.String(), test.wantStatus)
			}
		})
	}
}

func TestLuaPluginCannotRegisterTestControlRoute(t *testing.T) {
	for _, controlPath := range []string{"/_mndw/test/clock", "/_mndw/test/events"} {
		controlPath := controlPath

		t.Run(strings.TrimPrefix(controlPath, "/_mndw/test/"), func(t *testing.T) {
			assertLuaCannotRegisterTestControlRoute(t, controlPath)
		})
	}
}

func assertLuaCannotRegisterTestControlRoute(t *testing.T, controlPath string) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, nil, nil)
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/test\", function() return {body = \"manifest route\"} end)\n" +
		"mndw.http(\"GET\", \"" + controlPath + "\", function() return {body = \"plugin route\"} end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\"unused\"}")
	environment := testHostEnvironment(dir)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan int, 1)
	finished := false
	var stderr strings.Builder

	go func() {
		done <- mainWith(ctx, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, mainConfig{lookup: lookupMap(environment), stderr: &stderr})
	}()

	t.Cleanup(func() {
		cancel()

		if finished {
			return
		}

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("host did not stop after route reservation check")
		}
	})

	deadline := time.NewTimer(time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		select {
		case status := <-done:
			finished = true

			if status == 0 || !strings.Contains(stderr.String(), "invalid route") || strings.Count(stderr.String(), "\n") != 1 {
				t.Fatalf("reserved route load status=%d stderr=%q, want a one-line load failure", status, stderr.String())
			}

			return
		default:
		}

		connection, err := net.DialTimeout("unix", environment["MNDW_BACKEND_SOCKET"], 10*time.Millisecond)
		if err == nil {
			_ = connection.Close()

			cancel()
			<-done

			finished = true

			t.Fatal("plugin registered the reserved control route and the host started listening")
		}

		select {
		case <-deadline.C:
			t.Fatalf("host neither rejected the reserved route nor finished; stderr=%q", stderr.String())
		case <-ticker.C:
		}
	}
}

func TestTestHostPassesBareProgramToScriptedRunner(t *testing.T) {
	dir := t.TempDir()
	const program = "mndw-test-program-not-installed-on-this-machine"
	backendDir := filepath.Join(dir, "backend")

	if err := os.MkdirAll(backendDir, 0o700); err != nil {
		t.Fatal(err)
	}

	localScriptPath := filepath.Join(backendDir, "x.sh")

	if err := os.WriteFile(localScriptPath, []byte("#!/bin/sh\nprintf 'local backend file\\n'\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", []string{"exec:" + program + ",./x.sh"}, map[string]int{"process": 1}, []map[string]any{
		{"id": "run", "transport": "http", "method": "GET", "path": "run"},
		{"id": "own", "transport": "http", "method": "GET", "path": "own"},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	source := "local mndw = require(\"mndw\")\n" +
		"mndw.http(\"GET\", \"/run\", function()\n" +
		"  local proc, code, message = mndw.process.start({path = \"" + program + "\", stdout = \"discard\"})\n" +
		"  return {json = {started = proc ~= nil, code = code, message = message}}\n" +
		"end)\n" +
		"mndw.http(\"GET\", \"/own\", function()\n" +
		"  local proc, code, message = mndw.process.start({path = \"./x.sh\"})\n" +
		"  if proc == nil then return {json = {started = false, code = code, message = message}} end\n" +
		"  local line = proc:read_line()\n" +
		"  local exit = proc:wait()\n" +
		"  return {json = {started = true, line = line, exitCode = exit.code}}\n" +
		"end)\n"

	if err := os.WriteFile(scriptPath, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, "{\"program\":\""+program+"\"}")
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, testHostEnvironment(dir))
	response, err := harness.client.Get("http://unix/run")
	if err != nil {
		t.Fatalf("GET /run: %v", err)
	}

	var got struct {
		Started bool
		Code    string
		Message string
	}
	decodeErr := json.NewDecoder(response.Body).Decode(&got)
	_ = response.Body.Close()

	if decodeErr != nil || response.StatusCode != http.StatusOK || !got.Started {
		t.Fatalf("scripted program start = %+v, status=%d err=%v, want the bare program to match the scenario", got, response.StatusCode, decodeErr)
	}

	response, err = harness.client.Get("http://unix/own")
	if err != nil {
		t.Fatalf("GET /own: %v", err)
	}

	var local struct {
		Started  bool   `json:"started"`
		Line     string `json:"line"`
		ExitCode int    `json:"exitCode"`
		Code     string `json:"code"`
		Message  string `json:"message"`
	}
	decodeErr = json.NewDecoder(response.Body).Decode(&local)
	_ = response.Body.Close()

	if decodeErr != nil || response.StatusCode != http.StatusOK || !local.Started || local.Line != "local backend file" || local.ExitCode != 0 {
		t.Fatalf("local backend process = %+v, status=%d err=%v, want x.sh to execute locally", local, response.StatusCode, decodeErr)
	}
}

func writeTestScenario(t *testing.T, dir, body string) string {
	t.Helper()

	path := filepath.Join(dir, "scenario.json")

	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}

	return path
}

func writeTestHostManifest(t *testing.T, dir, runtime string, capabilities []string, hostServices map[string]int, routes []map[string]any) string {
	t.Helper()

	if len(routes) == 0 {
		routes = []map[string]any{{"id": "test", "transport": "http", "method": "GET", "path": "test"}}
	}

	if hostServices == nil {
		hostServices = map[string]int{}
	}

	command := "backend/main"

	if runtime == "embedded-lua" {
		command = "backend/main.lua"
	}

	backend := map[string]any{
		"kind": "service", "protocolVersion": 1, "runtime": runtime,
		"hostServices": hostServices, "command": command, "routes": routes,
	}
	manifest := map[string]any{
		"manifestVersion": 1, "name": "test-backend", "version": "1.0.0", "type": "page",
		"label": "test-backend", "entry": "index.js", "route": "/test-backend", "backend": backend,
	}

	if capabilities != nil {
		manifest["capabilities"] = capabilities
	}

	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(dir, "manifest.json")

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	return path
}

func writeTestHostHistoryManifest(t *testing.T, dir string, series []map[string]any) string {
	t.Helper()

	path := writeTestHostManifest(t, dir, "embedded-lua", nil, map[string]int{"history": 1}, []map[string]any{
		{"id": "history", "transport": "http", "method": "GET", "path": "history"},
	})
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	var value map[string]any

	if decodeErr := json.Unmarshal(data, &value); decodeErr != nil {
		t.Fatal(decodeErr)
	}

	value["history"] = map[string]any{"series": series}
	data, err = json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}

	return path
}

func testHostEnvironment(dir string) map[string]string {
	return map[string]string{
		"MNDW_BACKEND_SOCKET":     filepath.Join(dir, "s"),
		"MNDW_BACKEND_PROTOCOL":   "1",
		"MNDW_PLUGIN_ID":          "test.plugin",
		"MNDW_PLUGIN_DIR":         dir,
		"MNDW_PLUGIN_DATA_DIR":    filepath.Join(dir, "data"),
		"MNDW_PLUGIN_RUNTIME_DIR": filepath.Join(dir, "runtime"),
	}
}

func stepTestHostClock(t *testing.T, client *http.Client, advanceMs int64) {
	t.Helper()

	body := fmt.Sprintf("{\"advanceMs\":%d}", advanceMs)
	request, err := http.NewRequest(http.MethodPost, "http://unix/_mndw/test/clock", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}

	request.Header.Set("Content-Type", "application/json")

	response, err := client.Do(request)
	if err != nil {
		t.Fatalf("step host clock: %v", err)
	}

	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()

	if response.StatusCode != http.StatusOK {
		t.Fatalf("clock step status=%d, want 200", response.StatusCode)
	}
}

func waitForTestEvent(t *testing.T, path, fragment string) {
	t.Helper()

	deadline := time.NewTimer(2 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		if events, err := os.ReadFile(path); err == nil && strings.Contains(string(events), fragment) {
			return
		}

		select {
		case <-deadline.C:
			t.Fatalf("event file %q did not contain %q", path, fragment)
		case <-ticker.C:
		}
	}
}

func waitForTestEventCount(t *testing.T, path, fragment string, count int) {
	t.Helper()
	waitForTestEventCountWithin(t, path, fragment, count, 2*time.Second)
}

func waitForTestEventCountWithin(t *testing.T, path, fragment string, count int, timeout time.Duration) {
	t.Helper()

	deadline := time.NewTimer(timeout)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		if events, err := os.ReadFile(path); err == nil && strings.Count(string(events), fragment) >= count {
			return
		}

		select {
		case <-deadline.C:
			t.Fatalf("event file %q did not contain %q %d times", path, fragment, count)
		case <-ticker.C:
		}
	}
}

func waitForTestEventLineCount(t *testing.T, path string, count int) {
	t.Helper()

	deadline := time.NewTimer(2 * time.Second)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer deadline.Stop()

	defer ticker.Stop()

	for {
		if events, err := os.ReadFile(path); err == nil && strings.Count(string(events), "\n") >= count {
			return
		}

		select {
		case <-deadline.C:
			t.Fatalf("event file %q did not contain %d complete lines", path, count)
		case <-ticker.C:
		}
	}
}

func readTestEvents(t *testing.T, path string) string {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read test events: %v", err)
	}

	return string(data)
}

func assertTestEventCountRemains(t *testing.T, path, fragment string, count int, duration time.Duration) {
	t.Helper()

	timer := time.NewTimer(duration)
	ticker := time.NewTicker(5 * time.Millisecond)

	defer timer.Stop()

	defer ticker.Stop()

	for {
		if events, err := os.ReadFile(path); err == nil && strings.Count(string(events), fragment) > count {
			t.Fatalf("events contain more than %d occurrences of %q: %s", count, fragment, events)
		}

		select {
		case <-timer.C:
			return
		case <-ticker.C:
		}
	}
}
