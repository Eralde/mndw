//go:build unix

package luabind

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eralde/mndw/daemon/contracts-go/manifest"
	"mndwd/internal/pluginhost/services"
	"mndwd/internal/pluginhost/testhost"
)

// historyGuidePage is the history guide. Its worked example is a manifest and a Lua backend; this file runs them.
const historyGuidePage = "../../../../../docs/plugin-author/guides/history.md"

// markedBlock returns the fenced block that follows a `<!-- history-guide: name -->` line.
func markedBlock(t *testing.T, name string) string {
	t.Helper()

	data, err := os.ReadFile(historyGuidePage)
	if err != nil {
		t.Fatalf("read %s: %v", historyGuidePage, err)
	}

	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	marker := "<!-- history-guide: " + name + " -->"

	for index, line := range lines {
		if strings.TrimSpace(line) != marker {
			continue
		}

		start := index + 1

		for start < len(lines) && strings.TrimSpace(lines[start]) == "" {
			start++
		}

		if start >= len(lines) || !strings.HasPrefix(lines[start], "```") {
			t.Fatalf("%s:%d: %s is not followed by a code block", historyGuidePage, index+1, marker)
		}

		end := start + 1

		for end < len(lines) && strings.TrimSpace(lines[end]) != "```" {
			end++
		}

		return strings.Join(lines[start+1:end], "\n") + "\n"
	}

	t.Fatalf("%s: no %s line", historyGuidePage, marker)

	return ""
}

// gate stands for the daemon's answers when Background telemetry is off or the store is busy.
type gate struct {
	services.HistoryService

	mu            sync.Mutex
	off           bool
	eventFailures int
}

func (g *gate) setOff(off bool) {
	g.mu.Lock()

	g.off = off

	g.mu.Unlock()
}

func (g *gate) failNextEvents(count int) {
	g.mu.Lock()

	g.eventFailures = count

	g.mu.Unlock()
}

func (g *gate) refuse(event bool) error {
	g.mu.Lock()

	defer g.mu.Unlock()

	if g.off {
		return &services.Error{Code: services.CodeNotPermitted, Message: "history is disabled"}
	}

	if event && g.eventFailures > 0 {
		g.eventFailures--

		return &services.Error{Code: services.CodeBusy, Message: "history request rate exceeded"}
	}

	return nil
}

func (g *gate) WriteSamples(ctx context.Context, series string, body []byte) error {
	if err := g.refuse(false); err != nil {
		return err
	}

	return g.HistoryService.WriteSamples(ctx, series, body)
}

func (g *gate) WriteEvent(ctx context.Context, series string, body []byte) error {
	if err := g.refuse(true); err != nil {
		return err
	}

	return g.HistoryService.WriteEvent(ctx, series, body)
}

func (g *gate) Query(ctx context.Context, series string, query []byte) ([]byte, error) {
	if err := g.refuse(false); err != nil {
		return nil, err
	}

	return g.HistoryService.Query(ctx, series, query)
}

func (g *gate) Events(ctx context.Context, series string, query []byte) ([]byte, error) {
	if err := g.refuse(false); err != nil {
		return nil, err
	}

	return g.HistoryService.Events(ctx, series, query)
}

// pingScript is a ping that answers with a time that tells its number apart (12.1, 12.2, ...). It fails when its
// number is one of the failing ones, or at the given number and after it when from is above 0.
func pingScript(failing []int, from int) string {
	var cases strings.Builder

	for _, number := range failing {
		fmt.Fprintf(&cases, "[ \"$n\" = %d ] && exit 1\n", number)
	}

	if from > 0 {
		fmt.Fprintf(&cases, "[ \"$n\" -ge %d ] && exit 1\n", from)
	}

	return `[ "$*" = "-c 1 -W 2 1.1.1.1" ] || exit 2
counter="$(dirname "$0")/count"
n=$(cat "$counter" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$counter"
` + cases.String() + `echo "64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=12.$n ms"
`
}

type monitor struct {
	t       *testing.T
	clock   *testhost.Clock
	history *testhost.History
	gate    *gate
	harness *runtimeHarness
}

// newStore makes the history store and the clock that every backend of a test shares.
func newStore(t *testing.T) (*testhost.Clock, *testhost.History, *gate) {
	t.Helper()

	parsed, err := manifest.Validate([]byte(markedBlock(t, "manifest")))
	if err != nil {
		t.Fatalf("the manifest of the guide is not valid: %v", err)
	}

	clock := testhost.NewClock()
	history, err := testhost.NewHistory("test.plugin", parsed.History.Series, clock.Now)

	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = history.Close() })

	return clock, history, &gate{HistoryService: history}
}

