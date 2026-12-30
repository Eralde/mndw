package mgmt

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	contractEvents "github.com/eralde/mndw/daemon/contracts-go/events"
	"mndwd/internal/backend"
	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/registry"
	"mndwd/internal/state"
)

type updateArchive struct {
	data         []byte
	reader       *zip.Reader
	manifest     *manifest.Manifest
	manifestJSON []byte
}

type updatePlan struct {
	name      string
	digest    string
	previous  *state.Plugin
	pending   *state.PendingUpdate
	manifest  *manifest.Manifest
	stagedDir string
	activeDir string
	backupDir string
}

func parseUpdateArchive(data []byte) (updateArchive, *httpx.APIError) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "update is not a valid zip archive")
	}

	if validationErr := validateArchivePaths(zr); validationErr != nil {
		return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "update is not a valid zip archive")
	}

	manifestBytes, err := readManifestFromZip(zr)
	if err != nil {
		return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestMissing, "manifest.json not found at archive root")
	}

	m, err := manifest.Validate(manifestBytes)
	if err != nil {
		var unsupported *manifest.UnsupportedVersionError

		if errors.As(err, &unsupported) {
			return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeUnsupportedManifestVersion, "manifest version is not supported")
		}

		return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed validation").WithDetail(err.Error())
	}

	return updateArchive{data: data, reader: zr, manifest: m, manifestJSON: manifestBytes}, nil
}

