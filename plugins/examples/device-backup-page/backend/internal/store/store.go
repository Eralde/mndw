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
	"strings"
	"sync"
	"time"
)

// Defaults of the settings (the owner's answers).
const (
	DefaultCron      = "30 3 * * *"
	DefaultKeepLocal = 7
	DefaultSubfolder = "mndw-backups"
	DefaultKeepCloud = 7
	MinKeepLocal     = 1
	MaxKeepLocal     = 30
	MinKeepCloud     = 1
	MaxKeepCloud     = 30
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

// CloudWebDAV holds the WebDAV destination and its login. Password is kept
// only in cloud.json and is never part of a page response.
type CloudWebDAV struct {
	URL      string `json:"url"`
	User     string `json:"user"`
	Password string `json:"password"`
}

// CloudS3 holds an S3-compatible destination and its keys. SecretKey is kept
// only in cloud.json and is never part of a page response.
type CloudS3 struct {
	Endpoint  string `json:"endpoint"`
	Region    string `json:"region"`
	Bucket    string `json:"bucket"`
	AccessKey string `json:"accessKey"`
	SecretKey string `json:"secretKey"`
}

// Cloud is the saved destination. Only the block selected by Kind is stored.
type Cloud struct {
	Enabled   bool         `json:"enabled"`
	Kind      string       `json:"kind"`
	Folder    string       `json:"folder"`
	KeepCloud int          `json:"keepCloud"`
	NoDelete  bool         `json:"noDelete"`
	SavedAt   time.Time    `json:"savedAt"`
	WebDAV    *CloudWebDAV `json:"webdav,omitempty"`
	S3        *CloudS3     `json:"s3,omitempty"`
}

// CloudSent is a local copy confirmed at the current cloud destination.
type CloudSent struct {
	Name       string    `json:"name"`
	At         time.Time `json:"at"`
	DurationMs int64     `json:"durationMs"`
}

// CloudOwed is a copy that must be sent after restart. Retry timing is held in
// memory; only the attempt number is durable.
type CloudOwed struct {
	Name    string `json:"name"`
	Attempt int    `json:"attempt"`
}

// CloudLast is the last upload result. It contains diagnostic metadata only,
// never a URL, login, key, or response text.
type CloudLast struct {
	Name         string    `json:"name"`
	OK           bool      `json:"ok"`
	Code         string    `json:"code,omitempty"`
	RemoteStatus int       `json:"remoteStatus,omitempty"`
	Step         string    `json:"step,omitempty"`
	Host         string    `json:"host,omitempty"`
	At           time.Time `json:"at"`
	DurationMs   int64     `json:"durationMs,omitempty"`
}

// CloudRemote is the latest folder listing summary and its warning, if any.
type CloudRemote struct {
	Count    int        `json:"count"`
	Newest   string     `json:"newest,omitempty"`
	ListedAt *time.Time `json:"listedAt,omitempty"`
	Warning  string     `json:"warning,omitempty"`
}

// CloudState contains upload progress that must survive a restart. It has no
// retry time: the router's wall clock can change while the process is stopped.
type CloudState struct {
	Sent   []CloudSent  `json:"sent,omitempty"`
	Owed   *CloudOwed   `json:"owed,omitempty"`
	Last   *CloudLast   `json:"last,omitempty"`
	Remote *CloudRemote `json:"remote,omitempty"`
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

	if err := removeCloudTemps(dir); err != nil {
		return nil, err
	}

	return &Store{dir: dir}, nil
}

// Cloud returns the saved destination, or disabled defaults when its file is
// missing or damaged.
func (s *Store) Cloud() Cloud {
	cloud := Cloud{Kind: "webdav", Folder: DefaultSubfolder, KeepCloud: DefaultKeepCloud}

	s.mu.Lock()

	defer s.mu.Unlock()

	loaded := cloud

	if found, _ := s.read("cloud.json", &loaded); found {
		cloud = loaded
	}

	return cloud
}

// SaveCloud replaces cloud.json and drops the inactive kind's secret.
func (s *Store) SaveCloud(cloud Cloud) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	previous := Cloud{Kind: "webdav", Folder: DefaultSubfolder}

	if _, err := s.read("cloud.json", &previous); err != nil {
		return err
	}

	switch cloud.Kind {
	case "webdav":
		cloud.S3 = nil
	case "s3":
		cloud.WebDAV = nil
	default:
		cloud.WebDAV, cloud.S3 = nil, nil
	}

	if cloudDestination(previous) != cloudDestination(cloud) {
		if err := os.Remove(filepath.Join(s.dir, "cloud-state.json")); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}

	return s.write("cloud.json", cloud)
}

type cloudDestinationKey struct {
	kind     string
	folder   string
	url      string
	user     string
	endpoint string
	bucket   string
}

func cloudDestination(cloud Cloud) cloudDestinationKey {
	destination := cloudDestinationKey{kind: cloud.Kind, folder: cloud.Folder}

	switch cloud.Kind {
	case "webdav":
		if cloud.WebDAV != nil {
			destination.url, destination.user = cloud.WebDAV.URL, cloud.WebDAV.User
		}
	case "s3":
		if cloud.S3 != nil {
			destination.endpoint, destination.bucket = cloud.S3.Endpoint, cloud.S3.Bucket
		}
	}

	return destination
}

// ForgetCloud removes both cloud files and temporary settings writes.
func (s *Store) ForgetCloud() error {
	s.mu.Lock()

	defer s.mu.Unlock()

	var result error

	for _, name := range []string{"cloud.json", "cloud-state.json"} {
		err := os.Remove(filepath.Join(s.dir, name))

		if err != nil && !errors.Is(err, os.ErrNotExist) {
			result = errors.Join(result, err)
		}
	}

	return errors.Join(result, removeCloudTemps(s.dir))
}

// CloudState returns the durable upload state, or an empty state when its file
// is missing or damaged.
func (s *Store) CloudState() CloudState {
	var state CloudState

	s.mu.Lock()

	defer s.mu.Unlock()

	if found, _ := s.read("cloud-state.json", &state); !found {
		return CloudState{}
	}

	return state
}

// UpdateCloudState changes the cloud state under one lock so concurrent upload
// and retention updates cannot undo each other.
func (s *Store) UpdateCloudState(change func(*CloudState)) error {
	s.mu.Lock()

	defer s.mu.Unlock()

	var state CloudState

	if found, _ := s.read("cloud-state.json", &state); !found {
		state = CloudState{}
	}

	change(&state)

	return s.write("cloud-state.json", state)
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

// removeCloudTemps drops settings files left between the temporary write and
// rename. These files contain credentials just like cloud.json.
func removeCloudTemps(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}

	var result error

	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), "cloud.json.tmp-") {
			continue
		}

		err := os.Remove(filepath.Join(dir, entry.Name()))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			result = errors.Join(result, err)
		}
	}

	return result
}