// startMonitor starts the Lua block of the guide. A nil programs map means that ping is not installed.
func startMonitor(t *testing.T, clock *testhost.Clock, history *testhost.History, gate *gate, programs map[string]string) *monitor {
	t.Helper()

	blocks := readLuaBlocks(t, historyGuidePage)

	if len(blocks) != 1 {
		t.Fatalf("%s has %d Lua blocks; the worked example is the only one", historyGuidePage, len(blocks))
	}

	if match := exampleMarker.FindStringSubmatch(blocks[0].previous); match == nil || match[1] != "connection-monitor" {
		t.Fatalf("%s:%d: the Lua block needs the line <!-- lua-example: connection-monitor -->", historyGuidePage, blocks[0].line)
	}

	harness := startExample(t, docExample{name: "connection-monitor", line: blocks[0].line, code: blocks[0].code},
		[]manifest.BackendRoute{httpRoute("GET", "state")}, nil, func(binding *Binding) {
			binding.config.History = gate
		}, withClock(clock), withPrograms(t, programs))

	return &monitor{t: t, clock: clock, history: history, gate: gate, harness: harness}
}

func (m *monitor) step(delta time.Duration) {
	m.t.Helper()

	if err := m.clock.Step(delta); err != nil {
		m.t.Fatal(err)
	}
}

func (m *monitor) waitForState(want string) {
	m.t.Helper()

	deadline := time.Now().Add(3 * time.Second)
	last := ""

	for time.Now().Before(deadline) {
		status, _, body := send(m.t, m.harness, http.MethodGet, "/state", "")

		if status == http.StatusOK && body == want {
			return
		}

		last = body

		time.Sleep(5 * time.Millisecond)
	}

	m.t.Fatalf("GET /state never answered %s; last answer %s; logs: %s", want, last, m.harness.logText())
}

type eventRecord struct {
	TimeMs int64  `json:"timeMs"`
	Type   string `json:"type"`
}

// read asks the store itself, which the gate does not stand in front of. The store counts these calls against its
// 10 a second like the plugin's own, so when it refuses, the clock steps on and the answer is asked for again.
func (m *monitor) read(call func(ctx context.Context) ([]byte, error), into any) {
	m.t.Helper()

	for attempt := 0; attempt < 50; attempt++ {
		raw, err := call(context.Background())

		if err == nil {
			if err = json.Unmarshal(raw, into); err == nil {
				return
			}
		}

		m.step(1100 * time.Millisecond)
	}

	m.t.Fatal("the history did not answer")
}

func (m *monitor) now() int64 { return m.clock.Now().UnixMilli() }

func (m *monitor) events() []eventRecord {
	m.t.Helper()

	var answer struct {
		Events []eventRecord `json:"events"`
	}

	m.read(func(ctx context.Context) ([]byte, error) {
		return m.history.Events(ctx, "outages", []byte(fmt.Sprintf("from=0&to=%d", m.now()+1)))
	}, &answer)

	return answer.Events
}

func (m *monitor) samples() int {
	m.t.Helper()

	var answer struct {
		Keys map[string]map[string]struct {
			Count []int `json:"count"`
		} `json:"keys"`
	}

	m.read(func(ctx context.Context) ([]byte, error) {
		return m.history.Query(ctx, "wan", []byte(fmt.Sprintf("from=0&to=%d&step=1m&fields=up", m.now()+1)))
	}, &answer)

	total := 0

	for _, count := range answer.Keys[""]["up"].Count {
		total += count
	}

	return total
}

// waitForEvents waits until the store holds that many events. The clock does not move meanwhile, so that the next
// event gets the time of its own tick.
func (m *monitor) waitForEvents(want int) []eventRecord {
	m.t.Helper()

	deadline := time.Now().Add(3 * time.Second)

	for {
		if events := m.events(); len(events) == want {
			return events
		} else if time.Now().After(deadline) {
			m.t.Fatalf("the store holds %+v, want %d events; logs: %s", events, want, m.harness.logText())
		}

		time.Sleep(5 * time.Millisecond)
	}
}

func (m *monitor) waitForSamples(want int) {
	m.t.Helper()

	deadline := time.Now().Add(3 * time.Second)

	for {
		if got := m.samples(); got == want {
			return
		} else if time.Now().After(deadline) {
			m.t.Fatalf("the store holds %d samples, want %d; logs: %s", got, want, m.harness.logText())
		}

		time.Sleep(5 * time.Millisecond)
	}
}

func (m *monitor) logged(text string) int {
	return strings.Count(m.harness.logText(), text)
}

func checkEvent(t *testing.T, got eventRecord, wantType string, tickMs int64) {
	t.Helper()

	// The time of an event is the time of the tick that wrote it, as the clock was stepped to that tick.
	if got.Type != wantType || got.TimeMs != tickMs {
		t.Errorf("event = %+v; want %s at %d", got, wantType, tickMs)
	}
}

