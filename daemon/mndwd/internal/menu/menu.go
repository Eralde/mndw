// Package menu owns the device's stored menu layout.
package menu

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	MaxGroups         = 32
	MaxEntries        = 128
	MaxIDLength       = 128
	MaxTitleLength    = 40
	MaxIconRefLength  = 40
	MaxIcons          = 16
	MaxIconBytes      = 8192
	MaxIconNameLength = 64
	MaxBodyBytes      = 32 << 10
)

var (
	itemIDPattern      = regexp.MustCompile(`^(host:(dashboard|packages)|plugin:[a-z0-9][a-z0-9-]*)$`)
	separatorIDPattern = regexp.MustCompile(`^s-[a-z0-9]{1,16}$`)
	groupIDPattern     = regexp.MustCompile(`^g-[a-z0-9]{1,16}$`)
	curatedIconPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	uploadIconPattern  = regexp.MustCompile(`^upload:[0-9a-f]{12}$`)
)

// MenuLayoutV1 is the versioned value exchanged by GET and PUT /api/mgmt/menu.
type MenuLayoutV1 struct {
	Version int     `json:"version"`
	Items   []Entry `json:"items"`
}

func (layout *MenuLayoutV1) UnmarshalJSON(data []byte) error {
	var fields map[string]json.RawMessage

	if err := json.Unmarshal(data, &fields); err != nil {
		return fmt.Errorf("menu layout must be an object: %w", err)
	}

	if fields == nil {
		return errors.New("menu layout must be an object")
	}

	for key := range fields {
		if key != "version" && key != "items" {
			return fmt.Errorf("unknown menu layout field %q", key)
		}
	}

	versionRaw, hasVersion := fields["version"]
	itemsRaw, hasItems := fields["items"]

	if !hasVersion || !hasItems {
		return errors.New("menu layout requires version and items")
	}

	var version float64
	if err := json.Unmarshal(versionRaw, &version); err != nil || version != 1 {
		return errors.New("version must be 1")
	}

	var items []Entry
	if err := json.Unmarshal(itemsRaw, &items); err != nil {
		return fmt.Errorf("menu items must be an array: %w", err)
	}

	*layout = MenuLayoutV1{Version: 1, Items: items}
	return nil
}

// Entry is one item, separator, or group in a menu layout. Fields that do not
// belong to Kind must be nil.
type Entry struct {
	Kind  string   `json:"kind"`
	ID    string   `json:"id"`
	Title *string  `json:"title,omitempty"`
	Icon  *string  `json:"icon,omitempty"`
	Items *[]Entry `json:"items,omitempty"`
}

func (entry *Entry) UnmarshalJSON(data []byte) error {
	var fields map[string]json.RawMessage

	if err := json.Unmarshal(data, &fields); err != nil {
		return fmt.Errorf("entry must be an object: %w", err)
	}

	if fields == nil {
		return errors.New("entry must be an object")
	}

	kindRaw, ok := fields["kind"]
	if !ok {
		return errors.New("entry kind is required")
	}

	var kind string
	if err := json.Unmarshal(kindRaw, &kind); err != nil {
		return errors.New("entry kind must be a string")
	}

	allowed := map[string]bool{"kind": true, "id": true}
	switch kind {
	case "item", "separator":
	case "group":
		allowed["title"] = true
		allowed["icon"] = true
		allowed["items"] = true
		if _, ok := fields["title"]; !ok {
			return errors.New("group title is required")
		}
		if _, ok := fields["items"]; !ok {
			return errors.New("group items are required")
		}
		if rawIcon, exists := fields["icon"]; exists && bytes.Equal(bytes.TrimSpace(rawIcon), []byte("null")) {
			return errors.New("group icon must be a string when present")
		}
	default:
		return fmt.Errorf("unsupported entry kind %q", kind)
	}

	if _, ok := fields["id"]; !ok {
		return errors.New("entry id is required")
	}

	for key := range fields {
		if !allowed[key] {
			return fmt.Errorf("field %q is not allowed for %s entries", key, kind)
		}
	}

	type entryValue Entry
	var decoded entryValue
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}

	*entry = Entry(decoded)

	return nil
}

