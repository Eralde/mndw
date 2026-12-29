package manifest

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"regexp"
	"slices"
	"unicode/utf8"

	wire "github.com/eralde/mndw/daemon/contracts-go/manifest/internal/wire"
)

// HistoryKind is the kind of one declared history series.
type HistoryKind string

const (
	HistoryKindGauge   HistoryKind = "gauge"
	HistoryKindCounter HistoryKind = "counter"
	HistoryKindEvent   HistoryKind = "event"
)

// Limits of the history store in v1. The schema authority (manifest-schema.ts) holds the same numbers; the manifest
// corpus pins each of them at its boundary, so the two cannot drift apart unnoticed.
const (
	MaxHistorySeries     = 16
	MaxHistoryFields     = 8
	MaxHistoryEventTypes = 32
	MaxHistoryKeys       = 1024
	MaxHistoryUnitLength = 16

	// DefaultHistoryMaxKeys is the number of keys a keyed series keeps when the manifest gives no maxKeys.
	DefaultHistoryMaxKeys = 64
)

const historyKindMessage = "history.series[].kind must be 'gauge', 'counter' or 'event'"

var (
	historyIDRe        = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	historyFieldNameRe = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)

	historyBlockKeys   = map[string]struct{}{"series": {}}
	historySampledKeys = map[string]struct{}{"id": {}, "kind": {}, "step": {}, "fields": {}, "keyed": {}, "maxKeys": {}}
	historyEventKeys   = map[string]struct{}{"id": {}, "kind": {}, "types": {}}
	historyFieldKeys   = map[string]struct{}{"name": {}, "unit": {}}
)

// HistoryField is one named value of a gauge or counter series.
type HistoryField struct {
	Name string
	Unit string
}

// HistorySeries is one validated series declaration. Step, Fields, Keyed and MaxKeys belong to gauge and counter
// series; Types belongs to event series. MaxKeys is DefaultHistoryMaxKeys for a keyed series that gave none.
type HistorySeries struct {
	ID      string
	Kind    HistoryKind
	Step    string
	Keyed   bool
	MaxKeys int
	Fields  []HistoryField
	Types   []string
}

// History is the validated history block. A manifest without one has no series.
type History struct {
	Series []HistorySeries
}

func validatedHistory(h *wire.History) History {
	series := make([]HistorySeries, len(h.Series))

	for index, entry := range h.Series {
		validated := HistorySeries{ID: *entry.ID, Kind: HistoryKind(*entry.Kind), Types: entry.Types}

		if validated.Kind != HistoryKindEvent {
			validated.Step = *entry.Step
			validated.Keyed = entry.Keyed != nil && *entry.Keyed
			validated.Fields = make([]HistoryField, len(entry.Fields))

			for fieldIndex, field := range entry.Fields {
				validated.Fields[fieldIndex].Name = *field.Name

				if field.Unit != nil {
					validated.Fields[fieldIndex].Unit = *field.Unit
				}
			}

			if validated.Keyed {
				validated.MaxKeys = DefaultHistoryMaxKeys

				if entry.MaxKeys != nil {
					validated.MaxKeys = int(*entry.MaxKeys)
				}
			}
		}

		series[index] = validated
	}

	return History{Series: series}
}

// validateHistoryShape refuses what the typed decode would let through: a null where a value belongs, a field the
// block does not know, and a field of the wrong series kind.
func validateHistoryShape(data []byte, fail func(string) error) error {
	var envelope struct {
		History json.RawMessage `json:"history"`
	}

	if err := json.Unmarshal(data, &envelope); err != nil || len(envelope.History) == 0 {
		return nil
	}

	block, err := historyObject(envelope.History, "history", historyBlockKeys, fail)
	if err != nil {
		return err
	}

	var entries []json.RawMessage

	if raw, present := block["series"]; present {
		if err := json.Unmarshal(raw, &entries); err != nil {
			return fail("history.series must be an array")
		}
	}

	for _, rawEntry := range entries {
		if err := validateHistorySeriesShape(rawEntry, fail); err != nil {
			return err
		}
	}

	return nil
}

func validateHistorySeriesShape(raw json.RawMessage, fail func(string) error) error {
	var probe struct {
		Kind json.RawMessage `json:"kind"`
	}

	if err := json.Unmarshal(raw, &probe); err != nil {
		return fail("history.series[] must be an object")
	}

	var kind string

	if err := json.Unmarshal(probe.Kind, &kind); err != nil {
		return fail(historyKindMessage)
	}

	allowed := historySampledKeys

	switch HistoryKind(kind) {
	case HistoryKindGauge, HistoryKindCounter:
	case HistoryKindEvent:
		allowed = historyEventKeys
	default:
		return fail(historyKindMessage)
	}

	entry, err := historyObject(raw, "history.series[]", allowed, fail)
	if err != nil {
		return err
	}

	fieldsRaw, present := entry["fields"]

	if !present {
		return nil
	}

	var fields []json.RawMessage

	if err := json.Unmarshal(fieldsRaw, &fields); err != nil {
		return fail("history.series[].fields must be an array")
	}

	for _, field := range fields {
		if _, err := historyObject(field, "history.series[].fields[]", historyFieldKeys, fail); err != nil {
			return err
		}
	}

	return nil
}

