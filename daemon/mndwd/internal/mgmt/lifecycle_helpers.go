package mgmt

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/state"
)

// lifecycleError maps the error of a lifecycle request on plugin to its API error. A refusal because the plugin's
// lifecycle state does not admit the operation (409 BACKEND_MAINTENANCE) is logged here at WARN with the plugin and
// the operation; each handler calls this once per request.
func (h *pluginsAPI) lifecycleError(plugin, operation string, err error, status int, code, message string) *httpx.APIError {
	if err == nil {
		return nil
	}

	var apiErr *httpx.APIError

	if errors.As(err, &apiErr) {
		return apiErr
	}

	if errors.Is(err, backend.ErrRemovalPending) {
		h.logger.Warn("plugin lifecycle request refused", "plugin", plugin, "operation", operation,
			"code", httpx.CodeBackendMaintenance, "intent", "remove")

		return httpx.NewError(http.StatusConflict, httpx.CodeBackendMaintenance, "plugin is pending removal").
			WithDetail("delete the plugin again to finish the removal")
	}

	if errors.Is(err, backend.ErrLifecycleConflict) {
		h.logger.Warn("plugin lifecycle request refused", "plugin", plugin, "operation", operation, "code", httpx.CodeBackendMaintenance)

		return httpx.NewError(http.StatusConflict, httpx.CodeBackendMaintenance, "plugin lifecycle operation already in progress")
	}

	if serviceCapacityError(err) {
		return httpx.NewError(http.StatusConflict, httpx.CodeServiceCapacityExceeded, "service capacity exceeded")
	}

	return httpx.NewError(status, code, message).WithDetail(err.Error())
}

func stillCurrent(ctx context.Context, ctrl backend.LifecycleControl) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	if !ctrl.IsCurrent() {
		return backend.ErrLifecycleConflict
	}

	return nil
}

func (h *pluginsAPI) removePluginFiles(name, path string) error {
	started := time.Now()
	done := make(chan error, 1)

	go func() {
		done <- h.removeAll(path)
	}()

	select {
	case err := <-done:
		h.logger.Info("files removed", "plugin", name, "elapsed", time.Since(started))

		return err
	case <-h.newTimer(h.removalWatchdog):
		h.logger.Warn("removal phase exceeded watchdog", "plugin", name, "elapsed", time.Since(started))

		err := <-done

		h.logger.Info("files removed", "plugin", name, "elapsed", time.Since(started))

		return err
	}
}

// removePluginData removes the plugin's durable data folder, plugin-data/<name> itself, never what a symlinked
// entry points at: os.RemoveAll unlinks a symlink instead of following it, and the runtime hands out a path only
// for a valid plugin name. It first waits for the plugin's running exec calls, which can still write there; if
// they outlast their own timeout the data stays and the error says why.
func (h *pluginsAPI) removePluginData(ctx context.Context, name string) error {
	dir, ok := h.runtime.PluginDataDir(name)

	if !ok {
		// No data root is configured: the data lives inside the plugin directory, which the delete
		// has already removed.
		return nil
	}

	if !h.runtime.WaitExecIdle(ctx, name) {
		return errors.New("plugin exec calls are still running")
	}

	return h.removePluginFiles(name, dir)
}

// removePluginSharedData removes the device-wide shared values stored beside plugin-data.
func (h *pluginsAPI) removePluginSharedData(name string) error {
	if h.pluginStorage == nil {
		return nil
	}

	return h.pluginStorage.Remove(name)
}

func (h *pluginsAPI) removePluginBackups(name string) {
	entries, err := os.ReadDir(h.userPluginsDir)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			h.logger.Warn("failed to list plugin backups", "plugin", name, "path", h.userPluginsDir, "error", err)
		}

		return
	}

	prefix := name + ".previous-"

	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}

		path := filepath.Join(h.userPluginsDir, entry.Name())

		if err := h.removePluginFiles(name, path); err != nil {
			h.logger.Warn("failed to remove plugin backup", "plugin", name, "path", path, "error", err)
		}
	}
}

func (h *pluginsAPI) decodeLifecycleName(w http.ResponseWriter, r *http.Request) (string, bool) {
	name, apiErr := decodeName(w, r)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return "", false
	}

	return name, true
}

func (h *pluginsAPI) decodeLifecycleRequest(w http.ResponseWriter, r *http.Request) (nameRequest, bool) {
	req, apiErr := decodeNameRequest(r)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return nameRequest{}, false
	}

	return req, true
}

func (h *pluginsAPI) lockNameForRequest(w http.ResponseWriter, name string) bool {
	if h.nameLocks.tryLock(name) {
		return true
	}

	httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeBackendMaintenance,
		"plugin lifecycle operation already in progress"))

	return false
}

func (h *pluginsAPI) lookupStoredPlugin(name string) (*state.Plugin, *httpx.APIError) {
	p, ok := h.store.Get(name)

	if !ok {
		return nil, httpx.NewError(http.StatusNotFound, httpx.CodeNotFound, "no such plugin: "+name)
	}

	return p, nil
}

func (h *pluginsAPI) mutateWithAudit(action, name, detail string, mutate func(*state.State) error) *httpx.APIError {
	err := h.store.Mutate(func(st *state.State) error {
		if err := mutate(st); err != nil {
			return err
		}

		st.AppendAudit(action, name, detail)

		return nil
	})
	if err != nil {
		return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to update state")
	}

	return nil
}
