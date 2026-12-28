package mgmt

import (
	"context"

	"mndwd/internal/backend"
	"mndwd/internal/state"
)

// Values of state.Plugin.RemovalCleanup that are not a result.
const removalCleanupStarted = "started"

// runRemovalScript runs the plugin's removal script, once, for a delete that removes the data, and returns what the
// delete answer reports as removeScript. It returns "" when no script applies: none is declared, or the plugin was
// never approved (its files are not code the person allowed to run). A script that is declared but cannot run counts
// as failed. It never stops the delete. The caller does not ask for it when the data is kept.
//
// The path comes from the daemon's own record of the installed manifest, never from files in the plugin's folder,
// which the plugin can rewrite.
func (h *pluginsAPI) runRemovalScript(
	ctx context.Context,
	name string,
	record *state.Plugin,
	execIdle bool,
) backend.CleanupStatus {
	if record.Approval != state.ApprovalApproved {
		return ""
	}

	plugin, found := h.pluginSource.Resolve(name)

	if !found || plugin.Manifest == nil || plugin.Manifest.Backend.RemoveCommand == "" {
		return ""
	}

	// An earlier delete of this plugin got as far as the script. Running it twice could repeat its changes, so the
	// stored result stands, and a start that never reported counts as a failure.
	if record.RemovalCleanup != "" {
		h.logger.Warn("plugin removal script not run again", "plugin", name, "earlier", record.RemovalCleanup)

		if record.RemovalCleanup == removalCleanupStarted {
			return backend.CleanupFailed
		}

		return backend.CleanupStatus(record.RemovalCleanup)
	}

	// An update that stopped halfway leaves the new, never approved files in the plugin's folder. The repair puts the
	// approved version back, the one the stored manifest describes, so that is what the script comes from. If the
	// repair fails, the folder cannot be trusted and nothing runs.
	if plugin.UpdateRecoveryFailed {
		if err := h.recoverOneApplyingUpdate(name); err != nil {
			h.logger.Warn("plugin removal script not run: an update of the plugin did not finish and could not be undone",
				"plugin", name, "error", err)

			return backend.CleanupFailed
		}

		plugin, found = h.pluginSource.Resolve(name)

		if !found || plugin.Manifest == nil || plugin.UpdateRecoveryFailed {
			return backend.CleanupFailed
		}

		if plugin.Manifest.Backend.RemoveCommand == "" {
			return ""
		}
	}

	// A running exec call could still write beside the script.
	if !execIdle {
		h.logger.Warn("plugin removal script not run: plugin exec calls are still running", "plugin", name)

		return backend.CleanupFailed
	}

	// A stop of mndwd that arrived before the script could start leaves the mark empty: the script never ran, so the
	// next delete may run it. The delete stops at its next check anyway.
	if err := ctx.Err(); err != nil {
		h.logger.Warn("plugin removal script not run: the delete was stopped first", "plugin", name, "error", err)

		return backend.CleanupFailed
	}

	// The mark reaches the disk before the script starts, so a script that stops mndwd cannot make the next delete
	// run it again. If the mark cannot be written, the script does not run.
	if err := h.setRemovalCleanup(name, removalCleanupStarted); err != nil {
		h.logger.Warn("plugin removal script not run: its mark could not be saved", "plugin", name, "error", err)

		return backend.CleanupFailed
	}

	result := h.runtime.RunRemoveCommand(ctx, backend.RemoveCommandSpec{
		PluginID: name,
		Dir:      plugin.Dir,
		Command:  plugin.Manifest.Backend.RemoveCommand,
	})

	if err := h.setRemovalCleanup(name, string(result.Status)); err != nil {
		h.logger.Warn("plugin removal script result could not be saved", "plugin", name, "error", err)
	}

	return result.Status
}

func (h *pluginsAPI) setRemovalCleanup(name, value string) error {
	return h.store.Mutate(func(st *state.State) error {
		if record := st.Plugins[name]; record != nil {
			record.RemovalCleanup = value
		}

		return nil
	})
}

// worstCleanup picks what the delete answer reports when both the backend's hook and the removal script ran: a
// failure or a timeout of either one is what the person must hear about.
func worstCleanup(hook, script backend.CleanupStatus) backend.CleanupStatus {
	switch {
	case script == "":
		return hook
	case hook == backend.CleanupTimeout || script == backend.CleanupTimeout:
		return backend.CleanupTimeout
	case hook == backend.CleanupFailed || script == backend.CleanupFailed:
		return backend.CleanupFailed
	default:
		return script
	}
}

// clearStaleRemovalCleanup drops the marks that a stopped mndw-cleanup left on plugins that are used again: enabled
// and not being deleted. A plugin that is disabled keeps its mark until it is enabled (setEnabled), and a plugin that
// is being deleted keeps it for good, so its script never runs twice for one deletion.
func (h *pluginsAPI) clearStaleRemovalCleanup() {
	stale := func(record *state.Plugin) bool {
		return record.RemovalCleanup != "" && record.Enabled && !record.RemovalPending
	}
	found := false

	for _, record := range h.store.Snapshot().Plugins {
		found = found || stale(record)
	}

	if !found {
		return
	}

	if err := h.store.Mutate(func(st *state.State) error {
		for _, record := range st.Plugins {
			if stale(record) {
				record.RemovalCleanup = ""
			}
		}

		return nil
	}); err != nil {
		h.logger.Warn("old plugin removal marks could not be cleared", "error", err)
	}
}