func TestHistoryGuideManifestWithKeyedCounter(t *testing.T) {
	if _, err := manifest.Validate([]byte(strings.Replace(markedBlock(t, "manifest"), `{"id": "outages"`,
		markedBlock(t, "traffic-series")+`, {"id": "outages"`, 1))); err != nil {
		t.Fatalf("the manifest of the guide with its keyed counter series is not valid: %v", err)
	}
}

// The manifest of the guide must name what the Lua block uses: the services it calls and the program it starts.
func TestHistoryGuideManifestNamesWhatTheBackendUses(t *testing.T) {
	parsed, err := manifest.Validate([]byte(markedBlock(t, "manifest")))
	if err != nil {
		t.Fatal(err)
	}

	code := readLuaBlocks(t, historyGuidePage)[0].code

	for service, call := range map[string]string{"history": "mndw.history.", "process": "mndw.process."} {
		if strings.Contains(code, call) && parsed.Backend.HostServices[service] == 0 {
			t.Errorf("the Lua block calls %s…, and the manifest has no hostServices %q", call, service)
		}
	}

	granted := false

	for _, capability := range parsed.Capabilities {
		granted = granted || capability == "exec:ping"
	}

	if !granted || !strings.Contains(code, `path = "ping"`) {
		t.Errorf("the Lua block starts ping, and the capabilities are %v", parsed.Capabilities)
	}

	if !strings.Contains(code, `mndw.http("GET", "/state"`) {
		t.Error("the manifest has the route state, and the Lua block has no handler for it")
	}
}

func TestHistoryGuideConnectionMonitorRuns(t *testing.T) {
	clock, history, gate := newStore(t)
	// The third ping fails; every other one answers with a time that tells its number apart.
	m := startMonitor(t, clock, history, gate, map[string]string{"ping": pingScript([]int{3}, 0)})

	m.step(time.Second)
	m.waitForState(`{"rtt":12.1,"up":true}`)
	m.waitForSamples(1)
	m.step(59 * time.Second)
	m.waitForState(`{"rtt":12.2,"up":true}`)
	m.waitForSamples(2)
	m.step(time.Minute)
	m.waitForState(`{"rtt":null,"up":false}`)
	checkEvent(t, m.waitForEvents(1)[0], "down", 120000)
	m.step(time.Minute)
	m.waitForState(`{"rtt":12.4,"up":true}`)

	events := m.waitForEvents(2)

	m.waitForSamples(4)

	checkEvent(t, events[0], "up", 180000)
	checkEvent(t, events[1], "down", 120000)

	type gaugeField struct {
		Avg   []*float64 `json:"avg"`
		Count []int      `json:"count"`
	}

	var answer struct {
		Times []int64 `json:"times"`
		Keys  map[string]map[string]gaugeField
	}

	m.read(func(ctx context.Context) ([]byte, error) {
		return history.Query(ctx, "wan", []byte("from=0&to=300000&step=1m"))
	}, &answer)

	up, rtt := answer.Keys[""]["up"], answer.Keys[""]["rtt"]

	if len(answer.Times) != 5 || len(up.Avg) != 5 || len(rtt.Avg) != 5 {
		t.Fatalf("answer = %+v", answer)
	}

	wantUp := []float64{1, 1, 0, 1, math.NaN()}
	wantRTT := []float64{12.1, 12.2, math.NaN(), 12.4, math.NaN()}
	wantUpCount := []int{1, 1, 1, 1, 0}
	wantRTTCount := []int{1, 1, 0, 1, 0}

	for index := range wantUp {
		if !sameNumber(up.Avg[index], wantUp[index]) || !sameNumber(rtt.Avg[index], wantRTT[index]) ||
			up.Count[index] != wantUpCount[index] || rtt.Count[index] != wantRTTCount[index] {
			t.Errorf("bucket %d: up %v/%d rtt %v/%d; want up %v/%d rtt %v/%d", index, deref(up.Avg[index]), up.Count[index],
				deref(rtt.Avg[index]), rtt.Count[index], wantUp[index], wantUpCount[index], wantRTT[index], wantRTTCount[index])
		}
	}
}

