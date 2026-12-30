package segment

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
)

type segmentFile interface {
	io.ReaderAt
	io.WriterAt
	Stat() (os.FileInfo, error)
	Truncate(size int64) error
	Sync() error
	Close() error
}

// Recovery describes repairs made while opening a segment.
type Recovery struct {
	SkippedBlockOffsets []int64
	TruncatedAt         int64
	Truncated           bool
}

// Segment owns one open segment file and is not safe for concurrent use.
type Segment struct {
	file         segmentFile
	reader       io.ReaderAt
	path         string
	header       Header
	headerLength int64
	endOffset    int64
	keysByID     map[uint16]string
	keysByText   map[string]uint16
	nextKeyIndex uint32
	baselines    map[uint16][]uint64
	recovery     Recovery
	failedErr    error
	closed       bool
	readOnly     bool
}

// Create atomically creates a segment through a synced .tmp file and opens it.
func Create(path string, header Header) (*Segment, error) {
	if path == "" {
		return nil, errors.New("history segment: empty path")
	}

	headerBytes, headerErr := EncodeHeader(header)

	if headerErr != nil {
		return nil, headerErr
	}

	if _, err := os.Lstat(path); err == nil {
		return nil, fmt.Errorf("history segment: create %q: %w", path, os.ErrExist)
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("history segment: inspect %q: %w", path, err)
	}

	directory := filepath.Dir(path)

	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, fmt.Errorf("history segment: create directory: %w", err)
	}

	temporaryPath := path + ".tmp"

	if err := os.Remove(temporaryPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("history segment: remove stale temporary file: %w", err)
	}

	temporary, createErr := os.OpenFile(temporaryPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)

	if createErr != nil {
		return nil, fmt.Errorf("history segment: create temporary file: %w", createErr)
	}

	temporaryExists := true

	defer func() {
		if temporaryExists {
			_ = os.Remove(temporaryPath)
		}
	}()

	if err := writeAll(temporary, headerBytes); err != nil {
		_ = temporary.Close()

		return nil, fmt.Errorf("history segment: write header: %w", err)
	}

	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()

		return nil, fmt.Errorf("history segment: sync header: %w", err)
	}

	if err := temporary.Close(); err != nil {
		return nil, fmt.Errorf("history segment: close temporary file: %w", err)
	}

	if err := os.Rename(temporaryPath, path); err != nil {
		return nil, fmt.Errorf("history segment: publish file: %w", err)
	}

	temporaryExists = false

	if err := syncDirectory(directory); err != nil {
		return nil, fmt.Errorf("history segment: sync directory: %w", err)
	}

	file, openErr := os.OpenFile(path, os.O_RDWR, 0)

	if openErr != nil {
		return nil, fmt.Errorf("history segment: open created file: %w", openErr)
	}

	return newSegment(file, file, path, header, int64(len(headerBytes))), nil
}

// Open opens a segment, repairing torn tails and moving invalid headers aside.
// Headers written by a newer version are preserved and returned as errors.
func Open(path string) (*Segment, error) {
	return open(path, false)
}

// OpenReadOnly opens a segment without repairing its file or moving an invalid header.
func OpenReadOnly(path string) (*Segment, error) {
	return open(path, true)
}

func open(path string, readOnly bool) (*Segment, error) {
	flags := os.O_RDWR

	if readOnly {
		flags = os.O_RDONLY
	}

	file, err := os.OpenFile(path, flags, 0)
	if err != nil {
		return nil, err
	}

	return openFile(path, file, file, readOnly)
}

func openFile(path string, file segmentFile, reader io.ReaderAt, readOnly bool) (*Segment, error) {
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()

		return nil, err
	}

	header, headerLength, err := readHeader(reader, info.Size())
	if err != nil {
		if !errors.Is(err, ErrInvalidHeader) {
			_ = file.Close()

			return nil, err
		}

		if readOnly {
			_ = file.Close()

			return nil, err
		}

		return moveDamaged(file, path, err)
	}

	segment := newSegment(file, reader, path, header, headerLength)
	segment.readOnly = readOnly

	if err := segment.recoverBlocks(); err != nil {
		_ = file.Close()

		return nil, err
	}

	return segment, nil
}

