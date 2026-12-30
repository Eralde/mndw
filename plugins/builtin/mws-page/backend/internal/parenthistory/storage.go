package parenthistory

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const maxFileSize = 128 << 10

var ErrCorrupt = errors.New("parent history file is unreadable, invalid, or has an unsupported version")

type Store struct {
	path string
}

func NewStore(dataDir string) *Store {
	return &Store{path: filepath.Join(dataDir, "parent-history.json")}
}

func (store *Store) Path() string {
	return store.path
}

// CleanTemporaryFiles removes incomplete atomic-write files left by a crash.
func (store *Store) CleanTemporaryFiles() error {
	entries, err := os.ReadDir(filepath.Dir(store.path))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return fmt.Errorf("read parent history directory: %w", err)
	}

	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), ".parent-history-") || !entry.Type().IsRegular() {
			continue
		}

		if err := os.Remove(filepath.Join(filepath.Dir(store.path), entry.Name())); err != nil {
			return fmt.Errorf("remove stale parent history temp file: %w", err)
		}
	}

	return nil
}

func (store *Store) Load() (Document, error) {
	data, err := os.ReadFile(store.path)
	if errors.Is(err, os.ErrNotExist) {
		return emptyDocument(), nil
	}

	if err != nil {
		if renameErr := os.Rename(store.path, store.path+".bad"); renameErr != nil {
			return Document{}, fmt.Errorf("quarantine unreadable parent history: %w", renameErr)
		}

		return emptyDocument(), ErrCorrupt
	}

	var document Document

	if len(data) > maxFileSize || json.Unmarshal(data, &document) != nil || document.Version != 1 || document.Events == nil || document.Links == nil {
		if renameErr := os.Rename(store.path, store.path+".bad"); renameErr != nil {
			return Document{}, fmt.Errorf("quarantine corrupt parent history: %w", renameErr)
		}

		return emptyDocument(), ErrCorrupt
	}

	sort.SliceStable(document.Events, func(left, right int) bool { return document.Events[left].T < document.Events[right].T })

	// The file may be edited by hand; a reboot with no usable MAC would make the page reject the whole history.
	reboots := document.Reboots[:0]

	for _, reboot := range document.Reboots {
		if validMAC(reboot.MAC) && reboot.T >= 0 {
			reboot.MAC = strings.ToLower(reboot.MAC)
			reboots = append(reboots, reboot)
		}
	}

	document.Reboots = reboots

	return document, nil
}

