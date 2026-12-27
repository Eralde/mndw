package pluginstorage

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"

	"mndwd/internal/fsutil"
)

const schemaVersion = 1

var (
	ErrUnknownPlugin = errors.New("unknown plugin")
	ErrStale         = errors.New("plugin data is stale")
	ErrAlreadyFilled = errors.New("plugin storage is already filled")
	ErrStorageFull   = errors.New("plugin storage is full")
	ErrInvalidPatch  = errors.New("invalid plugin storage patch")
	errDamaged       = errors.New("damaged plugin storage file")
)

type KnownPlugin func(string) bool

type diskDocument struct {
	Version int               `json:"version"`
	ID      string            `json:"id"`
	Entries map[string]string `json:"entries"`
}

type Operation struct {
	Key    string
	Value  string
	Delete bool
}

type Rejected struct {
	Key    string `json:"key"`
	Reason string `json:"reason"`
}

type PatchResult struct {
	ID       string     `json:"id"`
	Rejected []Rejected `json:"rejected"`
}

type ImportResult struct {
	Imported []string     `json:"imported"`
	Skipped  []ImportSkip `json:"skipped"`
}

type ImportSkip struct {
	Name   string `json:"name"`
	Reason string `json:"reason"`
}

type Store struct {
	dir        string
	known      KnownPlugin
	logger     *slog.Logger
	mu         sync.Mutex
	filled     bool
	documents  map[string]diskDocument
	unreadable map[string]struct{}
	readFile   func(string) (diskDocument, error)
	writeFile  func(string, []byte, os.FileMode) error
	removeFile func(string) error
	syncDir    func(string) error
}

func Open(dir string, known KnownPlugin, logger *slog.Logger) (*Store, error) {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create plugin storage directory: %w", err)
	}

	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, fmt.Errorf("secure plugin storage directory: %w", err)
	}

	store := &Store{
		dir:        dir,
		known:      known,
		logger:     logger,
		documents:  make(map[string]diskDocument),
		unreadable: make(map[string]struct{}),
		readFile:   readDocument,
		writeFile:  fsutil.WriteFileAtomic,
		removeFile: os.Remove,
		syncDir:    syncStorageDir,
	}

	if err := store.load(); err != nil {
		return nil, err
	}

	return store, nil
}

func (s *Store) Filled() bool {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.filled
}

func (s *Store) Get(name string) (string, map[string]string, error) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if !s.knownPlugin(name) {
		return "", nil, ErrUnknownPlugin
	}

	doc, exists, err := s.document(name)

	if err != nil {
		return "", nil, err
	}

	if !exists {
		return "", map[string]string{}, nil
	}

	return doc.ID, maps.Clone(doc.Entries), nil
}

func (s *Store) document(name string) (diskDocument, bool, error) {
	if _, unreadable := s.unreadable[name]; unreadable {
		if err := s.loadDocument(name); err != nil {
			return diskDocument{}, false, err
		}
	}

	doc, exists := s.documents[name]

	return doc, exists, nil
}

func (s *Store) Patch(name, id string, operations []Operation) (PatchResult, error) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if !s.knownPlugin(name) {
		return PatchResult{}, ErrUnknownPlugin
	}

	seen := make(map[string]struct{}, len(operations))

	for _, operation := range operations {
		if _, repeated := seen[operation.Key]; repeated || len(operation.Key) > maxKeyBytes {
			return PatchResult{}, ErrInvalidPatch
		}

		seen[operation.Key] = struct{}{}
	}

	current, exists, err := s.document(name)
	if err != nil {
		return PatchResult{}, err
	}

	if id != "" && (!exists || id != current.ID) {
		return PatchResult{}, ErrStale
	}

	entries := maps.Clone(current.Entries)

	if !exists {
		entries = map[string]string{}
	}

	pluginBytes := entriesSize(entries)
	otherBytes := s.totalSize() - pluginBytes
	rejected := make([]Rejected, 0)

	for _, growing := range []bool{false, true} {
		for _, operation := range operations {
			if operation.Delete {
				if old, found := entries[operation.Key]; found {
					delete(entries, operation.Key)

					pluginBytes -= len(operation.Key) + len(old)
				}

				continue
			}

			old, found := entries[operation.Key]
			change := len(operation.Value) - len(old)

			if !found {
				change += len(operation.Key)
			}

			if growing != (!found || change > 0) {
				continue
			}

			switch {
			case growing && (pluginBytes+change > maxPluginBytes || !found && len(entries) >= maxKeys):
				rejected = append(rejected, Rejected{Key: operation.Key, Reason: "quota"})
			case growing && otherBytes+pluginBytes+change > maxTotalBytes:
				rejected = append(rejected, Rejected{Key: operation.Key, Reason: "device-full"})
			default:
				entries[operation.Key] = operation.Value
				pluginBytes += change
			}
		}
	}

	result := PatchResult{ID: current.ID, Rejected: rejected}

	if maps.Equal(current.Entries, entries) {
		return result, nil
	}

	if current.ID == "" {
		current.ID = newID()
	}

	current.Entries = entries
	current.Version = schemaVersion

	firstWrite := !s.filled

	if firstWrite {
		if _, err := s.removeFiles(isLeftover); err != nil {
			return PatchResult{}, fmt.Errorf("remove plugin storage leftovers: %w", err)
		}

		if err := s.writeMarker(); err != nil {
			return PatchResult{}, err
		}

		s.filled = true
	}

	if err := s.writeDocument(name, current); err != nil {
		if firstWrite {
			s.filled = false

			if removeErr := s.removeFile(filepath.Join(s.dir, ".imported")); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
				return PatchResult{}, errors.Join(err, fmt.Errorf("remove plugin storage marker: %w", removeErr))
			}

			if syncErr := s.syncDir(s.dir); syncErr != nil {
				return PatchResult{}, errors.Join(err, fmt.Errorf("sync plugin storage directory: %w", syncErr))
			}
		}

		return PatchResult{}, err
	}

	s.documents[name] = current
	result.ID = current.ID

	return result, nil
}

