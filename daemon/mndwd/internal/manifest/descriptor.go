package manifest

import (
	"maps"
)

// RouteDescriptor is the command-free host projection. Runtime command paths,
// service args, package requirements, and socket/process state never cross this
// boundary.
type RouteDescriptor struct {
	Transport string   `json:"transport"`
	Path      string   `json:"path"`
	Method    string   `json:"method,omitempty"`
	Protocols []string `json:"protocols,omitempty"`
}

// BackendDescriptor is the client-facing capability snapshot surfaced in
// GET /api/mgmt/list, minus approval/enabled state which the mgmt layer overlays
// from state.json. It also drives the approval UI capability display.
type BackendDescriptor struct {
	// Runtime is the canonical service runtime. Service backends with no runtime report the standalone runtime.
	Runtime string `json:"runtime,omitempty"`
	// HostServices are what a hosted plugin declares it needs from the host. They are manifest metadata, shown at
	// approval, and carry no state of this daemon.
	HostServices map[string]int             `json:"hostServices,omitempty"`
	Routes       map[string]RouteDescriptor `json:"routes"`
}

// ApprovalReview summarizes what an owner approves. This projection exposes
// backend kind, package names, arguments, and public route IDs to every same-origin
// plugin that can read GET /api/mgmt/list. These are metadata, not secrets.
type ApprovalReview struct {
	Kind         string   `json:"kind"`
	Packages     []string `json:"packages,omitempty"`
	Args         []string `json:"args,omitempty"`
	PublicRoutes []string `json:"publicRoutes,omitempty"`
	// RemoveCommand is the script the plugin runs when it is deleted with its data; empty when it declares none.
	RemoveCommand string `json:"removeCommand,omitempty"`
	// HistorySeries is how many history series the plugin declares; zero when it keeps no history on the device.
	HistorySeries int `json:"historySeries,omitempty"`
}

// Descriptor derives the client-facing backend capability snapshot from the
// manifest. Returns nil when the plugin declares no backend.
func Descriptor(m *Manifest) *BackendDescriptor {
	if m == nil {
		return &BackendDescriptor{Routes: map[string]RouteDescriptor{}}
	}

	if m.Backend.Kind == BackendKindNone {
		return &BackendDescriptor{Routes: map[string]RouteDescriptor{}}
	}

	b := m.Backend
	runtime := b.Runtime

	if b.Kind == BackendKindService && runtime == "" {
		runtime = BackendRuntimeNativeStandalone
	}

	hostServices := maps.Clone(b.HostServices)

	routes := make(map[string]RouteDescriptor)

	for _, route := range b.Routes {
		routes[route.ID] = RouteDescriptor{
			Transport: route.Transport,
			Path:      route.Path,
			Method:    route.Method,
			Protocols: route.Protocols,
		}
	}

	return &BackendDescriptor{
		Runtime:      runtime,
		HostServices: hostServices,
		Routes:       routes,
	}
}

// Review derives the capability summary shown at backend approval. The same-origin
// management list exposes these fields to plugins, so manifests must not put
// secrets in arguments or package metadata.
func Review(m *Manifest) *ApprovalReview {
	if m == nil || m.Backend.Kind == BackendKindNone {
		return nil
	}

	b := m.Backend
	kind := m.Backend.Kind

	review := &ApprovalReview{
		Kind:     string(kind),
		Packages: append([]string(nil), b.Packages...),
		Args:     append([]string(nil), b.Args...),

		RemoveCommand: b.RemoveCommand,
		HistorySeries: len(m.History.Series),
	}

	for _, route := range b.Routes {
		if route.Access == BackendAccessPublic {
			review.PublicRoutes = append(review.PublicRoutes, route.ID)
		}
	}

	return review
}
