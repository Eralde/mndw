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

	// MaxNewPerRead bounds the clients one read may announce. More than that in five minutes is not people arriving
	// but a memory that lost its past (a restored or replaced file, a changed address scheme): one message per
	// client would be a flood and would also pick arbitrary ones, so such a read learns them silently.
	MaxNewPerRead = 10
	// MaxReadGap is how long the memory may have gone without a read for its news to still be news. After a longer
	// gap (background access was off, the daemon was down) a client that is online now has been on the network for
	// a long time unseen, so "new" would be a statement about the memory, not about the network.
	MaxReadGap = 24 * time.Hour

	fileVersion = 1
)

// NewClient is a client the memory has not seen before, as its row of the device list describes it. A part the row
// does not have is empty: Name, IP, and Link.Port and Link.Band as in Entry.
type NewClient struct {
	MAC string
	// RandomMAC: the address has the locally administered bit, so the client may show up again under another one.
	RandomMAC bool
	Name      string
	IP        string
	Link      Link
}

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
	// BlindUntil is when the last client pushed out by the bound would have been forgotten anyway (Unix
	// milliseconds). Until then a client that is not in the memory may be one of the pushed out ones.
	BlindUntil int64 `json:"blindUntil,omitempty"`
}

// Store is the bounded, pruned memory and its file. RAM is the source of truth; the file is rewritten by Flush
// under the wear policy above.
type Store struct {
	path   string
	logger *slog.Logger

	mu      sync.Mutex
	entries map[string]*Entry
	// lastWrite is the time of the last write attempt: a failed write also waits for the next interval of the wear
	// policy (Flush). Only a read with new clients waiting tries again at once.
	lastWrite time.Time
	// changed: an entry was added, removed or got another link since the last write. seenOnly: only lastSeen moved.
	changed  bool
	seenOnly bool
	readAt   time.Time

	// relearn: the memory knows nothing (an empty start, after Clear, after a long gap), so the next read that sees
	// a client only learns. A read with no clients says nothing about the network and does not end it.
	relearn    bool
	blindUntil int64
	// waiting holds the new clients whose entry is not on disk yet; they are announced after the write.
	waiting []NewClient
	onNew   func(NewClient)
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

	// A file from a wrong clock must not keep the event silent for longer than a client is remembered.
	store.blindUntil = min(store.blindUntil, at.Add(Retention).UnixMilli())

	store.Prune(at)

	store.relearn = len(store.entries) == 0

	return store
}

// OnNewClient sets the function that is told, one call per client and outside the store's lock, about each client
// seen for the first time. Set it before the first read.
func (s *Store) OnNewClient(announce func(NewClient)) {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.onNew = announce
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

	s.blindUntil = document.BlindUntil

	s.evictOver()
}

// Observe records that mac was seen online with link at `at`. It never announces: ObserveBatch is the read.
func (s *Store) Observe(mac string, link Link, at time.Time) {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.record(mac, link, at)
	s.evictOver()
}

// ObserveBatch records one successful read of the device list. It announces the clients the memory has not seen
// before when it can know that they are new, and never announces:
//   - a client the device has registered (its row says so): the person has given it a place already;
//   - the clients of the first read that has any, when the memory knew nothing (a first start, an unreadable file,
//     after Clear, after more than MaxReadGap without a read);
//   - while a client pushed out by the bound could still be remembered, which would make it "new" again;
//   - when more than MaxNewPerRead are new at once, counting the ones still waiting for a write.
//
// A client unseen for Retention is not in the memory, so it counts as new. An announcement waits for the write of
// the file: a restart between the two would otherwise find the client new a second time. Clients learned without an
// announcement are written at once for the same reason.
func (s *Store) ObserveBatch(observations []Observation, at time.Time) {
	announce, onNew := s.observeBatch(observations, at)

	if onNew == nil {
		return
	}

	for _, client := range announce {
		onNew(client)
	}
}