func readHeader(reader io.ReaderAt, fileSize int64) (Header, int64, error) {
	invalid := func(reason string) (Header, int64, error) {
		return Header{}, 0, fmt.Errorf("%w: %s", ErrInvalidHeader, reason)
	}
	prefix := make([]byte, 14)
	short, err := readAt(reader, prefix, 0)
	if err != nil {
		return Header{}, 0, err
	}

	if short {
		return invalid("short header prefix")
	}

	if string(prefix[:8]) != string(headerMagic) {
		return invalid("bad magic")
	}

	version := binary.LittleEndian.Uint16(prefix[8:10])

	if version > formatVersion {
		return Header{}, 0, fmt.Errorf("%w: %d", ErrNewerVersion, version)
	}

	if version != formatVersion {
		return invalid("unsupported version")
	}

	headerLength := binary.LittleEndian.Uint32(prefix[10:14])

	if headerLength < HeaderSize || headerLength%HeaderSize != 0 || int64(headerLength) > fileSize {
		return invalid("invalid or incomplete header length")
	}

	headerBytes := make([]byte, int(headerLength))
	short, err = readAt(reader, headerBytes, 0)
	if err != nil {
		return Header{}, 0, err
	}

	if short {
		return invalid("short header")
	}

	header, err := DecodeHeader(headerBytes)
	if err != nil {
		return Header{}, 0, err
	}

	return header, int64(headerLength), nil
}

func readAt(reader io.ReaderAt, buffer []byte, offset int64) (bool, error) {
	read, err := reader.ReadAt(buffer, offset)

	if read == len(buffer) {
		return false, nil
	}

	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || err == nil {
		return true, nil
	}

	return false, err
}

// Header returns a copy of the segment header.
func (s *Segment) Header() Header {
	header := s.header
	header.Fields = append([]Field(nil), s.header.Fields...)
	header.EventTypes = append([]string(nil), s.header.EventTypes...)

	return header
}

// HeaderLength returns the encoded byte length of the aligned header.
func (s *Segment) HeaderLength() uint32 {
	return uint32(s.headerLength)
}

// Recovery returns a copy of the repairs made while opening the segment.
func (s *Segment) Recovery() Recovery {
	recovery := s.recovery
	recovery.SkippedBlockOffsets = append([]int64(nil), s.recovery.SkippedBlockOffsets...)

	return recovery
}

// Key resolves a segment-local dictionary index.
func (s *Segment) Key(index uint16) (string, bool) {
	key, ok := s.keysByID[index]

	return key, ok
}

// KeyIndex resolves a segment-local key string.
func (s *Segment) KeyIndex(key string) (uint16, bool) {
	index, ok := s.keysByText[key]

	return index, ok
}

// NextKeyIndex returns the next unused dictionary index, or false when exhausted.
func (s *Segment) NextKeyIndex() (uint16, bool) {
	if s.nextKeyIndex > math.MaxUint16 {
		return 0, false
	}

	return uint16(s.nextKeyIndex), true
}

// Baseline returns a copy of the latest counter baseline for one key.
func (s *Segment) Baseline(keyIndex uint16) ([]uint64, bool) {
	values, ok := s.baselines[keyIndex]

	if !ok {
		return nil, false
	}

	return append([]uint64(nil), values...), true
}

// ForEachBlock visits valid blocks in file order while holding only one decoded block at a time.
func (s *Segment) ForEachBlock(fn func(offset int64, block Block) error) error {
	if s.closed || s.file == nil {
		return ErrClosed
	}

	if fn == nil {
		return nil
	}

	return s.walkBlocks(fn)
}

