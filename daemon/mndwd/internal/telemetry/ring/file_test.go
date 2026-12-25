package ring_test

import (
	"bytes"
	"errors"
	"io/fs"
	"math"
	"os"
	"syscall"
	"testing"

	"mndwd/internal/telemetry/ring"
	"mndwd/internal/telemetry/ring/ringtest"
)

func TestOpenCreatesSparseFileWithHeader(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	schema := ring.SystemSchema(ring.KindHistory)
	var operations []string

	fsys.OnOp(func(op, name string) {
		operations = append(operations, op+":"+name)
	})

	stored, err := ring.Open(fsys, path, schema, true)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	defer func() { _ = stored.Close() }()

	if got, want := len(fsys.Bytes(path)), int(schema.FileSize()); got != want {
		t.Fatalf("file size = %d, want %d", got, want)
	}

	decoded, err := ring.DecodeHeader(fsys.Bytes(path)[:ring.HeaderSize])
	if err != nil {
		t.Fatalf("DecodeHeader: %v", err)
	}

	if !decoded.Equal(schema) {
		t.Fatalf("header schema = %#v, want %#v", decoded, schema)
	}

	if stored.HasRows() {
		t.Fatal("new ring unexpectedly has rows")
	}

	syncIndex := operationIndex(operations, "sync:"+path)
	dirSyncIndex := operationIndex(operations, "syncdir:rrd/ring")

	if syncIndex < 0 || dirSyncIndex < 0 || syncIndex >= dirSyncIndex {
		t.Fatalf("file Sync must precede parent SyncDir; operations = %v", operations)
	}
}

func TestOpenLoadsValidRows(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	schema := ring.SystemSchema(ring.KindHistory)
	stored, err := ring.Open(fsys, path, schema, true)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	want := map[int64][]float32{
		3: {1, 2, 3, float32(math.NaN()), float32(math.NaN())},
		5: {4, 5, 6, float32(math.NaN()), float32(math.NaN())},
		7: {7, 8, 9, float32(math.NaN()), float32(math.NaN())},
	}

	for slot, values := range want {
		if err := stored.Write(slot, values); err != nil {
			t.Fatalf("Write(%d): %v", slot, err)
		}
	}

	if err := stored.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	reopened, err := ring.Open(fsys, path, schema, false)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}

	defer func() { _ = reopened.Close() }()

	for slot, values := range want {
		got, ok := reopened.Values(slot)

		if !ok || !equalFloats(got, values) {
			t.Errorf("Values(%d) = %v, %v; want %v, true", slot, got, ok, values)
		}
	}

	if _, ok := reopened.Values(4); ok {
		t.Fatal("unwritten slot 4 is present")
	}
}

func TestOpenRecreatesOnInvalidHeader(t *testing.T) {
	schema := ring.SystemSchema(ring.KindHistory)
	tests := []struct {
		name   string
		create func(*testing.T, *ringtest.MemFS, string)
	}{
		{name: "bad magic", create: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			createRingForTest(t, fsys, path, schema)
			corruptFileForTest(t, fsys, path, 0, 0xff)
		}},
		{name: "bad crc", create: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			createRingForTest(t, fsys, path, schema)
			corruptFileForTest(t, fsys, path, 62, 0xff)
		}},
		{name: "schema mismatch", create: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			other := schema
			other.Capacity++

			createRingForTest(t, fsys, path, other)
		}},
		{name: "non-prefix value mismatch", create: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			other := schema
			other.Values = append([]ring.ValueSpec(nil), schema.Values...)
			other.Values[0].Name = "load"

			createRingForTest(t, fsys, path, other)
		}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			fsys := ringtest.NewMemFS()
			path := "rrd/ring/system.ring"

			test.create(t, fsys, path)

			stored, err := ring.Open(fsys, path, schema, true)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}

			defer func() { _ = stored.Close() }()

			if !stored.Recreated() {
				t.Fatal("Recreated() = false, want true")
			}

			if stored.HasRows() {
				t.Fatal("recreated ring unexpectedly has rows")
			}

			got, err := ring.DecodeHeader(fsys.Bytes(path)[:ring.HeaderSize])
			if err != nil || !got.Equal(schema) {
				t.Fatalf("recreated header = %#v, %v; want %#v", got, err, schema)
			}
		})
	}
}