// With Background telemetry off the backend logs the problem once, and GET /state still answers.
func TestHistoryGuideMonitorKeepsWorkingWhileTelemetryIsOff(t *testing.T) {
	clock, history, gate := newStore(t)
	m := startMonitor(t, clock, history, gate, map[string]string{"ping": pingScript(nil, 0)})

	gate.setOff(true)
	m.step(time.Second)
	m.waitForState(`{"rtt":12.1,"up":true}`)
	m.step(59 * time.Second)
	m.waitForState(`{"rtt":12.2,"up":true}`)
	m.step(time.Minute)
	m.waitForState(`{"rtt":12.3,"up":true}`)

	if !m.harness.waitForLog("history: not_permitted") {
		t.Fatalf("the backend did not log the refusal; logs: %s", m.harness.logText())
	}

	if count := m.logged("history: not_permitted"); count != 1 {
		t.Errorf("the refusal was logged %d times in three ticks, want once; logs: %s", count, m.harness.logText())
	}

	gate.setOff(false)
	m.step(time.Minute)
	m.waitForState(`{"rtt":12.4,"up":true}`)
	m.waitForSamples(1)

	if events := m.events(); len(events) != 0 {
		t.Errorf("events = %+v; want none, the host was up all the time", events)
	}
}

// An event that could not be written is tried again at the next tick.
func TestHistoryGuideMonitorWritesAnEventAgainAfterAFailure(t *testing.T) {
	clock, history, gate := newStore(t)
	// Pings 2 and 3 fail: the host is down for two ticks, and the first try to write "down" is refused.
	m := startMonitor(t, clock, history, gate, map[string]string{"ping": pingScript([]int{2, 3}, 0)})

	m.step(time.Second)
	m.waitForState(`{"rtt":12.1,"up":true}`)
	m.waitForSamples(1)
	gate.failNextEvents(1)
	m.step(59 * time.Second)
	m.waitForState(`{"rtt":null,"up":false}`)
	m.waitForSamples(2)

	if !m.harness.waitForLog("history: busy") {
		t.Fatalf("the backend did not log the refused event; logs: %s", m.harness.logText())
	}

	m.step(time.Minute)
	m.waitForState(`{"rtt":null,"up":false}`)
	checkEvent(t, m.waitForEvents(1)[0], "down", 120000)
	m.step(time.Minute)
	m.waitForState(`{"rtt":12.4,"up":true}`)

	events := m.waitForEvents(2)

	checkEvent(t, events[0], "up", 180000)
}

// After a restart in the middle of an outage, the first ping that answers writes the "up" event.
func TestHistoryGuideMonitorWritesUpAfterARestartDuringAnOutage(t *testing.T) {
	clock, history, gate := newStore(t)
	first := startMonitor(t, clock, history, gate, map[string]string{"ping": pingScript(nil, 2)})

	first.step(time.Second)
	first.waitForState(`{"rtt":12.1,"up":true}`)
	first.waitForSamples(1)
	first.step(59 * time.Second)
	first.waitForState(`{"rtt":null,"up":false}`)
	checkEvent(t, first.waitForEvents(1)[0], "down", 60000)

	// Stop the first backend, as a restart does. close runs once more at the end of the test: give it its token back.
	first.harness.close()

	first.harness.done <- nil

	second := startMonitor(t, clock, history, gate, map[string]string{"ping": pingScript(nil, 0)})

	second.step(time.Second)
	second.waitForState(`{"rtt":12.1,"up":true}`)

	events := second.waitForEvents(2)

	checkEvent(t, events[0], "up", 61000)
	checkEvent(t, events[1], "down", 60000)
}

// A ping that cannot run is not an outage: nothing is recorded and the problem is logged once.
func TestHistoryGuideMonitorTakesAMissingPingForNoOutage(t *testing.T) {
	clock, history, gate := newStore(t)
	m := startMonitor(t, clock, history, gate, nil)

	m.step(time.Second)

	if !m.harness.waitForLog("ping: ") {
		t.Fatalf("the backend did not log the missing ping; logs: %s", m.harness.logText())
	}

	m.step(time.Minute)
	m.step(time.Minute)
	time.Sleep(100 * time.Millisecond)

	if count := m.logged("ping: "); count != 1 {
		t.Errorf("the missing ping was logged %d times in three ticks, want once; logs: %s", count, m.harness.logText())
	}

	status, _, body := send(t, m.harness, http.MethodGet, "/state", "")

	if status != http.StatusOK || body != `{"rtt":null,"up":null}` {
		t.Errorf("GET /state = %d %s; want the state that no ping has set", status, body)
	}

	if got := m.samples(); got != 0 {
		t.Errorf("%d samples were recorded without a ping", got)
	}

	if events := m.events(); len(events) != 0 {
		t.Errorf("events = %+v; a missing ping is not an outage", events)
	}
}

func deref(value *float64) float64 {
	if value == nil {
		return math.NaN()
	}

	return *value
}

// sameNumber compares an answer value (null is no value) with a wanted one (NaN is no value).
func sameNumber(got *float64, want float64) bool {
	if got == nil || math.IsNaN(want) {
		return got == nil && math.IsNaN(want)
	}

	return math.Abs(*got-want) < 0.01
}
