package mgmt

import (
	"context"
	"net/http"
	"path/filepath"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

func (h *pluginsAPI) executeApprove(name string) (*manifest.Manifest, *httpx.APIError) {
	p, ok := h.store.Get(name)

	if !ok {
		return nil, httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no such plugin: "+name)
	}

	if p.Approval != state.ApprovalPending {
		return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin "+name+" is not pending approval")
	}

	m, err := manifest.Validate(p.Manifest)
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "stored manifest is invalid")
	}

	stagingPath := installStagePath(h.stagingDir, p)
	installPath := filepath.Join(h.userPluginsDir, name)
	desired := &registry.Plugin{
		Name: name, Dir: installPath, Manifest: m, Source: p.Source,
		Approval: state.ApprovalApproved, Enabled: true,
	}
	// A plugin without a backend has nothing to install or start: the approval only moves its files into the plugin
	// folder and records the decision, and the audit and an error say so.
	approvedDetail := "plugin approved"
	failureText := "plugin activation failed"

	if m.Backend.Kind != manifest.BackendKindNone {
		approvedDetail = "backend approved and activated"
		failureText = "backend activation failed"
	}

	err = h.runtime.ExecuteLifecycle(name, backend.OpInstalling, backend.IntentRun,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			if apiErr := h.installDeps(ctx, m); apiErr != nil {
				return apiErr
			}

			if moveErr := moveDirAndSync(stagingPath, installPath); moveErr != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to install plugin")
			}

			if apiErr := markCommandsExecutable(installPath, m); apiErr != nil {
				h.rollbackInstall(name, installPath, stagingPath)

				return apiErr
			}

			// Packages are installed by now, so an interpreter that a package brings is found. A command that cannot
			// start is refused here, not found at the delete, when the script runs once and nobody can retry it.
			if apiErr := validateCommands(installPath, m); apiErr != nil {
				h.rollbackInstall(name, installPath, stagingPath)

				return apiErr
			}

			if historyErr := h.configureHistory(ctx, name, m, true); historyErr != nil {
				h.rollbackInstall(name, installPath, stagingPath)

				return httpx.NewError(http.StatusServiceUnavailable, httpx.CodeBackendUnavailable, "history is unavailable")
			}

			if m.Backend.Kind != manifest.BackendKindNone {
				if startErr := ctrl.StartPlugin(desired); startErr != nil {
					_ = h.configureHistory(context.Background(), name, nil, false)

					h.rollbackInstall(name, installPath, stagingPath)

					return startErr
				}
			}

			if currentErr := stillCurrent(ctx, ctrl); currentErr != nil {
				_ = ctrl.StopService()
				_ = h.configureHistory(context.Background(), name, nil, false)

				h.rollbackInstall(name, installPath, stagingPath)

				return currentErr
			}

			if mutateErr := h.store.Mutate(func(st *state.State) error {
				rec, exists := st.Plugins[name]

				if !exists {
					return httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "plugin vanished during approval")
				}

				rec.Approval = state.ApprovalApproved
				rec.InstallDigest = ""
				rec.Enabled = true
				rec.RemovalPending = false
				rec.ActiveVersion = m.Version
				rec.ActiveVersionDir = installPath

				st.AppendAudit("approve", name, approvedDetail)

				return nil
			}); mutateErr != nil {
				_ = ctrl.StopService()
				_ = h.configureHistory(context.Background(), name, nil, false)

				h.rollbackInstall(name, installPath, stagingPath)

				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record approval")
			}

			h.reconcileEventSockets()

			h.events.publish("plugin.installed", func(publisher ManagementEventPublisher) error {
				label := h.eventLabel(name)

				return publisher.PublishPluginInstalled(contractEvents.PluginInstalledPayload{
					Name: name, Label: &label, Version: m.Version,
				})
			})
			h.events.publish("plugin.approved", func(publisher ManagementEventPublisher) error {
				label := h.eventLabel(name)

				return publisher.PublishPluginApproved(contractEvents.PluginApprovedPayload{
					Name: name, Label: &label, Version: m.Version,
				})
			})

			return nil
		})
	if err != nil {
		return nil, h.lifecycleError(name, "approve", err, http.StatusBadGateway, httpx.CodeBackendUnavailable, failureText)
	}

	return m, nil
}
