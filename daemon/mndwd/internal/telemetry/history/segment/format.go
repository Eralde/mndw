// Package segment encodes and recovers append-only history segment files.
package segment

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"math"
	"unicode/utf8"
)

const (
	// HeaderSize is the minimum size of an aligned segment header.
	HeaderSize = 512
	// BlockHeaderSize is the size of the fixed block prefix.
	BlockHeaderSize  = 16
	formatVersion    = uint16(1)
	headerPrefixSize = 40
	maxBlockPayload  = 64 << 20
)

var (
	// ErrInvalidHeader reports an invalid or unsupported segment header.
	ErrInvalidHeader = errors.New("history segment: invalid header")
	// ErrNewerVersion reports a segment written by a format version this binary does not understand.
	ErrNewerVersion = errors.New("history segment: newer format version")
	// ErrInvalidBlock reports an invalid segment block or record.
	ErrInvalidBlock = errors.New("history segment: invalid block")
	// ErrDamaged reports that a segment header was moved to its .damaged path.
	ErrDamaged = errors.New("history segment: damaged file")
	// ErrClosed reports a use of a closed segment.
	ErrClosed = errors.New("history segment: closed")
	// ErrReadOnly reports a write attempted on a read-only segment.
	ErrReadOnly = errors.New("history segment: read-only")
	// ErrFailed reports a segment that cannot safely continue after a write failure.
	ErrFailed   = errors.New("history segment: failed; reopen required")
	headerMagic = []byte("MNDWHSEG")
	blockMagic  = []byte("HBLK")
)

// Kind identifies the data encoded in a segment.
type Kind uint8

const (
	// KindGauge stores aggregate gauge rows.
	KindGauge Kind = 1
	// KindCounter stores counter deltas and baselines.
	KindCounter Kind = 2
	// KindEvent stores individual event records.
	KindEvent Kind = 3
)

// Field names one value in a gauge or counter series.
type Field struct {
	Name string
	Unit string
}

// Header describes one plugin series and its segment time grid.
type Header struct {
	Kind           Kind
	StepSeconds    uint32
	SegmentStartMS int64
	PluginID       string
	SeriesID       string
	Fields         []Field
	EventTypes     []string
}

// GaugeValue stores one field's aggregate in a gauge row.
type GaugeValue struct {
	Average float32
	Minimum float32
	Maximum float32
	Last    float32
	Count   uint16
}

// Event stores one event row. Its key is stored in Row.KeyIndex.
type Event struct {
	TimeMS   int64
	Type     uint8
	Value    float64
	HasValue bool
}

// Row stores one kind-specific row. Gauge and CounterSums are selected by Header.Kind;
// Event is non-nil only for event segments.
type Row struct {
	Seconds     uint32
	KeyIndex    uint16
	Gauge       []GaugeValue
	Count       uint16
	Reset       bool
	CounterSums []uint64
	Event       *Event
}

// DictionaryEntry maps a segment-local nonzero key index to its key text.
type DictionaryEntry struct {
	Index uint16
	Key   string
}

// CounterBaseline stores the last raw value for every counter field of one key.
type CounterBaseline struct {
	KeyIndex uint16
	Values   []uint64
}

// Block is one append unit. Dictionary entries and counter baselines precede
// fixed-size rows in the block payload.
type Block struct {
	Rows      []Row
	Keys      []DictionaryEntry
	Baselines []CounterBaseline
}

