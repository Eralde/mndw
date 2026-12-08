package guest

import (
	"bytes"
	"testing"
	"time"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
)

// A firing goes on the control lane: it is written ahead of stream data queued before it.
func TestTimerFiringGoesAheadOfQueuedStreamData(t *testing.T) {
	connection := &blockedConn{started: make(chan struct{}), release: make(chan struct{}), closed: make(chan struct{})}
	guest := New(Config{})
	guest.writer = newLaneWriter(connection)

	t.Cleanup(guest.writer.close)

	firstDone, err := guest.writer.queueData(makeFrame("data", map[string]any{"sid": 1}, []byte("first")))
	if err != nil {
		t.Fatal(err)
	}

	select {
	case <-connection.started:
	case <-time.After(time.Second):
		t.Fatal("writer did not block on the first data frame")
	}

	secondDone, err := guest.writer.queueData(makeFrame("data", map[string]any{"sid": 2}, []byte("second")))
	if err != nil {
		t.Fatal(err)
	}

	const handle, timerID = core.Handle(42), uint64(7)

	timer := &guestTimer{handle: handle, repeating: true}
	guest.timers[timerID] = timer
	guest.timerIDs[handle] = timerID

	guest.handleTimerEvent(core.Event{Kind: core.EventTimer, Handle: handle, At: time.UnixMilli(1000)})

	close(connection.release)

	for name, done := range map[string]<-chan error{"first data frame": firstDone, "queued data": secondDone} {
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("%s write: %v", name, err)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s write did not finish", name)
		}
	}

	// Writes are serial and the firing went ahead of the second data frame, so it is on the wire by now.
	reader := bytes.NewReader(connection.bytes())

	var order []string

	for reader.Len() > 0 {
		value, err := frame.DecodeFrame(reader)
		if err != nil {
			t.Fatal(err)
		}

		order = append(order, messageType(value))
	}

	if len(order) != 3 || order[0] != "data" || order[1] != "timer" || order[2] != "data" {
		t.Fatalf("wire order = %v, want [data timer data]: a firing goes ahead of queued stream data", order)
	}
}
