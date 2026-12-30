package eventsocket

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/events"
)

// The service guide shows testdata/events-client as its example of a service that reads events. This builds the
// program and runs it against the real event socket of the daemon, as mndwd gives it to a service backend.
func TestEventsGuideGoClientRuns(t *testing.T) {
	binary := buildEventsClient(t)
	path := eventSocketTestPath(t)
	bus := events.NewBus()
	start := func(bus *events.Bus, topics ...string) *Server {
		server := NewServer(path, "monitor", topics, bus, nil)

		if err := server.Start(); err != nil {
			t.Fatal(err)
		}

		t.Cleanup(func() { _ = server.Close() })

		return server
	}

	// An event from before the start is not replayed, so it does not send a notice.
	publishEvent(bus, "evt-0", "wan.internet_lost")

	server := start(bus, "wan")
	client := runEventsClient(t, binary, path)

	client.next(t, "resync: no cursor")

	publishEvent(bus, "evt-1", "wan.connected")
	client.next(t, "event wan.connected evt-1")

	if got := notices(t, bus); len(got) != 0 {
		t.Fatalf("notices after the start = %v, want none", got)
	}

	publishEvent(bus, "evt-2", "wan.internet_lost")
	client.next(t, "event wan.internet_lost evt-2")
	client.next(t, "notice published")

	if got := notices(t, bus); len(got) != 1 || got[0].Plugin != "monitor" || got[0].Text != "The internet is lost" {
		t.Fatalf("notices after one lost event = %+v, want one notice of monitor", got)
	}

	// A reconnect loses no event and repeats none.
	_ = server.Close()

	client.nextWithPrefix(t, "event socket lost: ")
	publishEvent(bus, "evt-3", "wan.connected")
	publishEvent(bus, "evt-4", "wan.connected")

	server = start(bus, "wan")

	client.next(t, "event wan.connected evt-3")
	client.next(t, "event wan.connected evt-4")
	publishEvent(bus, "evt-5", "wan.connected")
	client.next(t, "event wan.connected evt-5")

	// A daemon that restarted has no cursor of the client: it reads the state again and goes on.
	_ = server.Close()

	client.nextWithPrefix(t, "event socket lost: ")

	bus = events.NewBus()
	server = start(bus, "wan")

	client.next(t, "resync: cursor expired")
	publishEvent(bus, "evt-6", "wan.connected")
	client.next(t, "event wan.connected evt-6")

	// The limit of ten notices in a minute is reported with its code, and the service goes on.
	_ = server.Close()

	client.nextWithPrefix(t, "event socket lost: ")

	bus = events.NewBus()

	start(bus, "wan")
	client.next(t, "resync: cursor expired")

	for index := 1; index <= noticeLimitPerMinute+1; index++ {
		id := fmt.Sprintf("lost-%d", index)

		publishEvent(bus, id, "wan.internet_lost")
		client.next(t, "event wan.internet_lost "+id)

		if index <= noticeLimitPerMinute {
			client.next(t, "notice published")
		} else {
			client.next(t, "daemon refused a request: LIMIT: plugin notice rate limit exceeded")
		}
	}
}

func TestEventsGuideGoClientStopsWhenTheManifestGrantsNothing(t *testing.T) {
	binary := buildEventsClient(t)
	path := eventSocketTestPath(t)
	server := NewServer(path, "monitor", []string{"mws"}, events.NewBus(), nil)

	if err := server.Start(); err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	client := runEventsClient(t, binary, path)

	client.next(t, `TOPIC_NOT_GRANTED: add "events:wan" to the capabilities of the manifest`)

	if err := client.command.Wait(); err == nil {
		t.Fatal("the client kept running without a grant")
	}
}

func buildEventsClient(t *testing.T) string {
	t.Helper()

	_, file, _, ok := runtime.Caller(0)

	if !ok {
		t.Fatal("runtime.Caller failed")
	}

	binary := filepath.Join(t.TempDir(), "client")
	build := exec.Command("go", "build", "-o", binary, "./testdata/events-client")
	build.Dir = filepath.Dir(file)

	if built, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build the client: %v\n%s", err, built)
	}

	return binary
}

type eventsClient struct {
	command *exec.Cmd
	lines   chan string
}

// runEventsClient starts the program with the socket of the plugin, as a service backend gets it, and reads its log.
func runEventsClient(t *testing.T, binary, socketPath string) *eventsClient {
	t.Helper()

	command := exec.Command(binary)
	command.Env = append(os.Environ(), "MNDW_EVENTS_SOCKET="+socketPath)
	stderr, err := command.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}

	if err = command.Start(); err != nil {
		t.Fatal(err)
	}

	client := &eventsClient{command: command, lines: make(chan string, 64)}

	go func() {
		defer close(client.lines)

		scanner := bufio.NewScanner(stderr)

		for scanner.Scan() {
			client.lines <- scanner.Text()
		}
	}()

	t.Cleanup(func() {
		_ = command.Process.Kill()
		_ = command.Wait()
	})

	return client
}

// next requires the next line of the log of the client to be want: a missing or repeated line fails the test.
func (c *eventsClient) next(t *testing.T, want string) {
	t.Helper()

	if got := c.read(t); got != want {
		t.Fatalf("client log line = %q, want %q", got, want)
	}
}

func (c *eventsClient) nextWithPrefix(t *testing.T, prefix string) {
	t.Helper()

	if got := c.read(t); !strings.HasPrefix(got, prefix) {
		t.Fatalf("client log line = %q, want a line that starts with %q", got, prefix)
	}
}

func (c *eventsClient) read(t *testing.T) string {
	t.Helper()

	select {
	case line, ok := <-c.lines:
		if !ok {
			t.Fatal("the client ended before the expected log line")
		}

		return line
	case <-time.After(10 * time.Second):
		t.Fatal("no log line from the client within 10 seconds")

		return ""
	}
}

func publishEvent(bus *events.Bus, id string, topic contractEvents.Topic) {
	bus.Publish(events.Event{ID: id, Topic: topic, Source: "hook", Payload: []byte(`{}`)})
}

type noticeFields struct {
	Plugin string `json:"plugin"`
	Text   string `json:"text"`
}

// notices lists the plugin notices that the bus retains.
func notices(t *testing.T, bus *events.Bus) []noticeFields {
	t.Helper()

	filter, err := events.ParseTopicFilter([]string{"plugin.notice"})
	if err != nil {
		t.Fatal(err)
	}

	retained, err := bus.Snapshot("", filter)
	if err != nil {
		t.Fatal(err)
	}

	result := make([]noticeFields, 0, len(retained))

	for _, event := range retained {
		var fields noticeFields

		if err = json.Unmarshal(event.Payload, &fields); err != nil {
			t.Fatal(err)
		}

		result = append(result, fields)
	}

	return result
}
