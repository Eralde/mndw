// Package store keeps the plugin's own files in its data directory: the
// settings, the index of copies and the record of the last run. A file that is
// missing or damaged reads as absent: the settings fall back to defaults, the
// index is rebuilt from the disk, the run record is empty.
package store

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Defaults of the settings (the owner's answers).
const (
	DefaultCron      = "30 3 * * *"
	DefaultKeepLocal = 7
	DefaultSubfolder = "mndw-backups"
	MinKeepLocal     = 1
	MaxKeepLocal     = 30
)

// Settings are what the page edits. SavedAt is set by every save: a schedule
// looks forward from the moment it was saved.
type Settings struct {
	Enabled   bool      `json:"enabled"`
	Cron      string    `json:"cron"`
	KeepLocal int       `json:"keepLocal"`
	Disk      string    `json:"disk"`
	Subfolder string    `json:"subfolder"`
	SavedAt   time.Time `json:"savedAt"`
}

// Copy is one finished backup in the index.
type Copy struct {
	Name       string    `json:"name"`
	Size       int64     `json:"size"`
	Time       time.Time `json:"time"`
	DurationMs int64     `json:"durationMs"`
	Disk       string    `json:"disk"`
	Folder     string    `json:"folder"`

	// Unconfirmed: the router did not answer in time, then stopped writing the
	// file. The plugin kept it because it is big enough to be a backup, but it
	// cannot tell whether the router finished it.
	Unconfirmed bool `json:"unconfirmed,omitempty"`
}

// Run is the record of one run.
type Run struct {
	Trigger    string    `json:"trigger"`
	Attempt    int       `json:"attempt,omitempty"`
	StartedAt  time.Time `json:"startedAt"`
	FinishedAt time.Time `json:"finishedAt"`
	OK         bool      `json:"ok"`
	Code       string    `json:"code,omitempty"`
	Message    string    `json:"message,omitempty"`
	DurationMs int64     `json:"durationMs"`
	Size       int64     `json:"size,omitempty"`
	Name       string    `json:"name,omitempty"`

	// Unconfirmed: the run timed out but its file was kept, as Name (see Copy).
	Unconfirmed bool `json:"unconfirmed,omitempty"`
}

// State is the run record and the latest slot that was too old to run.
type State struct {
	Last   *Run       `json:"last,omitempty"`
	Missed *time.Time `json:"missed,omitempty"`
}

// Store reads and writes the files. Calls are safe from several goroutines.
type Store struct {
	dir string
	mu  sync.Mutex
}

// Open returns a Store for the directory, creating it.
func Open(dir string) (*Store, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}

	return &Store{dir: dir}, nil
}

// Settings returns the saved settings, or the defaults.
func (s *Store) Settings() Settings {
	settings := Settings{Cron: DefaultCron, KeepLocal: DefaultKeepLocal, Subfolder: DefaultSubfolder}

	s.mu.Lock()

	defer s.mu.Unlock()

	loaded := settings

	if found, _ := s.read("settings.json", &loaded); found {
		settings = loaded
	}

	return settings
}

// SaveSettings replaces the settings.
func (s *Store) SaveSettings(settings Settings) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.write("settings.json", settings)
}

// Index returns the copies and whether the index file was there.
func (s *Store) Index() ([]Copy, bool) {
	var copies []Copy

	s.mu.Lock()

	defer s.mu.Unlock()

	if found, _ := s.read("index.json", &copies); !found {
		return nil, false
	}

	return copies, true
}

// SaveIndex replaces the index.
func (s *Store) SaveIndex(copies []Copy) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	if copies == nil {
		copies = []Copy{}
	}

	return s.write("index.json", copies)
}

// ClearIndex forgets the index, so it is rebuilt from the disk when next needed.
func (s *Store) ClearIndex() error {
	s.mu.Lock()

	defer s.mu.Unlock()

	err := os.Remove(filepath.Join(s.dir, "index.json"))

	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	return err
}

// State returns the run record.
func (s *Store) State() State {
	var state State

	s.mu.Lock()

	defer s.mu.Unlock()

	if found, _ := s.read("state.json", &state); !found {
		return State{}
	}

	return state
}

// UpdateState changes the run record under one lock, so two writers (the end of
// a run and a missed slot) never undo each other.
func (s *Store) UpdateState(change func(*State)) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	var state State

	if found, _ := s.read("state.json", &state); !found {
		state = State{}
	}

	change(&state)

	return s.write("state.json", state)
}

// SaveState replaces the run record.
func (s *Store) SaveState(state State) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.write("state.json", state)
}

// read decodes the file into out. A missing or damaged file is not found.
func (s *Store) read(name string, out any) (bool, error) {
	data, err := os.ReadFile(filepath.Join(s.dir, name))

	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}

	if err != nil {
		return false, err
	}

	if json.Unmarshal(data, out) != nil {
		return false, nil
	}

	return true, nil
}

// write replaces the file whole: a crash leaves the old one or the new one.
func (s *Store) write(name string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}

	file, err := os.CreateTemp(s.dir, name+".tmp-*")
	if err != nil {
		return err
	}

	_, writeErr := file.Write(data)
	closeErr := file.Close()

	if err := errors.Join(writeErr, closeErr); err != nil {
		_ = os.Remove(file.Name())

		return err
	}

	if err := os.Rename(file.Name(), filepath.Join(s.dir, name)); err != nil {
		_ = os.Remove(file.Name())

		return err
	}

	return nil
}
