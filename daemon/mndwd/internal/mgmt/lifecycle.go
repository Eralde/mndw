package mgmt

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/opkg"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// handleApprove promotes a pending plugin: install declared packages, move
// staging → user-plugins, validate command files, then record approved+enabled.
// Dependencies install first (before
// any file move) so an opkg failure leaves the plugin cleanly pending; a failure
// after the move rolls the files back to staging so a retry is possible.
func (h *pluginsAPI) handleApprove(w http.ResponseWriter, r *http.Request) {
	req, ok := h.decodeLifecycleRequest(w, r)

	if !ok {
		return
	}

	name := req.Name

	if !h.lockNameForRequest(w, name) {
		return
	}

	defer h.nameLocks.unlock(name)

	plugin, exists := h.store.Get(name)

	if exists && plugin.RemovalPending {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin is pending removal"))

		return
	}

	if exists && plugin.PendingUpdate != nil {
		if req.Install != "" || req.Update == "" || req.Update != plugin.PendingUpdate.Digest ||
			plugin.PendingUpdate.Phase != state.PendingUpdatePhaseStaged {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending update changed"))

			return
		}

		plan, apiErr := h.buildUpdatePlan(name, req.Update)

		if apiErr != nil {
			httpx.WriteError(w, h.logger, apiErr)

			return
		}

		if apiErr := h.applyUpdate(plan); apiErr != nil {
			httpx.WriteError(w, h.logger, apiErr)

			return
		}

		updated, exists := h.store.Get(name)

		if !exists {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "updated plugin record disappeared"))

			return
		}

		updatedManifest, err := manifest.Validate(updated.Manifest)
		if err != nil {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "updated manifest is invalid"))

			return
		}

		h.logger.Info("plugin update approved", "plugin", name)
		httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(updatedManifest, updated.Source, updated.Approval,
			updated.Enabled, filepath.Join(h.userPluginsDir, name), updated.InstalledAt))

		return
	}

	if req.Update != "" {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict,
			"plugin has no pending update"))

		return
	}

	if !installDigestMatches(plugin, req.Install, false) {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending install changed"))

		return
	}

	m, apiErr := h.executeApprove(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	h.logger.Info("plugin approved", "plugin", name)

	installedAt := time.Time{}
	source := state.SourceUpload

	if p, exists := h.store.Get(name); exists {
		installedAt = p.InstalledAt
		source = p.Source
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(m, source, state.ApprovalApproved, true,
		filepath.Join(h.userPluginsDir, name), installedAt))
}

// installDeps installs a plugin's declared opkg packages. No-op when none declared.
func (h *pluginsAPI) installDeps(parent context.Context, m *manifest.Manifest) *httpx.APIError {
	packages := backendPackages(m)

	if len(packages) == 0 {
		return nil
	}

	ctx, cancel := context.WithTimeout(parent, opkgTimeout)

	defer cancel()

	if err := h.opkg.Install(ctx, packages); err != nil {
		h.logger.Error("opkg dependency install failed", "plugin", m.Name, "packages", packages, "error", err)

		if errors.Is(err, opkg.ErrBusy) {
			return httpx.NewError(http.StatusConflict, httpx.CodeOpkgBusy, "package manager is busy")
		}

		return httpx.NewError(http.StatusBadGateway, httpx.CodeOpkgFailed, "failed to install plugin dependencies")
	}

	return nil
}

func backendPackages(m *manifest.Manifest) []string {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return nil
	}

	return m.Backend.Packages
}

// rollbackInstall best-effort returns an install back to staging so a failed approval
// can be retried after the operator fixes the cause.
func (h *pluginsAPI) rollbackInstall(name, installPath, stagingPath string) {
	if err := moveDir(installPath, stagingPath); err != nil {
		h.logger.Error("failed to roll back plugin install to staging", "plugin", name, "error", err)
	}
}

