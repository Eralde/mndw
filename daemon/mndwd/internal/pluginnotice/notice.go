package pluginnotice

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/events"
	"mndwd/internal/manifest"
	"mndwd/internal/plugincatalog"
)

const (
	MaxTextCodePoints  = 240
	MaxLabelCodePoints = 160
	MaxPayloadBytes    = events.MaxEventPayloadBytes
)

var (
	keyPattern      = regexp.MustCompile(`^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$`)
	languagePattern = regexp.MustCompile(`^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$`)
	labelCache      = struct {
		sync.Mutex
		values map[labelCacheKey]string
	}{values: make(map[labelCacheKey]string)}
)

type labelCacheKey struct {
	pluginID      string
	pluginDir     string
	version       string
	defaultLocale string
	localePath    string
	manifestLabel string
}

// LabelForManifest selects the plugin's default-locale label and returns a safe, bounded event identity.
func LabelForManifest(pluginID, pluginDir string, pluginManifest *manifest.Manifest) string {
	if pluginManifest == nil {
		return fallbackLabel(pluginID, "")
	}

	defaultLocale := pluginManifest.I18n.DefaultLocale
	localePath := pluginManifest.I18n.Locales[defaultLocale]
	cacheKey := labelCacheKey{
		pluginID:      pluginID,
		pluginDir:     pluginDir,
		version:       pluginManifest.Version,
		defaultLocale: defaultLocale,
		localePath:    localePath,
		manifestLabel: pluginManifest.Label,
	}

	labelCache.Lock()

	defer labelCache.Unlock()

	if label, exists := labelCache.values[cacheKey]; exists {
		return label
	}

	if localePath == "" {
		return fallbackLabel(pluginID, pluginManifest.Label)
	}

	messages, err := plugincatalog.ReadMessages(pluginDir, localePath)
	if err != nil {
		return fallbackLabel(pluginID, pluginManifest.Label)
	}

	label := pluginManifest.Label

	if localizedLabel := messages["manifest.label"]; localizedLabel != "" {
		label = localizedLabel
	}

	label = fallbackLabel(pluginID, label)
	labelCache.values[cacheKey] = label

	return label
}

func fallbackLabel(pluginID, label string) string {
	label = cleanText(label, MaxLabelCodePoints)

	if label != "" {
		return label
	}

	return cleanText(pluginID, MaxLabelCodePoints)
}

// ParsePublish validates a socket frame and returns its enriched payload encoding.
func ParsePublish(frame []byte, pluginID, label string) ([]byte, error) {
	var envelope map[string]json.RawMessage

	if err := json.Unmarshal(frame, &envelope); err != nil || len(envelope) != 2 {
		return nil, errors.New("invalid publish frame")
	}

	var messageType string

	if err := json.Unmarshal(envelope["type"], &messageType); err != nil || messageType != "publish" {
		return nil, errors.New("invalid publish type")
	}

	rawNotice, exists := envelope["notice"]

	if !exists || bytes.Equal(bytes.TrimSpace(rawNotice), []byte("null")) {
		return nil, errors.New("missing notice")
	}

	var fields map[string]json.RawMessage

	if err := json.Unmarshal(rawNotice, &fields); err != nil || fields == nil {
		return nil, errors.New("invalid notice object")
	}

	for field := range fields {
		switch field {
		case "key", "level", "text", "texts":
		default:
			return nil, errors.New("unsupported notice field")
		}
	}

	for _, field := range []string{"key", "level", "text"} {
		if _, exists := fields[field]; !exists {
			return nil, errors.New("missing notice field")
		}
	}

	if rawTexts, exists := fields["texts"]; exists && bytes.Equal(bytes.TrimSpace(rawTexts), []byte("null")) {
		return nil, errors.New("invalid translations")
	}

	var notice struct {
		Key   string            `json:"key"`
		Level string            `json:"level"`
		Text  string            `json:"text"`
		Texts map[string]string `json:"texts,omitempty"`
	}

	if err := json.Unmarshal(rawNotice, &notice); err != nil {
		return nil, errors.New("invalid notice values")
	}

	if pluginID == "" || !validKey(notice.Key) || !validLevel(notice.Level) || !validText(notice.Text, MaxTextCodePoints) ||
		!validTexts(notice.Texts) {
		return nil, errors.New("notice failed contract checks")
	}

	payload := contractEvents.PluginNoticePayload{
		Plugin: pluginID,
		Label:  label,
		Key:    notice.Key,
		Level:  notice.Level,
		Text:   notice.Text,
		Texts:  notice.Texts,
	}

	encoded, err := json.Marshal(payload)
	if err != nil || len(encoded) > MaxPayloadBytes {
		return nil, errors.New("notice payload exceeds byte limit")
	}

	return encoded, nil
}

func validKey(key string) bool {
	return len(key) >= 1 && len(key) <= 64 && keyPattern.MatchString(key)
}

func validLevel(level string) bool {
	return level == "info" || level == "warning" || level == "error"
}

func validTexts(texts map[string]string) bool {
	for language, text := range texts {
		if len(language) > 35 || !languagePattern.MatchString(language) || !validText(text, MaxTextCodePoints) {
			return false
		}
	}

	return true
}

func validText(text string, maxCodePoints int) bool {
	if text == "" || utf8.RuneCountInString(text) > maxCodePoints {
		return false
	}

	for _, codePoint := range text {
		if forbiddenTextCodePoint(codePoint) {
			return false
		}
	}

	return true
}

func cleanText(text string, maxCodePoints int) string {
	var clean strings.Builder
	codePoints := 0

	for _, codePoint := range text {
		if forbiddenTextCodePoint(codePoint) {
			continue
		}

		if codePoints == maxCodePoints {
			break
		}

		clean.WriteRune(codePoint)

		codePoints++
	}

	return clean.String()
}

func forbiddenTextCodePoint(codePoint rune) bool {
	return codePoint <= 0x1f || codePoint >= 0x7f && codePoint <= 0x9f || codePoint == 0x2028 || codePoint == 0x2029 ||
		codePoint >= 0x202a && codePoint <= 0x202e || codePoint >= 0x2066 && codePoint <= 0x2069
}
