package events

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

func TestDeduplicatorAcceptsConcurrentIdenticalHookOnce(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	event := Event{
		ID:      "1",
		Topic:   "interface.state",
		Source:  "hook",
		Payload: []byte(`{"interface":"Wireguard0"}`),
	}

	for round := range 100 {
		deduplicator := NewDeduplicator(func() time.Time { return now })
		start := make(chan struct{})
		var accepted atomic.Int32
		var wait sync.WaitGroup

		wait.Add(8)

		for range 8 {
			go func() {
				defer wait.Done()

				<-start

				if deduplicator.Accept(event) {
					accepted.Add(1)
				}
			}()
		}

		close(start)
		wait.Wait()

		if got := accepted.Load(); got != 1 {
			t.Fatalf("round %d accepted identical hook %d times, want 1", round, got)
		}
	}
}

func TestDeduplicatorConcurrentMixedSources(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	deduplicator := NewDeduplicator(func() time.Time { return now })
	matchingLogs := make([]Event, 50)
	newHooks := make([]Event, 50)

	for i := range 50 {
		key := fmt.Sprintf("Wireguard%d", i)
		payload := []byte(fmt.Sprintf(`{"interface":%q}`, key))
		hook := Event{
			ID:      fmt.Sprintf("hook-%d", i),
			Topic:   "interface.state",
			Source:  "hook",
			Payload: payload,
		}

		if !deduplicator.Accept(hook) {
			t.Fatalf("initial hook %d was rejected", i)
		}

		matchingLogs[i] = Event{
			ID:      fmt.Sprintf("log-%d", i),
			Topic:   "interface.state",
			Source:  "log",
			Payload: payload,
		}
		newHooks[i] = Event{
			ID:      fmt.Sprintf("new-hook-%d", i),
			Topic:   "interface.state",
			Source:  "hook",
			Payload: []byte(fmt.Sprintf(`{"interface":%q}`, fmt.Sprintf("Other%d", i))),
		}
	}

	start := make(chan struct{})
	logResults := make(chan bool, len(matchingLogs))
	hookResults := make(chan bool, len(newHooks))
	var wait sync.WaitGroup

	wait.Add(8)

	for worker := range 4 {
		go func() {
			defer wait.Done()

			<-start

			for i := worker; i < len(matchingLogs); i += 4 {
				logResults <- deduplicator.Accept(matchingLogs[i])
			}
		}()

		go func() {
			defer wait.Done()

			<-start

			for i := worker; i < len(newHooks); i += 4 {
				hookResults <- deduplicator.Accept(newHooks[i])
			}
		}()
	}

	close(start)
	wait.Wait()
	close(logResults)
	close(hookResults)

	for i := 0; i < len(matchingLogs); i++ {
		accepted := <-logResults

		if accepted {
			t.Errorf("matching log event %d was accepted, want rejected", i)
		}
	}

	for i := 0; i < len(newHooks); i++ {
		accepted := <-hookResults

		if !accepted {
			t.Errorf("new hook event %d was rejected, want accepted", i)
		}
	}
}

func TestDeduplicatorGroupsRepeatedScheduleElapsedTicks(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	deduplicator := NewDeduplicator(func() time.Time { return now })
	event := func(action string, elapsed int) Event {
		return Event{
			ID:     fmt.Sprintf("%s-%d", action, elapsed),
			Topic:  "schedule.fired",
			Source: "hook",
			Payload: []byte(fmt.Sprintf(
				`{"name":"nightly","action":%q,"elapsed":%d}`,
				action,
				elapsed,
			)),
		}
	}

	if !deduplicator.Accept(event("start", 1)) {
		t.Fatal("first schedule start was rejected")
	}

	now = now.Add(DedupWindow)

	if deduplicator.Accept(event("start", 2)) {
		t.Fatal("same schedule start with a new elapsed value was accepted")
	}

	if !deduplicator.Accept(event("stop", 2)) {
		t.Fatal("different schedule action was suppressed")
	}

	now = now.Add(100 * time.Millisecond)

	if deduplicator.Accept(event("start", 3)) {
		t.Fatal("same schedule start after 5.1 seconds was accepted")
	}

	now = now.Add(scheduleDedupWindow - DedupWindow)

	if !deduplicator.Accept(event("start", 4)) {
		t.Fatal("schedule start after the 15 second window was suppressed")
	}
}

func TestDeduplicatorKeepsMountAndDetachTopicsWithOptionalFields(t *testing.T) {
	tests := []struct {
		name   string
		first  Event
		second Event
	}{
		{
			name:   "USB attach and detach",
			first:  Event{ID: "1", Topic: "usb.attached", Source: "hook", Payload: []byte(`{"device":"sda","port":"1"}`)},
			second: Event{ID: "2", Topic: "usb.detached", Source: "hook", Payload: []byte(`{"device":"sda","port":"1"}`)},
		},
		{
			name:   "filesystem mount and unmount",
			first:  Event{ID: "1", Topic: "fs.mounted", Source: "hook", Payload: []byte(`{"directory":"/tmp/mnt/disk"}`)},
			second: Event{ID: "2", Topic: "fs.unmounted", Source: "hook", Payload: []byte(`{"directory":"/tmp/mnt/disk"}`)},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			deduplicator := NewDeduplicator(func() time.Time { return time.Unix(1_700_000_000, 0) })

			if !deduplicator.Accept(test.first) || !deduplicator.Accept(test.second) {
				t.Fatal("opposite mount or detach transition was deduplicated")
			}
		})
	}
}

func TestDeduplicatorKeepsDifferentTopicsWithSameIdentityAndPayload(t *testing.T) {
	deduplicator := NewDeduplicator(func() time.Time { return time.Unix(1_700_000_000, 0) })
	payload := []byte(`{"interface":"wan0"}`)
	connected := Event{ID: "1", Topic: contractEvents.TopicWanConnected, Source: "hook", Payload: payload}
	disconnected := Event{ID: "2", Topic: contractEvents.TopicWanDisconnected, Source: "hook", Payload: payload}

	if !deduplicator.Accept(connected) {
		t.Fatal("first topic was rejected")
	}

	if !deduplicator.Accept(disconnected) {
		t.Fatal("different topic with same identity and payload was deduplicated")
	}
}

func TestDeduplicatorAllowsReattachAfterDetach(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	deduplicator := NewDeduplicator(func() time.Time { return now })
	event := func(topic, id string) Event {
		return Event{ID: id, Topic: contractEvents.Topic(topic), Source: "hook", Payload: []byte(`{"device":"sda","port":"1"}`)}
	}

	if !deduplicator.Accept(event("usb.attached", "1")) {
		t.Fatal("first attach was rejected")
	}

	now = now.Add(2 * time.Second)

	if !deduplicator.Accept(event("usb.detached", "2")) {
		t.Fatal("detach was rejected")
	}

	now = now.Add(time.Second)

	if !deduplicator.Accept(event("usb.attached", "3")) {
		t.Fatal("reattach after detach was rejected")
	}
}
