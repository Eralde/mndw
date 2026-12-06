package guest

import (
	"errors"
	"fmt"

	"mndwd/internal/pluginhost/core"
	"mndwd/internal/pluginhost/frame"
)

const defaultStreamWindow uint64 = 64 << 10

type creditWindow struct {
	window      uint64
	available   uint64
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

	return creditWindow{window: window, available: window}, nil
}

func (credits *creditWindow) reserve(maximum uint64) uint64 {
	if maximum == 0 || credits.available == 0 {
		return 0
	}

	if maximum > credits.available {
		maximum = credits.available
	}

	credits.available -= maximum
	credits.outstanding += maximum

	return maximum
}

func (credits *creditWindow) reserveAll(size uint64) bool {
	if size > credits.available {
		if credits.available == 0 || credits.outstanding != 0 {
			return false
		}

		credits.available = 0
		credits.outstanding += size

		return true
	}

	credits.available -= size
	credits.outstanding += size

	return true
}

func (credits *creditWindow) returnBytes(size uint64) error {
	if size == 0 || size > credits.outstanding {
		return fmt.Errorf("credit %d exceeds outstanding stream bytes %d", size, credits.outstanding)
	}

	credits.outstanding -= size
	credits.available += size

	if credits.available > credits.window {
		credits.available = credits.window
	}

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
