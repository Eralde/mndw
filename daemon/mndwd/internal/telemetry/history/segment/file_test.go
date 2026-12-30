package segment

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"testing"
)

func closeSegment(t *testing.T, segment *Segment) {
	t.Helper()

	if err := segment.Close(); err != nil {
		t.Errorf("close segment: %v", err)
	}
}

func TestTornTailAtEveryByteOffsetRecoversFullBlocks(t *testing.T) {
	header := gaugeHeader()
	headerBytes, err := EncodeHeader(header)
	if err != nil {
		t.Fatal(err)
	}

	firstBlock, err := EncodeBlock(header, gaugeBlock(10))
	if err != nil {
		t.Fatal(err)
	}

	secondBlock, err := EncodeBlock(header, gaugeBlock(20))
	if err != nil {
		t.Fatal(err)
	}

	tornBlock, err := EncodeBlock(header, gaugeBlock(30))
	if err != nil {
		t.Fatal(err)
	}

	base := append(append([]byte(nil), headerBytes...), firstBlock...)
	base = append(base, secondBlock...)
	baseSize := int64(len(base))

	for offset := 0; offset < len(tornBlock); offset++ {
		t.Run(strconv.Itoa(offset), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "history.seg")
			contents := append(append([]byte(nil), base...), tornBlock[:offset]...)

			if err := os.WriteFile(path, contents, 0o600); err != nil {
				t.Fatal(err)
			}

			segment, err := Open(path)
			if err != nil {
				t.Fatal(err)
			}

			defer closeSegment(t, segment)

			if got := len(collectBlocks(t, segment)); got != 2 {
				t.Fatalf("recovered block count = %d, want 2", got)
			}

			recovery := segment.Recovery()

			if offset == 0 {
				if recovery.Truncated {
					t.Fatal("empty tail reported as truncated")
				}
			} else if !recovery.Truncated || recovery.TruncatedAt != baseSize {
				t.Fatalf("recovery = %#v, want truncation at %d", recovery, baseSize)
			}

			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}

			if info.Size() != baseSize {
				t.Fatalf("repaired file size = %d, want %d", info.Size(), baseSize)
			}
		})
	}
}

func TestBadMiddleBlockIsSkippedWhenNextBlockStartsAtDeclaredEnd(t *testing.T) {
	header := gaugeHeader()
	first, err := EncodeBlock(header, gaugeBlock(10))
	if err != nil {
		t.Fatal(err)
	}

	middle, err := EncodeBlock(header, gaugeBlock(20))
	if err != nil {
		t.Fatal(err)
	}

	last, err := EncodeBlock(header, gaugeBlock(30))
	if err != nil {
		t.Fatal(err)
	}

	middle[len(middle)-1] ^= 0xff
	path := writeSegmentBytes(t, header, first, middle, last)

	segment, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	wantBadOffset := int64(HeaderSize + len(first))
	recovery := segment.Recovery()

	if recovery.Truncated || !reflect.DeepEqual(recovery.SkippedBlockOffsets, []int64{wantBadOffset}) {
		t.Fatalf("recovery = %#v, want skip at %d", recovery, wantBadOffset)
	}

	rows := collectRows(t, segment)

	if len(rows) != 2 || rows[0].Gauge[0].Last != 10 || rows[1].Gauge[0].Last != 30 {
		t.Fatalf("rows after skip = %#v, want first and last blocks", rows)
	}
}

func TestBadFinalBlockIsTruncated(t *testing.T) {
	header := gaugeHeader()
	first, err := EncodeBlock(header, gaugeBlock(10))
	if err != nil {
		t.Fatal(err)
	}

	bad, err := EncodeBlock(header, gaugeBlock(20))
	if err != nil {
		t.Fatal(err)
	}

	bad[len(bad)-1] ^= 0xff
	path := writeSegmentBytes(t, header, first, bad)

	segment, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	wantOffset := int64(HeaderSize + len(first))

	if recovery := segment.Recovery(); !recovery.Truncated || recovery.TruncatedAt != wantOffset {
		t.Fatalf("recovery = %#v, want truncation at %d", recovery, wantOffset)
	}

	if got := len(collectBlocks(t, segment)); got != 1 {
		t.Fatalf("recovered block count = %d, want 1", got)
	}
}