// Validate checks the strict wire shape and all daemon-side menu limits.
func (layout MenuLayoutV1) Validate() error {
	if layout.Version != 1 {
		return errors.New("version must be 1")
	}

	if layout.Items == nil {
		return errors.New("items must be an array")
	}

	ids := make(map[string]struct{})
	groups := 0
	entries := 0

	for _, entry := range layout.Items {
		if err := validateEntry(entry, true, ids); err != nil {
			return err
		}

		if entry.Kind != "group" {
			entries++
			continue
		}

		groups++
		for _, child := range *entry.Items {
			if err := validateEntry(child, false, ids); err != nil {
				return err
			}
			entries++
		}
	}

	if groups > MaxGroups {
		return fmt.Errorf("menu has more than %d groups", MaxGroups)
	}

	if entries > MaxEntries {
		return fmt.Errorf("menu has more than %d entries", MaxEntries)
	}

	return nil
}

func validateEntry(entry Entry, allowGroup bool, ids map[string]struct{}) error {
	if len(entry.ID) > MaxIDLength {
		return fmt.Errorf("id %q exceeds %d characters", entry.ID, MaxIDLength)
	}

	if _, exists := ids[entry.ID]; exists {
		return fmt.Errorf("duplicate id %q", entry.ID)
	}
	ids[entry.ID] = struct{}{}

	switch entry.Kind {
	case "item":
		if entry.Title != nil || entry.Icon != nil || entry.Items != nil {
			return errors.New("item cannot have group fields")
		}
		if !itemIDPattern.MatchString(entry.ID) {
			return fmt.Errorf("invalid item id %q", entry.ID)
		}
	case "separator":
		if entry.Title != nil || entry.Icon != nil || entry.Items != nil {
			return errors.New("separator cannot have group fields")
		}
		if !separatorIDPattern.MatchString(entry.ID) {
			return fmt.Errorf("invalid separator id %q", entry.ID)
		}
	case "group":
		if !allowGroup {
			return errors.New("groups cannot be nested")
		}
		if !groupIDPattern.MatchString(entry.ID) {
			return fmt.Errorf("invalid group id %q", entry.ID)
		}
		if entry.Title == nil {
			return errors.New("group title is required")
		}
		if err := validateTitle(*entry.Title); err != nil {
			return err
		}
		if entry.Items == nil {
			return errors.New("group items must be an array")
		}
		if entry.Icon != nil && !validIconRef(*entry.Icon) {
			return fmt.Errorf("invalid icon reference %q", *entry.Icon)
		}
	default:
		return fmt.Errorf("unsupported entry kind %q", entry.Kind)
	}

	return nil
}

func validIconRef(icon string) bool {
	if uploadIconPattern.MatchString(icon) {
		return true
	}

	return len(icon) <= MaxIconRefLength && curatedIconPattern.MatchString(icon)
}

func validateTitle(title string) error {
	trimmed := trimJSTitle(title)
	if trimmed != title {
		return errors.New("group title must be trimmed")
	}

	if title == "" {
		return errors.New("group title must not be empty")
	}

	if utf8.RuneCountInString(title) > MaxTitleLength {
		return fmt.Errorf("group title exceeds %d characters", MaxTitleLength)
	}

	for _, character := range title {
		if unicode.Is(unicode.Cc, character) {
			return errors.New("group title cannot contain control characters")
		}
	}

	return nil
}

// trimJSTitle matches the edge whitespace removed by JavaScript String.trim.
func trimJSTitle(title string) string {
	return strings.TrimFunc(title, func(character rune) bool {
		switch character {
		case '\u0009', '\u000a', '\u000b', '\u000c', '\u000d', '\u0020', '\u00a0', '\u1680',
			'\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff':
			return true
		default:
			return character >= '\u2000' && character <= '\u200a'
		}
	})
}
