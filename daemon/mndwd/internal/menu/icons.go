package menu

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"mndwd/internal/fsutil"
	"mndwd/internal/svgcheck"
)

var (
	iconIDPattern               = regexp.MustCompile(`^[0-9a-f]{12}$`)
	errIconLibraryFull          = errors.New("icon library full")
	errIconHashCollision        = errors.New("icon hash collision")
	errIconReplacementCharacter = errors.New("replacement character in icon")
)

// UploadedIcon is one validated SVG stored in the device icon library.
type UploadedIcon struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	SVG  string `json:"svg"`
}

type iconDocument struct {
	Version int            `json:"version"`
	Icons   []UploadedIcon `json:"icons"`
}

type svgValidationError struct {
	reason  svgcheck.Reason
	message string
}

func (err *svgValidationError) Error() string {
	return fmt.Sprintf("%s: %s", err.reason, err.message)
}

func loadIcons(path string, logger *slog.Logger) ([]UploadedIcon, bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []UploadedIcon{}, true, nil
		}

		return nil, false, fmt.Errorf("read menu icons: %w", err)
	}

	if len(data) == 0 {
		return []UploadedIcon{}, true, nil
	}

	decoder := json.NewDecoder(bytes.NewReader(data))

	decoder.DisallowUnknownFields()

	var document iconDocument

	if err := decoder.Decode(&document); err != nil {
		return []UploadedIcon{}, quarantineIconFile(path, logger), nil
	}

	var trailing any

	if err := decoder.Decode(&trailing); err != io.EOF {
		return []UploadedIcon{}, quarantineIconFile(path, logger), nil
	}

	if document.Version != schemaVersion || document.Icons == nil || validateIconLibrary(document.Icons) != nil {
		return []UploadedIcon{}, quarantineIconFile(path, logger), nil
	}

	icons := make([]UploadedIcon, 0, len(document.Icons))

	for _, icon := range document.Icons {
		reason, accepted := validateStoredIcon(icon)

		if !accepted {
			logger.Warn("stored menu icon rejected", "id", icon.ID, "reason", reason)

			continue
		}

		icons = append(icons, icon)
	}

	return cloneIcons(icons), true, nil
}

func validateIconLibrary(icons []UploadedIcon) error {
	if len(icons) > MaxIcons {
		return fmt.Errorf("menu icon library has more than %d icons", MaxIcons)
	}

	seen := make(map[string]struct{}, len(icons))

	for _, icon := range icons {
		if !iconIDPattern.MatchString(icon.ID) {
			return fmt.Errorf("invalid menu icon id %q", icon.ID)
		}

		if _, exists := seen[icon.ID]; exists {
			return fmt.Errorf("duplicate menu icon id %q", icon.ID)
		}

		seen[icon.ID] = struct{}{}
	}

	return nil
}

func validateStoredIcon(icon UploadedIcon) (string, bool) {
	if err := validateIconName(icon.Name); err != nil {
		return err.Error(), false
	}

	if strings.ContainsRune(icon.Name, utf8.RuneError) || strings.ContainsRune(icon.SVG, utf8.RuneError) {
		return errIconReplacementCharacter.Error(), false
	}

	if iconID([]byte(icon.SVG)) != icon.ID {
		return "icon id does not match SVG bytes", false
	}

	result := svgcheck.Check([]byte(icon.SVG))

	if !result.Accepted {
		return string(result.Reason), false
	}

	return "", true
}

func newUploadedIcon(name, svg string) (UploadedIcon, error) {
	if strings.ContainsRune(name, utf8.RuneError) || strings.ContainsRune(svg, utf8.RuneError) {
		return UploadedIcon{}, errIconReplacementCharacter
	}

	if err := validateIconName(name); err != nil {
		return UploadedIcon{}, err
	}

	result := svgcheck.Check([]byte(svg))

	if !result.Accepted {
		return UploadedIcon{}, &svgValidationError{reason: result.Reason, message: svgReasonMessage(result.Reason)}
	}

	return UploadedIcon{ID: iconID([]byte(svg)), Name: name, SVG: svg}, nil
}

