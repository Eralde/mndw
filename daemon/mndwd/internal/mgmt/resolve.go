package mgmt

import (
	"net/http"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// resolvedPlugin is a plugin the registry resolved by name, with the install time of its state record. A builtin
// has no record until it is first toggled, so its install time is zero until then.
type resolvedPlugin struct {
	*registry.Plugin
	InstalledAt time.Time
}

// resolvePlugin is the one way a management request finds a plugin by name. The registry says whether the name is a
// stored user plugin or a shipped builtin and returns its manifest, source, approval, enabled flag and directory;
// the state record only adds the install time.
func (h *pluginsAPI) resolvePlugin(name string) (resolvedPlugin, *httpx.APIError) {
	plugin, ok := h.runtimeResolver.Resolve(name)

	if !ok {
		return resolvedPlugin{}, h.unresolvedPluginError(name)
	}

	resolved := resolvedPlugin{Plugin: plugin}

	if record, stored := h.store.Get(name); stored {
		resolved.InstalledAt = record.InstalledAt
	}

	return resolved, nil
}

// unresolvedPluginError answers a name the registry did not resolve. The registry leaves out a stored user plugin
// only when its manifest no longer validates: that is a broken installation, not an unknown plugin.
func (h *pluginsAPI) unresolvedPluginError(name string) *httpx.APIError {
	if record, stored := h.store.Get(name); stored && record.Source != state.SourceBuiltin {
		return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "stored manifest is invalid")
	}

	return httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no such plugin: "+name)
}