func (h *pluginsAPI) stageUpdate(archive updateArchive, origin installOrigin) (*updatePlan, *httpx.APIError) {
	name := archive.manifest.Name
	previous, exists := h.store.Get(name)

	if !exists || previous.Source == state.SourceBuiltin {
		return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "updates require an installed user plugin")
	}

	if previous.PendingUpdate != nil && previous.PendingUpdate.Phase == state.PendingUpdatePhaseApplying {
		if err := h.recoverOneApplyingUpdate(name); err != nil {
			return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict,
				"plugin update recovery failed; delete the plugin to restore availability").WithDetail(err.Error())
		}

		previous, exists = h.store.Get(name)

		if !exists {
			return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin disappeared during update recovery")
		}
	}

	if previous.Approval != state.ApprovalApproved || previous.RemovalPending {
		return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin must be approved and available before update")
	}

	if err := h.validateCatalogArchive(archive.reader, archive.manifest); err != nil {
		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed catalog validation").WithDetail(err.Error())
	}

	if err := validateIconArchive(archive.reader, archive.manifest); err != nil {
		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed icon validation").WithDetail(err.Error())
	}

	digestBytes := sha256.Sum256(archive.data)
	digest := hex.EncodeToString(digestBytes[:])
	activeDir := filepath.Join(h.userPluginsDir, name)
	stagedDir := filepath.Join(h.stagingDir, updateStageName(name, digest))

	if previous.PendingUpdate != nil && previous.PendingUpdate.Digest == digest &&
		previous.PendingUpdate.Phase == state.PendingUpdatePhaseStaged {
		if _, err := os.Stat(stagedDir); err == nil {
			if !samePluginOrigin(previous.PendingUpdate.Origin, origin.origin) {
				// The review decision depends on where the update comes from, so it is worked out again for the new origin.
				stagedManifest, stagedErr := manifest.Validate(previous.PendingUpdate.Manifest)
				installedManifest, installedErr := manifest.Validate(previous.Manifest)

				if stagedErr != nil || installedErr != nil {
					return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "staged update manifest is invalid")
				}

				rechecked, recheckErr := updateChangesFor(activeDir, installedManifest, previous.Origin, stagedDir, stagedManifest, origin.origin)

				if recheckErr != nil {
					return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to compare plugin update files").WithDetail(recheckErr.Error())
				}

				recheckedJSON, recheckErr := json.Marshal(rechecked)

				if recheckErr != nil {
					return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to encode plugin update changes")
				}

				if err := h.store.Mutate(func(st *state.State) error {
					record := st.Plugins[name]

					if record == nil || record.PendingUpdate == nil || record.PendingUpdate.Digest != digest ||
						record.PendingUpdate.Phase != state.PendingUpdatePhaseStaged {
						return errUpdateRecordChanged
					}

					record.PendingUpdate.Origin = clonePluginOrigin(origin.origin)
					record.PendingUpdate.Changes = recheckedJSON

					st.AppendAudit("update-origin", name, updateOriginChangeAuditDetail(digest, origin))

					return nil
				}); err != nil {
					if errors.Is(err, errUpdateRecordChanged) {
						return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin changed while update origin was recorded")
					}

					return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record update origin")
				}
			}

			return h.buildUpdatePlan(name, digest)
		}
	}

	if err := os.MkdirAll(h.stagingDir, 0o700); err != nil {
		if errors.Is(err, syscall.ENOSPC) {
			return nil, httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull, "not enough storage to stage plugin update")
		}

		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to create update staging directory")
	}

	tempDir, err := os.MkdirTemp(h.stagingDir, name+".update-*.tmp")
	if err != nil {
		if errors.Is(err, syscall.ENOSPC) {
			return nil, httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull, "not enough storage to unpack plugin update")
		}

		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to create update staging directory")
	}

	defer func() {
		_ = os.RemoveAll(tempDir)
	}()

	if extractErr := h.extractZip(archive.reader, tempDir); extractErr != nil {
		if errors.Is(extractErr, syscall.ENOSPC) {
			return nil, httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull, "not enough storage to unpack plugin update")
		}

		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "failed to extract update archive")
	}

	if apiErr := validateDeclaredBackendFiles(tempDir, archive.manifest); apiErr != nil {
		return nil, apiErr
	}

	if apiErr := validateCommandsAtStaging(tempDir, archive.manifest); apiErr != nil {
		return nil, apiErr
	}

	if chmodErr := os.Chmod(tempDir, 0o755); chmodErr != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to set staged plugin directory permissions")
	}

	size, err := directorySize(tempDir)
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to inspect staged update")
	}

	oldManifest, err := manifest.Validate(previous.Manifest)
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "installed plugin manifest is invalid")
	}

	changes, err := updateChangesFor(activeDir, oldManifest, previous.Origin, tempDir, archive.manifest, origin.origin)
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to compare plugin update files").WithDetail(err.Error())
	}

	changesJSON, err := json.Marshal(changes)
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to encode plugin update changes")
	}

	if moveErr := moveDirAndSync(tempDir, stagedDir); moveErr != nil {
		if errors.Is(moveErr, syscall.ENOSPC) {
			return nil, httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull, "not enough storage to stage plugin update")
		}

		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to retain staged update")
	}

	pending := &state.PendingUpdate{
		Digest: digest, Version: archive.manifest.Version,
		Manifest:   append(json.RawMessage(nil), archive.manifestJSON...),
		UploadedAt: time.Now().UTC(), Size: size, Changes: changesJSON, Phase: state.PendingUpdatePhaseStaged,
		Origin: clonePluginOrigin(origin.origin),
	}
	previousPendingDigest := ""

	if previous.PendingUpdate != nil {
		previousPendingDigest = previous.PendingUpdate.Digest
	}

	err = h.store.Mutate(func(st *state.State) error {
		record := st.Plugins[name]

		if record == nil || record.Source == state.SourceBuiltin || record.Approval != state.ApprovalApproved ||
			record.RemovalPending || record.Version != previous.Version || !sameJSON(record.Manifest, previous.Manifest) {
			return errUpdateRecordChanged
		}

		currentPendingDigest := ""

		if record.PendingUpdate != nil {
			currentPendingDigest = record.PendingUpdate.Digest
		}

		if currentPendingDigest != previousPendingDigest {
			return errUpdateRecordChanged
		}

		record.PendingUpdate = pending

		st.AppendAudit("update-staged", name, updateOriginAuditDetail(digest, origin))

		return nil
	})
	if err != nil {
		_ = os.RemoveAll(stagedDir)

		if errors.Is(err, errUpdateRecordChanged) {
			return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin changed while update was staged")
		}

		if errors.Is(err, syscall.ENOSPC) {
			return nil, httpx.NewError(http.StatusInsufficientStorage, httpx.CodeStorageFull, "not enough storage to record plugin update")
		}

		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record staged update")
	}

	if err := h.removeOtherStagedUpdates(name, stagedDir); err != nil {
		h.logger.Warn("failed to remove replaced staged updates", "plugin", name, "error", err)
	}

	return h.buildUpdatePlan(name, digest)
}

