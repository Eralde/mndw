package events

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"testing"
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

	if len(files) != 50 {
		t.Fatalf("valid event fixture count = %d, want 50", len(files))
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

	if len(seenTopics) != 36 {
		t.Fatalf("fixture topics = %d, want 36", len(seenTopics))
	}
}

func TestInvalidFixturesFailEnvelopeAndBoundChecks(t *testing.T) {
	type eventRuleFixture struct {
		topic        string
		source       Source
		payloadField string
		payloadValue string
		missingField string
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
		"mws-session-up-missing-cid.json":       {topic: "mws.session_up", field: "cid"},
		"mws-session-down-missing-reason.json":  {topic: "mws.session_down", field: "reason"},
		"mws-extender-added-missing-mac.json":   {topic: "mws.extender_added", field: "mac"},
		"mws-extender-removed-missing-cid.json": {topic: "mws.extender_removed", field: "cid"},
		"port-link-up-missing-iface.json":       {topic: "port.link_up", field: "iface"},
		"port-link-down-missing-iface.json":     {topic: "port.link_down", field: "iface"},
		"port-link-up-missing-port.json":        {topic: "port.link_up", field: "port"},
		"port-link-down-missing-port.json":      {topic: "port.link_down", field: "port"},
		"wifi-client-move-missing-mac.json":     {topic: "wifi.client_move", field: "mac"},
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
			})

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