// handleEnable re-activates a disabled approved plugin and marks it enabled.
func (h *pluginsAPI) handleEnable(w http.ResponseWriter, r *http.Request) {
	name, ok := h.decodeLifecycleName(w, r)

	if !ok {
		return
	}

	repaired, apiErr := h.recoverApplyingUpdateForRequest(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	plugin, apiErr := h.resolvePlugin(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if plugin.Approval != state.ApprovalApproved {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin "+name+" must be approved before it can be enabled"))

		return
	}

	if plugin.Enabled && !repaired {
		httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(plugin.Manifest, plugin.Source, plugin.Approval, true, plugin.Dir, plugin.InstalledAt))

		return
	}

	if prerequisites := h.deviceConditions(name, plugin.Manifest); len(prerequisites) > 0 {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeBackendBlocked,
			"plugin "+name+" cannot run on this device: "+strings.Join(prerequisites, ", ")))

		return
	}

	desired := &registry.Plugin{
		Name: name, Dir: plugin.Dir, Manifest: plugin.Manifest,
		Source: plugin.Source, Approval: state.ApprovalApproved, Enabled: true,
	}
	err := h.runtime.ExecuteLifecycle(name, backend.OpStarting, backend.IntentRun,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			if err := h.configureHistory(ctx, name, plugin.Manifest, true); err != nil {
				return httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendUnavailable, "history is unavailable")
			}

			if err := ctrl.StartPlugin(desired); err != nil {
				if h.history != nil {
					_ = h.history.SetPluginEnabled(name, false)
				}

				return err
			}

			if err := stillCurrent(ctx, ctrl); err != nil {
				_ = ctrl.StopService()

				if h.history != nil {
					_ = h.history.SetPluginEnabled(name, false)
				}

				return err
			}

			if apiErr := h.setEnabled(name, true, "enable", "plugin enabled by operator", plugin); apiErr != nil {
				_ = ctrl.StopService()

				if h.history != nil {
					_ = h.history.SetPluginEnabled(name, false)
				}

				return apiErr
			}

			h.reconcileSockets(name, "plugin enable")

			return nil
		})
	if err != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "enable", err, http.StatusBadGateway, httpx.CodeBackendUnavailable, "backend activation failed"))

		return
	}

	h.logger.Info("plugin enabled", "plugin", name)
	httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(plugin.Manifest, plugin.Source, state.ApprovalApproved, true, plugin.Dir, plugin.InstalledAt))
}

// handleDisable deactivates a plugin and marks it disabled. Routes are gated on
// enabled state, and service shutdown is best effort so state cannot be wedged.
func (h *pluginsAPI) handleDisable(w http.ResponseWriter, r *http.Request) {
	name, ok := h.decodeLifecycleName(w, r)

	if !ok {
		return
	}

	plugin, apiErr := h.resolvePlugin(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if !plugin.Enabled {
		httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(plugin.Manifest, plugin.Source, plugin.Approval, false, plugin.Dir, plugin.InstalledAt))

		return
	}

	err := h.runtime.ExecuteLifecycle(name, backend.OpStopping, backend.IntentStop,
		func(_ context.Context, ctrl backend.LifecycleControl) error {
			stopErr := ctrl.StopService()
			persistErr := h.setEnabled(name, false, "disable", "plugin disabled by operator", plugin)

			if persistErr == nil {
				if h.history != nil {
					if historyErr := h.history.SetPluginEnabled(name, false); historyErr != nil {
						h.logger.Warn("history socket could not be disabled", "plugin", name, "error", historyErr)
					}
				}

				h.reconcileSockets(name, "plugin disable")
			}

			if stopErr != nil {
				return stopErr
			}

			if persistErr != nil {
				return persistErr
			}

			return nil
		})
	if err != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "disable", err, http.StatusBadGateway, httpx.CodeBackendUnavailable, "backend stop failed during disable"))

		return
	}

	h.logger.Info("plugin disabled", "plugin", name)
	httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(plugin.Manifest, plugin.Source, plugin.Approval, false, plugin.Dir, plugin.InstalledAt))
}

// stateForBuiltin is the state record of a builtin the registry resolved: approved and enabled until the operator
// disables it, with the shipped manifest's canonical bytes.
func stateForBuiltin(plugin *registry.Plugin) (*state.Plugin, error) {
	if len(plugin.ManifestJSON) == 0 {
		return nil, errors.New("builtin manifest JSON is missing")
	}

	return &state.Plugin{
		Name: plugin.Name, Source: state.SourceBuiltin, Type: string(plugin.Manifest.Type),
		Version: plugin.Manifest.Version, Label: plugin.Manifest.Label,
		Approval: state.ApprovalApproved, Enabled: true, Manifest: append([]byte(nil), plugin.ManifestJSON...),
	}, nil
}

// setEnabled flips the enabled flag and audits the change. A builtin has no record until it is first toggled: the
// record is created from the resolved plugin then.
func (h *pluginsAPI) setEnabled(name string, enabled bool, action, detail string, plugin resolvedPlugin) *httpx.APIError {
	return h.mutateWithAudit(action, name, detail, func(st *state.State) error {
		record, exists := st.Plugins[name]

		if !exists {
			if plugin.Source != state.SourceBuiltin {
				return httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "plugin vanished")
			}

			builtin, err := stateForBuiltin(plugin.Plugin)
			if err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "cannot encode builtin manifest")
			}

			record = builtin
			st.Plugins[name] = record
		}

		record.Enabled = enabled

		// The plugin is used again, so a mark that a stopped cleanup left on it no longer counts.
		if enabled && !record.RemovalPending {
			record.RemovalCleanup = ""
		}

		return nil
	})
}