func TestBadMiddleBlockIsTruncatedWhenDeclaredEndDoesNotStartBlock(t *testing.T) {
	header := gaugeHeader()
	first, err := EncodeBlock(header, gaugeBlock(10))
	if err != nil {
		t.Fatal(err)
	}

	middle, err := EncodeBlock(header, gaugeBlock(20))
	if err != nil {
		t.Fatal(err)
	}

	last, err := EncodeBlock(header, gaugeBlock(30))
	if err != nil {
		t.Fatal(err)
	}

	declaredPayloadLength := len(middle) - BlockHeaderSize + 1
	middle[4] = byte(declaredPayloadLength)
	middle[5] = byte(declaredPayloadLength >> 8)
	middle[6] = byte(declaredPayloadLength >> 16)
	middle[7] = byte(declaredPayloadLength >> 24)
	path := writeSegmentBytes(t, header, first, middle, last)

	segment, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	wantOffset := int64(HeaderSize + len(first))

	if recovery := segment.Recovery(); !recovery.Truncated || recovery.TruncatedAt != wantOffset {
		t.Fatalf("recovery = %#v, want truncation at %d", recovery, wantOffset)
	}

	if blocks := collectBlocks(t, segment); len(blocks) != 1 || blocks[0].Rows[0].Gauge[0].Last != 10 {
		t.Fatalf("blocks after middle truncation = %#v, want first block only", blocks)
	}
}

func TestOpenReadOnlyReportsButDoesNotRepairTornTail(t *testing.T) {
	header := gaugeHeader()
	validBlock, validErr := EncodeBlock(header, gaugeBlock(10))

	if validErr != nil {
		t.Fatal(validErr)
	}

	tornBlock, tornErr := EncodeBlock(header, gaugeBlock(20))

	if tornErr != nil {
		t.Fatal(tornErr)
	}

	path := writeSegmentBytes(t, header, validBlock, tornBlock[:BlockHeaderSize+2])
	before, statErr := os.Stat(path)

	if statErr != nil {
		t.Fatal(statErr)
	}

	segment, openErr := OpenReadOnly(path)

	if openErr != nil {
		t.Fatal(openErr)
	}

	if recovery := segment.Recovery(); !recovery.Truncated {
		t.Fatalf("recovery = %#v, want torn-tail report", recovery)
	}

	if err := segment.Append(gaugeBlock(30)); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("Append() error = %v, want ErrReadOnly", err)
	}

	if err := segment.Sync(); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("Sync() error = %v, want ErrReadOnly", err)
	}

	if err := segment.Close(); err != nil {
		t.Fatal(err)
	}

	after, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	if after.Size() != before.Size() {
		t.Fatalf("read-only open changed size from %d to %d", before.Size(), after.Size())
	}
}

func TestBadHeaderMovesFileToDamagedPath(t *testing.T) {
	headerBytes, encodeErr := EncodeHeader(gaugeHeader())

	if encodeErr != nil {
		t.Fatal(encodeErr)
	}

	headerBytes[0] ^= 0xff
	path := filepath.Join(t.TempDir(), "history.seg")

	if err := os.WriteFile(path, headerBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := Open(path); !errors.Is(err, ErrDamaged) {
		t.Fatalf("Open() error = %v, want ErrDamaged", err)
	}

	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("original path stat error = %v, want not-exist", err)
	}

	if _, err := os.Stat(path + ".damaged"); err != nil {
		t.Fatalf("damaged file missing: %v", err)
	}
}

