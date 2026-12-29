package mgmt

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"slices"
	"sync"
	"time"
	"unicode/utf8"

	"mndwd/internal/manifest"
)

// PluginName is a plugin's manifest text translated into one declared locale: the catalog's raw
// `manifest.label`, `manifest.description` and `manifest.removalNote` messages. A field is empty when the catalog
// lacks it.
type PluginName struct {
	Label       string `json:"label,omitempty"`
	Description string `json:"description,omitempty"`
	RemovalNote string `json:"removalNote,omitempty"`
}

// maxNameCatalogBytes bounds one catalog read for the list; a bigger catalog keeps the manifest strings.
const maxNameCatalogBytes = 1 << 20

// maxRemovalNoteRunes matches the manifest removal-note cap; a longer catalog note counts as missing.
const maxRemovalNoteRunes = 400

const (
	catalogLabelKey       = "manifest.label"
	catalogDescriptionKey = "manifest.description"
	catalogRemovalNoteKey = "manifest.removalNote"
)

// nameCache keeps the translated names of each listed plugin for one plugin revision (directory, version and
// install time), so a list request reads the catalog files only when a revision is new. A missing catalog file is
// read again by the next list: an approval moves the files from staging while the list may still point there. Every
// other failure is kept for the revision. Each failure is logged once per revision and locale.
type nameCache struct {
	mu      sync.Mutex
	entries map[string]*nameCacheEntry
}

type nameCacheEntry struct {
	revision string
	names    map[string]PluginName
	// missing holds the locales whose catalog file was absent; they are read again next time.
	missing map[string]bool
	logged  map[string]bool
}

func newNameCache() *nameCache {
	return &nameCache{entries: make(map[string]*nameCacheEntry)}
}

func nameRevision(dir string, m *manifest.Manifest, installedAt time.Time) string {
	return dir + "\x00" + m.Version + "\x00" + installedAt.UTC().Format(time.RFC3339Nano)
}

// lookup returns the plugin's translated names, reading its declared catalogs on a new revision. A nil cache
// reads every time.
func (c *nameCache) lookup(logger *slog.Logger, name, cacheKey, dir string, m *manifest.Manifest, installedAt time.Time) map[string]PluginName {
	if m.I18n.DefaultLocale == "" || len(m.I18n.Locales) == 0 {
		return nil
	}

	if c == nil {
		return readPluginNames(logger, name, dir, m, &nameCacheEntry{}).names
	}

	revision := nameRevision(dir, m, installedAt)

	c.mu.Lock()

	defer c.mu.Unlock()

	previous := c.entries[cacheKey]

	if previous != nil && previous.revision == revision && len(previous.missing) == 0 {
		return previous.names
	}

	entry := &nameCacheEntry{revision: revision}

	if previous != nil && previous.revision == revision {
		entry.logged = previous.logged
	}

	readPluginNames(logger, name, dir, m, entry)

	c.entries[cacheKey] = entry

	return entry.names
}

// retain drops the cached names of plugins that are no longer listed.
func (c *nameCache) retain(listed map[string]bool) {
	if c == nil {
		return
	}

	c.mu.Lock()

	defer c.mu.Unlock()

	for name := range c.entries {
		if !listed[name] {
			delete(c.entries, name)
		}
	}
}

func (c *nameCache) size() int {
	c.mu.Lock()

	defer c.mu.Unlock()

	return len(c.entries)
}

func readPluginNames(logger *slog.Logger, name, dir string, m *manifest.Manifest, entry *nameCacheEntry) *nameCacheEntry {
	locales := make([]string, 0, len(m.I18n.Locales))

	for locale := range m.I18n.Locales {
		locales = append(locales, locale)
	}

	slices.Sort(locales)

	for _, locale := range locales {
		path := m.I18n.Locales[locale]
		pluginName, err := readCatalogName(dir, path)

		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				if entry.missing == nil {
					entry.missing = make(map[string]bool)
				}

				entry.missing[locale] = true
			}

			if !entry.logged[locale] {
				if entry.logged == nil {
					entry.logged = make(map[string]bool)
				}

				entry.logged[locale] = true

				if logger != nil {
					logger.Warn("plugin catalog names unavailable; the manifest strings are listed",
						"plugin", name, "locale", locale, "path", path, "error", err)
				}
			}

			continue
		}

		if pluginName == (PluginName{}) {
			continue
		}

		if entry.names == nil {
			entry.names = make(map[string]PluginName)
		}

		entry.names[locale] = pluginName
	}

	return entry
}

// readCatalogName reads one declared catalog inside dir and picks its manifest messages. The catalog is checked
// like the SDK's parseCatalog does it: an object whose values are strings or nested objects, with no key spelled
// twice once flattened, so a catalog the host would reject gives no names either.
func readCatalogName(dir, path string) (PluginName, error) {
	contents, err := readPluginFile(dir, path, maxNameCatalogBytes)
	if err != nil {
		return PluginName{}, err
	}

	if len(contents) > maxNameCatalogBytes {
		return PluginName{}, fmt.Errorf("catalog exceeds %d bytes", maxNameCatalogBytes)
	}

	var catalog map[string]any

	if err := json.Unmarshal(contents, &catalog); err != nil {
		return PluginName{}, fmt.Errorf("catalog must be a JSON object: %w", err)
	}

	if catalog == nil {
		return PluginName{}, errors.New("catalog must be a non-null JSON object")
	}

	messages := make(map[string]string)

	if err := flattenCatalogMessages(catalog, "", messages); err != nil {
		return PluginName{}, err
	}

	removalNote := messages[catalogRemovalNoteKey]

	if utf8.RuneCountInString(removalNote) > maxRemovalNoteRunes {
		removalNote = ""
	}

	return PluginName{
		Label:       messages[catalogLabelKey],
		Description: messages[catalogDescriptionKey],
		RemovalNote: removalNote,
	}, nil
}

func flattenCatalogMessages(value map[string]any, prefix string, out map[string]string) error {
	for key, message := range value {
		fullKey := key

		if prefix != "" {
			fullKey = prefix + "." + key
		}

		switch typed := message.(type) {
		case string:
			if _, exists := out[fullKey]; exists {
				return fmt.Errorf("catalog contains duplicate key %q", fullKey)
			}

			out[fullKey] = typed
		case map[string]any:
			if err := flattenCatalogMessages(typed, fullKey, out); err != nil {
				return err
			}
		default:
			return fmt.Errorf("catalog key %q must be a string or object", fullKey)
		}
	}

	return nil
}