func TestOpenWidensHistoryAndPreservesEveryValidRow(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	oldSchema := legacySystemSchema(ring.KindHistory)
	newSchema := widenedSystemSchema(ring.KindHistory)
	original, err := ring.Open(fsys, path, oldSchema, true)
	if err != nil {
		t.Fatalf("Open old schema: %v", err)
	}

	want := map[int64][]float32{
		1:      {1, 2, 3},
		200:    {4, 5, 6},
		14_402: {7, 8, 9},
	}

	for slot, values := range want {
		if writeErr := original.Write(slot, values); writeErr != nil {
			t.Fatalf("Write(%d): %v", slot, writeErr)
		}
	}

	if syncErr := original.Sync(); syncErr != nil {
		t.Fatalf("Sync old schema: %v", syncErr)
	}

	if closeErr := original.Close(); closeErr != nil {
		t.Fatalf("Close old schema: %v", closeErr)
	}

	corruptOffset := int64(ring.HeaderSize) + int64(200%int64(oldSchema.Capacity))*int64(oldSchema.RowSize()) + 4

	corruptFileForTest(t, fsys, path, corruptOffset, 0xff)

	var operations []string

	fsys.OnOp(func(op, name string) { operations = append(operations, op+":"+name) })

	widened, err := ring.Open(fsys, path, newSchema, true)
	if err != nil {
		t.Fatalf("Open widened schema: %v", err)
	}

	defer func() { _ = widened.Close() }()

	if widened.Recreated() {
		t.Fatal("widened ring reports Recreated() = true")
	}

	validWant := map[int64][]float32{
		1:      want[1],
		14_402: want[14_402],
	}
	seen := make(map[int64]bool)

	widened.EachRow(func(slot int64, got []float32) {
		seen[slot] = true
		wantValues, ok := validWant[slot]

		if !ok || len(got) != 5 || !equalFloats(got[:3], wantValues) || !math.IsNaN(float64(got[3])) || !math.IsNaN(float64(got[4])) {
			t.Errorf("row %d = %v; want old values and two unknown values", slot, got)
		}
	})

	if len(seen) != len(validWant) {
		t.Fatalf("widened row slots = %v, want %d valid rows", seen, len(validWant))
	}

	for slot := range validWant {
		if !seen[slot] {
			t.Errorf("valid row at slot %d was lost", slot)
		}
	}

	if _, ok := widened.Values(200); ok {
		t.Fatal("corrupt row at slot 200 survived widening")
	}

	syncIndex := operationIndex(operations, "sync:"+path+".widen")
	renameIndex := operationIndex(operations, "rename:"+path+".widen")
	lastSyncDirIndex := -1

	for index, operation := range operations {
		if operation == "syncdir:rrd/ring" {
			lastSyncDirIndex = index
		}

		if index < renameIndex && (operation == "writeat:"+path || operation == "truncate:"+path) {
			t.Errorf("original ring was modified before rename: %q", operation)
		}
	}

	if syncIndex < 0 || renameIndex < 0 || lastSyncDirIndex < 0 || syncIndex >= renameIndex || renameIndex >= lastSyncDirIndex {
		t.Fatalf("widening operations must sync .widen, rename, then sync directory: %v", operations)
	}

	if closeErr := widened.Close(); closeErr != nil {
		t.Fatalf("Close widened ring: %v", closeErr)
	}

	fsys.Crash()

	if got, wantSize := len(fsys.Bytes(path)), int(newSchema.FileSize()); got != wantSize {
		t.Fatalf("file size after crash = %d, want widened size %d", got, wantSize)
	}

	reopened, err := ring.Open(fsys, path, newSchema, false)
	if err != nil {
		t.Fatalf("Open after crash: %v", err)
	}

	defer func() { _ = reopened.Close() }()

	for slot, values := range validWant {
		assertPaddedValues(t, reopened, slot, values)
	}

	if _, ok := reopened.Values(200); ok {
		t.Fatal("corrupt row at slot 200 survived crash reopen")
	}
}

