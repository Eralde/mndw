package mgmt

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"syscall"
	"time"

	contractEvents "mndw.local/contracts/events"
	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

// handleUpload accepts a raw application/zip body (curl: --data-binary @plugin.zip).
// The plugin name comes from the validated manifest, never the upload filename. The
// flow: cap → unzip-to-memory → validate manifest → stage → (no backend) install
// directly | (backend) leave pending for approval.
func (h *pluginsAPI) handleUpload(w http.ResponseWriter, r *http.Request) {
	data, apiErr := h.readUploadBody(w, r)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "upload is not a valid zip archive"))

		return
	}

	manifestBytes, err := readManifestFromZip(zr)
	if err != nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestMissing, "manifest.json not found at archive root"))

		return
	}

	m, err := manifest.Validate(manifestBytes)
	if err != nil {
		var unsupported *manifest.UnsupportedVersionError

		if errors.As(err, &unsupported) {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeUnsupportedManifestVersion, "manifest version is not supported"))

			return
		}

		httpx.WriteError(w, h.logger,
			httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed validation").WithDetail(err.Error()))

		return
	}

	if err := h.validateCatalogArchive(zr, m); err != nil {
		httpx.WriteError(w, h.logger,
			httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed catalog validation").WithDetail(err.Error()))

		return
	}

	if apiErr := checkBackendArch(zr, m, h.platform); apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	name := m.Name

	if !h.lockNameForRequest(w, name) {
		return
	}

	defer h.nameLocks.unlock(name)

	previous, hadPrevious := h.store.Get(name)

	if hadPrevious && previous.Source != state.SourceBuiltin && previous.Approval == state.ApprovalApproved && !previous.RemovalPending {
		if _, apiErr := h.stageUpdate(updateArchive{data: data, reader: zr, manifest: m, manifestJSON: manifestBytes}); apiErr != nil {
			httpx.WriteError(w, h.logger, apiErr)

			return
		}

		entries, apiErr := h.buildList()

		if apiErr != nil {
			httpx.WriteError(w, h.logger, apiErr)

			return
		}

		for _, entry := range entries {
			if entry.Name == name {
				httpx.WriteJSON(w, h.logger, http.StatusAccepted, entry)

				return
			}
		}

		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
			"updated plugin is missing from the management list"))

		return
	}

	if apiErr := h.ensureNameFree(name); apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	stagingPath := filepath.Join(h.stagingDir, name)
	activePath := filepath.Join(h.userPluginsDir, name)
	intent := backend.IntentRun
	approval := state.ApprovalApproved
	enabled := true
	status := http.StatusCreated
	auditDetail := "no backend — installed without approval"
	auditAction := "install"

	if m.Backend.Kind != manifest.BackendKindNone {
		intent = backend.IntentStop
		approval = state.ApprovalPending
		enabled = false
		status = http.StatusAccepted
		auditDetail = "backend declared — awaiting approval"
		auditAction = "upload"
	}

	var installedAt time.Time

	err = h.runtime.ExecuteLifecycle(name, backend.OpInstalling, intent,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			if err := h.removeAll(stagingPath); err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to clear upload staging directory")
			}

			if err := h.extractZip(zr, stagingPath); err != nil {
				if errors.Is(err, syscall.ENOSPC) {
					return httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull, "not enough storage to unpack plugin archive")
				}

				return httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "failed to extract archive: "+err.Error())
			}

			backupPath := filepath.Join(h.stagingDir, name+"-reinstall-backup")
			backedUp := false

			if hadPrevious && previous.RemovalPending {
				oldPath := previous.ActiveVersionDir

				if oldPath == "" {
					oldPath = activePath
				}

				if _, statErr := os.Stat(oldPath); statErr == nil {
					if err := moveDir(oldPath, backupPath); err != nil {
						return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to retain removal-pending plugin tree")
					}

					backedUp = true
				}
			}

			installed := false

			if approval == state.ApprovalApproved {
				if err := moveDir(stagingPath, activePath); err != nil {
					h.restoreUploadFiles(activePath, backupPath, backedUp)

					return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to install plugin")
				}

				installed = true
			}

			record := newRecord(m, manifestBytes, approval, enabled)
			installedAt = record.InstalledAt
			record.RemovalPending = false

			if installed {
				record.ActiveVersion = m.Version
				record.ActiveVersionDir = activePath
			}

			if err := h.store.Mutate(func(st *state.State) error {
				st.Plugins[name] = record

				st.AppendAudit(auditAction, name, auditDetail)

				return nil
			}); err != nil {
				h.restoreUploadFiles(activePath, backupPath, backedUp)

				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record plugin state")
			}

			if installed {
				h.events.publish("plugin.installed", func(publisher ManagementEventPublisher) error {
					return publisher.PublishPluginInstalled(contractEvents.PluginInstalledPayload{Name: name, Version: m.Version})
				})
			}

			if installed {
				desired := &registry.Plugin{
					Name: name, Dir: activePath, Manifest: m, Source: state.SourceUpload,
					Approval: state.ApprovalApproved, Enabled: true,
				}

				if err := ctrl.StartPlugin(desired); err != nil {
					_ = h.restoreUploadRecord(name, previous, hadPrevious)

					h.restoreUploadFiles(activePath, backupPath, backedUp)

					return err
				}
			}

			// The install replaces the name's owner. A service record left by a deleted version (or by a version the
			// operator replaced) must go with it: for a frontend-only version the registry omits the plugin from the
			// reconcile list, and a service record would then be read as removed. A backend version starts a fresh
			// record when it is approved.
			if err := ctrl.DropService(); err != nil {
				_ = h.restoreUploadRecord(name, previous, hadPrevious)

				h.restoreUploadFiles(activePath, backupPath, backedUp)

				return err
			}

			if hadPrevious && previous.RemovalPending {
				if err := h.removeStagedUpdates(name); err != nil {
					h.logger.Warn("failed to remove staged updates while replacing removed plugin", "plugin", name, "error", err)
				}
			}

			_ = h.removeAll(backupPath)

			return nil
		})
	if err != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "install", err, http.StatusInternalServerError, httpx.CodeInternal, "failed to install plugin"))

		return
	}

	h.logger.Info("plugin upload completed", "plugin", name, "backend", m.Backend.Kind != manifest.BackendKindNone)

	pluginDir := activePath

	if approval == state.ApprovalPending {
		pluginDir = stagingPath
	}

	httpx.WriteJSON(w, h.logger, status, h.entryFrom(m, state.SourceUpload, approval, enabled, pluginDir, installedAt))
}

