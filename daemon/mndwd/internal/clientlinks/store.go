package clientlinks

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"mndwd/internal/fsutil"
)

const (
	// MaxEntries bounds the memory: at most about 95 KB on flash (the longest entries), a little more in RAM.
	MaxEntries = 500
	// Retention is how long a client is remembered after it was last seen online.
	Retention = 90 * 24 * time.Hour

	// changeFlushInterval coalesces writes of a new entry or a changed kind, node or port; seenFlushInterval spaces
	// the writes that only move lastSeen or the band. Flash wear is the reason for both.
	changeFlushInterval = 10 * time.Minute
	seenFlushInterval   = 6 * time.Hour

	fileVersion = 1
)

// Entry is one remembered client. Times are Unix milliseconds.
type Entry struct {
	MAC       string `json:"mac"`
	Kind      string `json:"kind"`
	Node      Node   `json:"node"`
	Port      string `json:"port,omitempty"`
	Band      string `json:"band,omitempty"`
	FirstSeen int64  `json:"firstSeen"`
	LastSeen  int64  `json:"lastSeen"`
}

type fileDocument struct {
	Version int     `json:"version"`
	Entries []Entry `json:"entries"`
}

// Store is the bounded, pruned memory and its file. RAM is the source of truth; the file is rewritten by Flush
// under the wear policy above.
type Store struct {
	path   string
	logger *slog.Logger

	mu      sync.Mutex
	entries map[string]*Entry
	// lastWrite is the time of the last write attempt: a failed write also waits for the next interval instead of
	// retrying on every read.
	lastWrite time.Time
	// changed: an entry was added, removed or got another link since the last write. seenOnly: only lastSeen moved.
	changed  bool
	seenOnly bool
	readAt   time.Time
}

// OpenStore loads the file (a missing or unreadable one gives an empty memory) and prunes it at `at`.
func OpenStore(path string, at time.Time, logger *slog.Logger) *Store {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}

	store := &Store{path: path, logger: logger, entries: map[string]*Entry{}}
	raw, err := os.ReadFile(path)

	switch {
	case errors.Is(err, os.ErrNotExist):
	case err != nil:
		logger.Warn("client link memory unreadable; starting empty", "error", err)
	default:
		store.load(raw)

		store.lastWrite = at
	}

	store.Prune(at)

	return store
}

func (s *Store) load(raw []byte) {
	var document fileDocument

	if err := json.Unmarshal(raw, &document); err != nil || document.Version != fileVersion {
		s.logger.Warn("client link memory has an unknown format; starting empty", "error", err)

		return
	}

	for index := range document.Entries {
		entry := document.Entries[index]
		mac, valid := normalizeMAC(entry.MAC)

		if !valid || (entry.Kind != KindWired && entry.Kind != KindWiFi) {
			s.changed = true

			continue
		}

		entry.MAC = mac
		s.entries[mac] = &entry
	}

	s.evictOver()
}

// Observe records that mac was seen online with link at `at`.
func (s *Store) Observe(mac string, link Link, at time.Time) {
	s.mu.Lock()

	defer s.mu.Unlock()

	millis := at.UnixMilli()
	entry := s.entries[mac]

	switch {
	case entry == nil:
		s.entries[mac] = &Entry{
			MAC: mac, Kind: link.Kind, Node: link.Node, Port: link.Port, Band: link.Band,
			FirstSeen: millis, LastSeen: millis,
		}
		s.changed = true

		s.evictOver()
	case entry.Kind != link.Kind || entry.Node != link.Node || entry.Port != link.Port:
		entry.Kind, entry.Node, entry.Port, entry.Band = link.Kind, link.Node, link.Port, link.Band
		entry.LastSeen = millis
		s.changed = true
	case entry.Band != link.Band:
		// Band steering moves a client between bands all day and the UI does not show the band, so it waits for
		// the slow write like lastSeen does.
		entry.Band = link.Band
		entry.LastSeen = millis
		s.seenOnly = true
	default:
		entry.LastSeen = millis
		s.seenOnly = true
	}
}

// evictOver drops the entries with the oldest lastSeen until the bound holds. Callers hold the lock (or own the
// store).
func (s *Store) evictOver() {
	if len(s.entries) <= MaxEntries {
		return
	}

	all := s.sorted()

	for _, entry := range all[MaxEntries:] {
		delete(s.entries, entry.MAC)
	}

	s.changed = true
}

// Prune drops the entries not seen for Retention.
func (s *Store) Prune(at time.Time) {
	s.mu.Lock()

	defer s.mu.Unlock()

	limit := at.Add(-Retention).UnixMilli()

	for mac, entry := range s.entries {
		if entry.LastSeen < limit {
			delete(s.entries, mac)

			s.changed = true
		}
	}
}

// MarkRead notes the time of the last successful device read.
func (s *Store) MarkRead(at time.Time) {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.readAt = at
}

// ReadAt is the time of the last successful device read, zero before the first one.
func (s *Store) ReadAt() time.Time {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.readAt
}

// Entries returns a copy, newest lastSeen first.
func (s *Store) Entries() []Entry {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.sorted()
}

func (s *Store) sorted() []Entry {
	all := make([]Entry, 0, len(s.entries))

	for _, entry := range s.entries {
		all = append(all, *entry)
	}

	sort.Slice(all, func(left, right int) bool {
		if all[left].LastSeen != all[right].LastSeen {
			return all[left].LastSeen > all[right].LastSeen
		}

		return all[left].MAC < all[right].MAC
	})

	return all
}

// Flush writes the file when the wear policy allows it at `at`: changes at most every 10 minutes, a lastSeen or
// band-only difference every 6 hours. force writes any pending difference (a clean stop).
func (s *Store) Flush(at time.Time, force bool) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	if !s.changed && !s.seenOnly {
		return nil
	}

	sinceWrite := at.Sub(s.lastWrite)

	due := force || sinceWrite >= seenFlushInterval || (s.changed && sinceWrite >= changeFlushInterval)

	if !due {
		return nil
	}

	s.lastWrite = at

	data, err := json.Marshal(fileDocument{Version: fileVersion, Entries: s.sorted()})

	if err != nil {
		return fmt.Errorf("encode client link memory: %w", err)
	}

	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return fmt.Errorf("create client link memory directory: %w", err)
	}

	if err := fsutil.WriteFileAtomic(s.path, data, 0o600); err != nil {
		return err
	}

	s.changed = false
	s.seenOnly = false

	return nil
}

// Clear forgets everything: RAM and the file.
func (s *Store) Clear() error {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.entries = map[string]*Entry{}
	s.changed = false
	s.seenOnly = false
	s.readAt = time.Time{}

	if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove client link memory: %w", err)
	}

	return nil
}
