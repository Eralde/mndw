package persistent

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"mndw.local/rcisock"
)

func newTestStore(now Clock) *targetStore {
	return newTargetStore(now, defaultSessionRetention, Diagnostics{})
}

func rcisockOK() rcisock.ResponseFrame { return rcisock.ResponseFrame{Status: 200} }

func TestTargetStoreDropsFreeLockWithItsNode(t *testing.T) {
	fixed := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return fixed })

	if err := store.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	if store.lockFor("cid-1") == nil {
		t.Fatal("lockFor(cid-1) = nil, want a per-target lock")
	}

	if err := store.updateTargets(nil); err != nil {
		t.Fatal(err)
	}

	if store.lockFor("cid-1") != nil {
		t.Fatal("lockFor after removal != nil, want the lock gone with its node")
	}

	store.mu.Lock()

	locks := len(store.locks)

	store.mu.Unlock()

	if locks != 0 {
		t.Fatalf("locks after removal = %d, want 0", locks)
	}
}

func TestTargetStoreKeepsHeldLockUntilReleaseAndRefusesDroppedLockToWaiters(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		fixed := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
		store := newTestStore(func() time.Time { return fixed })
		targets := []Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}
		ctx := context.Background()

		if err := store.updateTargets(targets); err != nil {
			t.Fatal(err)
		}

		held, err := store.acquireLock(ctx, "cid-1")
		if err != nil {
			t.Fatal(err)
		}

		// Remove and re-add while held: the same lock keeps excluding.
		for _, update := range [][]Target{nil, targets} {
			if err := store.updateTargets(update); err != nil {
				t.Fatal(err)
			}
		}

		if store.lockFor("cid-1") != held {
			t.Fatal("lock changed while held across remove/re-add — per-target serialization would break")
		}

		// A waiter that takes a lock dropped under it must end up on the
		// node's current lock, or two callers would talk to one node.
		waitFor := func() chan chan struct{} {
			result := make(chan chan struct{}, 1)

			go func() {
				lock, err := store.acquireLock(ctx, "cid-1")
				if err != nil {
					t.Error(err)
				}

				result <- lock
			}()

			synctest.Wait()

			return result
		}

		waiting := waitFor()

		if err := store.updateTargets(nil); err != nil {
			t.Fatal(err)
		}

		store.releaseLock("cid-1", held)

		if err := store.updateTargets(targets); err != nil {
			t.Fatal(err)
		}

		synctest.Wait()

		second := <-waiting

		if second == held || second != store.lockFor("cid-1") {
			t.Fatal("waiter kept a lock dropped under it")
		}

		// Same when the whole store is cleared while the lock is held.
		waiting = waitFor()

		store.clear("connection-reset")

		if err := store.updateTargets(targets); err != nil {
			t.Fatal(err)
		}

		store.releaseLock("cid-1", second)

		synctest.Wait()

		if third := <-waiting; third == second || third != store.lockFor("cid-1") {
			t.Fatal("waiter kept a lock dropped by clear")
		}
	})
}

