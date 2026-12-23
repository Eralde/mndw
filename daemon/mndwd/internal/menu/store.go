package menu

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sync"
	"time"

	"mndwd/internal/fsutil"
)

const schemaVersion = 1

var renameBackupFile = os.Rename

type diskDocument struct {
	Version int             `json:"version"`
	Menu    json.RawMessage `json:"menu"`
}

func (doc *diskDocument) UnmarshalJSON(data []byte) error {
	var fields map[string]json.RawMessage

	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}

	if fields == nil {
		return errors.New("menu document must be an object")
	}

	for key := range fields {
		if key != "version" && key != "menu" {
			return fmt.Errorf("unknown menu document field %q", key)
		}
	}

	versionRaw, hasVersion := fields["version"]
	menuRaw, hasMenu := fields["menu"]

	if !hasVersion || !hasMenu {
		return errors.New("menu document requires version and menu")
	}

	if err := json.Unmarshal(versionRaw, &doc.Version); err != nil {
		return err
	}

	doc.Menu = menuRaw

	return nil
}

type persistedDocument struct {
	Version int           `json:"version"`
	Menu    *MenuLayoutV1 `json:"menu"`
}

// Store serializes access to menu.json and menu-icons.json with one mutex. It
// publishes only menu values that have passed the PUT validation.
type Store struct {
	path      string
	iconsPath string
	mu        sync.Mutex
	current   *MenuLayoutV1
	icons     []UploadedIcon
}

// Open opens the menu file and the menu-icons.json library beside it.
func Open(path string, loggers ...*slog.Logger) (*Store, error) {
	return OpenWithIcons(path, filepath.Join(filepath.Dir(path), "menu-icons.json"), loggers...)
}

// OpenWithIcons opens the menu layout and icon library from their separate paths.
func OpenWithIcons(path, iconsPath string, loggers ...*slog.Logger) (*Store, error) {
	logger := slog.Default()

	if len(loggers) > 0 && loggers[0] != nil {
		logger = loggers[0]
	}

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, fmt.Errorf("create menu dir: %w", err)
	}

	if err := os.MkdirAll(filepath.Dir(iconsPath), 0o755); err != nil {
		return nil, fmt.Errorf("create menu icon dir: %w", err)
	}

	current, persistMenuAtStartup, err := load(path, logger)
	if err != nil {
		return nil, err
	}

	icons, persistIconsAtStartup, err := loadIcons(iconsPath, logger)
	if err != nil {
		return nil, err
	}

	store := &Store{path: path, iconsPath: iconsPath, current: current, icons: icons}

	if persistMenuAtStartup {
		if err := store.persist(store.current); err != nil {
			return nil, err
		}
	}

	if persistIconsAtStartup {
		if err := store.persistIcons(store.icons); err != nil {
			return nil, err
		}
	}

	return store, nil
}

func load(path string, logger *slog.Logger) (*MenuLayoutV1, bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, true, nil
		}

		return nil, false, fmt.Errorf("read menu: %w", err)
	}

	if len(data) == 0 {
		return nil, true, nil
	}

	decoder := json.NewDecoder(bytes.NewReader(data))

	decoder.DisallowUnknownFields()

	var doc diskDocument

	if err := decoder.Decode(&doc); err != nil {
		return nil, quarantine(path, logger), nil
	}

	var trailing any

	if err := decoder.Decode(&trailing); err != io.EOF {
		return nil, quarantine(path, logger), nil
	}

	if doc.Version != schemaVersion || len(doc.Menu) == 0 {
		return nil, quarantine(path, logger), nil
	}

	if bytes.Equal(bytes.TrimSpace(doc.Menu), []byte("null")) {
		return nil, true, nil
	}

	menuDecoder := json.NewDecoder(bytes.NewReader(doc.Menu))

	menuDecoder.DisallowUnknownFields()

	var current MenuLayoutV1

	if err := menuDecoder.Decode(&current); err != nil {
		return nil, quarantine(path, logger), nil
	}

	if err := menuDecoder.Decode(&trailing); err != io.EOF {
		return nil, quarantine(path, logger), nil
	}

	if err := current.Validate(); err != nil {
		return nil, quarantine(path, logger), nil
	}

	return &current, true, nil
}

func quarantine(path string, logger *slog.Logger) bool {
	backupPath, err := fsutil.UniqueBackupPath(path, time.Now())
	if err != nil {
		logger.Warn("corrupt menu backup failed", "path", path, "error", err)

		return false
	}

	if err := renameBackupFile(path, backupPath); err != nil {
		logger.Warn("corrupt menu backup failed", "path", path, "backup", backupPath, "error", err)

		return false
	}

	logger.Warn("corrupt menu backed up", "path", backupPath)

	return true
}