// Append writes one complete block at the logical file end. Call Sync to make
// the append durable; rows and metadata remain in the same CRC-protected block.
func (s *Segment) Append(block Block) error {
	if s.closed || s.file == nil {
		return ErrClosed
	}

	if s.readOnly {
		return ErrReadOnly
	}

	if s.failedErr != nil {
		return errors.Join(ErrFailed, s.failedErr)
	}

	encoded, encodeErr := EncodeBlock(s.header, block)

	if encodeErr != nil {
		return encodeErr
	}

	if err := s.validateNewKeys(block.Keys); err != nil {
		return err
	}

	if err := s.validateBaselines(block.Baselines, block.Keys); err != nil {
		return err
	}

	info, err := s.file.Stat()
	if err != nil {
		return fmt.Errorf("history segment: stat before append: %w", err)
	}

	if info.Size() < s.endOffset {
		return s.fail(fmt.Errorf("history segment: file shrank below logical end %d", s.endOffset))
	}

	if info.Size() > s.endOffset {
		if err := s.file.Truncate(s.endOffset); err != nil {
			return s.fail(fmt.Errorf("history segment: remove bytes beyond logical end: %w", err))
		}

		if err := s.file.Sync(); err != nil {
			return s.fail(fmt.Errorf("history segment: sync logical-end truncation: %w", err))
		}
	}

	start := s.endOffset
	written, writeErr := s.file.WriteAt(encoded, start)

	if writeErr == nil && written != len(encoded) {
		writeErr = io.ErrShortWrite
	}

	if writeErr != nil {
		rollbackErr := s.rollbackAppend(start)

		if rollbackErr != nil {
			return errors.Join(fmt.Errorf("history segment: append block: %w", writeErr), s.fail(rollbackErr))
		}

		return fmt.Errorf("history segment: append block: %w", writeErr)
	}

	s.endOffset += int64(len(encoded))

	s.addKeys(block.Keys)
	s.addBaselines(block.Baselines)

	return nil
}

// Sync flushes appended blocks to storage. After a Sync error, callers must
// close and reopen the segment before retrying; the file's durable end is unknown.
func (s *Segment) Sync() error {
	if s.closed || s.file == nil {
		return ErrClosed
	}

	if s.readOnly {
		return ErrReadOnly
	}

	if s.failedErr != nil {
		return errors.Join(ErrFailed, s.failedErr)
	}

	if err := s.file.Sync(); err != nil {
		return s.fail(fmt.Errorf("history segment: sync: %w", err))
	}

	return nil
}

// Close closes the segment file. Repeated calls return nil.
func (s *Segment) Close() error {
	if s.closed || s.file == nil {
		return nil
	}

	s.closed = true

	return s.file.Close()
}

func newSegment(file segmentFile, reader io.ReaderAt, path string, header Header, headerLength int64) *Segment {
	return &Segment{
		file:         file,
		reader:       reader,
		path:         path,
		header:       header,
		headerLength: headerLength,
		endOffset:    headerLength,
		keysByID:     make(map[uint16]string),
		keysByText:   make(map[string]uint16),
		nextKeyIndex: 1,
		baselines:    make(map[uint16][]uint64),
	}
}

func (s *Segment) recoverBlocks() error {
	info, err := s.file.Stat()
	if err != nil {
		return fmt.Errorf("history segment: stat: %w", err)
	}

	fileSize := info.Size()

	if fileSize < s.headerLength {
		return fmt.Errorf("%w: file shrank below header length", ErrInvalidBlock)
	}

	blockOffset := s.headerLength

	for blockOffset < fileSize {
		block, blockEnd, complete, contentErr, readErr := readBlockAt(s.reader, s.header, blockOffset, fileSize)

		if readErr != nil {
			return readErr
		}

		if !complete {
			return s.truncateAt(blockOffset)
		}

		if contentErr == nil {
			contentErr = s.validateNewKeys(block.Keys)
		}

		if contentErr != nil {
			hasNext, err := hasBlockMagicAt(s.reader, blockEnd, fileSize)
			if err != nil {
				return err
			}

			if hasNext {
				s.recovery.SkippedBlockOffsets = append(s.recovery.SkippedBlockOffsets, blockOffset)
				blockOffset = blockEnd
				s.endOffset = blockEnd

				continue
			}

			return s.truncateAt(blockOffset)
		}

		s.addKeys(block.Keys)
		s.addRecoveredBaselines(block.Baselines)

		blockOffset = blockEnd
		s.endOffset = blockEnd
	}

	return nil
}

func (s *Segment) truncateAt(offset int64) error {
	s.endOffset = offset

	if s.readOnly {
		s.recovery.Truncated = true
		s.recovery.TruncatedAt = offset

		return nil
	}

	if err := s.file.Truncate(offset); err != nil {
		return fmt.Errorf("history segment: truncate damaged tail: %w", err)
	}

	if err := s.file.Sync(); err != nil {
		return fmt.Errorf("history segment: sync truncation: %w", err)
	}

	s.recovery.Truncated = true
	s.recovery.TruncatedAt = offset

	return nil
}

