package guest

import (
	"testing"

	"mndwd/internal/pluginhost/core"
)

func TestSocketMessageRacingGuestCloseDoesNotFailGuest(t *testing.T) {
	guest := newBudgetedGuest(Config{})
	guest.host = &core.Host{}

	closingStream := newGuestStream(1, streamWebSocket, 1, nil, "lines", nil)
	liveStream := newGuestStream(2, streamWebSocket, 2, nil, "lines", nil)

	guest.addStream(closingStream)
	guest.addStream(liveStream)

	const heldBytes = 17

	if !guest.budget.Reserve(heldBytes) {
		t.Fatal("could not reserve bytes for the closing stream")
	}

	capturedStream, ok := guest.streamForHandle(closingStream.handle)

	if !ok {
		t.Fatal("could not capture stream before close")
	}

	closingStream.mu.Lock()

	closingStream.held = heldBytes

	closingStream.mu.Unlock()

	if err := guest.handleClose(makeFrame("close", map[string]any{"sid": closingStream.id, "code": 1000}, nil)); err != nil {
		t.Fatalf("handle guest close: %v", err)
	}

	if guest.queueSocketMessage(capturedStream, core.Event{Handle: closingStream.handle, Data: []byte("late")}) {
		t.Fatal("late message was accepted after stream close")
	}

	if err := guest.Err(); err != nil {
		t.Fatalf("guest failed after a message raced stream close: %v", err)
	}

	if _, ok := guest.stream(closingStream.id); ok {
		t.Fatal("closed stream remains registered")
	}

	select {
	case <-closingStream.done:
	default:
		t.Fatal("closed stream was not finished")
	}

	if _, ok := guest.stream(liveStream.id); !ok {
		t.Fatal("unrelated stream was removed")
	}

	select {
	case <-liveStream.done:
		t.Fatal("unrelated stream was finished")
	default:
	}

	if got := guest.budget.Used(); got != 0 {
		t.Fatalf("plugin budget used after raced message = %d, want 0", got)
	}

	if got := guest.budget.Mismatches(); got != 0 {
		t.Fatalf("plugin budget release mismatches = %d, want 0", got)
	}
}

func TestSocketMessageQueueFailureStillFailsGuest(t *testing.T) {
	guest := newBudgetedGuest(Config{})
	guest.host = &core.Host{}
	stream := newGuestStream(1, streamWebSocket, 1, nil, "lines", nil)

	guest.addStream(stream)

	if !stream.enqueue(streamMessage{data: []byte("already queued")}) {
		t.Fatal("could not fill stream message queue")
	}

	guest.queueSocketMessage(stream, core.Event{Handle: stream.handle})

	if err := guest.Err(); err == nil {
		t.Fatal("guest stayed alive after an unconsumed message on a live stream")
	}
}
