package mgmt

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginrename"
	"mndwd/internal/state"
)

type installOrigin struct {
	source                      state.Source
	origin                      *state.PluginOrigin
	recognizedRepositoryArchive bool
}

func (o installOrigin) auditDetail(detail string) string {
	if o.origin == nil {
		return detail
	}

	if o.recognizedRepositoryArchive {
		return detail + "; recognized as repository archive " + o.origin.KeyID
	}

	return detail + " from repository " + o.origin.KeyID
}

func (o installOrigin) updateAuditDetail(digest string, originChanged bool) string {
	if o.origin == nil {
		if originChanged {
			return "digest=" + digest + " origin cleared by upload"
		}

		return "digest=" + digest
	}

	if o.recognizedRepositoryArchive {
		return "digest=" + digest + "; recognized as repository archive " + o.origin.KeyID
	}

	if originChanged {
		return "digest=" + digest + " origin set by repository " + o.origin.KeyID
	}

	return "digest=" + digest + " from repository " + o.origin.KeyID
}

// install validates and installs an archive for both file uploads and repository downloads.
func (h *pluginsAPI) install(w http.ResponseWriter, data []byte, origin installOrigin) {
	digest := archiveDigest(data)

	if (origin.source == state.SourceRegistry) != (origin.origin != nil) ||
		(origin.source != state.SourceUpload && origin.source != state.SourceRegistry) {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
			"invalid plugin install provenance"))

		return
	}

	if origin.origin != nil {
		if origin.origin.SHA256 != digest {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
				"repository origin digest does not match plugin archive"))

			return
		}
	}

	zr, zipErr := zip.NewReader(bytes.NewReader(data), int64(len(data)))

	if zipErr != nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "upload is not a valid zip archive"))

		return
	}

	if archiveErr := validateArchivePaths(zr); archiveErr != nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "upload is not a valid zip archive"))

		return
	}

	manifestBytes, readErr := readManifestFromZip(zr)

	if readErr != nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestMissing, "manifest.json not found at archive root"))

		return
	}

	m, validationErr := manifest.Validate(manifestBytes)

	if validationErr != nil {
		var unsupported *manifest.UnsupportedVersionError

		if errors.As(validationErr, &unsupported) {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeUnsupportedManifestVersion, "manifest version is not supported"))

			return
		}

		httpx.WriteError(w, h.logger,
			httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed validation").WithDetail(validationErr.Error()))

		return
	}

	if origin.source == state.SourceUpload {
		origin = h.recognizeRepositoryArchive(m.Name, m.Version, data)
	}

	if err := h.validateCatalogArchive(zr, m); err != nil {
		httpx.WriteError(w, h.logger,
			httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed catalog validation").WithDetail(err.Error()))

		return
	}

	if err := validateIconArchive(zr, m); err != nil {
		httpx.WriteError(w, h.logger,
			httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed icon validation").WithDetail(err.Error()))

		return
	}

	if apiErr := checkBackendArch(zr, m, h.platform); apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if apiErr := checkCommandFiles(zr, m); apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	name := m.Name

	if !h.lockNameForRequest(w, name) {
		return
	}

	defer h.nameLocks.unlock(name)

	if apiErr := h.ensureNameFree(name); apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	previous, hadPrevious := h.store.Get(name)

	if hadPrevious && previous.Source != state.SourceBuiltin && previous.Approval == state.ApprovalApproved && !previous.RemovalPending {
		if _, apiErr := h.stageUpdate(updateArchive{data: data, reader: zr, manifest: m, manifestJSON: manifestBytes}, origin); apiErr != nil {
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

	stagingPath := filepath.Join(h.stagingDir, installStageName(name, digest))
	activePath := filepath.Join(h.userPluginsDir, name)
	// A first install always waits for the person's confirmation, with or without a backend: the plugin's page runs
	// in the dashboard with the same access to the device as the person. Nothing of it is moved to the plugin folder,
	// so nothing of it is served or loaded until the approval.
	auditDetail := "no backend — awaiting approval"

	if m.Backend.Kind != manifest.BackendKindNone {
		auditDetail = "backend declared — awaiting approval"
	}

	auditDetail = origin.auditDetail(auditDetail)

	var installedAt time.Time

	lifecycleErr := h.runtime.ExecuteLifecycle(name, backend.OpInstalling, backend.IntentStop,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			if err := h.removeAll(stagingPath); err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to clear upload staging directory")
			}

			if !hadPrevious {
				if err := h.removeAll(activePath); err != nil {
					return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to clear leftover plugin directory")
				}
			}

			if err := h.extractZip(zr, stagingPath); err != nil {
				_ = h.removeAll(stagingPath)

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

			record := newRecord(m, manifestBytes, digest, origin)
			installedAt = record.InstalledAt
			record.RemovalPending = false

			if err := h.store.Mutate(func(st *state.State) error {
				st.Plugins[name] = record

				st.AppendAudit("upload", name, auditDetail)

				return nil
			}); err != nil {
				h.restoreUploadFiles(activePath, backupPath, backedUp)

				_ = h.removeAll(stagingPath)

				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record plugin state")
			}

			// The install replaces the name's owner. A service record left by a deleted version (or by a version the
			// operator replaced) must go with it: for a frontend-only version the registry omits the plugin from the
			// reconcile list, and a service record would then be read as removed. A backend version starts a fresh
			// record when it is approved.
			if err := ctrl.DropService(); err != nil {
				if restoreErr := h.restoreUploadRecord(name, previous, hadPrevious); restoreErr != nil {
					h.logger.Error("failed to restore plugin record after upload", "plugin", name, "error", restoreErr)

					return errors.Join(err, restoreErr)
				}

				h.restoreUploadFiles(activePath, backupPath, backedUp)

				_ = h.removeAll(stagingPath)

				return err
			}

			if err := h.removeStagedInstalls(name, stagingPath); err != nil {
				h.logger.Warn("failed to remove orphaned staged plugin directories after upload", "plugin", name, "error", err)
			}

			if hadPrevious && previous.RemovalPending {
				if err := h.removeStagedUpdates(name); err != nil {
					h.logger.Warn("failed to remove staged updates while replacing removed plugin", "plugin", name, "error", err)
				}
			}

			_ = h.removeAll(backupPath)

			return nil
		})

	if lifecycleErr != nil {
		httpx.WriteError(w, h.logger, h.lifecycleError(name, "install", lifecycleErr, http.StatusInternalServerError, httpx.CodeInternal, "failed to install plugin"))

		return
	}

	h.logger.Info("plugin upload completed", "plugin", name, "backend", m.Backend.Kind != manifest.BackendKindNone)

	entry := h.entryFrom(m, origin.source, state.ApprovalPending, false, stagingPath, installedAt)
	entry.InstallDigest = digest

	httpx.WriteJSON(w, h.logger, http.StatusAccepted, entry)
}

// ensureNameFree rejects pending first-install records, names reserved for renamed builtins, and names that shadow a
// builtin. Approved user plugins can pass this check and continue through the update staging path.
func (h *pluginsAPI) ensureNameFree(name string) *httpx.APIError {
	if record, exists := h.store.Get(name); exists && (record.Source == state.SourceBuiltin || record.Approval != state.ApprovalApproved) {
		return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "a plugin named "+name+" already exists; deny or delete it first")
	}

	if pluginrename.IsOldName(name) {
		return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "a builtin plugin named "+name+" exists")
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

// newRecord creates the durable state record of a first install: waiting for the person and not enabled.
func newRecord(m *manifest.Manifest, manifestBytes []byte, digest string, origin installOrigin) *state.Plugin {
	return &state.Plugin{
		Name:             m.Name,
		Source:           origin.source,
		Type:             string(m.Type),
		Version:          m.Version,
		Label:            m.Label,
		Approval:         state.ApprovalPending,
		InstallDigest:    digest,
		Enabled:          false,
		Manifest:         slices.Clone(manifestBytes),
		InstalledAt:      time.Now().UTC(),
		InstalledVersion: m.Version,
		Origin:           clonePluginOrigin(origin.origin),
	}
}

func installStageName(name, digest string) string {
	return name + ".install-" + digest
}

func archiveDigest(data []byte) string {
	digest := sha256.Sum256(data)

	return hex.EncodeToString(digest[:])
}

func installStagePath(stagingDir string, plugin *state.Plugin) string {
	if !validInstallDigest(plugin.InstallDigest) {
		return filepath.Join(stagingDir, plugin.Name)
	}

	return filepath.Join(stagingDir, installStageName(plugin.Name, plugin.InstallDigest))
}

func validInstallDigest(digest string) bool {
	if len(digest) != 64 {
		return false
	}

	for _, char := range digest {
		if (char < '0' || char > '9') && (char < 'a' || char > 'f') {
			return false
		}
	}

	return true
}

func (h *pluginsAPI) removeStagedInstalls(name, keep string) error {
	entries, err := os.ReadDir(h.stagingDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	prefix := name + ".install-"

	for _, entry := range entries {
		if entry.Name() != name && !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}

		path := filepath.Join(h.stagingDir, entry.Name())

		if path == keep {
			continue
		}

		if err := h.removeAll(path); err != nil {
			return err
		}
	}

	return nil
}

func clonePluginOrigin(origin *state.PluginOrigin) *state.PluginOrigin {
	if origin == nil {
		return nil
	}

	cloned := *origin

	return &cloned
}
