package segment

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"hash/crc32"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func TestHeaderRoundTripPerKind(t *testing.T) {
	tests := []struct {
		name   string
		header Header
	}{
		{
			name: "gauge",
			header: Header{
				Kind:           KindGauge,
				StepSeconds:    60,
				SegmentStartMS: 1_798_000_000_000,
				PluginID:       "ping-widget",
				SeriesID:       "connection",
				Fields:         []Field{{Name: "up", Unit: "bool"}, {Name: "rtt", Unit: "ms"}},
			},
		},
		{
			name: "counter",
			header: Header{
				Kind:           KindCounter,
				StepSeconds:    300,
				SegmentStartMS: 1_798_000_000_000,
				PluginID:       "traffic",
				SeriesID:       "clients",
				Fields:         []Field{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
			},
		},
		{
			name: "event",
			header: Header{
				Kind:           KindEvent,
				SegmentStartMS: 1_798_000_000_000,
				PluginID:       "connection",
				SeriesID:       "outages",
				EventTypes:     []string{"down", "up"},
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := EncodeHeader(test.header)
			if err != nil {
				t.Fatal(err)
			}

			if len(encoded) < HeaderSize || len(encoded)%HeaderSize != 0 {
				t.Fatalf("encoded header size = %d, want a multiple of %d", len(encoded), HeaderSize)
			}

			if got := binary.LittleEndian.Uint32(encoded[10:14]); got != uint32(len(encoded)) {
				t.Fatalf("encoded header length = %d, want %d", got, len(encoded))
			}

			got, err := DecodeHeader(encoded)
			if err != nil {
				t.Fatal(err)
			}

			if !reflect.DeepEqual(got, test.header) {
				t.Fatalf("decoded header = %#v, want %#v", got, test.header)
			}
		})
	}
}

func TestHeaderRoundTripWithOptionalEmptyUnit(t *testing.T) {
	want := Header{
		Kind: KindGauge, StepSeconds: 60, PluginID: "probe", SeriesID: "health",
		Fields: []Field{{Name: "up"}},
	}

	encoded, err := EncodeHeader(want)
	if err != nil {
		t.Fatal(err)
	}

	got, err := DecodeHeader(encoded)
	if err != nil {
		t.Fatal(err)
	}

	if !reflect.DeepEqual(got, want) {
		t.Fatalf("decoded header = %#v, want %#v", got, want)
	}
}

func TestHeaderRoundTripAtManifestMaximumForEachKind(t *testing.T) {
	fields := make([]Field, 8)

	for index := range fields {
		prefix := strconv.Itoa(index)
		fields[index] = Field{Name: prefix + strings.Repeat("n", 32-len(prefix)), Unit: strings.Repeat("😀", 16)}
	}

	eventTypes := make([]string, 32)

	for index := range eventTypes {
		prefix := strconv.Itoa(index)
		eventTypes[index] = prefix + strings.Repeat("t", 32-len(prefix))
	}

	tests := []struct {
		name   string
		header Header
	}{
		{
			name: "gauge",
			header: Header{
				Kind: KindGauge, StepSeconds: 60, PluginID: strings.Repeat("p", 60),
				SeriesID: strings.Repeat("s", 32), Fields: fields,
			},
		},
		{
			name: "counter",
			header: Header{
				Kind: KindCounter, StepSeconds: 300, PluginID: strings.Repeat("p", 60),
				SeriesID: strings.Repeat("s", 32), Fields: fields,
			},
		},
		{
			name: "event",
			header: Header{
				Kind: KindEvent, PluginID: strings.Repeat("p", 60),
				SeriesID: strings.Repeat("s", 32), EventTypes: eventTypes,
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := EncodeHeader(test.header)
			if err != nil {
				t.Fatal(err)
			}

			if len(encoded) <= HeaderSize {
				t.Fatalf("maximum header size = %d, want multiple blocks", len(encoded))
			}

			got, err := DecodeHeader(encoded)
			if err != nil {
				t.Fatal(err)
			}

			if !reflect.DeepEqual(got, test.header) {
				t.Fatalf("decoded header differs from maximum manifest header")
			}
		})
	}
}

func TestBlockRoundTripPerKind(t *testing.T) {
	tests := []struct {
		name   string
		header Header
		block  Block
	}{
		{
			name: "gauge",
			header: Header{
				Kind:        KindGauge,
				StepSeconds: 60,
				PluginID:    "ping-widget",
				SeriesID:    "connection",
				Fields:      []Field{{Name: "up", Unit: "bool"}, {Name: "rtt", Unit: "ms"}},
			},
			block: Block{
				Keys: []DictionaryEntry{{Index: 1, Key: "client:1"}},
				Rows: []Row{{
					Seconds:  120,
					KeyIndex: 1,
					Gauge: []GaugeValue{
						{Average: 0.5, Minimum: 0, Maximum: 1, Last: 1, Count: 3},
						{Average: 17.5, Minimum: 12, Maximum: 22, Last: 18, Count: 2},
					},
				}},
			},
		},
		{
			name: "counter",
			header: Header{
				Kind:        KindCounter,
				StepSeconds: 300,
				PluginID:    "traffic",
				SeriesID:    "clients",
				Fields:      []Field{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
			},
			block: Block{
				Keys:      []DictionaryEntry{{Index: 1, Key: "aa:bb"}},
				Baselines: []CounterBaseline{{KeyIndex: 1, Values: []uint64{900, 600}}},
				Rows:      []Row{{Seconds: 300, KeyIndex: 1, Count: 2, Reset: true, CounterSums: []uint64{30, 40}}},
			},
		},
		{
			name: "event",
			header: Header{
				Kind:           KindEvent,
				PluginID:       "connection",
				SeriesID:       "outages",
				SegmentStartMS: 1_798_000_000_000,
				EventTypes:     []string{"down", "up", "latency"},
			},
			block: Block{Rows: []Row{{
				KeyIndex: 1,
				Event:    &Event{TimeMS: 1_798_000_001_234, Type: 2, Value: 87.5, HasValue: true},
			}}},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			encoded, err := EncodeBlock(test.header, test.block)
			if err != nil {
				t.Fatal(err)
			}

			got, err := DecodeBlock(test.header, encoded)
			if err != nil {
				t.Fatal(err)
			}

			if !reflect.DeepEqual(got, test.block) {
				t.Fatalf("decoded block = %#v, want %#v", got, test.block)
			}
		})
	}
}

func TestRowPayloadSizesMatchPlan(t *testing.T) {
	tests := []struct {
		name   string
		header Header
		row    Row
		want   int
	}{
		{
			name: "gauge with two fields",
			header: Header{
				Kind: KindGauge, StepSeconds: 60, PluginID: "p", SeriesID: "s",
				Fields: []Field{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
			},
			row:  Row{Gauge: []GaugeValue{{}, {}}},
			want: 42,
		},
		{
			name: "counter with two fields",
			header: Header{
				Kind: KindCounter, StepSeconds: 300, PluginID: "p", SeriesID: "s",
				Fields: []Field{{Name: "rx", Unit: "bytes"}, {Name: "tx", Unit: "bytes"}},
			},
			row:  Row{CounterSums: []uint64{0, 0}},
			want: 25,
		},
		{
			name:   "event",
			header: Header{Kind: KindEvent, PluginID: "p", SeriesID: "s", EventTypes: []string{"sample"}},
			row:    Row{Event: &Event{}},
			want:   20,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			twoRows, err := EncodeBlock(test.header, Block{Rows: []Row{test.row, test.row}})
			if err != nil {
				t.Fatal(err)
			}

			threeRows, err := EncodeBlock(test.header, Block{Rows: []Row{test.row, test.row, test.row}})
			if err != nil {
				t.Fatal(err)
			}

			if got := len(threeRows) - len(twoRows); got != test.want {
				t.Fatalf("bytes added per row = %d, want %d", got, test.want)
			}
		})
	}
}

func TestDecodeHeaderRejectsCorruption(t *testing.T) {
	valid, err := EncodeHeader(Header{
		Kind: KindGauge, StepSeconds: 60, PluginID: "p", SeriesID: "s",
		Fields: []Field{{Name: "up", Unit: "bool"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	tests := []struct {
		name   string
		mutate func([]byte)
	}{
		{name: "magic", mutate: func(header []byte) { header[0] ^= 0xff }},
		{name: "crc", mutate: func(header []byte) { header[len(header)-4] ^= 0xff }},
		{name: "version", mutate: func(header []byte) { binary.LittleEndian.PutUint16(header[8:10], 0) }},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			corrupt := append([]byte(nil), valid...)

			test.mutate(corrupt)

			if _, err := DecodeHeader(corrupt); !errors.Is(err, ErrInvalidHeader) {
				t.Fatalf("DecodeHeader(corrupt) error = %v, want ErrInvalidHeader", err)
			}
		})
	}
}

func TestHeaderRejectsDuplicateFieldNames(t *testing.T) {
	header := Header{
		Kind:        KindGauge,
		StepSeconds: 60,
		PluginID:    "p",
		SeriesID:    "s",
		Fields:      []Field{{Name: "rx", Unit: "bytes"}, {Name: "rx", Unit: "bytes"}},
	}

	if _, err := EncodeHeader(header); !errors.Is(err, ErrInvalidHeader) {
		t.Fatalf("EncodeHeader(duplicate fields) error = %v, want ErrInvalidHeader", err)
	}
}

func TestDecodeBlockRejectsCRCAndInvalidFlags(t *testing.T) {
	header := Header{
		Kind: KindCounter, StepSeconds: 300, PluginID: "p", SeriesID: "s",
		Fields: []Field{{Name: "rx", Unit: "bytes"}},
	}
	valid, err := EncodeBlock(header, Block{Rows: []Row{{CounterSums: []uint64{2}}}})
	if err != nil {
		t.Fatal(err)
	}

	badCRC := append([]byte(nil), valid...)
	badCRC[len(badCRC)-1] ^= 0xff

	if _, err := DecodeBlock(header, badCRC); !errors.Is(err, ErrInvalidBlock) {
		t.Fatalf("DecodeBlock(bad CRC) error = %v, want ErrInvalidBlock", err)
	}

	badFlags := append([]byte(nil), valid...)
	badFlags[BlockHeaderSize+4+8] = 2
	crc := crc32ForBlockPayload(badFlags)

	binary.LittleEndian.PutUint32(badFlags[12:16], crc)

	if _, err := DecodeBlock(header, badFlags); !errors.Is(err, ErrInvalidBlock) {
		t.Fatalf("DecodeBlock(bad flags) error = %v, want ErrInvalidBlock", err)
	}
}

func TestEncodeEventRowRejectsInvalidFields(t *testing.T) {
	header := Header{Kind: KindEvent, PluginID: "p", SeriesID: "s", EventTypes: []string{"down"}}
	tests := []struct {
		name string
		row  Row
	}{
		{name: "seconds", row: Row{Seconds: 1, Event: &Event{Type: 0}}},
		{name: "value without flag", row: Row{Event: &Event{Type: 0, Value: 1}}},
		{name: "unknown event type", row: Row{Event: &Event{Type: 1}}},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, err := EncodeBlock(header, Block{Rows: []Row{test.row}}); !errors.Is(err, ErrInvalidBlock) {
				t.Fatalf("EncodeBlock() error = %v, want ErrInvalidBlock", err)
			}
		})
	}
}

func crc32ForBlockPayload(encoded []byte) uint32 {
	return crc32.Update(crc32.ChecksumIEEE(encoded[:12]), crc32.IEEETable, encoded[BlockHeaderSize:])
}

func TestFormatGoldenHex(t *testing.T) {
	tests := []struct {
		name       string
		header     Header
		block      Block
		wantGolden string
	}{
		{
			name: "gauge",
			header: Header{
				Kind: KindGauge, StepSeconds: 60, PluginID: "p", SeriesID: "s",
				Fields: []Field{{Name: "v", Unit: "u"}},
			},
			block: Block{Rows: []Row{{
				Seconds: 1,
				Gauge:   []GaugeValue{{Average: 1, Minimum: 2, Maximum: 3, Last: 4, Count: 5}},
			}}},
			wantGolden: "4d4e44574853454701000002000001013c000000000000000000000001000000010000" +
				"000000000070730100760100758b56f06b48424c4b1c000000010000002a3711610000" +
				"00000100000000000000803f0000004000004040000080400500",
		},
		{
			name: "counter",
			header: Header{
				Kind: KindCounter, StepSeconds: 300, PluginID: "p", SeriesID: "s",
				Fields: []Field{{Name: "v", Unit: "u"}},
			},
			block: Block{
				Baselines: []CounterBaseline{{KeyIndex: 0, Values: []uint64{9}}},
				Rows:      []Row{{Seconds: 1, Count: 6, Reset: true, CounterSums: []uint64{7}}},
			},
			wantGolden: "4d4e44574853454701000002000002012c010000000000000000000001000000010000" +
				"000000000070730100760100752079e89248424c4b1f00000001000000be457f4c0000" +
				"0100000009000000000000000100000000000600010700000000000000",
		},
		{
			name:   "event",
			header: Header{Kind: KindEvent, PluginID: "p", SeriesID: "s", EventTypes: []string{"down", "up"}},
			block: Block{Rows: []Row{{
				KeyIndex: 2,
				Event:    &Event{TimeMS: 123, Type: 1, Value: 3.5, HasValue: true},
			}}},
			wantGolden: "4d4e445748534547010000020000030000000000000000000000000001000000010000" +
				"000200000070730400646f776e020075701fd735cb48424c4b18000000010000002f33" +
				"4fdb000000007b000000000000000102000000000000000c4001",
		},
	}

	for _, test := range tests {
		headerBytes, err := EncodeHeader(test.header)
		if err != nil {
			t.Fatal(err)
		}

		blockBytes, err := EncodeBlock(test.header, test.block)
		if err != nil {
			t.Fatal(err)
		}

		// Omit all-zero alignment padding from the literal; header CRC still covers it.
		goldenHeader := append([]byte(nil), headerBytes[:headerPrefixSize]...)
		goldenHeader = append(goldenHeader, bytes.TrimRight(headerBytes[headerPrefixSize:len(headerBytes)-4], "\x00")...)
		goldenHeader = append(goldenHeader, headerBytes[len(headerBytes)-4:]...)
		golden := append(goldenHeader, blockBytes...)

		if got := hex.EncodeToString(golden); got != test.wantGolden {
			t.Errorf("format bytes = %s, want %s", got, test.wantGolden)
		}
	}
}
