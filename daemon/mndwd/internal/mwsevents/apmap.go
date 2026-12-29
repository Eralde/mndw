package mwsevents

import (
	"strings"
	"sync"

	"mndwd/internal/mwsmembers"
)

type AccessPointLookup interface {
	AccessPointForMAC(mac string) (string, bool)
}

type APLocation struct {
	Node     *string
	NodeName *string
	Iface    *string
}

type APMap struct {
	mu         sync.RWMutex
	byMAC      map[string]APLocation
	names      map[string]*string
	controller AccessPointLookup
	nodes      map[string]AccessPointLookup
}

func NewAPMap() *APMap {
	return &APMap{byMAC: make(map[string]APLocation), nodes: make(map[string]AccessPointLookup)}
}

func (m *APMap) SetMembers(members []mwsmembers.Member) {
	m.mu.Lock()

	defer m.mu.Unlock()

	m.byMAC = make(map[string]APLocation, len(members))
	m.names = make(map[string]*string, len(members))

	for _, member := range members {
		mac, cid := normalizeAP(member.MAC), strings.TrimSpace(member.CID)

		if mac == "" || cid == "" {
			continue
		}

		location := APLocation{Node: stringPointer(cid)}

		if member.Name != "" {
			location.NodeName = stringPointer(member.Name)
			m.names[cid] = location.NodeName
		}

		m.byMAC[mac] = location
	}
}

func (m *APMap) SetControllerAccessPoints(lookup AccessPointLookup) {
	m.mu.Lock()

	m.controller = lookup

	m.mu.Unlock()
}

func (m *APMap) SetNodeAccessPoints(cid string, lookup AccessPointLookup) {
	m.mu.Lock()

	defer m.mu.Unlock()

	cid = strings.TrimSpace(cid)

	if lookup == nil || cid == "" {
		delete(m.nodes, cid)

		return
	}

	m.nodes[cid] = lookup
}

func (m *APMap) Resolve(ap string) (APLocation, bool) {
	key := normalizeAP(ap)

	m.mu.RLock()

	defer m.mu.RUnlock()

	for cid, lookup := range m.nodes {
		if iface, ok := lookup.AccessPointForMAC(key); ok {
			return APLocation{Node: stringPointer(cid), NodeName: m.names[cid], Iface: stringPointer(iface)}, true
		}
	}

	if m.controller != nil {
		if iface, ok := m.controller.AccessPointForMAC(key); ok {
			return APLocation{Iface: stringPointer(iface)}, true
		}
	}

	if location, ok := m.byMAC[key]; ok {
		return location, true
	}

	return APLocation{}, false
}

func normalizeAP(value string) string { return strings.ToLower(strings.TrimSpace(value)) }

func stringPointer(value string) *string { return &value }