func historyObject(raw json.RawMessage, what string, allowed map[string]struct{}, fail func(string) error) (map[string]json.RawMessage, error) {
	var fields map[string]json.RawMessage

	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, fail(what + " must be an object")
	}

	if key, found := firstUnknownKey(fields, allowed); found {
		return nil, fail(fmt.Sprintf("%s contains unknown field %q", what, key))
	}

	for _, key := range slices.Sorted(maps.Keys(fields)) {
		if string(fields[key]) == "null" {
			return nil, fail(fmt.Sprintf("%s.%s must not be null", what, key))
		}
	}

	return fields, nil
}

func validateHistory(h *wire.History, fail func(string) error) error {
	if len(h.Series) == 0 {
		return fail("history.series must contain at least one series")
	}

	if len(h.Series) > MaxHistorySeries {
		return fail(fmt.Sprintf("history.series may contain at most %d series", MaxHistorySeries))
	}

	ids := make(map[string]struct{}, len(h.Series))

	for index := range h.Series {
		entry := &h.Series[index]

		if entry.ID == nil || !historyIDRe.MatchString(*entry.ID) {
			return fail("history.series[].id must start with a lowercase letter and contain only lowercase letters, digits and hyphens (up to 32)")
		}

		if _, exists := ids[*entry.ID]; exists {
			return fail("history.series contains duplicate id")
		}

		ids[*entry.ID] = struct{}{}

		if HistoryKind(*entry.Kind) == HistoryKindEvent {
			if err := validateHistoryEventTypes(entry.Types, fail); err != nil {
				return err
			}

			continue
		}

		if err := validateHistorySampled(entry, fail); err != nil {
			return err
		}
	}

	return nil
}

func validateHistoryEventTypes(types []string, fail func(string) error) error {
	if len(types) == 0 {
		return fail("an event series must declare at least one type")
	}

	if len(types) > MaxHistoryEventTypes {
		return fail(fmt.Sprintf("an event series may declare at most %d types", MaxHistoryEventTypes))
	}

	seen := make(map[string]struct{}, len(types))

	for _, eventType := range types {
		if !historyIDRe.MatchString(eventType) {
			return fail("history.series[].types must start with a lowercase letter and contain only lowercase letters, digits and hyphens (up to 32)")
		}

		if _, exists := seen[eventType]; exists {
			return fail("history series contains duplicate event type")
		}

		seen[eventType] = struct{}{}
	}

	return nil
}

func validateHistorySampled(entry *wire.HistorySeries, fail func(string) error) error {
	if entry.Step == nil || (*entry.Step != "1m" && *entry.Step != "5m") {
		return fail("history.series[].step must be '1m' or '5m'")
	}

	if len(entry.Fields) == 0 {
		return fail("a series must declare at least one field")
	}

	if len(entry.Fields) > MaxHistoryFields {
		return fail(fmt.Sprintf("a series may declare at most %d fields", MaxHistoryFields))
	}

	names := make(map[string]struct{}, len(entry.Fields))

	for _, field := range entry.Fields {
		if field.Name == nil || !historyFieldNameRe.MatchString(*field.Name) {
			return fail("history.series[].fields[].name must start with a lowercase letter and contain only lowercase letters, digits and underscores (up to 32)")
		}

		if _, exists := names[*field.Name]; exists {
			return fail("history series contains duplicate field name")
		}

		names[*field.Name] = struct{}{}

		if field.Unit != nil {
			if length := utf8.RuneCountInString(*field.Unit); length < 1 || length > MaxHistoryUnitLength {
				return fail(fmt.Sprintf("unit must contain between 1 and %d Unicode code points", MaxHistoryUnitLength))
			}
		}
	}

	if entry.MaxKeys != nil {
		maxKeys := *entry.MaxKeys

		if maxKeys != math.Trunc(maxKeys) || maxKeys < 1 || maxKeys > MaxHistoryKeys {
			return fail(fmt.Sprintf("maxKeys must be an integer from 1 to %d", MaxHistoryKeys))
		}

		if entry.Keyed == nil || !*entry.Keyed {
			return fail("maxKeys requires keyed: true")
		}
	}

	return nil
}
