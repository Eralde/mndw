package core

import (
	"sync"
	"testing"
)

func TestByteBudgetRejectsExcessWithoutChargingIt(t *testing.T) {
	budget := NewBudget(10)

	if !budget.Reserve(8) {
		t.Fatal("reserve(8) = false, want true")
	}

	if budget.Reserve(3) {
		t.Fatal("reserve(3) = true with only 2 bytes available, want false")
	}

	if !budget.Release(8) {
		t.Fatal("release(8) = false, want true")
	}

	if !budget.Reserve(10) {
		t.Fatal("reserve(10) = false after releasing 8 bytes, want true")
	}
}

func TestByteBudgetDoesNotOvercommitConcurrently(t *testing.T) {
	const (
		limit = 7
		tries = 64
	)

	budget := NewBudget(limit)
	start := make(chan struct{})
	release := make(chan struct{})
	results := make(chan bool, tries)
	var workers sync.WaitGroup

	for range tries {
		workers.Add(1)

		go func() {
			defer workers.Done()

			<-start

			if budget.Reserve(1) {
				results <- true

				<-release
				budget.Release(1)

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

func TestBudgetCountsReleasesOfBytesItDoesNotHold(t *testing.T) {
	budget := NewBudget(10)

	if !budget.Reserve(4) || !budget.Release(4) {
		t.Fatal("a matched reserve and release must succeed")
	}

	if got := budget.Mismatches(); got != 0 {
		t.Fatalf("mismatches after a matched release = %d, want 0", got)
	}

	if budget.Release(1) {
		t.Fatal("release(1) with nothing held = true, want false")
	}

	if budget.Release(-1) {
		t.Fatal("release(-1) = true, want false")
	}

	if got := budget.Mismatches(); got != 2 {
		t.Fatalf("mismatches after two bad releases = %d, want 2", got)
	}

	if got := budget.Used(); got != 0 {
		t.Fatalf("a refused release changed the count: used = %d, want 0", got)
	}
}