func TestOpenWidensPendingRingWithoutCreate(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/pending/boot.ring"
	oldSchema := legacySystemSchema(ring.KindPending)
	newSchema := widenedSystemSchema(ring.KindPending)
	original, err := ring.Open(fsys, path, oldSchema, true)
	if err != nil {
		t.Fatalf("Open old schema: %v", err)
	}

	if writeErr := original.Write(23, []float32{10, 20, 30}); writeErr != nil {
		t.Fatalf("Write: %v", writeErr)
	}

	if closeErr := original.Close(); closeErr != nil {
		t.Fatalf("Close old schema: %v", closeErr)
	}

	widened, err := ring.Open(fsys, path, newSchema, false)
	if err != nil {
		t.Fatalf("Open pending ring without create: %v", err)
	}

	defer func() { _ = widened.Close() }()

	assertPaddedValues(t, widened, 23, []float32{10, 20, 30})
}

func TestOpenWidenWriteFailureRemovesPartialFile(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	oldSchema := legacySystemSchema(ring.KindHistory)
	newSchema := widenedSystemSchema(ring.KindHistory)
	original, err := ring.Open(fsys, path, oldSchema, true)
	if err != nil {
		t.Fatalf("Open old schema: %v", err)
	}

	if writeErr := original.Write(31, []float32{11, 22, 33}); writeErr != nil {
		t.Fatalf("Write original: %v", writeErr)
	}

	if closeErr := original.Close(); closeErr != nil {
		t.Fatalf("Close original: %v", closeErr)
	}

	originalBytes := fsys.Bytes(path)

	fsys.FailNext("writeat", path+".widen", syscall.ENOSPC)

	if _, err := ring.Open(fsys, path, newSchema, true); !errors.Is(err, ring.ErrIO) {
		t.Fatalf("Open after staged write ENOSPC = %v, want ErrIO", err)
	}

	if fsys.Exists(path + ".widen") {
		t.Fatal("partial widened file remains after write failure")
	}

	if got := fsys.Bytes(path); !bytes.Equal(got, originalBytes) {
		t.Fatal("original ring changed after staged write failure")
	}
}

func TestOpenRemovesStalePartialWidenAfterCrash(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	oldSchema := legacySystemSchema(ring.KindHistory)
	newSchema := widenedSystemSchema(ring.KindHistory)
	original, err := ring.Open(fsys, path, oldSchema, true)
	if err != nil {
		t.Fatalf("Open old schema: %v", err)
	}

	if writeErr := original.Write(31, []float32{11, 22, 33}); writeErr != nil {
		t.Fatalf("Write original: %v", writeErr)
	}

	if syncErr := original.Sync(); syncErr != nil {
		t.Fatalf("Sync original: %v", syncErr)
	}

	if closeErr := original.Close(); closeErr != nil {
		t.Fatalf("Close original: %v", closeErr)
	}

	if syncErr := fsys.SyncDir("rrd"); syncErr != nil {
		t.Fatalf("sync ring parent directory: %v", syncErr)
	}

	if syncErr := fsys.SyncDir("."); syncErr != nil {
		t.Fatalf("sync root directory: %v", syncErr)
	}

	originalBytes := fsys.Bytes(path)
	partial, err := fsys.OpenFile(path+".widen", os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatalf("create partial widened file: %v", err)
	}

	if _, writeErr := partial.WriteAt([]byte("MNDWRING partial"), 0); writeErr != nil {
		t.Fatalf("write partial widened file: %v", writeErr)
	}

	if syncErr := partial.Sync(); syncErr != nil {
		t.Fatalf("sync partial widened file: %v", syncErr)
	}

	if closeErr := partial.Close(); closeErr != nil {
		t.Fatalf("close partial widened file: %v", closeErr)
	}

	if syncErr := fsys.SyncDir("rrd/ring"); syncErr != nil {
		t.Fatalf("sync partial file name for crash setup: %v", syncErr)
	}

	fsys.Crash()

	if !fsys.Exists(path + ".widen") {
		t.Fatal("crash setup lost the partial widened file")
	}

	fsys.FailNext("open", path, syscall.EIO)

	if _, openErr := ring.Open(fsys, path, newSchema, true); !errors.Is(openErr, ring.ErrIO) {
		t.Fatalf("Open after crash cleanup error = %v, want ErrIO", openErr)
	}

	if fsys.Exists(path + ".widen") {
		t.Fatal("stale widened file remains after cleanup")
	}

	if got := fsys.Bytes(path); !bytes.Equal(got, originalBytes) {
		t.Fatal("original ring changed while recovering an interrupted upgrade")
	}

	fsys.Crash()

	if fsys.Exists(path + ".widen") {
		t.Fatal("stale widened file removal was not durable")
	}

	widened, err := ring.Open(fsys, path, newSchema, true)
	if err != nil {
		t.Fatalf("Open after stale-file cleanup: %v", err)
	}

	defer func() { _ = widened.Close() }()

	assertPaddedValues(t, widened, 31, []float32{11, 22, 33})
}

