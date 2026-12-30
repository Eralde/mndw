package run

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

const luaEventsReader = `
local mndw = require("mndw")
local lines = {}
local function note(text) lines[#lines + 1] = text end
mndw.spawn(function()
  local sub = assert(mndw.events.subscribe({"wan", "net"}, {after = "e1"}))
  note("topics:" .. table.concat(sub.topics, ","))
  while true do
    local event, code, reason = sub:next()
    if event then
      note(event.id)
    elseif code == "resync" then
      note("resync:" .. reason)
    else
      note(code)
      break
    end
  end
  assert(mndw.events.subscribe({"wan"}))
  note("subscribed again")
end)
mndw.http("GET", "/lines", function() return {json = lines} end)
`

// A Lua plugin reads the scenario of the test host: the ring first, then the scripted events on the test clock, a
// restart of mndwd (resync empties the ring) and the end of the stream, after which it subscribes again.
func TestTestHostLuaReadsTheEventScenario(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", []string{"events:wan"}, map[string]int{"events": 1}, []map[string]any{
		{"id": "lines", "transport": "http", "method": "GET", "path": "lines"},
	})
	scriptPath := filepath.Join(dir, "main.lua")

	if err := os.WriteFile(scriptPath, []byte(luaEventsReader), 0o600); err != nil {
		t.Fatal(err)
	}

	event := func(id, topic string) string {
		return `{"id":"` + id + `","ts":1767000000000,"topic":"` + topic + `","source":"internal","payload":{}}`
	}
	scenarioPath := writeTestScenario(t, dir, `{"program":"unused","ring":[`+event("e1", "wan.connected")+`,`+event("e2", "wan.disconnected")+`],"events":[`+
		`{"afterMs":1000,"event":`+event("e3", "wan.connected")+`},`+
		`{"afterMs":2000,"resync":true},`+
		`{"afterMs":3000,"event":`+event("e4", "wan.disconnected")+`},`+
		`{"afterMs":4000,"closed":true}]}`)
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, testHostEnvironment(dir))

	want := []string{"topics:wan", "e2"}

	waitForLuaLines(t, harness, want)

	for _, step := range []struct {
		advanceMs int64
		lines     []string
	}{
		{advanceMs: 1000, lines: []string{"e3"}},
		{advanceMs: 1000, lines: []string{"resync:cursor_expired"}},
		{advanceMs: 1000, lines: []string{"e4"}},
		{advanceMs: 1000, lines: []string{"closed", "subscribed again"}},
	} {
		stepTestHostClock(t, harness.client, step.advanceMs)

		want = append(want, step.lines...)

		waitForLuaLines(t, harness, want)
	}

	response, err := harness.client.Get("http://unix/_mndw/test/events")
	if err != nil {
		t.Fatalf("GET /_mndw/test/events: %v", err)
	}

	var requests struct {
		Subscriptions []struct {
			Topics []string `json:"topics"`
			After  *string  `json:"after"`
		} `json:"subscriptions"`
	}
	decodeErr := json.NewDecoder(response.Body).Decode(&requests)
	_ = response.Body.Close()
	first := "e1"

	if decodeErr != nil || response.StatusCode != 200 || len(requests.Subscriptions) != 2 ||
		!reflect.DeepEqual(requests.Subscriptions[0].Topics, []string{"wan", "net"}) || requests.Subscriptions[0].After == nil ||
		*requests.Subscriptions[0].After != first || !reflect.DeepEqual(requests.Subscriptions[1].Topics, []string{"wan"}) ||
		requests.Subscriptions[1].After != nil {
		t.Fatalf("recorded subscriptions = %+v, status %d, err %v; want the two the plugin asked for", requests, response.StatusCode, decodeErr)
	}
}

func waitForLuaLines(t *testing.T, harness *mainTestHarness, want []string) {
	t.Helper()

	deadline := time.Now().Add(2 * time.Second)

	var got []string

	for time.Now().Before(deadline) {
		response, err := harness.client.Get("http://unix/lines")
		if err != nil {
			t.Fatalf("GET /lines: %v", err)
		}

		data, _ := io.ReadAll(response.Body)
		_ = response.Body.Close()
		got = nil

		if json.Unmarshal(data, &got) == nil && reflect.DeepEqual(got, want) {
			return
		}

		time.Sleep(5 * time.Millisecond)
	}

	t.Fatalf("lines = %q, want %q; log: %s", got, want, harness.stderr.String())
}

// A plugin with the events service and no events: grant sends notices under the test host. mndw's rules judge them,
// the sent ones are listed at the events control path, and the scenario fails the one it names.
func TestTestHostLuaSendsNoticesWithoutAGrant(t *testing.T) {
	dir := t.TempDir()
	manifestPath := writeTestHostManifest(t, dir, "embedded-lua", nil, map[string]int{"events": 1}, []map[string]any{
		{"id": "send", "transport": "http", "method": "POST", "path": "send"},
	})
	scriptPath := filepath.Join(dir, "main.lua")
	script := `
local mndw = require("mndw")
mndw.http("POST", "/send", function(request)
  local out = {}
  for _, notice in ipairs({
    {key = "backup.failed", level = "error", text = "Backup failed"},
    {key = "Backup Failed", level = "error", text = "Backup failed"},
    {key = "backup.failed", level = "error", text = "Backup failed again"},
    {key = "backup.failed", level = "error", text = "Backup failed once more"},
  }) do
    local ok, code = mndw.events.publish(notice)
    out[#out + 1] = tostring(ok) .. ":" .. tostring(code)
  end
  return {json = out}
end)
`

	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}

	scenarioPath := writeTestScenario(t, dir, `{"program":"unused","events":[{"afterMs":1000,"publishFails":"limit"}]}`)
	harness := startMainForTest(t, []string{"--test", scenarioPath, "--manifest", manifestPath, "--lua", scriptPath}, testHostEnvironment(dir))

	stepTestHostClock(t, harness.client, 1000)

	response, err := harness.client.Post("http://unix/send", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}

	var answers []string
	decodeErr := json.NewDecoder(response.Body).Decode(&answers)
	_ = response.Body.Close()

	if decodeErr != nil || !reflect.DeepEqual(answers, []string{"nil:limit", "nil:bad_request", "true:nil", "true:nil"}) {
		t.Fatalf("answers = %v, %v; the scenario fails the first notice, the rules refuse the second", answers, decodeErr)
	}

	control, err := harness.client.Get("http://unix/_mndw/test/events")
	if err != nil {
		t.Fatal(err)
	}

	var recorded struct {
		Notices []struct {
			Plugin string `json:"plugin"`
			Text   string `json:"text"`
		} `json:"notices"`
	}
	decodeErr = json.NewDecoder(control.Body).Decode(&recorded)
	_ = control.Body.Close()

	if decodeErr != nil || len(recorded.Notices) != 2 || recorded.Notices[0].Text != "Backup failed again" ||
		recorded.Notices[1].Text != "Backup failed once more" || recorded.Notices[0].Plugin == "" {
		t.Fatalf("recorded notices = %+v, %v; want the two that went through, in order", recorded, decodeErr)
	}
}