// Save writes a bounded document atomically and returns the pruned version.
func (store *Store) Save(document Document) (Document, error) {
	if document.Version != 1 {
		return Document{}, fmt.Errorf("save parent history: unsupported version %d", document.Version)
	}

	document.Events = append([]Event{}, document.Events...)

	if document.Events == nil {
		document.Events = []Event{}
	}

	if len(document.Reboots) == 0 {
		document.Reboots = nil
	} else {
		document.Reboots = append([]Reboot{}, document.Reboots...)
	}

	links := make(map[string][]Parent, len(document.Links))

	for mac, parents := range document.Links {
		links[mac] = append([]Parent{}, parents...)
	}

	document.Links = links

	if document.Links == nil {
		document.Links = map[string][]Parent{}
	}

	sort.SliceStable(document.Events, func(left, right int) bool { return document.Events[left].T < document.Events[right].T })

	data, encodeErr := json.Marshal(document)

	if encodeErr != nil {
		return Document{}, fmt.Errorf("encode parent history: %w", encodeErr)
	}

	for len(data) > maxFileSize && len(document.Events) > 0 {
		original := document.Events
		low, high := 1, len(original)
		best := len(original)

		for low <= high {
			middle := low + (high-low)/2
			document.Events = original[middle:]
			candidate, marshalErr := json.Marshal(document)

			if marshalErr != nil {
				return Document{}, fmt.Errorf("encode parent history: %w", marshalErr)
			}

			if len(candidate) <= maxFileSize {
				best = middle
				high = middle - 1
			} else {
				low = middle + 1
			}
		}

		document.Events = append([]Event{}, original[best:]...)
		data, encodeErr = json.Marshal(document)

		if encodeErr != nil {
			return Document{}, fmt.Errorf("encode parent history: %w", encodeErr)
		}
	}

	for len(data) > maxFileSize {
		refs := parentRefs(document.Links)

		if len(refs) == 0 {
			return Document{}, fmt.Errorf("parent history exceeds %d bytes without prunable records", maxFileSize)
		}

		original := document.Links
		low, high := 1, len(refs)
		best := len(refs)

		for low <= high {
			middle := low + (high-low)/2
			candidateLinks := withoutOldestParents(original, refs, middle)
			document.Links = candidateLinks
			candidate, marshalErr := json.Marshal(document)

			if marshalErr != nil {
				return Document{}, fmt.Errorf("encode parent history: %w", marshalErr)
			}

			if len(candidate) <= maxFileSize {
				best = middle
				high = middle - 1
			} else {
				low = middle + 1
			}
		}

		document.Links = withoutOldestParents(original, refs, best)
		data, encodeErr = json.Marshal(document)

		if encodeErr != nil {
			return Document{}, fmt.Errorf("encode parent history: %w", encodeErr)
		}
	}

	if err := os.MkdirAll(filepath.Dir(store.path), 0o700); err != nil {
		return Document{}, fmt.Errorf("create parent history directory: %w", err)
	}

	temporary, tempErr := os.CreateTemp(filepath.Dir(store.path), ".parent-history-*")

	if tempErr != nil {
		return Document{}, fmt.Errorf("create parent history temp file: %w", tempErr)
	}

	temporaryPath := temporary.Name()

	defer func() {
		// The temp path is gone after a successful rename; cleanup errors are best-effort on failures.
		_ = os.Remove(temporaryPath)
	}()

	if err := temporary.Chmod(0o600); err != nil {
		_ = temporary.Close()

		return Document{}, fmt.Errorf("set parent history file mode: %w", err)
	}

	if _, err := temporary.Write(data); err != nil {
		_ = temporary.Close()

		return Document{}, fmt.Errorf("write parent history: %w", err)
	}

	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()

		return Document{}, fmt.Errorf("sync parent history: %w", err)
	}

	if err := temporary.Close(); err != nil {
		return Document{}, fmt.Errorf("close parent history: %w", err)
	}

	if err := os.Rename(temporaryPath, store.path); err != nil {
		return Document{}, fmt.Errorf("replace parent history: %w", err)
	}

	directory, dirErr := os.Open(filepath.Dir(store.path))

	if dirErr != nil {
		return Document{}, fmt.Errorf("open parent history directory: %w", dirErr)
	}

	defer func() {
		// A close error on this directory descriptor after fsync does not change the saved file.
		_ = directory.Close()
	}()

	if err := directory.Sync(); err != nil {
		return Document{}, fmt.Errorf("sync parent history directory: %w", err)
	}

	return document, nil
}

type parentRef struct {
	nodeMAC string
	index   int
	parent  Parent
}

func parentRefs(links map[string][]Parent) []parentRef {
	refs := make([]parentRef, 0)

	for mac, parents := range links {
		for index, parent := range parents {
			refs = append(refs, parentRef{nodeMAC: mac, index: index, parent: parent})
		}
	}

	sort.Slice(refs, func(left, right int) bool {
		if refs[left].parent.LastUsedAt != refs[right].parent.LastUsedAt {
			return refs[left].parent.LastUsedAt < refs[right].parent.LastUsedAt
		}

		if refs[left].nodeMAC != refs[right].nodeMAC {
			return refs[left].nodeMAC < refs[right].nodeMAC
		}

		if refs[left].parent.MAC != refs[right].parent.MAC {
			return refs[left].parent.MAC < refs[right].parent.MAC
		}

		return refs[left].index < refs[right].index
	})

	return refs
}

func withoutOldestParents(links map[string][]Parent, refs []parentRef, drop int) map[string][]Parent {
	dropped := make(map[string]map[int]bool)

	for _, ref := range refs[:drop] {
		if dropped[ref.nodeMAC] == nil {
			dropped[ref.nodeMAC] = make(map[int]bool)
		}

		dropped[ref.nodeMAC][ref.index] = true
	}

	result := make(map[string][]Parent, len(links))

	for mac, parents := range links {
		for index, parent := range parents {
			if !dropped[mac][index] {
				result[mac] = append(result[mac], parent)
			}
		}
	}

	return result
}

func (store *Store) Size() (int64, error) {
	info, err := os.Stat(store.path)
	if err != nil {
		return 0, err
	}

	return info.Size(), nil
}