// readUploadBody reads the request body under the configured size cap, translating
// an over-limit body into the UPLOAD_TOO_LARGE envelope.
func (h *pluginsAPI) readUploadBody(w http.ResponseWriter, r *http.Request) ([]byte, *httpx.APIError) {
	r.Body = http.MaxBytesReader(w, r.Body, h.maxUploadBytes)

	data, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError

		if errors.As(err, &tooLarge) {
			return nil, httpx.NewError(http.StatusRequestEntityTooLarge, httpx.CodeUploadTooLarge, "upload exceeds size limit")
		}

		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "failed to read upload body")
	}

	if len(data) == 0 {
		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest, "upload body is empty")
	}

	return data, nil
}

// ensureNameFree rejects first-install records that still await approval and names that shadow a builtin. An
// approved user plugin is handled by the update staging path before this check.
func (h *pluginsAPI) ensureNameFree(name string) *httpx.APIError {
	if record, exists := h.store.Get(name); exists && !record.RemovalPending &&
		(record.Source == state.SourceBuiltin || record.Approval != state.ApprovalApproved) {
		return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "a plugin named "+name+" already exists; deny or delete it first")
	}

	if h.isBuiltin(name) {
		return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "a builtin plugin named "+name+" exists")
	}

	return nil
}

func (h *pluginsAPI) restoreUploadFiles(activePath, backupPath string, backedUp bool) {
	_ = h.removeAll(activePath)

	if backedUp {
		_ = moveDir(backupPath, activePath)
	}
}

func (h *pluginsAPI) restoreUploadRecord(name string, previous *state.Plugin, hadPrevious bool) error {
	return h.store.Mutate(func(st *state.State) error {
		if hadPrevious {
			st.Plugins[name] = previous
		} else {
			delete(st.Plugins, name)
		}

		return nil
	})
}

// newRecord builds the durable state record from a validated manifest.
func newRecord(m *manifest.Manifest, manifestBytes []byte, approval state.Approval, enabled bool) *state.Plugin {
	return &state.Plugin{
		Name:             m.Name,
		Source:           state.SourceUpload,
		Type:             string(m.Type),
		Version:          m.Version,
		Label:            m.Label,
		Approval:         approval,
		Enabled:          enabled,
		Manifest:         slices.Clone(manifestBytes),
		InstalledAt:      time.Now().UTC(),
		InstalledVersion: m.Version,
	}
}