// handleDeny drops a staged update or deletes a pending first install.
func (h *pluginsAPI) handleDeny(w http.ResponseWriter, r *http.Request) {
	req, ok := h.decodeLifecycleRequest(w, r)

	if !ok {
		return
	}

	name := req.Name

	if !h.lockNameForRequest(w, name) {
		return
	}

	defer h.nameLocks.unlock(name)

	p, apiErr := h.lookupStoredPlugin(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if p.PendingUpdate != nil {
		if req.Install != "" || req.Update == "" || req.Update != p.PendingUpdate.Digest ||
			p.PendingUpdate.Phase != state.PendingUpdatePhaseStaged {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending update changed"))

			return
		}

		stagedDir := filepath.Join(h.stagingDir, updateStageName(name, req.Update))

		if err := h.removeAll(stagedDir); err != nil {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to remove staged update"))

			return
		}

		if err := h.store.Mutate(func(st *state.State) error {
			current := st.Plugins[name]

			if current == nil || current.PendingUpdate == nil || current.PendingUpdate.Digest != req.Update ||
				current.PendingUpdate.Phase != state.PendingUpdatePhaseStaged {
				return errUpdateRecordChanged
			}

			current.PendingUpdate = nil

			st.AppendAudit("update-declined", name, "operator declined staged plugin update")

			return nil
		}); err != nil {
			if errors.Is(err, errUpdateRecordChanged) {
				httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending update changed"))
			} else {
				httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
					"failed to record declined update"))
			}

			return
		}

		if err := h.removeStagedUpdates(name); err != nil {
			h.logger.Warn("failed to remove orphaned staged updates after decline", "plugin", name, "error", err)
		}

		httpx.WriteJSON(w, h.logger, http.StatusOK, map[string]any{"ok": true})

		return
	}

	if req.Update != "" {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict,
			"plugin has no pending update"))

		return
	}

	if !installDigestMatches(p, req.Install, true) {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending install changed"))

		return
	}

	if p.Approval != state.ApprovalPending {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin "+name+" is not pending approval"))

		return
	}

	err := h.runtime.ExecuteLifecycle(name, backend.OpDeleting, backend.IntentRemove,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			if apiErr := h.markRemovalPending(name); apiErr != nil {
				return apiErr
			}

			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			if err := h.removePluginFiles(name, installStagePath(h.stagingDir, p)); err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to remove staged plugin")
			}

			if apiErr := h.dropRecord(name, "deny", "upload denied by operator"); apiErr != nil {
				return apiErr
			}

			return nil
		})
	if err != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "deny", err, http.StatusInternalServerError, httpx.CodeInternal, "failed to deny plugin"))

		return
	}

	h.logger.Info("plugin denied", "plugin", name)
	httpx.WriteJSON(w, h.logger, http.StatusOK, map[string]any{"ok": true})
}

