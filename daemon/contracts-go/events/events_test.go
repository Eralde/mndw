package events

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"unicode/utf8"
)

var fixtureULID = regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{26}$`)

func TestValidFixturesDecodeAsEvents(t *testing.T) {
	fixtureRoot := filepath.Join("..", "..", "..", "contracts", "events", "fixtures", "valid")
	entries, err := os.ReadDir(fixtureRoot)
	if err != nil {
		t.Fatal(err)
	}

	var files []string

	for _, entry := range entries {
		if !entry.IsDir() && filepath.Ext(entry.Name()) == ".json" {
			files = append(files, entry.Name())
		}
	}

	sort.Strings(files)

	if len(files) != 62 {
		t.Fatalf("valid event fixture count = %d, want 62", len(files))
	}

	seenTopics := make(map[Topic]bool, len(files))

	for _, file := range files {
		raw, readErr := os.ReadFile(filepath.Join(fixtureRoot, file))

		if readErr != nil {
			t.Fatal(readErr)
		}

		var event Event

		if unmarshalErr := json.Unmarshal(raw, &event); unmarshalErr != nil {
			t.Fatalf("decode %s: %v", file, unmarshalErr)
		}

		if event.ID == "" || event.Topic == "" || event.Source == "" || len(event.Payload) == 0 {
			t.Fatalf("fixture %s decoded incomplete event: %#v", file, event)
		}

		seenTopics[event.Topic] = true
	}

	if len(seenTopics) != 39 {
		t.Fatalf("fixture topics = %d, want 39", len(seenTopics))
	}
}

func TestPluginNoticeFixturesCountUnicodeCodePointsAndBytes(t *testing.T) {
	fixtureRoot := filepath.Join("..", "..", "..", "contracts", "events", "fixtures")
	cases := []struct {
		name           string
		textCodePoints int
		translation    int
		language       string
		payloadBytes   int
	}{
		{name: "valid/plugin-notice-max-text.json", textCodePoints: 240, translation: 240, language: "en"},
		{name: "valid/plugin-notice-max-payload.json", textCodePoints: 240, translation: 240, language: "en", payloadBytes: 4 * 1024},
		{name: "valid/plugin-notice-worst-case.json", textCodePoints: 240, translation: 240, language: "en", payloadBytes: 3926},
		{name: "invalid/plugin-notice-text-too-long.json", textCodePoints: 241},
		{name: "invalid/plugin-notice-translation-too-long.json", textCodePoints: 13, translation: 241, language: "fr"},
		{name: "invalid/plugin-notice-payload-too-large.json", textCodePoints: 240, translation: 240, language: "en", payloadBytes: 4*1024 + 1},
	}

	for _, testCase := range cases {
		raw, err := os.ReadFile(filepath.Join(fixtureRoot, testCase.name))
		if err != nil {
			t.Fatal(err)
		}

		var event Event

		if err := json.Unmarshal(raw, &event); err != nil {
			t.Fatalf("decode %s: %v", testCase.name, err)
		}

		if event.Topic != TopicPluginNotice || event.Source != SourceInternal {
			t.Fatalf("fixture %s topic/source = %q/%q, want %q/%q", testCase.name, event.Topic, event.Source, TopicPluginNotice, SourceInternal)
		}

		var payload PluginNoticePayload

		if err := json.Unmarshal(event.Payload, &payload); err != nil {
			t.Fatalf("decode %s payload: %v", testCase.name, err)
		}

		if count := utf8.RuneCountInString(payload.Text); count != testCase.textCodePoints {
			t.Fatalf("fixture %s text has %d Unicode code points, want %d", testCase.name, count, testCase.textCodePoints)
		}

		if testCase.name == "valid/plugin-notice-max-text.json" || testCase.name == "invalid/plugin-notice-text-too-long.json" {
			if !strings.Contains(payload.Text, "я") || strings.Count(payload.Text, "🙂") != 1 {
				t.Fatalf("fixture %s text must contain Cyrillic and exactly one emoji", testCase.name)
			}
		}

		if testCase.translation > 0 {
			if payload.Texts == nil {
				t.Fatalf("fixture %s has no translations", testCase.name)
			}

			if count := utf8.RuneCountInString(payload.Texts[testCase.language]); count != testCase.translation {
				t.Fatalf("fixture %s English translation has %d Unicode code points, want %d", testCase.name, count, testCase.translation)
			}
		}

		if testCase.payloadBytes > 0 {
			encoded, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}

			if len(encoded) != testCase.payloadBytes {
				t.Fatalf("fixture %s payload bytes = %d, want %d", testCase.name, len(encoded), testCase.payloadBytes)
			}
		}
	}
}

func TestPluginNoticeWorstCaseWithAllMndwTranslationsFitsPayloadLimit(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "..", "contracts", "events", "fixtures", "valid", "plugin-notice-worst-case.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatal(err)
	}

	var event Event

	if eventErr := json.Unmarshal(raw, &event); eventErr != nil {
		t.Fatal(eventErr)
	}

	var payload PluginNoticePayload

	if payloadErr := json.Unmarshal(event.Payload, &payload); payloadErr != nil {
		t.Fatal(payloadErr)
	}

	encoded, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}

	if len(encoded) != 3926 {
		t.Fatalf("worst-case notice payload bytes = %d, want 3926", len(encoded))
	}

	if len(encoded) > 4*1024 {
		t.Fatalf("worst-case notice payload bytes = %d, max %d", len(encoded), 4*1024)
	}
}

func TestInvalidFixturesFailEnvelopeAndBoundChecks(t *testing.T) {
	type eventRuleFixture struct {
		topic         string
		source        Source
		payloadField  string
		payloadValue  string
		missingField  string
		negativeField string
	}

	fixtureRoot := filepath.Join("..", "..", "..", "contracts", "events", "fixtures", "invalid")
	entries, err := os.ReadDir(fixtureRoot)
	if err != nil {
		t.Fatal(err)
	}

	missingFields := map[string]struct {
		topic string
		field string
	}{
		"mws-session-up-missing-cid.json":        {topic: "mws.session_up", field: "cid"},
		"mws-session-down-missing-reason.json":   {topic: "mws.session_down", field: "reason"},
		"mws-extender-added-missing-mac.json":    {topic: "mws.extender_added", field: "mac"},
		"mws-extender-removed-missing-cid.json":  {topic: "mws.extender_removed", field: "cid"},
		"port-link-up-missing-iface.json":        {topic: "port.link_up", field: "iface"},
		"port-link-down-missing-iface.json":      {topic: "port.link_down", field: "iface"},
		"port-link-up-missing-port.json":         {topic: "port.link_up", field: "port"},
		"port-link-down-missing-port.json":       {topic: "port.link_down", field: "port"},
		"wifi-client-move-missing-mac.json":      {topic: "wifi.client_move", field: "mac"},
		"net-client-new-missing-random-mac.json": {topic: "net.client_new", field: "random_mac"},
	}
	seenMissingFields := make(map[string]bool, len(missingFields))
	eventRuleFixtures := map[string]eventRuleFixture{
		"wan-connected-log-source.json": {
			topic: "wan.connected", source: SourceLog,
		},
		"wan-disconnected-log-source.json": {
			topic: "wan.disconnected", source: SourceLog,
		},
		"net-ip-changed-log-source.json": {
			topic: "net.ip_changed", source: SourceLog,
		},
		"net-client-new-log-source.json": {
			topic: "net.client_new", source: SourceLog,
		},
		"mws-extender-connected-log-source.json": {
			topic: "mws.extender_connected", source: SourceLog,
		},
		"mws-extender-disconnected-log-source.json": {
			topic: "mws.extender_disconnected", source: SourceLog,
		},
		"plugin-stopped-unknown-reason.json": {
			topic: "plugin.stopped", source: SourceInternal, payloadField: "reason", payloadValue: "crashed",
		},
		"plugin-stopped-failed-missing-error.json": {
			topic: "plugin.stopped", source: SourceInternal, payloadField: "reason", payloadValue: "failed", missingField: "error",
		},
		"mws-extender-connected-negative-down-ms.json": {
			topic: "mws.extender_connected", source: SourceInternal, negativeField: "down_ms",
		},
		"mws-extender-disconnected-unknown-reason.json": {
			topic: "mws.extender_disconnected", source: SourceInternal, payloadField: "reason", payloadValue: "lost",
		},
		"storage-ok-negative-total.json": {
			topic: "storage.ok", source: SourceInternal, negativeField: "total_bytes",
		},
	}
	seenEventRuleFixtures := make(map[string]bool, len(eventRuleFixtures))

	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}

		raw, readErr := os.ReadFile(filepath.Join(fixtureRoot, entry.Name()))

		if readErr != nil {
			t.Fatal(readErr)
		}

		var envelope struct {
			ID      string          `json:"id"`
			Topic   string          `json:"topic"`
			Source  string          `json:"source"`
			Payload json.RawMessage `json:"payload"`
		}

		if unmarshalErr := json.Unmarshal(raw, &envelope); unmarshalErr != nil {
			t.Fatalf("decode %s: %v", entry.Name(), unmarshalErr)
		}

		valid := fixtureULID.MatchString(envelope.ID)
		valid = valid && (envelope.Source == string(SourceHook) || envelope.Source == string(SourceLog) || envelope.Source == string(SourceInternal))
		valid = valid && len(envelope.Payload) > 0 && envelope.Topic != ""

		if entry.Name() == "oversized-payload.json" {
			valid = valid && len(envelope.Payload) <= 4*1024
		}

		if entry.Name() == "missing-field.json" {
			var payload map[string]any

			if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
				t.Fatal(err)
			}

			_, validAddress := payload["address"]
			valid = valid && validAddress
		}

		if entry.Name() == "wifi-client-ssid.json" {
			var payload map[string]any

			if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
				t.Fatal(err)
			}

			_, hasSSID := payload["ssid"]
			valid = valid && !hasSSID
		}

		if missing, ok := missingFields[entry.Name()]; ok {
			seenMissingFields[entry.Name()] = true

			var payload map[string]any

			if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
				t.Fatal(err)
			}

			if envelope.Topic != missing.topic {
				t.Fatalf("invalid fixture %s topic = %q, want %q", entry.Name(), envelope.Topic, missing.topic)
			}

			if _, present := payload[missing.field]; present {
				t.Fatalf("invalid fixture %s has required field %q", entry.Name(), missing.field)
			}

			valid = false
		}

		if rule, ok := eventRuleFixtures[entry.Name()]; ok {
			seenEventRuleFixtures[entry.Name()] = true

			t.Run(entry.Name(), func(t *testing.T) {
				if envelope.Topic != rule.topic || envelope.Source != string(rule.source) {
					t.Fatalf("topic/source = %q/%q, want %q/%q", envelope.Topic, envelope.Source, rule.topic, rule.source)
				}

				var payload map[string]any

				if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
					t.Fatal(err)
				}

				if rule.payloadField != "" && payload[rule.payloadField] != rule.payloadValue {
					t.Fatalf("payload %s = %v, want %q", rule.payloadField, payload[rule.payloadField], rule.payloadValue)
				}

				if rule.missingField != "" {
					if _, present := payload[rule.missingField]; present {
						t.Fatalf("has field %q", rule.missingField)
					}
				}

				if rule.negativeField != "" {
					value, ok := payload[rule.negativeField].(float64)

					if !ok || value >= 0 {
						t.Fatalf("payload %s = %v; want a negative invalid-fixture value", rule.negativeField, payload[rule.negativeField])
					}
				}
			})

			valid = false
		}

		if strings.HasPrefix(entry.Name(), "plugin-notice-") {
			var payload PluginNoticePayload

			if err := json.Unmarshal(envelope.Payload, &payload); err != nil {
				t.Fatalf("decode invalid fixture %s payload: %v", entry.Name(), err)
			}

			switch entry.Name() {
			case "plugin-notice-text-too-long.json":
				if count := utf8.RuneCountInString(payload.Text); count != 241 {
					t.Fatalf("invalid fixture text has %d Unicode code points, want 241", count)
				}
			case "plugin-notice-translation-too-long.json":
				if payload.Texts == nil {
					t.Fatalf("decode invalid fixture %s translations", entry.Name())
				}

				if count := utf8.RuneCountInString(payload.Texts["fr"]); count != 241 {
					t.Fatalf("invalid fixture translation has %d Unicode code points, want 241", count)
				}
			case "plugin-notice-invalid-language.json":
				if payload.Texts == nil {
					t.Fatalf("decode invalid fixture %s translations", entry.Name())
				}

				if _, present := payload.Texts["EN"]; !present {
					t.Fatalf("invalid fixture %s is missing uppercase language key", entry.Name())
				}
			case "plugin-notice-translation-control.json":
				if payload.Texts == nil {
					t.Fatalf("decode invalid fixture %s translations", entry.Name())
				}

				translation := payload.Texts["ru"]

				if !strings.Contains(translation, "\n") {
					t.Fatalf("invalid fixture %s has no line break", entry.Name())
				}

				for _, codePoint := range []rune{0x202a, 0x202e, 0x2066, 0x2069} {
					if !strings.ContainsRune(translation, codePoint) {
						t.Fatalf("invalid fixture %s has no bidi boundary U+%04X", entry.Name(), codePoint)
					}
				}
			case "plugin-notice-label-too-long.json":
				if count := utf8.RuneCountInString(payload.Label); count != 161 {
					t.Fatalf("invalid fixture label has %d Unicode code points, want 161", count)
				}
			case "plugin-notice-payload-too-large.json":
				encoded, err := json.Marshal(payload)
				if err != nil {
					t.Fatal(err)
				}

				if len(encoded) != 4*1024+1 {
					t.Fatalf("invalid fixture payload bytes = %d, want %d", len(encoded), 4*1024+1)
				}
			default:
				t.Fatalf("plugin notice invalid fixture %s is not classified", entry.Name())
			}

			valid = false
		}

		if entry.Name() == "port-link-up-numeric-port.json" {
			if envelope.Topic != string(TopicPortLinkUp) {
				t.Fatalf("invalid fixture %s topic = %q, want %q", entry.Name(), envelope.Topic, TopicPortLinkUp)
			}

			var payload PortLinkUpPayload

			if err := json.Unmarshal(envelope.Payload, &payload); err == nil {
				t.Fatalf("invalid fixture %s decoded numeric port as a string", entry.Name())
			}

			valid = false
		}

		if strings.HasPrefix(entry.Name(), "net-client-new-name-") {
			var payload NetClientNewPayload

			if err := json.Unmarshal(envelope.Payload, &payload); err != nil || payload.Name == nil {
				t.Fatalf("decode invalid fixture %s name: %v", entry.Name(), err)
			}

			switch entry.Name() {
			case "net-client-new-name-too-long.json":
				if count := utf8.RuneCountInString(*payload.Name); count != 129 {
					t.Fatalf("invalid fixture name has %d Unicode code points, want 129", count)
				}
			case "net-client-new-name-control.json":
				if !strings.ContainsRune(*payload.Name, 0x202e) {
					t.Fatalf("invalid fixture %s has no direction-control character", entry.Name())
				}
			default:
				t.Fatalf("client name invalid fixture %s is not classified", entry.Name())
			}

			valid = false
		}

		if entry.Name() == "bad-topic.json" {
			valid = valid && envelope.Topic == string(TopicWanDisconnected)
		}

		if valid {
			t.Fatalf("invalid fixture %s passed envelope checks", entry.Name())
		}
	}

	if len(seenMissingFields) != len(missingFields) {
		t.Fatalf("new-topic invalid fixtures = %d, want %d", len(seenMissingFields), len(missingFields))
	}

	if len(seenEventRuleFixtures) != len(eventRuleFixtures) {
		t.Fatalf("invalid event-rule fixtures = %d, want %d", len(seenEventRuleFixtures), len(eventRuleFixtures))
	}
}