func validateHeader(header Header) error {
	invalid := func(reason string) error {
		return fmt.Errorf("%w: %s", ErrInvalidHeader, reason)
	}

	if header.Kind != KindGauge && header.Kind != KindCounter && header.Kind != KindEvent {
		return invalid("unknown series kind")
	}

	if runeCount(header.SeriesID) > 32 {
		return invalid("series id exceeds 32 characters")
	}

	if header.Kind == KindEvent {
		if header.StepSeconds != 0 || len(header.Fields) != 0 || len(header.EventTypes) < 1 || len(header.EventTypes) > 32 {
			return invalid("event segments require step zero, no fields, and 1..32 types")
		}

		seenTypes := make(map[string]struct{}, len(header.EventTypes))

		for _, eventType := range header.EventTypes {
			if !validText(eventType) || runeCount(eventType) > 32 {
				return invalid("event type must contain 1..32 UTF-8 characters")
			}

			if _, ok := seenTypes[eventType]; ok {
				return invalid("duplicate event type")
			}

			seenTypes[eventType] = struct{}{}
		}
	} else {
		if header.StepSeconds != 60 && header.StepSeconds != 300 && header.StepSeconds != 3600 {
			return invalid("unsupported tier step")
		}

		if len(header.Fields) < 1 || len(header.Fields) > 8 || len(header.EventTypes) != 0 {
			return invalid("field count is outside 1..8")
		}

		seenFields := make(map[string]struct{}, len(header.Fields))

		for _, field := range header.Fields {
			if !validText(field.Name) || !validOptionalText(field.Unit) ||
				runeCount(field.Name) > 32 || runeCount(field.Unit) > 16 {
				return invalid("field name or unit is outside its manifest limits")
			}

			if _, ok := seenFields[field.Name]; ok {
				return invalid("duplicate field name")
			}

			seenFields[field.Name] = struct{}{}
		}
	}

	if !validText(header.PluginID) || !validText(header.SeriesID) {
		return invalid("plugin and series ids must be nonempty UTF-8")
	}

	if uint64(len(header.PluginID)) > math.MaxUint32 || uint64(len(header.SeriesID)) > math.MaxUint32 {
		return invalid("plugin or series id is too long")
	}

	return nil
}

func validText(value string) bool {
	return value != "" && utf8.ValidString(value) && !bytes.ContainsRune([]byte(value), 0)
}

func validOptionalText(value string) bool {
	return utf8.ValidString(value) && !bytes.ContainsRune([]byte(value), 0)
}

func runeCount(value string) int {
	return utf8.RuneCountInString(value)
}

// EncodeHeader encodes a validated header into a 512-byte-aligned little-endian form.
func EncodeHeader(header Header) ([]byte, error) {
	if err := validateHeader(header); err != nil {
		return nil, err
	}

	content := append([]byte(nil), header.PluginID...)
	content = append(content, header.SeriesID...)

	for _, field := range header.Fields {
		content = appendText16(content, field.Name)
		content = appendText16(content, field.Unit)
	}

	for _, eventType := range header.EventTypes {
		content = appendText16(content, eventType)
	}

	needed := uint64(headerPrefixSize) + uint64(len(content)) + 4
	headerLength := (needed + HeaderSize - 1) / HeaderSize * HeaderSize

	if headerLength > math.MaxUint32 {
		return nil, fmt.Errorf("%w: encoded header is too large", ErrInvalidHeader)
	}

	encoded := make([]byte, int(headerLength))

	copy(encoded[:8], headerMagic)
	binary.LittleEndian.PutUint16(encoded[8:10], formatVersion)
	binary.LittleEndian.PutUint32(encoded[10:14], uint32(headerLength))

	encoded[14] = byte(header.Kind)
	encoded[15] = byte(len(header.Fields))

	binary.LittleEndian.PutUint32(encoded[16:20], header.StepSeconds)
	binary.LittleEndian.PutUint64(encoded[20:28], uint64(header.SegmentStartMS))
	binary.LittleEndian.PutUint32(encoded[28:32], uint32(len(header.PluginID)))
	binary.LittleEndian.PutUint32(encoded[32:36], uint32(len(header.SeriesID)))

	encoded[36] = byte(len(header.EventTypes))

	copy(encoded[headerPrefixSize:], content)
	binary.LittleEndian.PutUint32(encoded[len(encoded)-4:], crc32.ChecksumIEEE(encoded[:len(encoded)-4]))

	return encoded, nil
}