func (s *Segment) walkBlocks(fn func(int64, Block) error) error {
	fileSize := s.endOffset
	blockOffset := s.headerLength
	keysByID := make(map[uint16]string)
	keysByText := make(map[string]uint16)

	for blockOffset < fileSize {
		block, blockEnd, complete, contentErr, readErr := readBlockAt(s.reader, s.header, blockOffset, fileSize)

		if readErr != nil {
			return readErr
		}

		if !complete {
			return io.ErrUnexpectedEOF
		}

		if contentErr == nil {
			contentErr = validateKeyEntries(block.Keys, keysByID, keysByText)
		}

		if contentErr != nil {
			hasNext, err := hasBlockMagicAt(s.reader, blockEnd, fileSize)
			if err != nil {
				return err
			}

			if hasNext {
				blockOffset = blockEnd

				continue
			}

			return contentErr
		}

		for _, key := range block.Keys {
			keysByID[key.Index] = key.Key
			keysByText[key.Key] = key.Index
		}

		rows := block.Rows[:0]

		for _, row := range block.Rows {
			if row.KeyIndex != 0 {
				if _, ok := keysByID[row.KeyIndex]; !ok {
					continue
				}
			}

			rows = append(rows, row)
		}

		block.Rows = rows

		if err := fn(blockOffset, block); err != nil {
			return err
		}

		blockOffset = blockEnd
	}

	return nil
}

func (s *Segment) validateNewKeys(entries []DictionaryEntry) error {
	return validateKeyEntries(entries, s.keysByID, s.keysByText)
}

func (s *Segment) addKeys(entries []DictionaryEntry) {
	for _, entry := range entries {
		s.keysByID[entry.Index] = entry.Key
		s.keysByText[entry.Key] = entry.Index
	}

	for s.nextKeyIndex <= math.MaxUint16 {
		if _, ok := s.keysByID[uint16(s.nextKeyIndex)]; !ok {
			break
		}

		s.nextKeyIndex++
	}
}

func (s *Segment) addBaselines(baselines []CounterBaseline) {
	for _, baseline := range baselines {
		s.baselines[baseline.KeyIndex] = append([]uint64(nil), baseline.Values...)
	}
}

func (s *Segment) addRecoveredBaselines(baselines []CounterBaseline) {
	for _, baseline := range baselines {
		if baseline.KeyIndex != 0 {
			if _, ok := s.keysByID[baseline.KeyIndex]; !ok {
				continue
			}
		}

		s.baselines[baseline.KeyIndex] = append([]uint64(nil), baseline.Values...)
	}
}

func (s *Segment) validateBaselines(baselines []CounterBaseline, newKeys []DictionaryEntry) error {
	knownKeys := make(map[uint16]struct{}, len(s.keysByID)+len(newKeys))

	for keyIndex := range s.keysByID {
		knownKeys[keyIndex] = struct{}{}
	}

	for _, key := range newKeys {
		knownKeys[key.Index] = struct{}{}
	}

	for _, baseline := range baselines {
		if baseline.KeyIndex == 0 {
			continue
		}

		if _, ok := knownKeys[baseline.KeyIndex]; !ok {
			return fmt.Errorf("%w: baseline has unknown key index %d", ErrInvalidBlock, baseline.KeyIndex)
		}
	}

	return nil
}

func (s *Segment) fail(err error) error {
	s.failedErr = err

	return errors.Join(ErrFailed, err)
}

func (s *Segment) rollbackAppend(offset int64) error {
	if err := s.file.Truncate(offset); err != nil {
		return fmt.Errorf("history segment: rollback failed append: %w", err)
	}

	if err := s.file.Sync(); err != nil {
		return fmt.Errorf("history segment: sync append rollback: %w", err)
	}

	return nil
}