func (s *Store) observeBatch(observations []Observation, at time.Time) ([]NewClient, func(NewClient)) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.gapBefore(at) {
		s.relearn = true
	}

	s.prune(at)

	// The read that pushes a client out still announces: until then the memory lost nothing.
	silent := at.UnixMilli() < s.blindUntil || (s.relearn && len(observations) > 0)

	if len(observations) > 0 {
		s.relearn = false
	}

	var fresh []NewClient

	for _, observation := range observations {
		if s.record(observation.MAC, observation.Link, at) && !observation.Registered {
			fresh = append(fresh, NewClient{
				MAC:       observation.MAC,
				RandomMAC: isRandomMAC(observation.MAC),
				Name:      observation.Name,
				IP:        observation.IP,
				Link:      observation.Link,
			})
		}
	}

	s.evictOver()

	pending := len(s.waiting) + len(fresh)
	reason := ""

	switch {
	case silent:
		reason = "the memory is new or full and cannot tell a pushed out client from a new one"
	case pending > MaxNewPerRead:
		reason = "too many new clients in one read"
	}

	if reason != "" {
		if pending > 0 {
			s.logger.Info("client link memory learned clients without announcing them", "count", pending, "reason", reason)

			// Clients that waited are dropped with the read: they would be announced late, with an old address.
			s.waiting = nil

			if err := s.write(at); err != nil {
				s.logger.Warn("client link memory write failed", "error", err)
			}
		}

		return nil, nil
	}

	s.waiting = append(s.waiting, fresh...)

	if len(s.waiting) == 0 {
		return nil, nil
	}

	// A failed write keeps them waiting for the next read; they are not announced from a memory a restart forgets.
	if err := s.write(at); err != nil {
		s.logger.Warn("client link memory write failed; new clients wait", "error", err, "waiting", len(s.waiting))

		return nil, nil
	}

	announce := s.waiting
	s.waiting = nil

	return announce, s.onNew
}

// gapBefore says that the memory has gone without a read for longer than MaxReadGap. It looks at the memory as it was
// before the read.
func (s *Store) gapBefore(at time.Time) bool {
	last := s.lastActivity()

	return !last.IsZero() && at.Sub(last) > MaxReadGap
}

// lastActivity is the latest sign that the memory took part in a read: the last read of this process, else the
// newest lastSeen (after a restart; the file can be a few hours behind).
func (s *Store) lastActivity() time.Time {
	latest := s.readAt

	for _, entry := range s.entries {
		if seen := time.UnixMilli(entry.LastSeen); seen.After(latest) {
			latest = seen
		}
	}

	return latest
}

// record stores one sighting and reports whether the client was not in the memory. Callers hold the lock.
func (s *Store) record(mac string, link Link, at time.Time) bool {
	millis := at.UnixMilli()
	entry := s.entries[mac]

	switch {
	case entry == nil:
		s.entries[mac] = &Entry{
			MAC: mac, Kind: link.Kind, Node: link.Node, Port: link.Port, Band: link.Band,
			FirstSeen: millis, LastSeen: millis,
		}
		s.changed = true

		return true
	case entry.Kind != link.Kind || entry.Node != link.Node || entry.Port != link.Port:
		entry.Kind, entry.Node, entry.Port, entry.Band = link.Kind, link.Node, link.Port, link.Band
		entry.LastSeen = max(entry.LastSeen, millis)
		s.changed = true
	case entry.Band != link.Band:
		// Band steering moves a client between bands all day and the UI does not show the band, so it waits for
		// the slow write like lastSeen does.
		entry.Band = link.Band
		entry.LastSeen = max(entry.LastSeen, millis)
		s.seenOnly = true
	default:
		// A read with a clock that went back must not make a known client look old.
		entry.LastSeen = max(entry.LastSeen, millis)
		s.seenOnly = true
	}

	return false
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

		// Until the pushed out client would have expired, a client missing from the memory may be this one.
		s.blindUntil = max(s.blindUntil, entry.LastSeen+Retention.Milliseconds())
	}

	s.changed = true
}

// Prune drops the entries not seen for Retention.
func (s *Store) Prune(at time.Time) {
	s.mu.Lock()

	defer s.mu.Unlock()

	s.prune(at)
}

func (s *Store) prune(at time.Time) {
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

	return s.write(at)
}

// write rewrites the file now. Callers hold the lock. A failed write also moves lastWrite, so Flush waits for its
// next interval; a read with new clients waiting calls write again on its own.
func (s *Store) write(at time.Time) error {
	s.lastWrite = at

	data, err := json.Marshal(fileDocument{Version: fileVersion, Entries: s.sorted(), BlindUntil: s.blindUntil})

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

// Clear forgets everything: the file and RAM. The file goes first: when it cannot be removed the memory stays as it was,
// so that what this process shows is what the next start reads, and the caller gets the error.
func (s *Store) Clear() error {
	s.mu.Lock()

	defer s.mu.Unlock()

	if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove client link memory: %w", err)
	}

	s.entries = map[string]*Entry{}
	s.changed = false
	s.seenOnly = false
	s.readAt = time.Time{}
	s.relearn = true
	s.blindUntil = 0
	s.waiting = nil

	return nil
}