func TestOpenReadOnlyPadsPrefixRowsWithoutChangingFile(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	oldSchema := legacySystemSchema(ring.KindHistory)
	stored, err := ring.Open(fsys, path, oldSchema, true)
	if err != nil {
		t.Fatalf("Open old schema: %v", err)
	}

	if writeErr := stored.Write(45, []float32{13, 24, 35}); writeErr != nil {
		t.Fatalf("Write: %v", writeErr)
	}

	if closeErr := stored.Close(); closeErr != nil {
		t.Fatalf("Close old schema: %v", closeErr)
	}

	before := fsys.Bytes(path)
	readOnly, err := ring.OpenReadOnly(fsys, path, widenedSystemSchema(ring.KindHistory))
	if err != nil {
		t.Fatalf("OpenReadOnly: %v", err)
	}

	defer func() { _ = readOnly.Close() }()

	assertPaddedValues(t, readOnly, 45, []float32{13, 24, 35})

	if got := fsys.Bytes(path); !bytes.Equal(got, before) {
		t.Fatal("read-only prefix open changed file bytes")
	}
}

func TestOpenReadErrorLeavesFileUntouched(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	schema := ring.SystemSchema(ring.KindHistory)

	createRingForTest(t, fsys, path, schema)

	before := fsys.Bytes(path)

	fsys.FailNext("readat", path, syscall.EIO)

	stored, err := ring.Open(fsys, path, schema, true)

	if stored != nil {
		_ = stored.Close()
	}

	if !errors.Is(err, ring.ErrIO) {
		t.Fatalf("Open error = %v, want ErrIO", err)
	}

	if got := fsys.Bytes(path); string(got) != string(before) {
		t.Fatal("file changed after read error")
	}
}

func TestOpenNoCreateNeverRecreates(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	schema := ring.SystemSchema(ring.KindHistory)

	createRingForTest(t, fsys, path, schema)
	corruptFileForTest(t, fsys, path, 0, 0xff)

	before := fsys.Bytes(path)
	var operations []string

	fsys.OnOp(func(op, name string) { operations = append(operations, op+":"+name) })

	stored, err := ring.Open(fsys, path, schema, false)

	if stored != nil {
		_ = stored.Close()
	}

	if !errors.Is(err, ring.ErrInvalidHeader) {
		t.Fatalf("Open error = %v, want ErrInvalidHeader", err)
	}

	if operationIndex(operations, "writeat:"+path) >= 0 || operationIndex(operations, "truncate:"+path) >= 0 {
		t.Fatalf("non-creating open modified file: %v", operations)
	}

	if got := fsys.Bytes(path); string(got) != string(before) {
		t.Fatal("file changed after non-creating open")
	}
}

func TestOpenErrorClasses(t *testing.T) {
	schema := ring.SystemSchema(ring.KindHistory)

	t.Run("missing", func(t *testing.T) {
		_, err := ring.Open(ringtest.NewMemFS(), "missing.ring", schema, false)
		if !errors.Is(err, fs.ErrNotExist) || errors.Is(err, ring.ErrIO) {
			t.Fatalf("Open error = %v, want fs.ErrNotExist without ErrIO", err)
		}
	})

	for _, cause := range []error{syscall.EIO, syscall.EROFS} {
		t.Run(cause.Error(), func(t *testing.T) {
			fsys := ringtest.NewMemFS()
			path := "rrd/ring/system.ring"

			createRingForTest(t, fsys, path, schema)
			fsys.FailNext("open", path, cause)

			_, err := ring.Open(fsys, path, schema, false)
			if !errors.Is(err, ring.ErrIO) {
				t.Fatalf("Open error = %v, want ErrIO", err)
			}
		})
	}
}