// DecodeHeader validates and decodes one complete aligned header.
func DecodeHeader(encoded []byte) (Header, error) {
	invalid := func(reason string) (Header, error) {
		return Header{}, fmt.Errorf("%w: %s", ErrInvalidHeader, reason)
	}

	if len(encoded) < HeaderSize {
		return invalid("short header")
	}

	if !bytes.Equal(encoded[:8], headerMagic) {
		return invalid("bad magic")
	}

	version := binary.LittleEndian.Uint16(encoded[8:10])

	if version > formatVersion {
		return Header{}, fmt.Errorf("%w: %d", ErrNewerVersion, version)
	}

	if version != formatVersion {
		return invalid("unsupported version")
	}

	headerLength := binary.LittleEndian.Uint32(encoded[10:14])

	if headerLength < HeaderSize || headerLength%HeaderSize != 0 || uint64(headerLength) != uint64(len(encoded)) {
		return invalid("invalid header length")
	}

	if binary.LittleEndian.Uint32(encoded[len(encoded)-4:]) != crc32.ChecksumIEEE(encoded[:len(encoded)-4]) {
		return invalid("bad checksum")
	}

	if !allZero(encoded[37:headerPrefixSize]) {
		return invalid("nonzero reserved bytes")
	}

	fieldCount := int(encoded[15])
	eventTypeCount := int(encoded[36])
	pluginLength := uint64(binary.LittleEndian.Uint32(encoded[28:32]))
	seriesLength := uint64(binary.LittleEndian.Uint32(encoded[32:36]))
	contentEnd := len(encoded) - 4
	offset := headerPrefixSize

	if pluginLength+seriesLength > uint64(contentEnd-offset) {
		return invalid("identifiers overrun header")
	}

	header := Header{
		Kind:           Kind(encoded[14]),
		StepSeconds:    binary.LittleEndian.Uint32(encoded[16:20]),
		SegmentStartMS: int64(binary.LittleEndian.Uint64(encoded[20:28])),
		PluginID:       string(encoded[offset : offset+int(pluginLength)]),
	}
	offset += int(pluginLength)
	header.SeriesID = string(encoded[offset : offset+int(seriesLength)])
	offset += int(seriesLength)

	if fieldCount > 0 {
		header.Fields = make([]Field, 0, fieldCount)
	}

	for index := 0; index < fieldCount; index++ {
		name, next, err := readText16(encoded[:contentEnd], offset)
		if err != nil {
			return invalid("field name overruns header")
		}

		unit, next, err := readText16(encoded[:contentEnd], next)
		if err != nil {
			return invalid("field unit overruns header")
		}

		offset = next
		header.Fields = append(header.Fields, Field{Name: name, Unit: unit})
	}

	if eventTypeCount > 0 {
		header.EventTypes = make([]string, 0, eventTypeCount)
	}

	for index := 0; index < eventTypeCount; index++ {
		eventType, next, err := readText16(encoded[:contentEnd], offset)
		if err != nil {
			return invalid("event type overruns header")
		}

		header.EventTypes = append(header.EventTypes, eventType)
		offset = next
	}

	if !allZero(encoded[offset:contentEnd]) {
		return invalid("nonzero padding")
	}

	if err := validateHeader(header); err != nil {
		return Header{}, err
	}

	return header, nil
}

func appendText16(data []byte, text string) []byte {
	data = binary.LittleEndian.AppendUint16(data, uint16(len(text)))

	return append(data, text...)
}

func readText16(data []byte, offset int) (string, int, error) {
	if offset+2 > len(data) {
		return "", offset, io.ErrUnexpectedEOF
	}

	length := int(binary.LittleEndian.Uint16(data[offset : offset+2]))
	offset += 2

	if offset+length > len(data) {
		return "", offset, io.ErrUnexpectedEOF
	}

	return string(data[offset : offset+length]), offset + length, nil
}

