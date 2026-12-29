package mgmt

import (
	"context"
	"errors"
	"net/http"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
)

// runtimeResponse is the capacity snapshot plus upload facts the host cannot know on its own: the device target, how
// large an upload the daemon accepts, and how long it lets an opkg operation run.
type runtimeResponse struct {
	backend.RuntimeLimitsSnapshot
	BackendTarget  string `json:"backendTarget,omitempty"`
	MaxUploadBytes int64  `json:"maxUploadBytes"`
	OpkgTimeoutMs  int64  `json:"opkgTimeoutMs"`
}

func (h *pluginsAPI) handleRuntime(w http.ResponseWriter, _ *http.Request) {
	backendTarget := ""

	if h.platform.GOOS == "linux" {
		backendTarget = deviceNames[h.platform.GOARCH]
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, runtimeResponse{
		RuntimeLimitsSnapshot: h.runtime.Limits(),
		BackendTarget:         backendTarget,
		MaxUploadBytes:        h.maxUploadBytes,
		OpkgTimeoutMs:         opkgTimeout.Milliseconds(),
	})
}

func (h *pluginsAPI) handleRestart(w http.ResponseWriter, r *http.Request) {
	name, ok := h.decodeLifecycleName(w, r)

	if !ok {
		return
	}

	if _, apiErr := h.recoverApplyingUpdateForRequest(name); apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	plugin, apiErr := h.resolvePlugin(name)

	// A plugin the registry does not answer for gets the same answer as one without a service backend.
	if apiErr != nil || plugin.Manifest.Backend.Kind != manifest.BackendKindService {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "restart applies only to service backends"))

		return
	}

	err := h.runtime.ExecuteLifecycle(name, backend.OpRestarting, backend.IntentRun,
		func(_ context.Context, ctrl backend.LifecycleControl) error {
			if err := ctrl.StopService(); err != nil {
				return err
			}

			h.reconcileEventSockets()

			return ctrl.StartPlugin(plugin.Plugin)
		})
	if err != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "restart", err, http.StatusBadGateway, httpx.CodeBackendUnavailable, "service restart failed"))

		return
	}

	blocked := h.activationGates != nil && len(h.activationGates.EvaluateManifest(plugin.Name, plugin.Manifest)) > 0
	runtime := h.projectRuntimeStatus(plugin.Manifest, plugin.Approval, plugin.Enabled, h.runtime.Status(name), blocked)

	httpx.WriteJSON(w, h.logger, http.StatusOK, map[string]any{"name": name, "runtime": runtime})
}

func serviceCapacityError(err error) bool {
	return errors.Is(err, backend.ErrServiceCapacityExceeded)
}