func TestWriteFailureKeepsMemoryUnchanged(t *testing.T) {
	fsys := ringtest.NewMemFS()
	path := "rrd/ring/system.ring"
	schema := ring.SystemSchema(ring.KindHistory)
	stored, err := ring.Open(fsys, path, schema, true)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	defer func() { _ = stored.Close() }()

	want := []float32{1, 2, 3, float32(math.NaN()), float32(math.NaN())}

	if err := stored.Write(8, want); err != nil {
		t.Fatalf("initial Write: %v", err)
	}

	fsys.FailNext("writeat", path, syscall.EIO)

	if err := stored.Write(8, []float32{4, 5, 6}); !errors.Is(err, ring.ErrIO) {
		t.Fatalf("failed Write error = %v, want ErrIO", err)
	}

	got, ok := stored.Values(8)

	if !ok || !equalFloats(got, want) {
		t.Fatalf("Values(8) = %v, %v; want %v, true", got, ok, want)
	}
}

func TestWindowDenseWithNaN(t *testing.T) {
	fsys := ringtest.NewMemFS()
	stored, err := ring.Open(fsys, "rrd/ring/system.ring", ring.SystemSchema(ring.KindHistory), true)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	defer func() { _ = stored.Close() }()

	if err := stored.Write(20, []float32{1, 2, 3}); err != nil {
		t.Fatal(err)
	}

	if err := stored.Write(22, []float32{4, 5, 6}); err != nil {
		t.Fatal(err)
	}

	window := stored.Window(20, 4)

	if len(window) != 4 {
		t.Fatalf("Window length = %d, want 4", len(window))
	}

	if !equalFloats(window[0], []float32{1, 2, 3, float32(math.NaN()), float32(math.NaN())}) ||
		!equalFloats(window[2], []float32{4, 5, 6, float32(math.NaN()), float32(math.NaN())}) {
		t.Fatalf("populated rows = %v and %v", window[0], window[2])
	}

	for _, index := range []int{1, 3} {
		if len(window[index]) != 5 {
			t.Fatalf("Window[%d] length = %d, want 5", index, len(window[index]))
		}

		for _, value := range window[index] {
			if !math.IsNaN(float64(value)) {
				t.Errorf("Window[%d] = %v, want all NaN", index, window[index])

				break
			}
		}
	}
}

func TestStaleRowAtSamePositionIsEmpty(t *testing.T) {
	fsys := ringtest.NewMemFS()
	stored, err := ring.Open(fsys, "rrd/ring/system.ring", ring.SystemSchema(ring.KindHistory), true)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	defer func() { _ = stored.Close() }()

	const slot int64 = 20

	if err := stored.Write(slot, []float32{1, 2, 3}); err != nil {
		t.Fatal(err)
	}

	if _, ok := stored.Values(slot + 14400); ok {
		t.Fatal("same-position stale row matched a later slot")
	}

	window := stored.Window(slot+14400, 1)

	for _, value := range window[0] {
		if !math.IsNaN(float64(value)) {
			t.Fatalf("Window stale row = %v, want all NaN", window[0])
		}
	}
}