// EncodeBlock encodes a complete block with a CRC over its prefix and payload.
func EncodeBlock(header Header, block Block) ([]byte, error) {
	if err := validateHeader(header); err != nil {
		return nil, err
	}

	if uint64(len(block.Rows)) > math.MaxUint32 || len(block.Keys) > math.MaxUint16 ||
		len(block.Baselines) > math.MaxUint16 {
		return nil, fmt.Errorf("%w: too many rows", ErrInvalidBlock)
	}

	payload := make([]byte, 2)

	binary.LittleEndian.PutUint16(payload[:2], uint16(len(block.Keys)))

	seenKeys := make(map[uint16]string, len(block.Keys))
	seenTexts := make(map[string]struct{}, len(block.Keys))

	for _, key := range block.Keys {
		if !validKey(key.Key) || key.Index == 0 {
			return nil, fmt.Errorf("%w: invalid dictionary entry", ErrInvalidBlock)
		}

		if _, ok := seenKeys[key.Index]; ok {
			return nil, fmt.Errorf("%w: duplicate dictionary index", ErrInvalidBlock)
		}

		if _, ok := seenTexts[key.Key]; ok {
			return nil, fmt.Errorf("%w: duplicate dictionary key", ErrInvalidBlock)
		}

		seenKeys[key.Index] = key.Key
		seenTexts[key.Key] = struct{}{}
		payload = binary.LittleEndian.AppendUint16(payload, key.Index)
		payload = append(payload, byte(len(key.Key)))
		payload = append(payload, key.Key...)
	}

	payload = binary.LittleEndian.AppendUint16(payload, uint16(len(block.Baselines)))
	seenBaselines := make(map[uint16]struct{}, len(block.Baselines))

	for _, baseline := range block.Baselines {
		if header.Kind != KindCounter || len(baseline.Values) != len(header.Fields) {
			return nil, fmt.Errorf("%w: baseline does not match counter fields", ErrInvalidBlock)
		}

		if _, ok := seenBaselines[baseline.KeyIndex]; ok {
			return nil, fmt.Errorf("%w: duplicate baseline key", ErrInvalidBlock)
		}

		seenBaselines[baseline.KeyIndex] = struct{}{}
		payload = binary.LittleEndian.AppendUint16(payload, baseline.KeyIndex)

		for _, value := range baseline.Values {
			payload = binary.LittleEndian.AppendUint64(payload, value)
		}
	}

	for _, row := range block.Rows {
		body, err := encodeRow(header, row)
		if err != nil {
			return nil, err
		}

		payload = append(payload, body...)
	}

	if len(payload) > maxBlockPayload {
		return nil, fmt.Errorf("%w: payload is too large", ErrInvalidBlock)
	}

	encoded := make([]byte, BlockHeaderSize+len(payload))

	copy(encoded[:4], blockMagic)
	binary.LittleEndian.PutUint32(encoded[4:8], uint32(len(payload)))
	binary.LittleEndian.PutUint32(encoded[8:12], uint32(len(block.Rows)))
	copy(encoded[BlockHeaderSize:], payload)

	checksum := crc32.Update(crc32.ChecksumIEEE(encoded[:12]), crc32.IEEETable, payload)

	binary.LittleEndian.PutUint32(encoded[12:16], checksum)

	return encoded, nil
}

// DecodeBlock validates and decodes exactly one complete block.
func DecodeBlock(header Header, encoded []byte) (Block, error) {
	invalid := func(reason string) (Block, error) {
		return Block{}, fmt.Errorf("%w: %s", ErrInvalidBlock, reason)
	}

	if err := validateHeader(header); err != nil {
		return Block{}, err
	}

	if len(encoded) < BlockHeaderSize || !bytes.Equal(encoded[:4], blockMagic) {
		return invalid("short block or bad magic")
	}

	payloadLength := binary.LittleEndian.Uint32(encoded[4:8])

	if payloadLength > maxBlockPayload || uint64(payloadLength)+BlockHeaderSize != uint64(len(encoded)) {
		return invalid("invalid payload length")
	}

	payload := encoded[BlockHeaderSize:]
	wantCRC := crc32.Update(crc32.ChecksumIEEE(encoded[:12]), crc32.IEEETable, payload)

	if binary.LittleEndian.Uint32(encoded[12:16]) != wantCRC {
		return invalid("bad checksum")
	}

	if len(payload) < 4 {
		return invalid("short dictionary and baseline counts")
	}

	wantRows := binary.LittleEndian.Uint32(encoded[8:12])
	block := Block{}
	offset := 2
	keyCount := int(binary.LittleEndian.Uint16(payload[:2]))

	if keyCount > 0 {
		block.Keys = make([]DictionaryEntry, 0, keyCount)
	}

	seenKeys := make(map[uint16]struct{}, keyCount)
	seenTexts := make(map[string]struct{}, keyCount)

	for index := 0; index < keyCount; index++ {
		if offset+3 > len(payload) {
			return invalid("short dictionary entry")
		}

		keyIndex := binary.LittleEndian.Uint16(payload[offset : offset+2])
		keyLength := int(payload[offset+2])
		offset += 3

		if keyIndex == 0 || offset+keyLength > len(payload) {
			return invalid("invalid dictionary entry")
		}

		key := string(payload[offset : offset+keyLength])
		offset += keyLength

		if !validKey(key) {
			return invalid("invalid dictionary key")
		}

		if _, ok := seenKeys[keyIndex]; ok {
			return invalid("duplicate dictionary index")
		}

		if _, ok := seenTexts[key]; ok {
			return invalid("duplicate dictionary key")
		}

		seenKeys[keyIndex] = struct{}{}
		seenTexts[key] = struct{}{}
		block.Keys = append(block.Keys, DictionaryEntry{Index: keyIndex, Key: key})
	}

	if offset+2 > len(payload) {
		return invalid("missing baseline count")
	}

	baselineCount := int(binary.LittleEndian.Uint16(payload[offset : offset+2]))
	offset += 2

	if baselineCount > 0 {
		block.Baselines = make([]CounterBaseline, 0, baselineCount)
	}

	seenBaselines := make(map[uint16]struct{}, baselineCount)

	for index := 0; index < baselineCount; index++ {
		baselineSize := 2 + len(header.Fields)*8

		if header.Kind != KindCounter || offset+baselineSize > len(payload) {
			return invalid("baseline does not match counter fields")
		}

		baseline := CounterBaseline{
			KeyIndex: binary.LittleEndian.Uint16(payload[offset : offset+2]),
			Values:   make([]uint64, len(header.Fields)),
		}

		if _, ok := seenBaselines[baseline.KeyIndex]; ok {
			return invalid("duplicate baseline key")
		}

		seenBaselines[baseline.KeyIndex] = struct{}{}
		offset += 2

		for field := range baseline.Values {
			baseline.Values[field] = binary.LittleEndian.Uint64(payload[offset : offset+8])
			offset += 8
		}

		block.Baselines = append(block.Baselines, baseline)
	}

	rowSize := rowSize(header)
	rowsBytes := uint64(wantRows) * uint64(rowSize)

	if rowsBytes != uint64(len(payload)-offset) {
		return invalid("row payload size does not match row count")
	}

	block.Rows = make([]Row, 0, int(wantRows))

	for index := uint32(0); index < wantRows; index++ {
		row, err := decodeRow(header, payload[offset:offset+rowSize])
		if err != nil {
			return Block{}, err
		}

		block.Rows = append(block.Rows, row)
		offset += rowSize
	}

	return block, nil
}