// Get returns an independent copy of the stored menu. The boolean is false
// when no user layout has been saved and the host should compute its default.
func (s *Store) Get() (*MenuLayoutV1, bool) {
	s.mu.Lock()

	defer s.mu.Unlock()

	if s.current == nil {
		return nil, false
	}

	return cloneLayout(s.current), true
}

func (s *Store) Set(layout MenuLayoutV1) error {
	if err := layout.Validate(); err != nil {
		return err
	}

	clonedLayout := cloneLayout(&layout)

	s.mu.Lock()

	defer s.mu.Unlock()

	clonedLayout, _ = dropUnknownUploadRefs(clonedLayout, s.icons)

	if err := s.persist(clonedLayout); err != nil {
		return err
	}

	s.current = clonedLayout

	return nil
}

func (s *Store) GetIcons() []UploadedIcon {
	s.mu.Lock()

	defer s.mu.Unlock()

	return cloneIcons(s.icons)
}

func (s *Store) AddIcon(name, svg string) (UploadedIcon, bool, error) {
	icon, err := newUploadedIcon(name, svg)
	if err != nil {
		return UploadedIcon{}, false, err
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	for _, existing := range s.icons {
		if existing.ID == icon.ID {
			if existing.SVG != icon.SVG {
				return UploadedIcon{}, false, errIconHashCollision
			}

			return existing, false, nil
		}
	}

	if len(s.icons) >= MaxIcons {
		return UploadedIcon{}, false, errIconLibraryFull
	}

	icons := append(cloneIcons(s.icons), icon)

	if err := s.persistIcons(icons); err != nil {
		return UploadedIcon{}, false, err
	}

	s.icons = icons

	return icon, true, nil
}

func (s *Store) DeleteIcon(id string) (bool, error) {
	if !iconIDPattern.MatchString(id) {
		return false, nil
	}

	s.mu.Lock()

	defer s.mu.Unlock()

	index := -1

	for candidate, icon := range s.icons {
		if icon.ID == id {
			index = candidate

			break
		}
	}

	if index < 0 {
		return false, nil
	}

	icons := make([]UploadedIcon, 0, len(s.icons)-1)
	icons = append(icons, s.icons[:index]...)
	icons = append(icons, s.icons[index+1:]...)
	layout, referencesCleared := dropIconReference(s.current, "upload:"+id)

	if referencesCleared {
		if err := s.persist(layout); err != nil {
			return true, err
		}

		s.current = layout
	}

	if err := s.persistIcons(icons); err != nil {
		return true, err
	}

	s.icons = icons

	return true, nil
}

func (s *Store) Clear() error {
	s.mu.Lock()

	defer s.mu.Unlock()

	if err := s.persist(nil); err != nil {
		return err
	}

	s.current = nil

	return nil
}

func (s *Store) persist(layout *MenuLayoutV1) error {
	data, err := json.MarshalIndent(persistedDocument{Version: schemaVersion, Menu: layout}, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal menu: %w", err)
	}

	if err := fsutil.WriteFileAtomic(s.path, data, 0o600); err != nil {
		return fmt.Errorf("persist menu: %w", err)
	}

	return nil
}

func (s *Store) persistIcons(icons []UploadedIcon) error {
	data, err := json.MarshalIndent(iconDocument{Version: schemaVersion, Icons: icons}, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal menu icons: %w", err)
	}

	if err := fsutil.WriteFileAtomic(s.iconsPath, data, 0o600); err != nil {
		return fmt.Errorf("persist menu icons: %w", err)
	}

	return nil
}

func cloneLayout(layout *MenuLayoutV1) *MenuLayoutV1 {
	if layout == nil {
		return nil
	}

	clonedLayout := &MenuLayoutV1{Version: layout.Version, Items: make([]Entry, len(layout.Items))}

	for index, entry := range layout.Items {
		clonedLayout.Items[index] = cloneEntry(entry)
	}

	return clonedLayout
}

func cloneEntry(entry Entry) Entry {
	clonedEntry := entry

	if entry.Title != nil {
		title := *entry.Title
		clonedEntry.Title = &title
	}

	if entry.Icon != nil {
		icon := *entry.Icon
		clonedEntry.Icon = &icon
	}

	if entry.Items != nil {
		items := make([]Entry, len(*entry.Items))

		for index, child := range *entry.Items {
			items[index] = cloneEntry(child)
		}

		clonedEntry.Items = &items
	}

	return clonedEntry
}
