package backend

import "mndwd/internal/manifest"

// ActivationBlocker is a machine-readable reason a declared activation
// capability is not currently available.
type ActivationBlocker struct {
	Capability   string
	Reason       BlockerReason
	Prerequisite BlockerPrerequisite
}

// DeviceCondition reports a blocker the device itself sets: its mode or firmware does not allow the plugin, or mndwd
// has not read them yet. The operator cannot clear it from mndw, so enabling such a plugin is refused and the host
// does not load it.
func (b ActivationBlocker) DeviceCondition() bool {
	if b.Reason != BlockerPrerequisiteUnavailable {
		return false
	}

	switch b.Prerequisite {
	case BlockerPrerequisiteRouterMode, BlockerPrerequisiteMWSComponent, BlockerPrerequisiteDeviceMode:
		return true
	default:
		return false
	}
}

// ActivationGate evaluates one declared capability for one plugin.
type ActivationGate func(pluginName, capability string) []ActivationBlocker

// ActivationGateRegistry maps manifest capability IDs to their activation
// predicates. It is assembled before runtime use and then treated as read-only.
type ActivationGateRegistry struct {
	gates map[string]ActivationGate
}

func NewActivationGateRegistry() *ActivationGateRegistry {
	return &ActivationGateRegistry{gates: make(map[string]ActivationGate)}
}

func (r *ActivationGateRegistry) Register(capabilityID string, gate ActivationGate) {
	if r == nil || gate == nil {
		return
	}

	if r.gates == nil {
		r.gates = make(map[string]ActivationGate)
	}

	r.gates[capabilityID] = gate
}

func (r *ActivationGateRegistry) Lookup(capabilityID string) (ActivationGate, bool) {
	if r == nil {
		return nil, false
	}

	gate, ok := r.gates[capabilityID]

	return gate, ok
}

// Evaluate returns active blockers in manifest capability order, retaining only
// the first instance of each blocker tuple.
func (r *ActivationGateRegistry) Evaluate(pluginName string, capabilities []string) []ActivationBlocker {
	if r == nil {
		return nil
	}

	blockers := make([]ActivationBlocker, 0)
	seen := make(map[activationBlockerKey]struct{})

	for _, capability := range capabilities {
		gate, ok := r.Lookup(capability)

		if !ok {
			continue
		}

		for _, blocker := range gate(pluginName, capability) {
			key := activationBlockerKey{
				capability:   blocker.Capability,
				reason:       blocker.Reason,
				prerequisite: blocker.Prerequisite,
			}

			if _, ok := seen[key]; ok {
				continue
			}

			seen[key] = struct{}{}
			blockers = append(blockers, blocker)
		}
	}

	return blockers
}

// EvaluateManifest returns the unmet activation prerequisites for an installed
// plugin. Gates are enforced only for service backends (see serviceSpec); exec
// and backend-less plugins are never gated, so they never report blockers.
func (r *ActivationGateRegistry) EvaluateManifest(pluginName string, m *manifest.Manifest) []ActivationBlocker {
	if r == nil || m == nil || m.Backend.Kind != manifest.BackendKindService {
		return nil
	}

	return r.Evaluate(pluginName, m.Capabilities)
}

func (r *ActivationGateRegistry) Satisfied(pluginName string, capabilities []string) bool {
	return len(r.Evaluate(pluginName, capabilities)) == 0
}

type activationBlockerKey struct {
	capability   string
	reason       BlockerReason
	prerequisite BlockerPrerequisite
}