func rowSize(header Header) int {
	switch header.Kind {
	case KindGauge:
		return 6 + 18*len(header.Fields)
	case KindCounter:
		return 9 + 8*len(header.Fields)
	case KindEvent:
		return 20
	default:
		return 0
	}
}

func encodeRow(header Header, row Row) ([]byte, error) {
	invalid := func(reason string) ([]byte, error) {
		return nil, fmt.Errorf("%w: %s", ErrInvalidBlock, reason)
	}

	switch header.Kind {
	case KindGauge:
		if row.Event != nil || len(row.Gauge) != len(header.Fields) || len(row.CounterSums) != 0 ||
			row.Count != 0 || row.Reset {
			return invalid("gauge row does not match fields")
		}

		body := make([]byte, 6+18*len(row.Gauge))

		binary.LittleEndian.PutUint32(body[:4], row.Seconds)
		binary.LittleEndian.PutUint16(body[4:6], row.KeyIndex)

		for index, value := range row.Gauge {
			offset := 6 + index*18

			binary.LittleEndian.PutUint32(body[offset:offset+4], math.Float32bits(value.Average))
			binary.LittleEndian.PutUint32(body[offset+4:offset+8], math.Float32bits(value.Minimum))
			binary.LittleEndian.PutUint32(body[offset+8:offset+12], math.Float32bits(value.Maximum))
			binary.LittleEndian.PutUint32(body[offset+12:offset+16], math.Float32bits(value.Last))
			binary.LittleEndian.PutUint16(body[offset+16:offset+18], value.Count)
		}

		return body, nil
	case KindCounter:
		if row.Event != nil || len(row.Gauge) != 0 || len(row.CounterSums) != len(header.Fields) {
			return invalid("counter row does not match fields")
		}

		body := make([]byte, 9+8*len(row.CounterSums))

		binary.LittleEndian.PutUint32(body[:4], row.Seconds)
		binary.LittleEndian.PutUint16(body[4:6], row.KeyIndex)
		binary.LittleEndian.PutUint16(body[6:8], row.Count)

		if row.Reset {
			body[8] = 1
		}

		for index, value := range row.CounterSums {
			binary.LittleEndian.PutUint64(body[9+index*8:], value)
		}

		return body, nil
	case KindEvent:
		if row.Event == nil || row.Seconds != 0 || len(row.Gauge) != 0 || len(row.CounterSums) != 0 ||
			row.Count != 0 || row.Reset {
			return invalid("event row does not match event segment")
		}

		if int(row.Event.Type) >= len(header.EventTypes) {
			return invalid("event type index is not declared")
		}

		if !row.Event.HasValue && row.Event.Value != 0 {
			return invalid("event value is set without its presence flag")
		}

		body := make([]byte, 20)

		binary.LittleEndian.PutUint64(body[:8], uint64(row.Event.TimeMS))

		body[8] = row.Event.Type

		binary.LittleEndian.PutUint16(body[9:11], row.KeyIndex)

		if row.Event.HasValue {
			binary.LittleEndian.PutUint64(body[11:19], math.Float64bits(row.Event.Value))

			body[19] = 1
		}

		return body, nil
	default:
		return invalid("unknown series kind")
	}
}