func validateIconName(name string) error {
	if trimJSTitle(name) != name {
		return errors.New("icon name must be trimmed")
	}

	if length := utf8.RuneCountInString(name); length < 1 || length > MaxIconNameLength {
		return fmt.Errorf("icon name must contain 1 to %d characters", MaxIconNameLength)
	}

	for _, character := range name {
		if unicode.IsControl(character) {
			return errors.New("icon name cannot contain control characters")
		}

		if forbiddenIconNameRune(character) {
			return errors.New("icon name cannot contain line separators or direction controls")
		}
	}

	visibleCharacter := false

	for _, character := range name {
		if character == '\u200c' || character == '\u200d' {
			continue
		}

		if unicode.Is(unicode.Cf, character) || unicode.Is(unicode.Z, character) || unicode.Is(unicode.M, character) {
			continue
		}

		visibleCharacter = true
	}

	if !visibleCharacter {
		return errors.New("icon name must contain a character outside format, separator, and mark categories")
	}

	return nil
}

func forbiddenIconNameRune(character rune) bool {
	if character == '\u2028' || character == '\u2029' || character == '\u061c' || character == '\u200e' || character == '\u200f' {
		return true
	}

	if character >= '\u202a' && character <= '\u202e' {
		return true
	}

	return character >= '\u2066' && character <= '\u2069'
}

func iconID(svg []byte) string {
	digest := sha256.Sum256(svg)

	return hex.EncodeToString(digest[:])[:12]
}

func cloneIcons(icons []UploadedIcon) []UploadedIcon {
	cloned := make([]UploadedIcon, len(icons))

	copy(cloned, icons)

	return cloned
}

func dropUnknownUploadRefs(layout *MenuLayoutV1, icons []UploadedIcon) (*MenuLayoutV1, bool) {
	if layout == nil {
		return nil, false
	}

	known := make(map[string]struct{}, len(icons))

	for _, icon := range icons {
		known[icon.ID] = struct{}{}
	}

	cleaned := cloneLayout(layout)
	changed := false

	for index := range cleaned.Items {
		entry := &cleaned.Items[index]

		if entry.Kind != "group" || entry.Icon == nil || !uploadIconPattern.MatchString(*entry.Icon) {
			continue
		}

		if _, exists := known[(*entry.Icon)[len("upload:"):]]; !exists {
			entry.Icon = nil
			changed = true
		}
	}

	return cleaned, changed
}

func dropIconReference(layout *MenuLayoutV1, reference string) (*MenuLayoutV1, bool) {
	if layout == nil {
		return nil, false
	}

	cleaned := cloneLayout(layout)
	changed := false

	for index := range cleaned.Items {
		entry := &cleaned.Items[index]

		if entry.Kind == "group" && entry.Icon != nil && *entry.Icon == reference {
			entry.Icon = nil
			changed = true
		}
	}

	return cleaned, changed
}

func svgReasonMessage(reason svgcheck.Reason) string {
	switch reason {
	case svgcheck.ReasonTooLarge:
		return "The SVG file is larger than 8192 bytes."
	case svgcheck.ReasonNotUTF8:
		return "The SVG file must be UTF-8 text."
	case svgcheck.ReasonNotXML:
		return "The SVG is not valid XML."
	case svgcheck.ReasonNotSVG:
		return "The root element must be an SVG image."
	case svgcheck.ReasonDoctype:
		return "DOCTYPE and entity declarations are not allowed."
	case svgcheck.ReasonProcessingInstruction:
		return "Processing instructions are not allowed."
	case svgcheck.ReasonElementNotAllowed:
		return "The SVG contains an unsupported element."
	case svgcheck.ReasonEventAttribute:
		return "Event attributes are not allowed."
	case svgcheck.ReasonExternalReference:
		return "External references and executable values are not allowed."
	case svgcheck.ReasonForeignAttribute:
		return "Attributes in foreign namespaces are not allowed."
	case svgcheck.ReasonAttributeNotAllowed:
		return "The SVG contains an unsupported attribute."
	case svgcheck.ReasonNoViewBox:
		return "The SVG needs a positive four-number viewBox."
	case svgcheck.ReasonTooDeep:
		return "The SVG nesting is too deep."
	case svgcheck.ReasonTooManyElements:
		return "The SVG contains too many elements."
	case svgcheck.ReasonNestedReference:
		return "Nested mask and clip references are not allowed."
	case svgcheck.ReasonUnsafeMarkup:
		return "The SVG contains unsafe markup."
	default:
		return "The SVG failed validation."
	}
}

func quarantineIconFile(path string, logger *slog.Logger) bool {
	backupPath, err := fsutil.UniqueBackupPath(path, time.Now())
	if err != nil {
		logger.Warn("corrupt menu icons backup failed", "path", path, "error", err)

		return false
	}

	if err := renameBackupFile(path, backupPath); err != nil {
		logger.Warn("corrupt menu icons backup failed", "path", path, "backup", backupPath, "error", err)

		return false
	}

	logger.Warn("corrupt menu icons backed up", "path", backupPath)

	return true
}
