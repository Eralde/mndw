package events

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"mndwd/internal/rcisession/proxy"
)

const (
	PortLabelReadInterval = 10 * time.Second
	PortLabelReadTimeout  = 5 * time.Second
	PortEventWaitTimeout  = 30 * time.Second
	maxInterfacePairs     = 128
)

type portLabelEntry struct {
	id    string
	label string
}

// PortLabelTable stores port labels, interface descriptions, and access-point ids from one device response.
type PortLabelTable struct {
	byID         map[string]string
	descriptions map[string]string
	interfaceIDs map[string]struct{}
	portIDs      map[string]struct{}
	byParent     map[string][]portLabelEntry
	accessPoints map[string]string
}

// ParsePortLabels parses the show interface response and requires at least one label or description.
func ParsePortLabels(body []byte) (PortLabelTable, error) {
	var root any

	if err := json.Unmarshal(body, &root); err != nil {
		return PortLabelTable{}, fmt.Errorf("decode show interface response: %w", err)
	}

	byID := make(map[string]string)
	descriptions := make(map[string]string)
	interfaceIDs := make(map[string]struct{})
	portIDs := make(map[string]struct{})
	conflicts := make(map[string]bool)
	descriptionConflicts := make(map[string]bool)
	accessPoints := make(map[string]string)

	collectPortLabels(root, byID, descriptions, interfaceIDs, portIDs, conflicts, descriptionConflicts, accessPoints)

	if len(byID) == 0 && len(descriptions) == 0 {
		return PortLabelTable{}, errors.New("show interface response has no interface labels")
	}

	byParent := make(map[string][]portLabelEntry)

	for id := range portIDs {
		separator := strings.LastIndex(id, "/")

		if separator <= 0 {
			continue
		}

		parent := id[:separator]
		byParent[parent] = append(byParent[parent], portLabelEntry{id: id, label: byID[id]})
	}

	return PortLabelTable{
		byID:         byID,
		descriptions: descriptions,
		interfaceIDs: interfaceIDs,
		portIDs:      portIDs,
		byParent:     byParent,
		accessPoints: accessPoints,
	}, nil
}

func collectPortLabels(
	value any,
	byID map[string]string,
	descriptions map[string]string,
	interfaceIDs map[string]struct{},
	portIDs map[string]struct{},
	conflicts map[string]bool,
	descriptionConflicts map[string]bool,
	accessPoints map[string]string,
) {
	switch value := value.(type) {
	case []any:
		for _, child := range value {
			collectPortLabels(child, byID, descriptions, interfaceIDs, portIDs, conflicts, descriptionConflicts, accessPoints)
		}
	case map[string]any:
		id, hasID := value["id"].(string)
		kind, hasKind := value["type"].(string)
		label, hasLabel := value["label"].(string)
		label = strings.TrimSpace(label)
		description, hasDescription := value["description"].(string)
		description = strings.TrimSpace(description)
		mac, hasMAC := value["mac"].(string)
		mac = strings.ToLower(strings.TrimSpace(mac))

		if hasID && strings.TrimSpace(id) != "" {
			interfaceIDs[id] = struct{}{}
		}

		if hasID && strings.TrimSpace(id) != "" && hasKind && kind == "AccessPoint" && hasMAC && mac != "" {
			conflictKey := "ap:" + mac

			if !conflicts[conflictKey] {
				if previous, exists := accessPoints[mac]; exists && previous != id {
					delete(accessPoints, mac)

					conflicts[conflictKey] = true
				} else {
					accessPoints[mac] = id
				}
			}
		}

		if hasID && strings.TrimSpace(id) != "" && hasKind && kind == "Port" {
			portIDs[id] = struct{}{}

			if hasLabel && label != "" && !conflicts[id] {
				if previous, exists := byID[id]; !exists || previous == label {
					byID[id] = label
				} else {
					delete(byID, id)

					conflicts[id] = true
				}
			}
		}

		if hasID && strings.TrimSpace(id) != "" && hasDescription && description != "" && !descriptionConflicts[id] {
			if previous, exists := descriptions[id]; !exists || previous == description {
				descriptions[id] = description
			} else {
				delete(descriptions, id)

				descriptionConflicts[id] = true
			}
		}

		for _, child := range value {
			collectPortLabels(child, byID, descriptions, interfaceIDs, portIDs, conflicts, descriptionConflicts, accessPoints)
		}
	}
}

// AccessPointForMAC returns the interface id for an access point MAC.
func (t PortLabelTable) AccessPointForMAC(mac string) (string, bool) {
	iface, ok := t.accessPoints[strings.ToLower(strings.TrimSpace(mac))]

	return iface, ok
}

// LabelFor resolves a port id directly or its parent when exactly one port belongs to it.
func (t PortLabelTable) LabelFor(iface string) (string, bool) {
	if _, isPort := t.portIDs[iface]; isPort {
		label, hasLabel := t.byID[iface]

		return label, hasLabel
	}

	ports := t.byParent[iface]

	if len(ports) != 1 || ports[0].label == "" {
		return "", false
	}

	return ports[0].label, true
}

func (t PortLabelTable) DescriptionFor(iface string) (string, bool) {
	description, found := t.descriptions[iface]

	return description, found && description != ""
}

// PortLabelReader reads and caches labels for one device session.
type PortLabelReader struct {
	mu             sync.RWMutex
	do             DoFunc
	target         string
	table          PortLabelTable
	loaded         bool
	attempted      bool
	reading        bool
	generation     uint64
	lastAttempt    time.Time
	lastErr        error
	interfacePairs map[string]interfacePair
	pairOrder      uint64
}

