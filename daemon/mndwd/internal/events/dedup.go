package events

import (
	"encoding/json"
	"hash/fnv"
	"strings"
	"sync"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
)

const DedupWindow = 5 * time.Second
const scheduleDedupWindow = 15 * time.Second
const maxRecentDedupEntries = 4096

type dedupEntry struct {
	topic       string
	source      string
	payloadHash uint64
	ts          time.Time
}

type Deduplicator struct {
	mu     sync.Mutex
	now    func() time.Time
	recent map[string]dedupEntry
}

// DeduplicatingPublisher applies hook preference at the shared ingestion
// boundary so hook and log sources use one five-second window.
type DeduplicatingPublisher struct {
	publisher    Publisher
	deduplicator *Deduplicator
}

func NewDeduplicatingPublisher(publisher Publisher, deduplicator *Deduplicator) Publisher {
	if deduplicator == nil {
		return publisher
	}

	return &DeduplicatingPublisher{publisher: publisher, deduplicator: deduplicator}
}

func (p *DeduplicatingPublisher) Publish(event Event) {
	if p == nil || p.publisher == nil || !p.deduplicator.Accept(event) {
		return
	}

	p.publisher.Publish(event)
}

func NewDeduplicator(now func() time.Time) *Deduplicator {
	if now == nil {
		now = time.Now
	}

	return &Deduplicator{now: now, recent: make(map[string]dedupEntry)}
}

func (d *Deduplicator) Accept(event Event) bool {
	now := d.now()
	category, key := dedupIdentity(event)
	hash := hashPayload(event)
	identity := category + "\x00" + key
	window := DedupWindow

	if event.Topic == contractEvents.TopicScheduleFired {
		window = scheduleDedupWindow
	}

	d.mu.Lock()

	defer d.mu.Unlock()

	cutoff := now.Add(-window)

	for identity, entry := range d.recent {
		if !entry.ts.Before(cutoff) {
			continue
		}

		delete(d.recent, identity)
	}

	if entry, ok := d.recent[identity]; ok && entry.topic == string(event.Topic) {
		if event.Source == "log" && entry.source == "hook" {
			return false
		}

		if event.Source == "hook" && entry.source == "hook" && entry.payloadHash == hash {
			return false
		}
	}

	d.recent[identity] = dedupEntry{
		topic:       string(event.Topic),
		source:      string(event.Source),
		payloadHash: hash,
		ts:          now,
	}

	if len(d.recent) > maxRecentDedupEntries {
		d.evictOldest()
	}

	return true
}

func (d *Deduplicator) evictOldest() {
	var oldestIdentity string
	var oldestAt time.Time
	first := true

	for identity, entry := range d.recent {
		if first || entry.ts.Before(oldestAt) {
			oldestIdentity = identity
			oldestAt = entry.ts
			first = false
		}
	}

	if !first {
		delete(d.recent, oldestIdentity)
	}
}

func hashPayload(event Event) uint64 {
	if event.Topic == contractEvents.TopicScheduleFired {
		var payload map[string]json.RawMessage

		if json.Unmarshal(event.Payload, &payload) == nil {
			delete(payload, "elapsed")

			if normalized, err := json.Marshal(payload); err == nil {
				event.Payload = normalized
			}
		}
	}

	h := fnv.New64a()
	_, _ = h.Write(event.Payload)

	return h.Sum64()
}

func dedupIdentity(event Event) (string, string) {
	category := strings.Split(string(event.Topic), ".")[0]
	var payload map[string]any

	if json.Unmarshal(event.Payload, &payload) != nil {
		return category, event.ID
	}

	if event.Topic == contractEvents.TopicScheduleFired {
		name, _ := payload["name"].(string)
		action, _ := payload["action"].(string)

		if name != "" && action != "" {
			return category, name + "\x00" + action
		}
	}

	for _, key := range []string{"interface", "link", "mac", "device", "directory"} {
		if value, ok := payload[key].(string); ok && value != "" {
			return category, value
		}
	}

	return category, string(event.Topic)
}