func TestNewerFormatVersionIsPreserved(t *testing.T) {
	headerBytes, headerErr := EncodeHeader(gaugeHeader())

	if headerErr != nil {
		t.Fatal(headerErr)
	}

	headerBytes[8] = byte(formatVersion + 1)
	headerBytes[9] = 0
	path := filepath.Join(t.TempDir(), "history.seg")

	if err := os.WriteFile(path, headerBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := Open(path); !errors.Is(err, ErrNewerVersion) || errors.Is(err, ErrInvalidHeader) {
		t.Fatalf("Open() error = %v, want distinct ErrNewerVersion", err)
	}

	if _, err := OpenReadOnly(path); !errors.Is(err, ErrNewerVersion) {
		t.Fatalf("OpenReadOnly() error = %v, want ErrNewerVersion", err)
	}

	if _, err := DecodeHeader(headerBytes); !errors.Is(err, ErrNewerVersion) {
		t.Fatalf("DecodeHeader() error = %v, want ErrNewerVersion", err)
	}

	if _, err := os.Stat(path); err != nil {
		t.Fatalf("newer-version file was moved: %v", err)
	}

	if _, err := os.Stat(path + ".damaged"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("damaged aside was created: %v", err)
	}

	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(after, headerBytes) {
		t.Fatal("newer-version file changed during open")
	}
}

func TestSecondBadHeaderUsesAnotherDamagedPath(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history.seg")
	badHeader, err := EncodeHeader(gaugeHeader())
	if err != nil {
		t.Fatal(err)
	}

	badHeader[0] ^= 0xff

	if err := os.WriteFile(path, badHeader, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(path+".damaged", []byte("previous damage"), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := Open(path); !errors.Is(err, ErrDamaged) {
		t.Fatalf("Open() error = %v, want ErrDamaged", err)
	}

	if _, err := os.Stat(path + ".1.damaged"); err != nil {
		t.Fatalf("second damaged file missing: %v", err)
	}
}

func TestReadErrorDoesNotRenameOrTruncateFile(t *testing.T) {
	header := gaugeHeader()
	first, err := EncodeBlock(header, gaugeBlock(10))
	if err != nil {
		t.Fatal(err)
	}

	middle, err := EncodeBlock(header, gaugeBlock(20))
	if err != nil {
		t.Fatal(err)
	}

	last, err := EncodeBlock(header, gaugeBlock(30))
	if err != nil {
		t.Fatal(err)
	}

	middle[len(middle)-1] ^= 0xff

	path := writeSegmentBytes(t, header, first, middle, last)
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	readErr := errors.New("injected EIO")
	probeFile, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}

	probeReader := &nthErrorReaderAt{ReaderAt: probeFile, err: readErr}
	probe, err := openFile(path, probeFile, probeReader, false)
	if err != nil {
		t.Fatal(err)
	}

	if recovery := probe.Recovery(); recovery.Truncated || len(recovery.SkippedBlockOffsets) != 1 {
		t.Fatalf("probe recovery = %#v, want middle-block skip", recovery)
	}

	if err := probe.Close(); err != nil {
		t.Fatal(err)
	}

	readCount := probeReader.calls

	if readCount < 9 {
		t.Fatalf("successful recovery used %d ReadAt calls, want header, block, and lookahead reads", readCount)
	}

	for failAt := 1; failAt <= readCount; failAt++ {
		file, openErr := os.OpenFile(path, os.O_RDWR, 0)

		if openErr != nil {
			t.Fatal(openErr)
		}

		reader := &nthErrorReaderAt{ReaderAt: file, failAt: failAt, err: readErr}

		if _, err := openFile(path, file, reader, false); !errors.Is(err, readErr) {
			t.Fatalf("openFile() error = %v, want injected error unchanged", err)
		}

		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}

		if info.Size() != before.Size() {
			t.Fatalf("ReadAt call %d changed file size from %d to %d", failAt, before.Size(), info.Size())
		}

		if _, err := os.Stat(path + ".damaged"); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("ReadAt call %d damaged path stat error = %v, want not-exist", failAt, err)
		}
	}
}