// handleDelete removes an installed (or still-pending) user plugin and its files.
// Builtins cannot be deleted. The plugin's data folder is removed too unless the request says
// keepData; a failure to remove the data does not fail the delete, the answer reports it instead.
func (h *pluginsAPI) handleDelete(w http.ResponseWriter, r *http.Request) {
	req, ok := h.decodeLifecycleRequest(w, r)

	if !ok {
		return
	}

	name := req.Name

	if h.isBuiltin(name) {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "builtin plugins cannot be deleted"))

		return
	}

	if !h.lockNameForRequest(w, name) {
		return
	}

	defer h.nameLocks.unlock(name)

	label := h.eventLabel(name)

	removalTracker, tracksRemoval := h.pluginSource.(interface {
		BeginRemoval(string)
		EndRemoval(string)
	})

	if tracksRemoval {
		removalTracker.BeginRemoval(name)

		defer func() {
			removalTracker.EndRemoval(name)
			h.reconcileCapability(name, "plugin delete complete")
		}()
	}

	dataKept := false
	historyKept := false
	cleanup := backend.CleanupNone
	removeScript := backend.CleanupStatus("")
	packageResults := []deletePackageResult{}

	err := h.runtime.ExecuteDeleteLifecycle(name, req.KeepData,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			p, exists := h.store.Get(name)

			if !exists {
				return nil
			}

			if apiErr := h.markRemovalPending(name); apiErr != nil {
				return apiErr
			}

			var requestedPackages []string
			var packagePolicy deletePackagePolicy
			var packagePolicyErr error

			if req.DeletePackages {
				packagePolicy, _, packagePolicyErr = h.getDeletePackagePolicy(ctx, name)

				requestedPackages = selectDeletePackageNames(packagePolicy.Declared, req.Packages)
			}

			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			var storedManifest struct {
				Backend manifest.Backend `json:"backend"`
			}

			backendDeclared := true

			if err := json.Unmarshal(p.Manifest, &storedManifest); err != nil {
				h.logger.Warn("stored plugin manifest could not be read during delete", "plugin", name, "error", err)
			} else {
				backendDeclared = storedManifest.Backend.Kind != manifest.BackendKindNone
			}

			status := h.runtime.Status(name).State
			wasActive := status == backend.StateReady || status == backend.StateStarting
			stopResult, stopErr := ctrl.StopServiceForRemoval()

			// The shutdown hook has had its turn: what it wrote is in the history, to be deleted or kept below. From
			// here the socket is closed like the RCI and event sockets of a plugin marked for removal, also when the
			// stop failed or a later step fails and the plugin stays marked.
			h.closeHistorySocket(name)

			if stopErr != nil {
				return stopErr
			}

			cleanup = stopResult.Status

			if stopResult.Err != nil {
				h.logger.Warn("plugin cleanup did not finish cleanly", "plugin", name, "cleanup", cleanup, "error", stopResult.Err)
			}

			// "none" and "not-run" say that no backend ran, which is more than "kept" says (the data was kept and the
			// backend, if it ran, heard disable), so they win over both.
			if cleanup == backend.CleanupDone || cleanup == backend.CleanupKept {
				if !backendDeclared {
					cleanup = backend.CleanupNone
				} else if !wasActive {
					cleanup = backend.CleanupNotRun
				}
			}

			// Exec calls are waited for once, before the script and before anything is removed: a running call could
			// write beside the script or into the data folder that goes next. A delete that keeps the data touches
			// neither, so it does not wait.
			execIdle := req.KeepData || h.runtime.WaitExecIdle(ctx, name)

			if !req.KeepData {
				removeScript = h.runRemovalScript(ctx, name, p, execIdle)
				cleanup = worstCleanup(cleanup, removeScript)
			}

			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			dir := filepath.Join(h.userPluginsDir, name)

			if p.Approval == state.ApprovalPending {
				dir = installStagePath(h.stagingDir, p)
			}

			if err := h.removePluginFiles(name, dir); err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to remove plugin files")
			}

			if err := h.removeStagedUpdates(name); err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to remove staged plugin updates")
			}

			if p.Approval == state.ApprovalApproved {
				h.removePluginBackups(name)
			}

			if !req.KeepData {
				if err := h.removePluginData(name, execIdle); err != nil {
					dataKept = true

					h.logger.Warn("failed to remove plugin data folder", "plugin", name, "error", err)
				}

				if err := h.removePluginSharedData(name); err != nil {
					dataKept = true

					h.logger.Warn("failed to remove plugin shared data", "plugin", name, "error", err)
				}
			}

			deleteHistory := req.DeleteHistory == nil || *req.DeleteHistory

			if h.history != nil {
				// The plugin's files and data are gone by now, so a history that cannot be removed does not stop the
				// delete. The service keeps the removal queued, on disk too, and does it when the store allows.
				kept, err := h.history.RemovePlugin(ctx, name, deleteHistory)

				if err != nil {
					h.logger.Warn("failed to remove plugin history", "plugin", name, "error", err)
				}

				// What is true for this plugin: it had history and its delete is still queued. A failed socket
				// close or another plugin's open delete says nothing about it.
				historyKept = kept
			}

			if apiErr := h.dropRecord(name, "delete", "plugin removed by operator; capability grants purged"); apiErr != nil {
				return apiErr
			}

			if req.DeletePackages {
				packageResults = h.removeDeletePackages(ctx, name, requestedPackages, packagePolicy, packagePolicyErr)
			}

			return nil
		})
	if err != nil {
		// A failed delete can leave the plugin marked for removal, which closes its event socket.
		h.reconcileEventSockets()

		httpx.WriteError(w, h.logger, h.lifecycleError(name, "delete", err, http.StatusInternalServerError, httpx.CodeInternal, "failed to delete plugin"))

		return
	}

	// Close the removed plugin's event socket before publishing its removal. A process left behind after deletion
	// must not be able to append a notice after plugin.removed.
	h.reconcileEventSockets()

	h.events.publish("plugin.removed", func(publisher ManagementEventPublisher) error {
		return publisher.PublishPluginRemoved(contractEvents.PluginRemovedPayload{Name: name, Label: &label})
	})

	h.logger.Info("plugin deleted", "plugin", name, "cleanup", cleanup)

	answer := map[string]any{
		"ok": true, "dataKept": dataKept || req.KeepData, "cleanup": cleanup, "packages": packageResults,
	}

	// Present only when the plugin declares a removal script and the delete reached it, so an answer from a plugin
	// without one is unchanged.
	if removeScript != "" {
		answer["removeScript"] = removeScript
	}

	// Present only when the history was to be deleted and is still there: it goes later, so the person need not act.
	if historyKept {
		answer["historyKept"] = true
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, answer)
}