func TestOpenReadOnlyNeverWrites(t *testing.T) {
	schema := ring.SystemSchema(ring.KindHistory)

	for _, test := range []struct {
		name  string
		setup func(*testing.T, *ringtest.MemFS, string)
	}{
		{name: "missing"},
		{name: "bad header", setup: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			createRingForTest(t, fsys, path, schema)
			corruptFileForTest(t, fsys, path, 0, 0xff)
		}},
		{name: "schema mismatch", setup: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			other := schema
			other.Capacity++

			createRingWithRowForTest(t, fsys, path, other, []float32{1, 2, 3})
		}},
		{name: "renamed value", setup: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			other := schema
			other.Values = append([]ring.ValueSpec(nil), schema.Values...)
			other.Values[0].Name = "load"

			createRingWithRowForTest(t, fsys, path, other, []float32{1, 2, 3})
		}},
		{name: "longer stored values", setup: func(t *testing.T, fsys *ringtest.MemFS, path string) {
			other := extendedSystemSchema(ring.KindHistory)

			createRingWithRowForTest(t, fsys, path, other, []float32{1, 2, 3, 4, 5})
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			fsys := ringtest.NewMemFS()
			path := "rrd/ring/system.ring"

			if test.setup != nil {
				test.setup(t, fsys, path)
			}

			before := fsys.Bytes(path)
			var operations []string

			fsys.OnOp(func(op, name string) { operations = append(operations, op+":"+name) })

			stored, err := ring.OpenReadOnly(fsys, path, schema)
			if err != nil {
				t.Fatalf("OpenReadOnly: %v", err)
			}

			defer func() { _ = stored.Close() }()

			if stored.HasRows() {
				t.Fatal("read-only empty ring unexpectedly has rows")
			}

			for _, operation := range operations {
				if operation != "open:"+path && operation != "readat:"+path && operation != "close:"+path {
					t.Fatalf("read-only open performed %q", operation)
				}
			}

			if test.name == "missing" && len(operations) != 1 {
				t.Fatalf("missing read-only open operations = %v, want only open", operations)
			}

			if test.name != "missing" && len(operations) == 0 {
				t.Fatal("existing file was not read")
			}

			if got := fsys.Bytes(path); string(got) != string(before) {
				t.Fatal("read-only open changed file")
			}

			if err := stored.Write(1, []float32{1, 2, 3}); err == nil {
				t.Fatal("Write on read-only ring succeeded")
			}
		})
	}
}

func createRingForTest(t *testing.T, fsys *ringtest.MemFS, path string, schema ring.Schema) {
	t.Helper()

	stored, err := ring.Open(fsys, path, schema, true)
	if err != nil {
		t.Fatalf("create ring: %v", err)
	}

	if err := stored.Close(); err != nil {
		t.Fatalf("close created ring: %v", err)
	}
}

func createRingWithRowForTest(t *testing.T, fsys *ringtest.MemFS, path string, schema ring.Schema, values []float32) {
	t.Helper()

	stored, err := ring.Open(fsys, path, schema, true)
	if err != nil {
		t.Fatalf("create ring with row: %v", err)
	}

	if err := stored.Write(7, values); err != nil {
		t.Fatalf("write ring row: %v", err)
	}

	if err := stored.Sync(); err != nil {
		t.Fatalf("sync ring row: %v", err)
	}

	if err := stored.Close(); err != nil {
		t.Fatalf("close ring with row: %v", err)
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

func widenedSystemSchema(kind ring.Kind) ring.Schema {
	schema := legacySystemSchema(kind)
	schema.Values = append(schema.Values,
		ring.ValueSpec{Name: "wifi24", Unit: "millicelsius"},
		ring.ValueSpec{Name: "wifi5", Unit: "millicelsius"},
	)

	return schema
}

func extendedSystemSchema(kind ring.Kind) ring.Schema {
	schema := ring.SystemSchema(kind)
	schema.Values = append(schema.Values, ring.ValueSpec{Name: "fan", Unit: "rpm"})

	return schema
}

func assertPaddedValues(t *testing.T, stored *ring.Ring, slot int64, want []float32) {
	t.Helper()

	got, ok := stored.Values(slot)

	if !ok || len(got) != len(want)+2 || !equalFloats(got[:len(want)], want) || !math.IsNaN(float64(got[len(want)])) || !math.IsNaN(float64(got[len(want)+1])) {
		t.Fatalf("Values(%d) = %v, %v; want %v and two unknown values", slot, got, ok, want)
	}
}

func corruptFileForTest(t *testing.T, fsys *ringtest.MemFS, path string, offset int64, value byte) {
	t.Helper()

	file, err := fsys.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		t.Fatalf("open file to corrupt: %v", err)
	}

	if _, err := file.WriteAt([]byte{value}, offset); err != nil {
		t.Fatalf("corrupt file: %v", err)
	}

	if err := file.Close(); err != nil {
		t.Fatalf("close corrupted file: %v", err)
	}
}

func operationIndex(operations []string, want string) int {
	for index, operation := range operations {
		if operation == want {
			return index
		}
	}

	return -1
}

func equalFloats(left, right []float32) bool {
	if len(left) != len(right) {
		return false
	}

	for index := range left {
		if math.IsNaN(float64(left[index])) && math.IsNaN(float64(right[index])) {
			continue
		}

		if left[index] != right[index] {
			return false
		}
	}

	return true
}