func TestDictionaryIsPerSegmentAndUnknownKeysAreSkipped(t *testing.T) {
	header := Header{
		Kind: KindCounter, StepSeconds: 300, PluginID: "traffic", SeriesID: "clients",
		Fields: []Field{{Name: "rx", Unit: "bytes"}},
	}
	paths := []string{filepath.Join(t.TempDir(), "first.seg"), filepath.Join(t.TempDir(), "second.seg")}
	wantKeys := []string{"aa:bb", "cc:dd"}

	for index, path := range paths {
		segment, err := Create(path, header)
		if err != nil {
			t.Fatal(err)
		}

		if err := segment.Append(Block{
			Keys:      []DictionaryEntry{{Index: 1, Key: wantKeys[index]}},
			Baselines: []CounterBaseline{{KeyIndex: 1, Values: []uint64{uint64(index + 100)}}},
			Rows: []Row{
				{KeyIndex: 1, CounterSums: []uint64{uint64(index + 1)}},
				{KeyIndex: 2, CounterSums: []uint64{99}},
			},
		}); err != nil {
			t.Fatal(err)
		}

		latestBaseline := Block{Baselines: []CounterBaseline{{KeyIndex: 1, Values: []uint64{uint64(index + 200)}}}}

		if err := segment.Append(latestBaseline); err != nil {
			t.Fatal(err)
		}

		if err := segment.Sync(); err != nil {
			t.Fatal(err)
		}

		if err := segment.Close(); err != nil {
			t.Fatal(err)
		}
	}

	for index, path := range paths {
		segment, err := Open(path)
		if err != nil {
			t.Fatal(err)
		}

		if got, ok := segment.Key(1); !ok || got != wantKeys[index] {
			t.Errorf("segment %d key = %q, %t; want %q", index, got, ok, wantKeys[index])
		}

		if got, ok := segment.KeyIndex(wantKeys[index]); !ok || got != 1 {
			t.Errorf("segment %d key index = %d, %t; want 1", index, got, ok)
		}

		if got, ok := segment.NextKeyIndex(); !ok || got != 2 {
			t.Errorf("segment %d next key index = %d, %t; want 2", index, got, ok)
		}

		if got, ok := segment.Baseline(1); !ok || !reflect.DeepEqual(got, []uint64{uint64(index + 200)}) {
			t.Errorf("segment %d baseline = %v, %t; want latest baseline", index, got, ok)
		}

		if rows := collectRows(t, segment); len(rows) != 1 || rows[0].CounterSums[0] != uint64(index+1) {
			t.Errorf("segment %d rows = %#v; want its known key only", index, rows)
		}

		if err := segment.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestRecoveryRejectsDictionaryIndexReassignment(t *testing.T) {
	header := Header{
		Kind: KindCounter, StepSeconds: 300, PluginID: "traffic", SeriesID: "clients",
		Fields: []Field{{Name: "rx", Unit: "bytes"}},
	}
	first, err := EncodeBlock(header, Block{
		Keys: []DictionaryEntry{{Index: 1, Key: "aa:bb"}},
		Rows: []Row{{KeyIndex: 1, CounterSums: []uint64{10}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	second, err := EncodeBlock(header, Block{
		Keys: []DictionaryEntry{{Index: 1, Key: "cc:dd"}},
		Rows: []Row{{KeyIndex: 1, CounterSums: []uint64{20}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	third, err := EncodeBlock(header, Block{Rows: []Row{{KeyIndex: 1, CounterSums: []uint64{30}}}})
	if err != nil {
		t.Fatal(err)
	}

	path := writeSegmentBytes(t, header, first, second, third)
	headerBytes, err := EncodeHeader(header)
	if err != nil {
		t.Fatal(err)
	}

	segment, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	badOffset := int64(len(headerBytes) + len(first))

	recovery := segment.Recovery()

	if recovery.Truncated || !reflect.DeepEqual(recovery.SkippedBlockOffsets, []int64{badOffset}) {
		t.Fatalf("recovery = %#v, want skip at %d", recovery, badOffset)
	}

	if got, ok := segment.Key(1); !ok || got != "aa:bb" {
		t.Fatalf("key after recovery = %q, %t; want aa:bb", got, ok)
	}

	if _, ok := segment.KeyIndex("cc:dd"); ok {
		t.Fatal("skipped dictionary entry became visible")
	}

	blocks := collectBlocks(t, segment)

	if len(blocks) != 2 || len(blocks[0].Rows) != 1 || len(blocks[1].Rows) != 1 || blocks[1].Rows[0].CounterSums[0] != 30 {
		t.Fatalf("streamed blocks = %#v, want first and third blocks", blocks)
	}

	if err := segment.Append(Block{Keys: []DictionaryEntry{{Index: 1, Key: "dd:ee"}}}); !errors.Is(err, ErrInvalidBlock) {
		t.Fatalf("Append(reassigned index) error = %v, want ErrInvalidBlock", err)
	}
}

func TestRecoveryDropsBaselinesForUnknownKeyIndexes(t *testing.T) {
	header := Header{
		Kind: KindCounter, StepSeconds: 300, PluginID: "traffic", SeriesID: "clients",
		Fields: []Field{{Name: "rx", Unit: "bytes"}},
	}
	first, err := EncodeBlock(header, Block{
		Keys:      []DictionaryEntry{{Index: 1, Key: "aa:bb"}},
		Baselines: []CounterBaseline{{KeyIndex: 1, Values: []uint64{100}}},
		Rows:      []Row{{KeyIndex: 1, CounterSums: []uint64{10}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	bad, err := EncodeBlock(header, Block{
		Keys:      []DictionaryEntry{{Index: 2, Key: "bb:cc"}},
		Baselines: []CounterBaseline{{KeyIndex: 2, Values: []uint64{800}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	last, err := EncodeBlock(header, Block{
		Baselines: []CounterBaseline{{KeyIndex: 2, Values: []uint64{900}}},
		Rows:      []Row{{KeyIndex: 2, CounterSums: []uint64{20}}},
	})
	if err != nil {
		t.Fatal(err)
	}

	bad[len(bad)-1] ^= 0xff
	path := writeSegmentBytes(t, header, first, bad, last)

	segment, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	if _, ok := segment.Key(2); ok {
		t.Fatal("key from skipped block became visible")
	}

	if got, ok := segment.NextKeyIndex(); !ok || got != 2 {
		t.Fatalf("next key index = %d, %t; want 2", got, ok)
	}

	if got, ok := segment.Baseline(2); ok {
		t.Fatalf("baseline for unknown key index = %v, want absent", got)
	}

	if got, ok := segment.Baseline(1); !ok || !reflect.DeepEqual(got, []uint64{100}) {
		t.Fatalf("baseline for known key index = %v, %t; want [100]", got, ok)
	}
}

func TestFailedPartialAppendRollsBackAndLaterAppendSurvivesReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history.seg")
	segment, createErr := Create(path, gaugeHeader())

	if createErr != nil {
		t.Fatal(createErr)
	}

	if err := segment.Append(gaugeBlock(10)); err != nil {
		t.Fatal(err)
	}

	writeErr := errors.New("injected EIO")
	segment.file = &partialWriteFile{segmentFile: segment.file, writeErr: writeErr}

	if err := segment.Append(gaugeBlock(20)); !errors.Is(err, writeErr) {
		t.Fatalf("failed append error = %v, want injected EIO", err)
	}

	if err := segment.Append(gaugeBlock(30)); err != nil {
		t.Fatalf("append after rollback: %v", err)
	}

	if err := segment.Sync(); err != nil {
		t.Fatal(err)
	}

	if err := segment.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, reopened)

	rows := collectRows(t, reopened)

	if len(rows) != 2 || rows[0].Gauge[0].Last != 10 || rows[1].Gauge[0].Last != 30 {
		t.Fatalf("rows after reopen = %#v, want 10 and 30", rows)
	}
}

func TestFailedRollbackPreventsFurtherAppends(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history.seg")
	segment, err := Create(path, gaugeHeader())
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	segment.file = &partialWriteFile{
		segmentFile: segment.file,
		writeErr:    errors.New("injected EIO"),
		truncateErr: errors.New("injected truncate failure"),
	}

	if err := segment.Append(gaugeBlock(10)); !errors.Is(err, ErrFailed) {
		t.Fatalf("failed append error = %v, want ErrFailed", err)
	}

	if err := segment.Append(gaugeBlock(20)); !errors.Is(err, ErrFailed) {
		t.Fatalf("append after failed rollback error = %v, want ErrFailed", err)
	}
}

func TestSyncFailureMarksSegmentFailed(t *testing.T) {
	segment, err := Create(filepath.Join(t.TempDir(), "history.seg"), gaugeHeader())
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	syncErr := errors.New("injected sync failure")
	segment.file = &syncFailFile{segmentFile: segment.file, syncErr: syncErr}

	if err := segment.Sync(); !errors.Is(err, ErrFailed) || !errors.Is(err, syncErr) {
		t.Fatalf("Sync() error = %v, want ErrFailed wrapping injected failure", err)
	}

	if err := segment.Append(gaugeBlock(10)); !errors.Is(err, ErrFailed) {
		t.Fatalf("Append() after failed Sync = %v, want ErrFailed", err)
	}

	if err := segment.Sync(); !errors.Is(err, ErrFailed) {
		t.Fatalf("Sync() after failed Sync = %v, want ErrFailed", err)
	}
}

func TestCreateRemovesStaleTemporaryFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "history.seg")

	if err := os.WriteFile(path+".tmp", []byte("partial"), 0o600); err != nil {
		t.Fatal(err)
	}

	segment, err := Create(path, gaugeHeader())
	if err != nil {
		t.Fatal(err)
	}

	defer closeSegment(t, segment)

	if _, err := os.Stat(path + ".tmp"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("temporary file stat error = %v, want not-exist", err)
	}
}

func gaugeHeader() Header {
	return Header{
		Kind:        KindGauge,
		StepSeconds: 60,
		PluginID:    "connection",
		SeriesID:    "health",
		Fields:      []Field{{Name: "up", Unit: "bool"}},
	}
}

func gaugeBlock(last float32) Block {
	return Block{Rows: []Row{{Gauge: []GaugeValue{{Average: last, Minimum: last, Maximum: last, Last: last, Count: 1}}}}}
}

func collectBlocks(t *testing.T, segment *Segment) []Block {
	t.Helper()

	blocks := make([]Block, 0)

	if err := segment.ForEachBlock(func(_ int64, block Block) error {
		blocks = append(blocks, block)

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	return blocks
}

func collectRows(t *testing.T, segment *Segment) []Row {
	t.Helper()

	rows := make([]Row, 0)

	if err := segment.ForEachBlock(func(_ int64, block Block) error {
		rows = append(rows, block.Rows...)

		return nil
	}); err != nil {
		t.Fatal(err)
	}

	return rows
}

type nthErrorReaderAt struct {
	io.ReaderAt
	calls  int
	failAt int
	err    error
}

func (reader *nthErrorReaderAt) ReadAt(data []byte, offset int64) (int, error) {
	reader.calls++

	if reader.calls == reader.failAt {
		return 0, reader.err
	}

	return reader.ReaderAt.ReadAt(data, offset)
}

type syncFailFile struct {
	segmentFile
	syncErr error
}

func (file *syncFailFile) Sync() error {
	return file.syncErr
}

type partialWriteFile struct {
	segmentFile
	writeErr    error
	truncateErr error
}

func (file *partialWriteFile) WriteAt(data []byte, offset int64) (int, error) {
	if file.writeErr != nil {
		err := file.writeErr
		file.writeErr = nil
		written, writeErr := file.segmentFile.WriteAt(data[:len(data)/2], offset)

		if writeErr != nil {
			return written, writeErr
		}

		return written, err
	}

	return file.segmentFile.WriteAt(data, offset)
}

func (file *partialWriteFile) Truncate(size int64) error {
	if file.truncateErr != nil {
		return file.truncateErr
	}

	return file.segmentFile.Truncate(size)
}

func writeSegmentBytes(t *testing.T, header Header, blocks ...[]byte) string {
	t.Helper()

	headerBytes, err := EncodeHeader(header)
	if err != nil {
		t.Fatal(err)
	}

	contents := append([]byte(nil), headerBytes...)

	for _, block := range blocks {
		contents = append(contents, block...)
	}

	path := filepath.Join(t.TempDir(), "history.seg")

	if err := os.WriteFile(path, contents, 0o600); err != nil {
		t.Fatal(err)
	}

	return path
}
