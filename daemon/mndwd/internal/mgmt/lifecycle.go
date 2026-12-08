package mgmt

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	contractEvents "mndw.local/contracts/events"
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
	name, ok := h.decodeLifecycleName(w, r)

	if !ok {
		return
	}

	m, apiErr := h.executeApprove(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	h.logger.Info("plugin approved", "plugin", name)

	installedAt := time.Time{}

	if p, exists := h.store.Get(name); exists {
		installedAt = p.InstalledAt
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(m, state.SourceUpload, state.ApprovalApproved, true, filepath.Join(h.userPluginsDir, name), installedAt))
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

	p, m, apiErr := h.lookupForToggle(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if p.Approval != state.ApprovalApproved {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin "+name+" must be approved before it can be enabled"))

		return
	}

	if p.Enabled {
		httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(m, p.Source, p.Approval, true, h.togglePluginDir(p), p.InstalledAt))

		return
	}

	if prerequisites := h.deviceConditions(name, m); len(prerequisites) > 0 {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeBackendBlocked,
			"plugin "+name+" cannot run on this device: "+strings.Join(prerequisites, ", ")))

		return
	}

	desired := &registry.Plugin{
		Name: name, Dir: h.togglePluginDir(p), Manifest: m,
		Source: p.Source, Approval: state.ApprovalApproved, Enabled: true,
	}
	err := h.runtime.ExecuteLifecycle(name, backend.OpStarting, backend.IntentRun,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			if err := ctrl.StartPlugin(desired); err != nil {
				return err
			}

			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			if apiErr := h.setEnabled(name, true, "enable", "plugin enabled by operator", p); apiErr != nil {
				_ = ctrl.StopService()

				return apiErr
			}

			h.reconcileCapability(name, "plugin enable")

			return nil
		})
	if err != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "enable", err, http.StatusBadGateway, httpx.CodeBackendUnavailable, "backend activation failed"))

		return
	}

	h.logger.Info("plugin enabled", "plugin", name)
	httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(m, p.Source, state.ApprovalApproved, true, h.togglePluginDir(p), p.InstalledAt))
}

// handleDisable deactivates a plugin and marks it disabled. Routes are gated on
// enabled state, and service shutdown is best effort so state cannot be wedged.
func (h *pluginsAPI) handleDisable(w http.ResponseWriter, r *http.Request) {
	name, ok := h.decodeLifecycleName(w, r)

	if !ok {
		return
	}

	p, m, apiErr := h.lookupForToggle(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if !p.Enabled {
		httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(m, p.Source, p.Approval, false, h.togglePluginDir(p), p.InstalledAt))

		return
	}

	err := h.runtime.ExecuteLifecycle(name, backend.OpStopping, backend.IntentStop,
		func(_ context.Context, ctrl backend.LifecycleControl) error {
			stopErr := ctrl.StopService()
			persistErr := h.setEnabled(name, false, "disable", "plugin disabled by operator", p)

			if persistErr == nil {
				h.reconcileCapability(name, "plugin disable")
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
	httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(m, p.Source, p.Approval, false, h.togglePluginDir(p), p.InstalledAt))
}

// lookupForToggle resolves a user or builtin plugin and its manifest for enable/disable.
func (h *pluginsAPI) lookupForToggle(name string) (*state.Plugin, *manifest.Manifest, *httpx.APIError) {
	p, ok := h.store.Get(name)

	if !ok || p.Source == state.SourceBuiltin {
		builtin, apiErr := h.lookupBuiltin(name)

		if apiErr != nil {
			return nil, nil, apiErr
		}

		if builtin == nil {
			if !ok {
				return nil, nil, httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no such plugin: "+name)
			}

			return nil, nil, httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no such plugin: "+name)
		}

		builtinState, err := stateForBuiltin(builtin)
		if err != nil {
			return nil, nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "cannot encode builtin manifest")
		}

		if ok {
			builtinState.Enabled = p.Enabled && !p.RemovalPending
			builtinState.RemovalPending = p.RemovalPending
		}

		return builtinState, builtin.Manifest, nil
	}

	m, err := manifest.Validate(p.Manifest)
	if err != nil {
		return nil, nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "stored manifest is invalid")
	}

	return p, m, nil
}