func decodeRow(header Header, encoded []byte) (Row, error) {
	invalid := func(reason string) (Row, error) {
		return Row{}, fmt.Errorf("%w: %s", ErrInvalidBlock, reason)
	}

	switch header.Kind {
	case KindGauge:
		if len(encoded) != 6+18*len(header.Fields) {
			return invalid("gauge row has wrong size")
		}

		row := Row{
			Seconds:  binary.LittleEndian.Uint32(encoded[:4]),
			KeyIndex: binary.LittleEndian.Uint16(encoded[4:6]),
			Gauge:    make([]GaugeValue, len(header.Fields)),
		}

		for index := range row.Gauge {
			offset := 6 + index*18
			row.Gauge[index] = GaugeValue{
				Average: math.Float32frombits(binary.LittleEndian.Uint32(encoded[offset : offset+4])),
				Minimum: math.Float32frombits(binary.LittleEndian.Uint32(encoded[offset+4 : offset+8])),
				Maximum: math.Float32frombits(binary.LittleEndian.Uint32(encoded[offset+8 : offset+12])),
				Last:    math.Float32frombits(binary.LittleEndian.Uint32(encoded[offset+12 : offset+16])),
				Count:   binary.LittleEndian.Uint16(encoded[offset+16 : offset+18]),
			}
		}

		return row, nil
	case KindCounter:
		if len(encoded) != 9+8*len(header.Fields) || encoded[8]&^byte(1) != 0 {
			return invalid("counter row has wrong size or flags")
		}

		row := Row{
			Seconds:     binary.LittleEndian.Uint32(encoded[:4]),
			KeyIndex:    binary.LittleEndian.Uint16(encoded[4:6]),
			Count:       binary.LittleEndian.Uint16(encoded[6:8]),
			Reset:       encoded[8]&1 != 0,
			CounterSums: make([]uint64, len(header.Fields)),
		}

		for index := range row.CounterSums {
			row.CounterSums[index] = binary.LittleEndian.Uint64(encoded[9+index*8:])
		}

		return row, nil
	case KindEvent:
		if len(encoded) != 20 || encoded[19]&^byte(1) != 0 {
			return invalid("event row has wrong size or flags")
		}

		if int(encoded[8]) >= len(header.EventTypes) {
			return invalid("event type index is not declared")
		}

		event := &Event{
			TimeMS:   int64(binary.LittleEndian.Uint64(encoded[:8])),
			Type:     encoded[8],
			Value:    math.Float64frombits(binary.LittleEndian.Uint64(encoded[11:19])),
			HasValue: encoded[19]&1 != 0,
		}

		if !event.HasValue {
			if event.Value != 0 {
				return invalid("event value is set without its presence flag")
			}

			event.Value = 0
		}

		return Row{Event: event, KeyIndex: binary.LittleEndian.Uint16(encoded[9:11])}, nil
	default:
		return invalid("unknown series kind")
	}
}

func validKey(key string) bool {
	if len(key) == 0 || len(key) > 64 {
		return false
	}

	for index := range len(key) {
		character := key[index]

		letter := (character >= 'A' && character <= 'Z') || (character >= 'a' && character <= 'z')
		digit := character >= '0' && character <= '9'
		punctuation := character == '.' || character == '_' || character == ':' || character == '-'

		if !letter && !digit && !punctuation {
			return false
		}
	}

	return true
}

func allZero(data []byte) bool {
	for _, value := range data {
		if value != 0 {
			return false
		}
	}

	return true
}