func (s *Store) Import(plugins map[string]map[string]string) (ImportResult, error) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.filled {
		return ImportResult{}, ErrAlreadyFilled
	}

	if _, err := s.removeFiles(isLeftover); err != nil {
		return ImportResult{}, fmt.Errorf("remove plugin storage leftovers: %w", err)
	}

	result := ImportResult{Imported: make([]string, 0), Skipped: make([]ImportSkip, 0)}
	added := make(map[string]diskDocument)
	written := make([]string, 0, len(plugins))
	totalBytes := 0

	cleanup := func() {
		for _, name := range written {
			_ = s.removeFile(s.documentPath(name))
		}

		_ = s.removeFile(filepath.Join(s.dir, ".imported"))
		_ = s.syncDir(s.dir)
	}

	for _, name := range slices.Sorted(maps.Keys(plugins)) {
		if !s.knownPlugin(name) {
			result.Skipped = append(result.Skipped, ImportSkip{Name: name, Reason: "unknown-plugin"})

			continue
		}

		entries := plugins[name]

		if entries == nil || validateEntries(entries) != nil {
			result.Skipped = append(result.Skipped, ImportSkip{Name: name, Reason: "invalid"})

			continue
		}

		used := entriesSize(entries)

		if used > maxPluginBytes {
			result.Skipped = append(result.Skipped, ImportSkip{Name: name, Reason: "quota"})

			continue
		}

		if totalBytes+used > maxTotalBytes {
			result.Skipped = append(result.Skipped, ImportSkip{Name: name, Reason: "device-full"})

			continue
		}

		doc := diskDocument{Version: schemaVersion, ID: newID(), Entries: maps.Clone(entries)}
		written = append(written, name)

		if err := s.writeDocument(name, doc); err != nil {
			cleanup()

			return ImportResult{}, err
		}

		added[name] = doc
		totalBytes += used
		result.Imported = append(result.Imported, name)
	}

	if err := s.writeMarker(); err != nil {
		cleanup()

		return ImportResult{}, err
	}

	s.documents = added
	s.filled = true

	return result, nil
}

func (s *Store) Remove(name string) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	if !validPathName(name) {
		return ErrUnknownPlugin
	}

	if err := s.removeFile(s.documentPath(name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove plugin storage file: %w", err)
	}

	delete(s.documents, name)
	delete(s.unreadable, name)

	if err := s.removeFile(s.backupPath(name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove plugin storage backup: %w", err)
	}

	return s.syncDir(s.dir)
}

func (s *Store) load() error {
	if _, err := s.removeFiles(isTemporary); err != nil {
		s.logger.Warn("plugin storage temporary-file cleanup failed", "reason", "remove failed")
	}

	markerPath := filepath.Join(s.dir, ".imported")
	_, err := os.Stat(markerPath)
	if errors.Is(err, os.ErrNotExist) {
		removed, cleanupErr := s.removeFiles(isLeftover)

		if removed > 0 {
			s.logger.Warn("removed plugin shared data without import marker", "count", removed)
		}

		if cleanupErr != nil {
			s.logger.Warn("plugin storage leftover cleanup failed", "reason", "remove failed")
		}

		return nil
	}

	if err != nil {
		return fmt.Errorf("read plugin storage marker: %w", err)
	}

	s.filled = true

	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return fmt.Errorf("read plugin storage directory: %w", err)
	}

	for _, entry := range entries {
		name, isJSON := strings.CutSuffix(entry.Name(), ".json")

		if !isJSON || entry.IsDir() || !validPathName(name) {
			continue
		}

		if err := s.loadDocument(name); err != nil {
			s.logger.Warn("could not read plugin shared data", "plugin", name)
		}
	}

	return nil
}