func (h *pluginsAPI) lookupBuiltin(name string) (*registry.Plugin, *httpx.APIError) {
	if h.builtins != nil {
		plugins, err := h.builtins.ListBuiltins()
		if err != nil {
			return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "cannot read builtin plugins dir")
		}

		for _, plugin := range plugins {
			if plugin.Name == name {
				return plugin, nil
			}
		}

		return nil, nil
	}

	if h.builtinPluginsDir == "" {
		return nil, nil
	}

	data, err := os.ReadFile(filepath.Join(h.builtinPluginsDir, name, manifestFileName))
	if err != nil {
		return nil, nil
	}

	m, manifestJSON, err := manifest.ValidateCanonical(data)
	if err != nil {
		return nil, nil
	}

	return &registry.Plugin{
		Name: name, Dir: filepath.Join(h.builtinPluginsDir, name), Manifest: m, ManifestJSON: manifestJSON,
		Source: state.SourceBuiltin, Approval: state.ApprovalApproved, Enabled: true,
	}, nil
}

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

func (h *pluginsAPI) togglePluginDir(plugin *state.Plugin) string {
	if plugin.Source == state.SourceBuiltin {
		return filepath.Join(h.builtinPluginsDir, plugin.Name)
	}

	return filepath.Join(h.userPluginsDir, plugin.Name)
}

// setEnabled flips the enabled flag and audits the change. A builtin fallback is
// inserted when the first disable transition creates its persisted state record.
func (h *pluginsAPI) setEnabled(name string, enabled bool, action, detail string, fallback ...*state.Plugin) *httpx.APIError {
	return h.mutateWithAudit(action, name, detail, func(st *state.State) error {
		rec, exists := st.Plugins[name]

		if !exists {
			if len(fallback) == 0 || fallback[0] == nil || fallback[0].Source != state.SourceBuiltin {
				return httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "plugin vanished")
			}

			copy := *fallback[0]
			rec = &copy
			st.Plugins[name] = rec
		}

		rec.Enabled = enabled

		return nil
	})
}

// handleDeny drops a pending plugin: its staging tree is removed and the record deleted.
func (h *pluginsAPI) handleDeny(w http.ResponseWriter, r *http.Request) {
	name, ok := h.decodeLifecycleName(w, r)

	if !ok {
		return
	}

	p, apiErr := h.lookupStoredPlugin(name)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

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

			if err := h.removePluginFiles(name, filepath.Join(h.stagingDir, name)); err != nil {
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
// Builtins cannot be deleted.
func (h *pluginsAPI) handleDelete(w http.ResponseWriter, r *http.Request) {
	name, ok := h.decodeLifecycleName(w, r)

	if !ok {
		return
	}

	if h.isBuiltin(name) {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "builtin plugins cannot be deleted"))

		return
	}

	err := h.runtime.ExecuteLifecycle(name, backend.OpDeleting, backend.IntentRemove,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			p, exists := h.store.Get(name)

			if !exists {
				return nil
			}

			if apiErr := h.markRemovalPending(name); apiErr != nil {
				return apiErr
			}

			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			if err := ctrl.StopService(); err != nil {
				return err
			}

			dir := h.userPluginsDir

			if p.Approval == state.ApprovalPending {
				dir = h.stagingDir
			}

			if err := h.removePluginFiles(name, filepath.Join(dir, name)); err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to remove plugin files")
			}

			if p.Approval == state.ApprovalApproved {
				h.removePluginBackups(name)
			}

			if apiErr := h.dropRecord(name, "delete", "plugin removed by operator; capability grants purged"); apiErr != nil {
				return apiErr
			}

			return nil
		})
	if err != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "delete", err, http.StatusInternalServerError, httpx.CodeInternal, "failed to delete plugin"))

		return
	}

	h.events.publish("plugin.removed", func(publisher ManagementEventPublisher) error {
		return publisher.PublishPluginRemoved(contractEvents.PluginRemovedPayload{Name: name})
	})

	h.logger.Info("plugin deleted", "plugin", name)
	h.reconcileCapability(name, "plugin delete")
	httpx.WriteJSON(w, h.logger, http.StatusOK, map[string]any{"ok": true})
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

	files := make([]declaredFile, 0, len(m.Backend.Routes)+1)

	if m.Backend.Command != "" {
		files = append(files, declaredFile{rel: m.Backend.Command, declared: m.Backend.Command})
	}

	for _, route := range m.Backend.Routes {
		if route.Command != "" {
			files = append(files, declaredFile{rel: route.Command, declared: route.Command})
		}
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

// isBuiltin reports whether a plugin of this name ships in the builtin dir.
func (h *pluginsAPI) isBuiltin(name string) bool {
	if h.builtinPluginsDir == "" {
		return false
	}

	_, err := os.Stat(filepath.Join(h.builtinPluginsDir, name, manifestFileName))

	return err == nil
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