type interfacePair struct {
	id    string
	order uint64
}

func NewPortLabelReader(do DoFunc, target string) *PortLabelReader {
	if target == "" {
		target = "controller"
	}

	return &PortLabelReader{
		do: do, target: target, interfacePairs: make(map[string]interfacePair),
	}
}

// Refresh reads labels now, using a short timeout so a failed lookup cannot stall log polling.
func (r *PortLabelReader) Refresh(ctx context.Context, observedAt time.Time) error {
	r.mu.Lock()

	if r.reading {
		r.mu.Unlock()

		return nil
	}

	r.attempted = true
	r.lastAttempt = observedAt
	r.reading = true
	generation := r.generation

	r.mu.Unlock()

	defer func() {
		r.mu.Lock()

		if generation == r.generation {
			r.reading = false
		}

		r.mu.Unlock()
	}()

	if r.do == nil {
		return r.recordReadError(generation, errors.New("port label request unavailable"))
	}

	requestCtx, cancel := context.WithTimeout(ctx, PortLabelReadTimeout)

	defer cancel()

	response, err := r.do(requestCtx, proxy.Request{
		Target: r.target,
		Method: http.MethodGet,
		Path:   "rci/show/interface",
	})
	if err != nil {
		return r.recordReadError(generation, err)
	}

	if response.Status < http.StatusOK || response.Status >= http.StatusMultipleChoices {
		return r.recordReadError(generation, fmt.Errorf("show interface request failed with status %d", response.Status))
	}

	table, err := ParsePortLabels(response.Body)
	if err != nil {
		return r.recordReadError(generation, err)
	}

	r.mu.Lock()

	defer r.mu.Unlock()

	if generation != r.generation {
		return nil
	}

	r.table = table
	r.loaded = true
	r.lastErr = nil

	return nil
}

func (r *PortLabelReader) recordReadError(generation uint64, err error) error {
	r.mu.Lock()

	defer r.mu.Unlock()

	if generation == r.generation {
		r.lastErr = err
	}

	return err
}

// RefreshIfDue reads at most once every ten seconds, whether the cached table is loaded or not.
func (r *PortLabelReader) RefreshIfDue(ctx context.Context, observedAt time.Time) error {
	if !r.refreshDue(observedAt) {
		return nil
	}

	return r.Refresh(ctx, observedAt)
}

// RefreshIfDueAsync schedules a rate-limited read without delaying the event that requested it.
func (r *PortLabelReader) RefreshIfDueAsync(ctx context.Context, observedAt time.Time) {
	if !r.refreshDue(observedAt) {
		return
	}

	go func() {
		_ = r.RefreshIfDue(ctx, observedAt)
	}()
}

func (r *PortLabelReader) refreshDue(observedAt time.Time) bool {
	r.mu.RLock()

	defer r.mu.RUnlock()

	return !r.reading && (!r.attempted || observedAt.Sub(r.lastAttempt) >= PortLabelReadInterval)
}

func (r *PortLabelReader) lastReadError() error {
	r.mu.RLock()

	defer r.mu.RUnlock()

	return r.lastErr
}

// Reset drops the cached table so a new session reads the device again.
func (r *PortLabelReader) Reset() {
	r.mu.Lock()

	defer r.mu.Unlock()

	r.generation++
	r.table = PortLabelTable{}
	r.loaded = false
	r.attempted = false
	r.reading = false
	r.lastAttempt = time.Time{}
	r.lastErr = nil
}

func (r *PortLabelReader) Loaded() bool {
	r.mu.RLock()

	defer r.mu.RUnlock()

	return r.loaded
}

func (r *PortLabelReader) LabelFor(iface string) (string, bool) {
	r.mu.RLock()

	defer r.mu.RUnlock()

	if !r.loaded {
		return "", false
	}

	return r.table.LabelFor(iface)
}

func (r *PortLabelReader) RememberSystemName(systemName, id string) {
	systemName, id = strings.TrimSpace(systemName), strings.TrimSpace(id)

	if systemName == "" || id == "" {
		return
	}

	r.mu.Lock()

	defer r.mu.Unlock()

	r.pairOrder++
	r.interfacePairs[systemName] = interfacePair{id: id, order: r.pairOrder}

	if len(r.interfacePairs) <= maxInterfacePairs {
		return
	}

	oldestName := ""
	oldestOrder := ^uint64(0)

	for name, pair := range r.interfacePairs {
		if pair.order < oldestOrder {
			oldestName, oldestOrder = name, pair.order
		}
	}

	delete(r.interfacePairs, oldestName)
}

func (r *PortLabelReader) WANLabelFor(interfaceName string) (string, bool) {
	interfaceName = strings.TrimSpace(interfaceName)

	if interfaceName == "" {
		return "", false
	}

	r.mu.RLock()

	defer r.mu.RUnlock()

	if !r.loaded {
		return "", false
	}

	id := interfaceName

	if _, found := r.table.interfaceIDs[interfaceName]; !found {
		pair, ok := r.interfacePairs[interfaceName]

		if !ok {
			return "", false
		}

		id = pair.id
	}

	description, found := r.table.DescriptionFor(id)

	if !found {
		return "", false
	}

	label := CleanText(description, 160)

	if label == "" {
		return "", false
	}

	return label, true
}

func (r *PortLabelReader) AccessPointForMAC(mac string) (string, bool) {
	r.mu.RLock()

	defer r.mu.RUnlock()

	if !r.loaded {
		return "", false
	}

	return r.table.AccessPointForMAC(mac)
}