func (s *Store) loadDocument(name string) error {
	doc, err := s.readFile(s.documentPath(name))

	switch {
	case errors.Is(err, errDamaged):
		if renameErr := os.Rename(s.documentPath(name), s.backupPath(name)); renameErr != nil {
			s.unreadable[name] = struct{}{}

			delete(s.documents, name)
			s.logger.Warn("damaged plugin shared data could not be backed up", "plugin", name, "reason", "rename failed")

			return renameErr
		}

		delete(s.documents, name)
		s.logger.Warn("damaged plugin shared data was backed up", "plugin", name, "reason", "invalid document")
	case err != nil && !errors.Is(err, os.ErrNotExist):
		s.unreadable[name] = struct{}{}

		delete(s.documents, name)

		return err
	case errors.Is(err, os.ErrNotExist):
		delete(s.documents, name)
	case err == nil:
		s.documents[name] = doc
	}

	delete(s.unreadable, name)

	return nil
}

func (s *Store) writeDocument(name string, doc diskDocument) error {
	data, err := json.Marshal(doc)
	if err != nil {
		return fmt.Errorf("encode plugin storage file: %w", err)
	}

	path := s.documentPath(name)

	return s.write(path, data)
}

func (s *Store) writeMarker() error {
	return s.write(filepath.Join(s.dir, ".imported"), []byte("1\n"))
}

func (s *Store) write(path string, data []byte) error {
	err := s.writeFile(path, data, 0o600)
	if err == nil {
		return nil
	}

	if written, readErr := os.ReadFile(path); readErr == nil && bytes.Equal(written, data) {
		return nil
	}

	if errors.Is(err, syscall.ENOSPC) {
		return fmt.Errorf("%w: %w", ErrStorageFull, err)
	}

	return err
}

func (s *Store) removeFiles(match func(string) bool) (int, error) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return 0, err
	}

	removed := 0

	for _, entry := range entries {
		if entry.IsDir() || !match(entry.Name()) {
			continue
		}

		if err := s.removeFile(filepath.Join(s.dir, entry.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
			return removed, err
		}

		removed++
	}

	return removed, nil
}

func isTemporary(name string) bool { return strings.HasPrefix(name, ".atomic-") }

func isDocument(name string) bool { return strings.HasSuffix(name, ".json") }

func isLeftover(name string) bool {
	return isTemporary(name) || isDocument(name) || strings.HasSuffix(name, ".json.bak")
}

func (s *Store) documentPath(name string) string { return filepath.Join(s.dir, name+".json") }

func (s *Store) backupPath(name string) string { return s.documentPath(name) + ".bak" }

func (s *Store) knownPlugin(name string) bool {
	return validPathName(name) && s.known(name)
}

func readDocument(path string) (diskDocument, error) {
	file, err := os.Open(path)
	if err != nil {
		return diskDocument{}, err
	}

	defer func() { _ = file.Close() }()

	data, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if err != nil {
		return diskDocument{}, err
	}

	var doc diskDocument

	if len(data) > maxFileBytes || json.Unmarshal(data, &doc) != nil || doc.Version != schemaVersion || len(doc.ID) != 16 ||
		doc.Entries == nil || validateEntries(doc.Entries) != nil || entriesSize(doc.Entries) > maxPluginBytes {
		return diskDocument{}, errDamaged
	}

	return doc, nil
}

func validateEntries(entries map[string]string) error {
	if len(entries) > maxKeys {
		return errors.New("plugin storage file has too many keys")
	}

	for key := range entries {
		if len(key) > maxKeyBytes {
			return errors.New("plugin storage key exceeds limit")
		}
	}

	return nil
}

func entriesSize(entries map[string]string) int {
	total := 0

	for key, value := range entries {
		total += len(key) + len(value)
	}

	return total
}

func (s *Store) totalSize() int {
	total := 0

	for _, doc := range s.documents {
		total += entriesSize(doc.Entries)
	}

	return total + len(s.unreadable)*maxPluginBytes
}

func newID() string {
	raw := make([]byte, 8)

	_, _ = rand.Read(raw)

	return hex.EncodeToString(raw)
}

func validPathName(name string) bool {
	return name != "" && name[0] != '.' && !strings.ContainsAny(name, `/\\`)
}

func syncStorageDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}

	defer func() { _ = dir.Close() }()

	return dir.Sync()
}
