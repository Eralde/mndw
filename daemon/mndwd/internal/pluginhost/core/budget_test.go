package core

import (
	"sync"
	"testing"
)

func TestByteBudgetRejectsExcessWithoutChargingIt(t *testing.T) {
	budget := newByteBudget(10)

	if !budget.reserve(8) {
		t.Fatal("reserve(8) = false, want true")
	}

	if budget.reserve(3) {
		t.Fatal("reserve(3) = true with only 2 bytes available, want false")
	}

	if !budget.release(8) {
		t.Fatal("release(8) = false, want true")
	}

	if !budget.reserve(10) {
		t.Fatal("reserve(10) = false after releasing 8 bytes, want true")
	}
}

func TestByteBudgetDoesNotOvercommitConcurrently(t *testing.T) {
	const (
		limit = 7
		tries = 64
	)

	budget := newByteBudget(limit)
	start := make(chan struct{})
	release := make(chan struct{})
	results := make(chan bool, tries)
	var workers sync.WaitGroup

	for range tries {
		workers.Add(1)

		go func() {
			defer workers.Done()

			<-start

			if budget.reserve(1) {
				results <- true

				<-release
				budget.release(1)

				return
			}

			results <- false
		}()
	}

	close(start)

	accepted := 0

	for range tries {
		if <-results {
			accepted++
		}
	}

	close(release)
	workers.Wait()

	if accepted != limit {
		t.Fatalf("concurrent reservations accepted %d bytes, want %d", accepted, limit)
	}
}
