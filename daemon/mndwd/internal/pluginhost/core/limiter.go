package core

import (
	"fmt"
	"sync"
)

const (
	DefaultProcessLimit    = 16
	DefaultDescriptorLimit = 128
)

// Limiter accounts for resources owned by one plugin host.
type Limiter struct {
	mu              sync.Mutex
	processLimit    int
	descriptorLimit int
	processes       int
	descriptors     int
}

// NewLimiter creates a per-host limiter with the supplied resource caps.
func NewLimiter(processLimit int, descriptorLimit int) *Limiter {
	return &Limiter{processLimit: processLimit, descriptorLimit: descriptorLimit}
}

// AcquireProcess reserves one child-process slot until the returned release function is called.
func (limiter *Limiter) AcquireProcess() (func(), error) {
	if limiter == nil {
		return func() {}, nil
	}

	return limiter.acquire(1, &limiter.processes, limiter.processLimit, "process")
}

// AcquireDescriptors reserves descriptor slots until the returned release function is called.
func (limiter *Limiter) AcquireDescriptors(count int) (func(), error) {
	if count < 0 {
		return nil, &ProcessError{Code: ErrorBadRequest, Message: "descriptor count cannot be negative"}
	}

	if count == 0 || limiter == nil {
		return func() {}, nil
	}

	return limiter.acquire(count, &limiter.descriptors, limiter.descriptorLimit, "descriptor")
}

func (limiter *Limiter) acquire(count int, current *int, limit int, resource string) (func(), error) {
	limiter.mu.Lock()

	if *current+count > limit {
		limiter.mu.Unlock()

		return nil, &ProcessError{Code: ErrorLimit, Message: fmt.Sprintf("%s limit reached", resource)}
	}

	*current += count

	limiter.mu.Unlock()

	var once sync.Once

	return func() {
		once.Do(func() {
			limiter.mu.Lock()

			*current -= count

			limiter.mu.Unlock()
		})
	}, nil
}