func samePluginOrigin(left, right *state.PluginOrigin) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}

	return *left == *right
}

func updateOriginAuditDetail(digest string, origin installOrigin) string {
	return origin.updateAuditDetail(digest, false)
}

func updateOriginChangeAuditDetail(digest string, origin installOrigin) string {
	return origin.updateAuditDetail(digest, true)
}

var errUpdateRecordChanged = errors.New("plugin changed while update was staged")

func sameJSON(left, right []byte) bool {
	var compactLeft, compactRight bytes.Buffer

	if json.Compact(&compactLeft, left) != nil || json.Compact(&compactRight, right) != nil {
		return false
	}

	return bytes.Equal(compactLeft.Bytes(), compactRight.Bytes())
}

func updateStageName(name, digest string) string {
	if len(digest) > 16 {
		digest = digest[:16]
	}

	return name + ".update-" + digest
}

func (h *pluginsAPI) buildUpdatePlan(name, digest string) (*updatePlan, *httpx.APIError) {
	previous, exists := h.store.Get(name)

	if !exists || previous.Source == state.SourceBuiltin || previous.Approval != state.ApprovalApproved || previous.RemovalPending {
		return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin is no longer available for update")
	}

	pending := previous.PendingUpdate

	if pending == nil || pending.Digest != digest || pending.Phase != state.PendingUpdatePhaseStaged {
		return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending update changed")
	}

	activeDir := filepath.Join(h.userPluginsDir, name)
	stagedDir := filepath.Join(h.stagingDir, updateStageName(name, digest))

	if _, err := os.Stat(stagedDir); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			if clearErr := h.clearPendingUpdate(name, digest, "staged update directory missing"); clearErr != nil {
				return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to clear missing staged update")
			}

			return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending update changed")
		}

		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to inspect staged update")
	}

	updatedManifest, err := manifest.Validate(pending.Manifest)
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "staged update manifest is invalid")
	}

	prior := clonePluginRecord(previous)
	prior.PendingUpdate = nil
	pendingCopy := *pending
	pendingCopy.Manifest = append(json.RawMessage(nil), pending.Manifest...)
	pendingCopy.Changes = append(json.RawMessage(nil), pending.Changes...)
	pendingCopy.Origin = clonePluginOrigin(pending.Origin)

	return &updatePlan{
		name: name, digest: digest, previous: prior, pending: &pendingCopy, manifest: updatedManifest,
		stagedDir: stagedDir, activeDir: activeDir,
		backupDir: filepath.Join(h.userPluginsDir, name+".previous-"+safeVersion(previous.Version)),
	}, nil
}

func clonePluginRecord(plugin *state.Plugin) *state.Plugin {
	copy := *plugin
	copy.Manifest = append(json.RawMessage(nil), plugin.Manifest...)
	copy.Origin = clonePluginOrigin(plugin.Origin)

	if plugin.PendingUpdate != nil {
		pending := *plugin.PendingUpdate
		pending.Manifest = append(json.RawMessage(nil), plugin.PendingUpdate.Manifest...)
		pending.Changes = append(json.RawMessage(nil), plugin.PendingUpdate.Changes...)
		pending.Origin = clonePluginOrigin(plugin.PendingUpdate.Origin)
		copy.PendingUpdate = &pending
	}

	return &copy
}