func installDigestMatches(plugin *state.Plugin, supplied string, allowInvalidRecordForDeny bool) bool {
	if plugin == nil {
		return supplied == ""
	}

	if plugin.InstallDigest == "" {
		return supplied == ""
	}

	if !validInstallDigest(plugin.InstallDigest) {
		return allowInvalidRecordForDeny && supplied == ""
	}

	return plugin.Approval == state.ApprovalPending && supplied == plugin.InstallDigest
}

func (h *pluginsAPI) markRemovalPending(name string) *httpx.APIError {
	err := h.store.Mutate(func(st *state.State) error {
		record := st.Plugins[name]

		if record == nil {
			return httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no such plugin: "+name)
		}

		record.RemovalPending = true
		record.Enabled = false

		return nil
	})
	if err != nil {
		return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to persist plugin removal marker")
	}

	return nil
}

// dropRecord removes a plugin's state entry and audits the removal.
func (h *pluginsAPI) dropRecord(name, action, detail string) *httpx.APIError {
	return h.mutateWithAudit(action, name, detail, func(st *state.State) error {
		delete(st.Plugins, name)
		delete(st.CapabilityGrants, name)

		return nil
	})
}

// markCommandsExecutable applies +x to every declared backend command and to every file of the plugin's own
// that its exec: declaration names (`./run.sh`, resolved against backend/; also after `*`).
// A declared-but-absent file is a packaging error and fails approval.
func markCommandsExecutable(installPath string, m *manifest.Manifest) *httpx.APIError {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return nil
	}

	// declared is the name the author wrote, for the error text: the command path itself, or `./name` for an
	// exec: file.
	type declaredFile struct {
		rel      string
		declared string
		isExec   bool
	}

	commands := backendCommands(m)
	files := make([]declaredFile, 0, len(commands))

	for _, command := range commands {
		files = append(files, declaredFile{rel: command, declared: command})
	}

	for _, capability := range m.Capabilities {
		// The manifest is validated by now, so the prefix is enough to find the entry.
		list, isExec := strings.CutPrefix(capability, "exec:")

		if !isExec {
			continue
		}

		for _, name := range strings.Split(list, ",") {
			if own, isOwn := strings.CutPrefix(name, "./"); isOwn {
				files = append(files, declaredFile{rel: "backend/" + own, declared: name, isExec: true})
			}
		}
	}

	for _, file := range files {
		abs, err := safeJoin(installPath, file.rel)
		if err != nil {
			if file.isExec {
				return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "exec: file path escapes plugin dir: "+file.declared)
			}

			return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "backend command path escapes plugin dir: "+file.rel)
		}

		if err := chmodExecutable(abs); err != nil {
			if file.isExec {
				return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "declared exec: file missing or unreadable: "+file.declared+" (expected at "+file.rel+")")
			}

			return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "declared backend command missing or unreadable: "+file.rel)
		}
	}

	return nil
}

// isBuiltin reports whether a plugin of this name ships with the daemon. It asks the plugin source, like the rest
// of the API, so a request name never becomes part of a path here.
func (h *pluginsAPI) isBuiltin(name string) bool {
	plugin, ok := h.pluginSource.Resolve(name)

	return ok && plugin.Source == state.SourceBuiltin
}

// deviceConditions lists the prerequisites the device itself does not meet for this plugin (router-mode,
// mws-component, device-mode). Enabling is refused while any is unmet: the operator cannot clear it from mndw.
func (h *pluginsAPI) deviceConditions(name string, m *manifest.Manifest) []string {
	prerequisites := make([]string, 0)

	for _, blocker := range h.activationGates.EvaluateManifest(name, m) {
		if blocker.DeviceCondition() {
			prerequisites = append(prerequisites, string(blocker.Prerequisite))
		}
	}

	return prerequisites
}
