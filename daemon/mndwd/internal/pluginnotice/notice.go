package pluginnotice

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"sort"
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
	label = events.CleanText(label, MaxLabelCodePoints)

	if label != "" {
		return label
	}

	return events.CleanText(pluginID, MaxLabelCodePoints)
}

// ParsePublish validates a socket frame and returns its enriched payload encoding.
func ParsePublish(frame []byte, pluginID, label string) ([]byte, error) {
	var envelope map[string]json.RawMessage

	if err := json.Unmarshal(frame, &envelope); err != nil || envelope == nil {
		return nil, errors.New("invalid publish message")
	}

	if _, exists := envelope["type"]; !exists {
		return nil, errors.New("invalid publish message")
	}

	for field := range envelope {
		if field != "type" && field != "notice" {
			return nil, errors.New("invalid publish message")
		}
	}

	var messageType string

	if err := json.Unmarshal(envelope["type"], &messageType); err != nil || messageType != "publish" {
		return nil, errors.New("invalid publish message")
	}

	rawNotice, exists := envelope["notice"]

	if !exists {
		return nil, errors.New("notice is required")
	}

	if bytes.Equal(bytes.TrimSpace(rawNotice), []byte("null")) {
		return nil, errors.New("notice must be an object")
	}

	var fields map[string]json.RawMessage

	if err := json.Unmarshal(rawNotice, &fields); err != nil || fields == nil {
		return nil, errors.New("notice must be an object")
	}

	fieldNames := make([]string, 0, len(fields))

	for field := range fields {
		fieldNames = append(fieldNames, field)
	}

	sort.Strings(fieldNames)

	for _, field := range fieldNames {
		switch field {
		case "key", "level", "text", "texts":
		case "plugin":
			return nil, errors.New("plugin is supplied by mndwd")
		case "label":
			return nil, errors.New("label is supplied by mndwd")
		default:
			return nil, errors.New("notice has an unsupported field")
		}
	}

	var notice struct {
		Key   string
		Level string
		Text  string
		Texts map[string]string
	}

	for _, field := range []string{"key", "level", "text"} {
		raw, exists := fields[field]

		if !exists {
			return nil, errors.New(field + " is required")
		}

		value, err := publishString(raw, field)
		if err != nil {
			return nil, err
		}

		switch field {
		case "key":
			notice.Key = value
		case "level":
			notice.Level = value
		case "text":
			notice.Text = value
		}
	}

	if rawTexts, exists := fields["texts"]; exists {
		texts, err := parsePublishTexts(rawTexts)
		if err != nil {
			return nil, err
		}

		notice.Texts = texts
	}

	if pluginID == "" {
		return nil, errors.New("plugin ID is unavailable")
	}

	if !validKey(notice.Key) {
		return nil, errors.New("key must contain 1 to 64 lowercase ASCII letters and digits, start with a letter, and use single '.', '_' or '-' separators")
	}

	if !validLevel(notice.Level) {
		return nil, errors.New("level must be info, warning or error")
	}

	if err := validatePublishText("text", notice.Text); err != nil {
		return nil, err
	}

	if err := validatePublishTexts(notice.Texts); err != nil {
		return nil, err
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
		return nil, errors.New("notice exceeds the 4096 byte payload limit")
	}

	return encoded, nil
}

func validKey(key string) bool {
	return len(key) >= 1 && len(key) <= 64 && keyPattern.MatchString(key)
}

func validLevel(level string) bool {
	return level == "info" || level == "warning" || level == "error"
}

func publishString(raw json.RawMessage, field string) (string, error) {
	value := bytes.TrimSpace(raw)

	if len(value) == 0 || value[0] != '"' {
		return "", errors.New(field + " must be a string")
	}

	var text string

	if err := json.Unmarshal(value, &text); err != nil {
		return "", errors.New(field + " must be a string")
	}

	return text, nil
}

func parsePublishTexts(raw json.RawMessage) (map[string]string, error) {
	value := bytes.TrimSpace(raw)

	if len(value) == 0 || value[0] != '{' {
		return nil, errors.New("texts must be an object of translations")
	}

	var texts map[string]string

	if err := json.Unmarshal(value, &texts); err != nil {
		return nil, errors.New("texts values must be strings")
	}

	return texts, nil
}

func validatePublishTexts(texts map[string]string) error {
	languages := make([]string, 0, len(texts))

	for language := range texts {
		languages = append(languages, language)
	}

	sort.Strings(languages)

	for _, language := range languages {
		if len(language) > 35 {
			return errors.New("texts language tag is longer than 35 characters")
		}

		if !languagePattern.MatchString(language) {
			return errors.New("texts contains an invalid language tag")
		}

		if err := validatePublishText("texts."+language, texts[language]); err != nil {
			return err
		}
	}

	return nil
}

func validatePublishText(field, text string) error {
	if text == "" {
		return errors.New(field + " is empty")
	}

	if utf8.RuneCountInString(text) > MaxTextCodePoints {
		return errors.New(field + " is longer than 240 characters")
	}

	if events.CleanText(text, MaxTextCodePoints) != text {
		return errors.New(field + " contains a control, separator or bidirectional formatting character")
	}

	return nil
}
