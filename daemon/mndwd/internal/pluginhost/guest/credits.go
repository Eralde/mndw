package guest

import (
	"errors"
	"fmt"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
)

const defaultStreamWindow uint64 = 64 << 10

// messageOverhead is the fixed cost, in bytes, that every message the host sends a guest on a stream carries on top of
// its length: in the credit window, in the plugin budget (WebSocket messages and process lines), and in the credit the
// SDK returns for it. It is a protocol constant (see contracts/hostproto/PROTOCOL.md#streams), not a hello field. It
// makes an empty message cost something, so the gate closes for a flood of them: a 64 KiB window admits about a
// thousand messages, however small. The Go and Nim sides must agree on it.
const messageOverhead = core.MessageOverheadBytes

// messageCost is what a message of size bytes costs the window, the budget and its credit.
func messageCost(size int) uint64 {
	return uint64(size) + messageOverhead
}

// creditWindow counts the bytes the host has sent on a stream and not yet got credit for. The window's
// remainder is the window less those bytes. The host reads the stream's next message from its source only
// while the remainder is above zero, and sends it whole, so the remainder goes below zero by at most that
// one message: a stream holds its window plus one message. A message costs its length plus
// messageOverhead. The remainder is never stored as a signed number; outstanding grows past window
// instead, and every value stays below 8 MiB (a window is at most the 4 MiB plugin budget and a message
// at most the 4 MiB frame plus 64 bytes), so a 32-bit target holds them whole.
type creditWindow struct {
	window      uint64
	outstanding uint64
}

func newCreditWindow(requested *uint64) (creditWindow, error) {
	window := defaultStreamWindow

	if requested != nil {
		window = *requested
	}

	if window == 0 || window > uint64(core.PluginBudgetBytes) {
		return creditWindow{}, fmt.Errorf("stream window %d is outside 1..%d bytes", window, core.PluginBudgetBytes)
	}

	return creditWindow{window: window}, nil
}

// canRead reports whether the remainder is above zero: only then may the host read the next message.
func (credits *creditWindow) canRead() bool {
	return credits.outstanding < credits.window
}

// charge counts a message sent to the guest. It is never refused: the read already decided.
func (credits *creditWindow) charge(size uint64) {
	credits.outstanding += size
}

func (credits *creditWindow) returnBytes(size uint64) error {
	if size == 0 || size > credits.outstanding {
		return fmt.Errorf("credit %d exceeds outstanding stream bytes %d", size, credits.outstanding)
	}

	credits.outstanding -= size

	return nil
}

func (guest *Guest) handleCredit(value frame.Frame) error {
	var header struct {
		SID   uint64 `json:"sid"`
		Bytes uint64 `json:"bytes"`
	}

	if err := decodeHeader(value.Header, &header); err != nil {
		return fmt.Errorf("guest protocol: invalid credit header: %w", err)
	}

	if header.SID == 0 || header.Bytes == 0 {
		return errors.New("guest protocol: credit requires positive sid and bytes")
	}

	stream, ok := guest.stream(header.SID)

	if !ok {
		if guest.streamIDIssued(header.SID) {
			return nil
		}

		return fmt.Errorf("guest protocol: credit for unknown stream %d", header.SID)
	}

	if stream.isEnded() {
		return nil
	}

	stream.mu.Lock()

	err := stream.credits.returnBytes(header.Bytes)

	stream.mu.Unlock()

	if err != nil {
		return fmt.Errorf("guest protocol: invalid credit on stream %d: %w", header.SID, err)
	}

	stream.creditReturned(header.Bytes)
	stream.signal()

	return nil
}

func (guest *Guest) streamIDIssued(sid uint64) bool {
	return sid != 0 && sid <= guest.nextStreamID.Load()
}