func validateKeyEntries(entries []DictionaryEntry, keysByID map[uint16]string, keysByText map[string]uint16) error {
	blockIDs := make(map[uint16]string, len(entries))
	blockTexts := make(map[string]uint16, len(entries))

	for _, entry := range entries {
		if entry.Index == 0 || !validKey(entry.Key) {
			return fmt.Errorf("%w: invalid dictionary entry", ErrInvalidBlock)
		}

		if _, ok := keysByID[entry.Index]; ok {
			return fmt.Errorf("%w: dictionary index is already assigned", ErrInvalidBlock)
		}

		if _, ok := keysByText[entry.Key]; ok {
			return fmt.Errorf("%w: dictionary key is already assigned", ErrInvalidBlock)
		}

		if _, ok := blockIDs[entry.Index]; ok {
			return fmt.Errorf("%w: duplicate dictionary index", ErrInvalidBlock)
		}

		if _, ok := blockTexts[entry.Key]; ok {
			return fmt.Errorf("%w: duplicate dictionary key", ErrInvalidBlock)
		}

		blockIDs[entry.Index] = entry.Key
		blockTexts[entry.Key] = entry.Index
	}

	return nil
}

func readBlockAt(reader io.ReaderAt, header Header, offset, fileSize int64) (Block, int64, bool, error, error) {
	if fileSize-offset < BlockHeaderSize {
		return Block{}, 0, false, nil, nil
	}

	blockHeader := make([]byte, BlockHeaderSize)
	short, err := readAt(reader, blockHeader, offset)
	if err != nil {
		return Block{}, 0, false, nil, err
	}

	if short {
		return Block{}, 0, false, nil, nil
	}

	payloadLength := binary.LittleEndian.Uint32(blockHeader[4:8])

	if payloadLength > maxBlockPayload {
		return Block{}, 0, false, nil, nil
	}

	blockEnd := offset + BlockHeaderSize + int64(payloadLength)

	if blockEnd > fileSize {
		return Block{}, 0, false, nil, nil
	}

	encoded := make([]byte, int(blockEnd-offset))
	short, err = readAt(reader, encoded, offset)
	if err != nil {
		return Block{}, 0, false, nil, err
	}

	if short {
		return Block{}, 0, false, nil, nil
	}

	if string(blockHeader[:4]) != string(blockMagic) {
		return Block{}, blockEnd, true, fmt.Errorf("%w: bad block magic", ErrInvalidBlock), nil
	}

	block, err := DecodeBlock(header, encoded)
	if err != nil {
		return Block{}, blockEnd, true, err, nil
	}

	return block, blockEnd, true, nil, nil
}

func moveDamaged(file segmentFile, path string, headerErr error) (*Segment, error) {
	if err := file.Close(); err != nil {
		headerErr = errors.Join(headerErr, fmt.Errorf("close invalid file: %w", err))
	}

	damagedPath := path + ".damaged"

	for suffix := 0; ; suffix++ {
		candidate := damagedPath

		if suffix > 0 {
			candidate = fmt.Sprintf("%s.%d.damaged", path, suffix)
		}

		if _, err := os.Lstat(candidate); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, errors.Join(ErrDamaged, fmt.Errorf("history segment: inspect damaged path: %w", err), headerErr)
		}

		if err := os.Rename(path, candidate); err != nil {
			return nil, errors.Join(ErrDamaged, fmt.Errorf("history segment: move invalid header: %w", err), headerErr)
		}

		break
	}

	if err := syncDirectory(filepath.Dir(path)); err != nil {
		return nil, errors.Join(ErrDamaged, fmt.Errorf("history segment: sync damaged rename: %w", err), headerErr)
	}

	return nil, errors.Join(ErrDamaged, headerErr)
}

func hasBlockMagicAt(reader io.ReaderAt, offset, fileSize int64) (bool, error) {
	if offset+int64(len(blockMagic)) > fileSize {
		return false, nil
	}

	magic := make([]byte, len(blockMagic))
	short, err := readAt(reader, magic, offset)
	if err != nil {
		return false, err
	}

	if short {
		return false, nil
	}

	return string(magic) == string(blockMagic), nil
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}

	syncErr := directory.Sync()
	_ = directory.Close()

	return syncErr
}

func writeAll(file *os.File, data []byte) error {
	for len(data) > 0 {
		written, err := file.Write(data)
		if err != nil {
			return err
		}

		if written == 0 {
			return io.ErrShortWrite
		}

		data = data[written:]
	}

	return nil
}