func TestTargetStoreReenumerationPreservesSessionAndUpdatesMetadata(t *testing.T) {
	fixed := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return fixed })

	if err := store.updateTargets([]Target{{Identity: "cid-1", Name: "old", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	store.applyResult(Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}, rcisockOK(), nil)

	if err := store.updateTargets([]Target{{Identity: "cid-1", Name: "new", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	sessions := store.snapshot()

	if len(sessions) != 1 {
		t.Fatalf("snapshot len = %d, want 1", len(sessions))
	}

	if sessions[0].Identity != "cid-1" || sessions[0].Mac != "aa:bb:cc:dd:ee:ff" || !sessions[0].Live {
		t.Fatalf("snapshot after re-enumeration = %#v, want same live session", sessions[0])
	}

	diagnostics := store.diagnostics()

	if len(diagnostics.Targets) != 1 || diagnostics.Targets[0].Name != "new" {
		t.Fatalf("target diagnostics after re-enumeration = %#v, want updated name", diagnostics.Targets)
	}
}

func TestTargetStoreSuppressesIneligibleTargetsUntilRelevantChange(t *testing.T) {
	for _, code := range []string{"unsupported-firmware", "not-permitted"} {
		for _, change := range []struct {
			name   string
			update func(Target) Target
		}{
			{
				name: "firmware",
				update: func(target Target) Target {
					target.Firmware = "2.0"

					return target
				},
			},
			{
				name: "eligibility",
				update: func(target Target) Target {
					target.SessionEligible = true

					return target
				},
			},
		} {
			t.Run(code+"/"+change.name, func(t *testing.T) {
				now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
				store := newTestStore(func() time.Time { return now })
				target := Target{
					Identity: "cid-1", Name: "Extender", MAC: "aa:bb:cc:dd:ee:ff", Firmware: "1.0",
				}

				if err := store.updateTargets([]Target{target}); err != nil {
					t.Fatal(err)
				}

				store.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: code})

				evictedAt := now

				now = now.Add(9 * time.Minute)

				if err := store.updateTargets([]Target{target}); err != nil {
					t.Fatal(err)
				}

				if got := store.identities(); len(got) != 0 {
					t.Fatalf("eligible targets before relevant change = %#v, want none", got)
				}

				diagnostics := store.diagnostics()

				if len(diagnostics.Targets) != 1 || diagnostics.Targets[0].SessionPresent || diagnostics.Targets[0].SessionReason != "evicted:"+code || !diagnostics.Targets[0].LastSessionChangeAt.Equal(evictedAt) {
					t.Fatalf("suppressed target diagnostics = %#v, want original eviction reason and time", diagnostics.Targets)
				}

				target = change.update(target)

				if err := store.updateTargets([]Target{target}); err != nil {
					t.Fatal(err)
				}

				if got := store.identities(); len(got) != 1 || got[0] != target {
					t.Fatalf("eligible targets after %s change = %#v, want updated target", change.name, got)
				}
			})
		}
	}
}

func TestTargetStoreBacksOffAndRecoversMissingTargets(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return now })
	target := Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := store.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	for _, delay := range []time.Duration{5 * time.Second, 10 * time.Second, 20 * time.Second, 40 * time.Second, time.Minute, time.Minute} {
		store.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: "no-session-for-target"})

		now = now.Add(delay - time.Second)

		if err := store.updateTargets([]Target{target}); err != nil {
			t.Fatal(err)
		}

		if got := store.identities(); len(got) != 0 {
			t.Fatalf("eligible targets before %s retry = %#v, want none", delay, got)
		}

		now = now.Add(time.Second)

		if err := store.updateTargets([]Target{target}); err != nil {
			t.Fatal(err)
		}

		if got := store.identities(); len(got) != 1 {
			t.Fatalf("eligible targets at %s retry = %#v, want target", delay, got)
		}
	}
}

func TestTargetStoreRetriesUnsupportedTargetAfterSafetyBackoff(t *testing.T) {
	for _, code := range []string{"unsupported-firmware", "not-permitted"} {
		t.Run(code, func(t *testing.T) {
			now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
			store := newTestStore(func() time.Time { return now })
			target := Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}

			if err := store.updateTargets([]Target{target}); err != nil {
				t.Fatal(err)
			}

			store.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: code})

			now = now.Add(10*time.Minute - time.Second)

			if err := store.updateTargets([]Target{target}); err != nil {
				t.Fatal(err)
			}

			if got := store.identities(); len(got) != 0 {
				t.Fatalf("eligible targets before safety retry = %#v, want none", got)
			}

			now = now.Add(time.Second)

			if err := store.updateTargets([]Target{target}); err != nil {
				t.Fatal(err)
			}

			if got := store.identities(); len(got) != 1 {
				t.Fatalf("eligible targets after safety retry = %#v, want target", got)
			}
		})
	}
}

func TestTargetStoreExpiresByInjectedClock(t *testing.T) {
	current := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return current })

	if err := store.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	store.applyResult(Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}, rcisockOK(), nil)

	if got := store.snapshot(); len(got) != 1 {
		t.Fatalf("snapshot before expiry = %d, want 1", len(got))
	}

	current = current.Add(defaultSessionRetention + time.Second)

	store.expireStaleSessions()

	if got := store.snapshot(); len(got) != 0 {
		t.Fatalf("snapshot after retention = %d, want 0 (clock-driven expiry)", len(got))
	}
}

