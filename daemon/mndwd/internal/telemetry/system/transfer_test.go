package system

import (
	"bytes"
	"context"
	"log/slog"
	"math"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"mndwd/internal/telemetry/ring"
	"mndwd/internal/telemetry/ring/ringtest"
	"mndwd/internal/telemetry/timekeeper"
)

func TestTransferUsesFloorOffsetMapping(t *testing.T) {
	fsys := ringtest.NewMemFS()
	step := int64(ring.SystemSchema(ring.KindHistory).StepMs)
	offset := timekeeper.DefaultConfig().MinValidUTC.UnixMilli() + 2*step + step - 1

	seedState(t, fsys, timekeeper.State{BootID: testBootA, OffsetMs: offset, Server: "old.pool"})
	seedRing(t, fsys, pendingPath(testBootA), legacySystemSchema(ring.KindPending), map[int64][]float32{
		17: {2, 4, 6},
		20: {3, 5, 7},
	})

	engine, _, _ := startEngine(t, fsys, testBootB, 0, &fakeNTP{bodies: [][]byte{invalidNTPBody()}}, nil)

	t.Cleanup(func() { _ = engine.Stop(context.Background()) })

	wantSlot := int64(17) + offset/step
	secondWantSlot := int64(20) + offset/step
	history := readRing(t, fsys, filepath.Join(testDir, "system.ring"), ring.SystemSchema(ring.KindHistory))

	requireValues(t, history, wantSlot, []float32{2, 4, 6})
	requireValues(t, history, secondWantSlot, []float32{3, 5, 7})

	if values, ok := history.Values(wantSlot); !ok || len(values) != 5 || !math.IsNaN(float64(values[3])) || !math.IsNaN(float64(values[4])) {
		t.Fatalf("transferred old-schema row = %v, %t; want preserved values and two NaNs", values, ok)
	}
}

func TestStorageOpenFailureLogsOnceAcrossReopenAttempts(t *testing.T) {
	fsys := ringtest.NewMemFS()
	clock := &fakeClock{bootID: testBootA, reading: testReading(0)}
	var logBuffer bytes.Buffer
	config := testConfig(fsys, clock, &fakeNTP{bodies: [][]byte{invalidNTPBody()}}, &viewRecorder{}, nil)
	config.Logger = slog.New(slog.NewTextHandler(&logBuffer, nil))
	engine := NewEngine(config)
	path := filepath.Join(testDir, "system.ring")

	fsys.FailNext("open", path, syscall.EIO)

	if err := engine.Start(context.Background()); err != nil {
		t.Fatalf("Start(): %v", err)
	}

	t.Cleanup(func() { _ = engine.Stop(context.Background()) })

	assertLogCount := func(want int) {
		t.Helper()

		if got := strings.Count(logBuffer.String(), "telemetry storage open failed"); got != want {
			t.Fatalf("storage open failure log count = %d, want %d: %s", got, want, logBuffer.String())
		}
	}

	assertLogCount(1)

	for _, bootMs := range []int64{10_000, 20_000} {
		fsys.FailNext("open", path, syscall.EIO)
		clock.set(testReading(bootMs))

		if err := engine.Handle(context.Background(), EventTick); err != nil {
			t.Fatalf("Handle(EventTick) at %d: %v", bootMs, err)
		}

		assertLogCount(1)
	}

	fsys.FailNext("open", path, syscall.ENOSPC)
	clock.set(testReading(30_000))

	if err := engine.Handle(context.Background(), EventTick); err != nil {
		t.Fatalf("Handle(EventTick) for distinct open error: %v", err)
	}

	assertLogCount(2)

	if !strings.Contains(logBuffer.String(), syscall.ENOSPC.Error()) {
		t.Fatalf("distinct storage open error was not logged: %s", logBuffer.String())
	}

	clock.set(testReading(40_000))

	if err := engine.Handle(context.Background(), EventTick); err != nil {
		t.Fatalf("Handle(EventTick) to reopen storage: %v", err)
	}

	assertLogCount(2)

	if engine.storageDown {
		t.Fatal("engine remains storage down after successful reopen")
	}

	fsys.FailNext("open", pendingPath(testBootA), syscall.EIO)
	clock.set(testReading(50_000))

	if err := engine.Handle(context.Background(), EventTick); err != nil {
		t.Fatalf("Handle(EventTick) to trigger a new storage outage: %v", err)
	}

	assertLogCount(2)

	if !engine.storageDown {
		t.Fatal("engine did not mark storage down after pending ring open failure")
	}

	fsys.FailNext("open", path, syscall.EIO)
	clock.set(testReading(60_000))

	if err := engine.Handle(context.Background(), EventTick); err != nil {
		t.Fatalf("Handle(EventTick) after recovered storage error: %v", err)
	}

	assertLogCount(3)

	logs := logBuffer.String()
	lastStorageLog := strings.LastIndex(logs, "telemetry storage open failed")

	if lastStorageLog < 0 || !strings.Contains(logs[lastStorageLog:], syscall.EIO.Error()) {
		t.Fatalf("storage open error after recovery was not logged: %s", logs)
	}
}

func legacySystemSchema(kind ring.Kind) ring.Schema {
	return ring.Schema{
		Kind:     kind,
		StepMs:   180_000,
		Capacity: 14_400,
		Values: []ring.ValueSpec{
			{Name: "cpu", Unit: "percent"},
			{Name: "ram", Unit: "percent"},
			{Name: "temp", Unit: "millicelsius"},
		},
	}
}

func TestRemovePendingRemovesStaleWidenedFile(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := pendingPath(testBootA)
	schema := ring.SystemSchema(ring.KindPending)

	for _, candidatePath := range []string{path, path + ".widen"} {
		stored, err := ring.Open(fsys, candidatePath, schema, true)
		if err != nil {
			t.Fatalf("Open(%q): %v", candidatePath, err)
		}

		if err := stored.Close(); err != nil {
			t.Fatalf("Close(%q): %v", candidatePath, err)
		}
	}

	engine := &Engine{cfg: Config{Dir: testDir, FS: fsys}}

	if err := engine.removePending(path); err != nil {
		t.Fatalf("removePending: %v", err)
	}

	if fsys.Exists(path) || fsys.Exists(path+".widen") {
		t.Fatal("pending ring or stale widened file remains after removePending")
	}
}