func directorySize(root string) (int64, error) {
	var size int64
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}

		if entry.IsDir() {
			return nil
		}

		info, err := entry.Info()
		if err != nil {
			return err
		}

		size += info.Size()

		return nil
	})

	return size, err
}

func (h *pluginsAPI) removeOtherStagedUpdates(name, keep string) error {
	entries, err := os.ReadDir(h.stagingDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}

		return err
	}

	prefix := name + ".update-"

	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}

		path := filepath.Join(h.stagingDir, entry.Name())

		if path == keep {
			continue
		}

		if err := os.RemoveAll(path); err != nil {
			return err
		}
	}

	return nil
}

func safeVersion(version string) string {
	if version == "" {
		return "unknown"
	}

	result := make([]byte, 0, len(version))

	for _, character := range version {
		if (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z') || (character >= '0' && character <= '9') || character == '-' || character == '_' || character == '.' {
			result = append(result, byte(character))
		} else {
			result = append(result, '-')
		}
	}

	return string(result)
}

func validateCommands(dir string, m *manifest.Manifest) *httpx.APIError {
	return validateCommandsWith(dir, m, backend.ValidateCommandForApproval)
}

func validateCommandsAtStaging(dir string, m *manifest.Manifest) *httpx.APIError {
	return validateCommandsWith(dir, m, backend.ValidateCommandForStaging)
}

// isLuaScript says whether command is the script of a Lua backend, which the host reads and the daemon never runs.
func isLuaScript(m *manifest.Manifest, command string) bool {
	return command == m.Backend.Command && m.Backend.Runtime == manifest.BackendRuntimeEmbeddedLua
}

func validateCommandsWith(
	dir string,
	m *manifest.Manifest,
	validate func(string, string) (backend.ValidatedCommand, error),
) *httpx.APIError {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return nil
	}

	for _, command := range backendCommands(m) {
		check := validate

		// A Lua script is read by the host, never run, so it has no #! line and needs no executable bit.
		if isLuaScript(m, command) {
			check = backend.ValidateHostScript
		}

		if _, err := check(dir, command); err != nil {
			return commandProblemError(err, command)
		}
	}

	return nil
}