func TestPowerDueOncePerMinute(t *testing.T) {
	t0 := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return t0 })
	identity := "cid-1"

	if err := store.updateTargets([]Target{{Identity: identity, MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	if !store.powerDue(identity, t0, time.Minute) {
		t.Fatal("powerDue before first read = false, want true")
	}

	if !store.applyPowerRead(identity, t0, [2]*PowerState{powerPointer(40), powerPointer(60)}, true) {
		t.Fatal("applyPowerRead initial result = false, want true")
	}

	if store.powerDue(identity, t0.Add(time.Minute-time.Nanosecond), time.Minute) {
		t.Fatal("powerDue at 59.999s = true, want false")
	}

	if !store.powerDue(identity, t0.Add(time.Minute), time.Minute) {
		t.Fatal("powerDue at 60s = false, want true")
	}

	if !store.applyPowerRead(identity, t0.Add(61*time.Second), [2]*PowerState{}, false) {
		t.Fatal("applyPowerRead failed result = false, want true")
	}

	if !store.powerDue(identity, t0.Add(61*time.Second), time.Minute) {
		t.Fatal("failed power read stamped due time, want retry")
	}

	if store.powerDue("unknown", t0, time.Minute) {
		t.Fatal("powerDue for unknown identity = true, want false")
	}
}

func TestApplyPowerReadDiscardsOlderRead(t *testing.T) {
	t0 := time.Date(2026, 11, 28, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return t0 })
	identity := "cid-1"

	if err := store.updateTargets([]Target{{Identity: identity, MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	store.applyResult(Target{Identity: identity}, rcisockOK(), nil)

	t1 := t0.Add(time.Second)
	t2 := t0.Add(2 * time.Second)

	if !store.applyPowerRead(identity, t2, [2]*PowerState{powerPointer(50), powerPointer(50)}, true) {
		t.Fatal("applyPowerRead at t2 = false, want true")
	}

	if store.applyPowerRead(identity, t1, [2]*PowerState{powerPointer(20), powerPointer(20)}, true) {
		t.Fatal("older successful power read = true, want false")
	}

	assertStorePower(t, store, 50, 50, true, true)

	if store.applyPowerRead(identity, t1, [2]*PowerState{}, false) {
		t.Fatal("older failed power read = true, want false")
	}

	assertStorePower(t, store, 50, 50, true, true)

	if store.powerDue(identity, t2.Add(time.Minute-time.Nanosecond), time.Minute) {
		t.Fatal("powerDue before t2+60s = true, want false")
	}

	if !store.applyPowerRead(identity, t2, [2]*PowerState{powerPointer(30), powerPointer(30)}, true) {
		t.Fatal("equal-time successful power read = false, want true")
	}

	assertStorePower(t, store, 30, 30, true, true)

	if store.powerDue(identity, t2.Add(time.Minute-time.Nanosecond), time.Minute) {
		t.Fatal("equal-time read changed stamp before t2+60s")
	}
}

func powerPointer(value int) *PowerState {
	state := availablePower(value)

	return &state
}

func assertStorePower(t *testing.T, store *targetStore, twoG, fiveG int, twoGAvailable, fiveGAvailable bool) {
	t.Helper()

	sessions := store.snapshot()

	if len(sessions) != 1 {
		t.Fatalf("store snapshot length = %d, want 1", len(sessions))
	}

	for index, want := range []struct {
		value     int
		available bool
	}{{value: twoG, available: twoGAvailable}, {value: fiveG, available: fiveGAvailable}} {
		power := sessions[0].Power2G

		if index == 1 {
			power = sessions[0].Power5G
		}

		if power.Available != want.available || power.Value == nil || *power.Value != want.value {
			t.Fatalf("power state %d = %#v, want value %d available %v", index, power, want.value, want.available)
		}
	}
}

func TestTargetStoreKeepsTheTimeOfTheLastGoodProbeThroughFailureAndEviction(t *testing.T) {
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return now })
	target := Target{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}

	if err := store.updateTargets([]Target{target}); err != nil {
		t.Fatal(err)
	}

	store.applyResult(target, rcisockOK(), nil)

	goodAt := now

	now = now.Add(time.Minute)

	store.applyResult(target, rcisock.ResponseFrame{Status: 500}, errors.New("failed"))

	now = now.Add(time.Minute)

	store.applyResult(target, rcisock.ResponseFrame{}, &rcisock.RemoteError{Code: "no-session-for-target"})

	diagnostics := store.diagnostics()

	if len(diagnostics.Targets) != 1 || diagnostics.Targets[0].SessionPresent {
		t.Fatalf("diagnostics = %#v, want one target without a session", diagnostics.Targets)
	}

	if got := diagnostics.Targets[0].LastProbeOKAt; !got.Equal(goodAt) {
		t.Fatalf("LastProbeOKAt = %s, want the time of the good probe %s", got, goodAt)
	}
}
