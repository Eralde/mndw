package core

import "sync"

const pluginMessageBudgetBytes int64 = 4 << 20

// byteBudget bounds bytes held across concurrent streams for one host value.
type byteBudget struct {
	mu    sync.Mutex
	limit int64
	used  int64
}

func newByteBudget(limit int64) *byteBudget {
	return &byteBudget{limit: limit}
}

func (budget *byteBudget) reserve(size int64) bool {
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

func (budget *byteBudget) release(size int64) bool {
	if size < 0 {
		return false
	}

	budget.mu.Lock()

	defer budget.mu.Unlock()

	if size > budget.used {
		return false
	}

	budget.used -= size

	return true
}