func (h *pluginsAPI) applyUpdate(candidate *updatePlan) *httpx.APIError {
	plan, apiErr := h.buildUpdatePlan(candidate.name, candidate.digest)

	if apiErr != nil {
		return apiErr
	}

	previous := plan.previous
	m := plan.manifest
	pending := plan.pending
	changes := pendingChanges(pending)

	if m.Backend.Kind != manifest.BackendKindNone {
		if m.Backend.ProtocolVersion > 0 && !h.runtime.SupportsProtocol(m.Backend.ProtocolVersion) {
			return httpx.NewError(http.StatusConflict, httpx.CodeBackendBlocked, "this daemon does not support the update's backend protocol")
		}

		if missing := h.runtime.MissingHost(m.Backend.HostServices); len(missing) > 0 {
			return httpx.NewError(http.StatusConflict, httpx.CodeBackendBlocked, "this daemon does not provide the update's required host services").WithDetail(fmt.Sprint(missing))
		}
	}

	root := h.actionRoot

	if root == nil {
		root = context.Background()
	}

	if apiErr := h.installDeps(root, m); apiErr != nil {
		return apiErr
	}

	if apiErr := markCommandsExecutable(plan.stagedDir, m); apiErr != nil {
		return apiErr
	}

	if apiErr := validateCommands(plan.stagedDir, m); apiErr != nil {
		return apiErr
	}

	intent := backend.IntentRun

	if !previous.Enabled {
		intent = backend.IntentStop
	}

	var attempted bool
	err := h.runtime.ExecuteLifecycle(plan.name, backend.OpUpdating, intent,
		func(ctx context.Context, ctrl backend.LifecycleControl) error {
			latest, found := h.store.Get(plan.name)

			if !found || latest.PendingUpdate == nil || latest.PendingUpdate.Digest != plan.digest ||
				latest.PendingUpdate.Phase != state.PendingUpdatePhaseStaged || latest.Enabled != previous.Enabled {
				return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the plugin changed before update apply")
			}

			if err := stillCurrent(ctx, ctrl); err != nil {
				return err
			}

			if err := h.store.Mutate(func(st *state.State) error {
				record := st.Plugins[plan.name]

				if record == nil || record.PendingUpdate == nil || record.PendingUpdate.Digest != plan.digest ||
					record.PendingUpdate.Phase != state.PendingUpdatePhaseStaged {
					return errUpdateRecordChanged
				}

				record.PendingUpdate.Phase = state.PendingUpdatePhaseApplying

				return nil
			}); err != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to journal update apply")
			}

			attempted = true

			return h.executeUpdate(ctx, ctrl, plan)
		})

	if err != nil {
		if attempted {
			h.reconcileSockets(plan.name, "update rollback")

			if removeErr := os.RemoveAll(plan.stagedDir); removeErr != nil {
				h.logger.Warn("failed to remove failed staged update", "plugin", plan.name, "path", plan.stagedDir, "error", removeErr)
			}
		}

		if attempted && errors.Is(err, backend.ErrForceStopTerminal) {
			return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
				"update could not be restored; plugin remains enabled but blocked until the update is repaired").WithDetail(err.Error())
		}

		var restartErr *previousPluginRestartError

		if attempted && errors.As(err, &restartErr) {
			return httpx.NewError(http.StatusBadGateway, httpx.CodeBackendUnavailable,
				"update was discarded and the previous version is restored; it is being started. Upload the update again to retry").WithDetail(err.Error())
		}

		if attempted {
			return httpx.NewError(http.StatusBadGateway, httpx.CodeBackendUnavailable,
				"update was discarded. Upload the update again to retry").WithDetail(err.Error())
		}

		return h.lifecycleError(plan.name, "update", err, http.StatusBadGateway, httpx.CodeBackendUnavailable, "update apply failed")
	}

	if err := h.removePluginFiles(plan.name, plan.backupDir); err != nil {
		h.logger.Warn("failed to remove previous plugin backup", "plugin", plan.name, "path", plan.backupDir, "error", err)
	}

	h.events.publish("plugin.installed", func(publisher ManagementEventPublisher) error {
		previousVersion := plan.previous.ActiveVersion
		label := h.eventLabel(plan.name)

		return publisher.PublishPluginInstalled(contractEvents.PluginInstalledPayload{
			Name: plan.name, Label: &label, Version: m.Version, PreviousVersion: &previousVersion,
		})
	})

	if changes.NeedsApproval {
		h.events.publish("plugin.approved", func(publisher ManagementEventPublisher) error {
			label := h.eventLabel(plan.name)

			return publisher.PublishPluginApproved(contractEvents.PluginApprovedPayload{
				Name: plan.name, Label: &label, Version: m.Version,
			})
		})
	}

	h.reconcileSockets(plan.name, "plugin update")

	return nil
}

type previousPluginRestartError struct {
	err error
}

func (e *previousPluginRestartError) Error() string {
	return "previous plugin restart failed: " + e.err.Error()
}

func (e *previousPluginRestartError) Unwrap() error { return e.err }

