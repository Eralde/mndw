package core

import "sync"

// PluginBudgetBytes is the one byte budget of a plugin: what the host holds for the plugin, or has sent to the guest
// and not yet got back, never passes it (see contracts/hostproto/PROTOCOL.md#limits-and-lifetime).
const PluginBudgetBytes int64 = 4 << 20

// MessageOverheadBytes is the fixed cost every message the host sends a guest on a stream carries on top of its length:
// in the stream's credit window, in the credit that returns it, and, for a native guest's WebSocket messages and
// process lines, in the plugin budget (see contracts/hostproto/PROTOCOL.md#streams).
// It is a protocol constant, not a hello field.
const MessageOverheadBytes = 64

// MaxSocketMessageBytes is the largest message limit a WebSocket route can set, for every runtime: the budget less
// the cost of one message. A native guest holds a browser message for its length plus MessageOverheadBytes, so a
// message of exactly this size is the largest that fits an otherwise empty budget. Lua is not charged the cost, but
// has the same ceiling, so a plugin ported between runtimes keeps its route settings.
const MaxSocketMessageBytes = PluginBudgetBytes - MessageOverheadBytes

// Budget counts bytes held against a limit. Host owns the one Budget of a plugin; every refusal
// for memory is decided against it. A mutex guards the counter, not an atomic, so it is safe on
// 32-bit targets, where a 64-bit atomic needs 8-byte alignment.
type Budget struct {
	mu    sync.Mutex
	limit int64
	used  int64
	// mismatches counts releases of bytes the budget did not hold: an accounting bug, never a normal event.
	mismatches int64
}

// NewBudget returns a budget that holds at most limit bytes.
func NewBudget(limit int64) *Budget {
	return &Budget{limit: limit}
}

// Reserve charges size bytes and reports whether they fit.
func (budget *Budget) Reserve(size int64) bool {
	if size < 0 {
		return false
	}

	budget.mu.Lock()

	defer budget.mu.Unlock()

	if size > budget.limit-budget.used {
		return false
	}

	budget.used += size

	return true
}

// Release gives back size bytes charged by Reserve and reports whether that many were held. A release of bytes
// that were not held changes nothing and is counted by Mismatches.
func (budget *Budget) Release(size int64) bool {
	budget.mu.Lock()

	defer budget.mu.Unlock()

	if size < 0 || size > budget.used {
		budget.mismatches++

		return false
	}

	budget.used -= size

	return true
}

// Hold charges size bytes and returns a function that gives them back once, or false if they do not fit.
func (budget *Budget) Hold(size int64) (func(), bool) {
	if !budget.Reserve(size) {
		return nil, false
	}

	var once sync.Once

	return func() { once.Do(func() { budget.Release(size) }) }, true
}

// Used returns the bytes held now.
func (budget *Budget) Used() int64 {
	budget.mu.Lock()

	defer budget.mu.Unlock()

	return budget.used
}

// Mismatches returns how many releases asked to give back more than was held. It stays zero unless the
// accounting around the budget has a bug.
func (budget *Budget) Mismatches() int64 {
	budget.mu.Lock()

	defer budget.mu.Unlock()

	return budget.mismatches
}
