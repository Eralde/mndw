package persistent

import (
	"sync"
	"testing"
	"time"

	"mndw.local/rcisock"
)

func newTestStore(now Clock) *targetStore {
	var mu sync.Mutex

	return newTargetStore(&mu, now, newDiagnosticsRecorder(&mu, now, Diagnostics{}), defaultSessionRetention)
}

func rcisockOK() rcisock.ResponseFrame { return rcisock.ResponseFrame{Status: 200} }

func TestTargetStoreKeepsStableLockAcrossRemoveReAdd(t *testing.T) {
	fixed := time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC)
	store := newTestStore(func() time.Time { return fixed })

	if err := store.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	first := store.lockFor("cid-1")

	if first == nil {
		t.Fatal("lockFor(cid-1) = nil, want a per-target lock")
	}

	if err := store.updateTargets(nil); err != nil {
		t.Fatal(err)
	}

	if err := store.updateTargets([]Target{{Identity: "cid-1", MAC: "aa:bb:cc:dd:ee:ff"}}); err != nil {
		t.Fatal(err)
	}

	if store.lockFor("cid-1") != first {
		t.Fatal("lock object changed across remove/re-add — per-target serialization would break")
	}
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

	store.mu.Lock()

	diagnostics := store.diag.snapshotLocked()

	store.mu.Unlock()

	if len(diagnostics.Targets) != 1 || diagnostics.Targets[0].Name != "new" {
		t.Fatalf("target diagnostics after re-enumeration = %#v, want updated name", diagnostics.Targets)
	}
}

func TestTargetStoreSnapshotExpiresByInjectedClock(t *testing.T) {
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