func (h *pluginsAPI) executeUpdate(ctx context.Context, ctrl backend.LifecycleControl, plan *updatePlan) error {
	previous := plan.previous
	m := plan.manifest
	fail := func(cause error) error {
		restartErr, restoreErr := h.rollbackUpdate(ctrl, plan)

		if restoreErr != nil {
			h.logger.Error("update rollback failed", "plugin", plan.name, "updateError", cause, "rollbackError", restoreErr)

			//nolint:errorlint // keep rollback errors in text and preserve only terminal sentinel matching
			return fmt.Errorf("%w: update failed: %v; rollback failed: %v", backend.ErrForceStopTerminal, cause, restoreErr)
		}

		if restartErr != nil {
			h.logger.Warn("previous plugin did not start after update rollback", "plugin", plan.name, "error", restartErr)
		}

		if restartErr != nil {
			return errors.Join(cause, &previousPluginRestartError{err: restartErr})
		}

		return cause
	}

	if err := stillCurrent(ctx, ctrl); err != nil {
		return err
	}

	if err := ctrl.StopService(); err != nil {
		return fail(err)
	}

	if err := moveDirAndSync(plan.activeDir, plan.backupDir); err != nil {
		return fail(httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to retain previous plugin version"))
	}

	if err := moveDirAndSync(plan.stagedDir, plan.activeDir); err != nil {
		return fail(httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to activate update"))
	}

	if err := h.store.Mutate(func(st *state.State) error {
		record := st.Plugins[plan.name]

		if record == nil || record.PendingUpdate == nil || record.PendingUpdate.Digest != plan.digest ||
			record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
			return errUpdateRecordChanged
		}

		record.Manifest = append(json.RawMessage(nil), plan.pending.Manifest...)
		record.Version = m.Version
		record.Label = m.Label
		record.Type = string(m.Type)
		record.InstalledVersion = m.Version
		record.ActiveVersion = m.Version
		record.ActiveVersionDir = plan.activeDir
		record.InstalledAt = time.Now().UTC()
		record.RemovalPending = false
		record.Source = state.SourceUpload
		record.Origin = clonePluginOrigin(plan.pending.Origin)

		if record.Origin != nil {
			record.Source = state.SourceRegistry
		}

		record.PendingUpdate = nil

		updateDetail := "plugin version activated"

		if record.Origin != nil {
			updateDetail += " from repository " + record.Origin.KeyID
		}

		st.AppendAudit("update", plan.name, updateDetail)

		if pendingChanges(plan.pending).NeedsApproval {
			st.AppendAudit("approve-update", plan.name, "operator approved staged backend changes")
		}

		return nil
	}); err != nil {
		return fail(httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record update"))
	}

	h.reconcileEventSockets()

	committedSource := state.SourceUpload

	if plan.pending.Origin != nil {
		committedSource = state.SourceRegistry
	}

	desired := &registry.Plugin{
		Name: plan.name, Dir: plan.activeDir, Manifest: m, Source: committedSource,
		Approval: state.ApprovalApproved, Enabled: previous.Enabled,
	}

	if err := h.configureHistory(ctx, plan.name, m, previous.Enabled); err != nil {
		return fail(err)
	}

	if err := ctrl.StartPlugin(desired); err != nil {
		if serviceCapacityError(err) {
			if purgeErr := h.purgeUndeclaredGrants(plan.name, m); purgeErr != nil {
				h.logger.Warn("failed to purge undeclared capability grants after update", "plugin", plan.name, "error", purgeErr)
			}

			return nil
		}

		return fail(err)
	}

	if m.Backend.Kind == manifest.BackendKindNone {
		if err := ctrl.DropService(); err != nil {
			return fail(err)
		}
	}

	if err := h.purgeUndeclaredGrants(plan.name, m); err != nil {
		h.logger.Warn("failed to purge undeclared capability grants after update", "plugin", plan.name, "error", err)
	}

	return nil
}

func (h *pluginsAPI) rollbackUpdate(ctrl backend.LifecycleControl, plan *updatePlan) (error, error) {
	previous := plan.previous
	pending := plan.pending

	if err := h.store.Mutate(func(st *state.State) error {
		if st.Plugins[plan.name] == nil {
			return fmt.Errorf("plugin state disappeared")
		}

		restored := clonePluginRecord(previous)
		applying := *pending
		applying.Manifest = append(json.RawMessage(nil), pending.Manifest...)
		applying.Changes = append(json.RawMessage(nil), pending.Changes...)
		applying.Phase = state.PendingUpdatePhaseApplying
		restored.PendingUpdate = &applying
		st.Plugins[plan.name] = restored

		st.AppendAudit("rollback", plan.name, "rollback journal recorded before restoring previous plugin version")

		return nil
	}); err != nil {
		return nil, fmt.Errorf("record rollback journal: %w", err)
	}

	previousManifest, err := manifest.Validate(previous.Manifest)
	if err != nil {
		return nil, fmt.Errorf("validate previous manifest: %w", err)
	}

	if err := h.configureHistory(context.Background(), plan.name, previousManifest, false); err != nil {
		h.logger.Warn("history of the previous version could not be declared before the rollback", "plugin", plan.name, "error", err)
	}

	if err := ctrl.StopService(); err != nil {
		return nil, fmt.Errorf("stop service before update rollback: %w", err)
	}

	if _, err := os.Stat(plan.backupDir); err == nil {
		if _, activeErr := os.Stat(plan.activeDir); activeErr == nil {
			if moveErr := moveDirAndSync(plan.activeDir, plan.stagedDir); moveErr != nil {
				return nil, fmt.Errorf("move failed version out of active directory: %w", moveErr)
			}
		} else if !errors.Is(activeErr, fs.ErrNotExist) {
			return nil, fmt.Errorf("inspect active update directory: %w", activeErr)
		}

		if moveErr := moveDirAndSync(plan.backupDir, plan.activeDir); moveErr != nil {
			return nil, fmt.Errorf("restore previous plugin directory: %w", moveErr)
		}
	} else if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
		return nil, fmt.Errorf("inspect previous plugin directory: %w", err)
	} else if _, err := os.Stat(plan.activeDir); err != nil {
		return nil, fmt.Errorf("previous and active plugin directories are missing: %w", err)
	}

	if previousManifest.Backend.Kind == manifest.BackendKindNone {
		if err := ctrl.DropService(); err != nil {
			return nil, fmt.Errorf("drop previous backend service: %w", err)
		}
	}

	if err := h.store.Mutate(func(st *state.State) error {
		current := st.Plugins[plan.name]

		if current == nil || current.PendingUpdate == nil || current.PendingUpdate.Digest != pending.Digest ||
			current.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
			return errUpdateRecordChanged
		}

		st.Plugins[plan.name] = clonePluginRecord(previous)

		st.AppendAudit("rollback", plan.name, "previous plugin version restored")

		return nil
	}); err != nil {
		return nil, fmt.Errorf("restore previous plugin state: %w", err)
	}

	h.reconcileEventSockets()

	if err := h.configureHistory(context.Background(), plan.name, previousManifest, previous.Enabled); err != nil {
		return nil, fmt.Errorf("restore previous plugin history: %w", err)
	}

	if previousManifest.Backend.Kind == manifest.BackendKindNone || !previous.Enabled {
		return nil, nil
	}

	return ctrl.StartPlugin(&registry.Plugin{
		Name: plan.name, Dir: plan.activeDir, Manifest: previousManifest, Source: previous.Source,
		Approval: previous.Approval, Enabled: previous.Enabled,
	}), nil
}

func (h *pluginsAPI) clearPendingUpdate(name, digest, detail string) error {
	return h.store.Mutate(func(st *state.State) error {
		record := st.Plugins[name]

		if record == nil || record.PendingUpdate == nil || record.PendingUpdate.Digest != digest {
			return nil
		}

		record.PendingUpdate = nil

		st.AppendAudit("update-recovered", name, detail)

		return nil
	})
}

func (h *pluginsAPI) purgeUndeclaredGrants(name string, m *manifest.Manifest) error {
	declared := make(map[string]struct{}, len(m.Capabilities))

	for _, capability := range m.Capabilities {
		declared[capability] = struct{}{}
	}

	before := h.store.Snapshot().CapabilityGrants[name]
	changed := false

	for capability := range before {
		if _, ok := declared[capability]; !ok {
			changed = true

			break
		}
	}

	if !changed {
		return nil
	}

	return h.store.Mutate(func(st *state.State) error {
		grants := st.CapabilityGrants[name]

		for capability := range grants {
			if _, ok := declared[capability]; !ok {
				delete(grants, capability)
			}
		}

		if len(grants) == 0 {
			delete(st.CapabilityGrants, name)
		}

		return nil
	})
}
