package mgmt

import (
	"context"
	"sort"

	"mndwd/internal/backend"
	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

// RemovalScriptPlugins names, in order, the plugins whose removal script a cleanup of the whole installation runs:
// approved user plugins that declare one and whose record has no mark of an earlier run. A plugin is listed whether
// it is enabled, disabled or blocked, because the script exists for a plugin that cannot clean up itself. A pending
// plugin never ran, so it is not listed.
func RemovalScriptPlugins(st *state.State) []string {
	names := []string{}

	for name, plugin := range st.Plugins {
		if plugin.Source == state.SourceBuiltin || plugin.Approval != state.ApprovalApproved || plugin.RemovalCleanup != "" {
			continue
		}

		validated, err := manifest.Validate(plugin.Manifest)
		if err != nil || validated.Name != name || validated.Backend.RemoveCommand == "" {
			continue
		}

		names = append(names, name)
	}

	sort.Strings(names)

	return names
}

// RemovalScriptResult is how one plugin's script ended.
type RemovalScriptResult struct {
	Plugin string
	Status backend.CleanupStatus
}

// RunRemovalScripts runs the scripts of RemovalScriptPlugins one after another, by the rules of a delete: the same
// runner, the same mark before the start, the repair of an unfinished update first. It calls report as each script
// ends, so a caller that is cut off has seen every result so far. The caller guarantees that no daemon is serving,
// so the backends are stopped and no exec call is running. When ctx ends, the script that is running is ended and
// the plugins not yet started keep no mark, so a later run starts them.
func (h *Handler) RunRemovalScripts(ctx context.Context, report func(RemovalScriptResult)) {
	api := h.plugins

	for _, name := range RemovalScriptPlugins(api.store.Snapshot()) {
		if ctx.Err() != nil {
			return
		}

		record, found := api.store.Get(name)

		if !found {
			continue
		}

		if status := api.runRemovalScript(ctx, name, record, true); status != "" {
			report(RemovalScriptResult{Plugin: name, Status: status})
		}
	}
}
