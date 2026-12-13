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

	contractEvents "mndw.local/contracts/events"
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
	name         string
	digest       string
	previous     *state.Plugin
	manifest     *manifest.Manifest
	manifestJSON []byte
	stagedDir    string
	activeDir    string
	backupDir    string
}

// handleUpdate keeps the backend-update route closed while using the staged swap for frontend-only updates.
func (h *pluginsAPI) handleUpdate(w http.ResponseWriter, r *http.Request) {
	data, apiErr := h.readUploadBody(w, r)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	archive, apiErr := parseUpdateArchive(data)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if archive.manifest.Backend.Kind != manifest.BackendKindNone {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeApprovalRequired,
			"updates that declare a backend require approval; delete the plugin and upload the new version"))

		return
	}

	name := archive.manifest.Name

	if !h.nameLocks.tryLock(name) {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeBackendMaintenance,
			"plugin lifecycle operation already in progress"))

		return
	}

	defer h.nameLocks.unlock(name)

	plan, apiErr := h.stageUpdate(archive)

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

	httpx.WriteJSON(w, h.logger, http.StatusOK, h.entryFrom(updatedManifest, updated.Source, updated.Approval, updated.Enabled,
		filepath.Join(h.userPluginsDir, name), updated.InstalledAt))
}

func parseUpdateArchive(data []byte) (updateArchive, *httpx.APIError) {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "update is not a valid zip archive")
	}

	manifestBytes, err := readManifestFromZip(zr)
	if err != nil {
		return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestMissing, "manifest.json not found at archive root")
	}

	m, err := manifest.Validate(manifestBytes)
	if err != nil {
		if _, unsupported := err.(*manifest.UnsupportedVersionError); unsupported {
			return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeUnsupportedManifestVersion, "manifest version is not supported")
		}

		return updateArchive{}, httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "manifest failed validation").WithDetail(err.Error())
	}

	return updateArchive{data: data, reader: zr, manifest: m, manifestJSON: manifestBytes}, nil
}

func (h *pluginsAPI) stageUpdate(archive updateArchive) (*updatePlan, *httpx.APIError) {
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

	digestBytes := sha256.Sum256(archive.data)
	digest := hex.EncodeToString(digestBytes[:])
	activeDir := filepath.Join(h.userPluginsDir, name)
	stagedDir := filepath.Join(h.stagingDir, updateStageName(name, digest))

	if previous.PendingUpdate != nil && previous.PendingUpdate.Digest == digest &&
		previous.PendingUpdate.Phase == state.PendingUpdatePhaseStaged {
		if _, err := os.Stat(stagedDir); err == nil {
			return newUpdatePlan(name, digest, previous, archive, stagedDir, activeDir, h.userPluginsDir), nil
		}
	}

	if err := os.MkdirAll(h.stagingDir, 0o700); err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to create update staging directory")
	}

	tempDir, err := os.MkdirTemp(h.stagingDir, name+".update-*.tmp")
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to create update staging directory")
	}

	defer os.RemoveAll(tempDir)

	if err := extractZip(archive.reader, tempDir); err != nil {
		return nil, httpx.NewError(http.StatusBadRequest, httpx.CodeInvalidZip, "failed to extract update archive")
	}

	size, err := directorySize(tempDir)
	if err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to inspect staged update")
	}

	if err := os.RemoveAll(stagedDir); err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to replace staged update")
	}

	if err := moveDirAndSync(tempDir, stagedDir); err != nil {
		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to retain staged update")
	}

	pending := &state.PendingUpdate{
		Digest: digest, Version: archive.manifest.Version,
		Manifest:   append(json.RawMessage(nil), archive.manifestJSON...),
		UploadedAt: time.Now().UTC(), Size: size, Phase: state.PendingUpdatePhaseStaged,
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

		st.AppendAudit("update-staged", name, "digest="+digest)

		return nil
	})
	if err != nil {
		_ = os.RemoveAll(stagedDir)

		if errors.Is(err, errUpdateRecordChanged) {
			return nil, httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin changed while update was staged")
		}

		return nil, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record staged update")
	}

	if err := h.removeOtherStagedUpdates(name, stagedDir); err != nil {
		h.logger.Warn("failed to remove replaced staged updates", "plugin", name, "error", err)
	}

	previous.PendingUpdate = pending

	return newUpdatePlan(name, digest, previous, archive, stagedDir, activeDir, h.userPluginsDir), nil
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

func newUpdatePlan(name, digest string, previous *state.Plugin, archive updateArchive, stagedDir, activeDir, userDir string) *updatePlan {
	prior := clonePluginRecord(previous)
	prior.PendingUpdate = nil
	backupDir := filepath.Join(userDir, name+".previous-"+safeVersion(previous.Version))

	return &updatePlan{
		name: name, digest: digest, previous: prior, manifest: archive.manifest,
		manifestJSON: append([]byte(nil), archive.manifestJSON...), stagedDir: stagedDir,
		activeDir: activeDir, backupDir: backupDir,
	}
}

func clonePluginRecord(plugin *state.Plugin) *state.Plugin {
	copy := *plugin
	copy.Manifest = append(json.RawMessage(nil), plugin.Manifest...)

	if plugin.PendingUpdate != nil {
		pending := *plugin.PendingUpdate
		pending.Manifest = append(json.RawMessage(nil), plugin.PendingUpdate.Manifest...)
		pending.Changes = append(json.RawMessage(nil), plugin.PendingUpdate.Changes...)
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
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return nil
	}

	commands := make([]string, 0, len(m.Backend.Routes)+1)

	if m.Backend.Command != "" {
		commands = append(commands, m.Backend.Command)
	}

	for _, route := range m.Backend.Routes {
		if route.Command != "" {
			commands = append(commands, route.Command)
		}
	}

	for _, command := range commands {
		if _, err := backend.ValidateCommand(dir, command); err != nil {
			return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "backend command failed static validation").WithDetail(command)
		}
	}

	return nil
}

func (h *pluginsAPI) applyUpdate(plan *updatePlan) *httpx.APIError {
	previous, exists := h.store.Get(plan.name)

	if !exists || previous.Source == state.SourceBuiltin || previous.Approval != state.ApprovalApproved || previous.RemovalPending {
		return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "plugin is no longer available for update")
	}

	pending := previous.PendingUpdate

	if pending == nil || pending.Digest != plan.digest || pending.Phase != state.PendingUpdatePhaseStaged {
		return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending update changed")
	}

	if _, err := os.Stat(plan.stagedDir); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			if clearErr := h.clearPendingUpdate(plan.name, plan.digest, "staged update directory missing"); clearErr != nil {
				return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to clear missing staged update")
			}

			return httpx.NewError(http.StatusConflict, httpx.CodeConflict, "the pending update changed")
		}

		return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to inspect staged update")
	}

	m, err := manifest.Validate(pending.Manifest)
	if err != nil {
		return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "staged update manifest is invalid")
	}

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

	previous = clonePluginRecord(previous)
	previous.PendingUpdate = nil
	intent := backend.IntentRun

	if !previous.Enabled {
		intent = backend.IntentStop
	}

	var attempted bool
	err = h.runtime.ExecuteLifecycle(plan.name, backend.OpUpdating, intent,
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

			pending := *latest.PendingUpdate
			pending.Phase = state.PendingUpdatePhaseApplying

			return h.executeUpdate(ctx, ctrl, plan, previous, &pending, m)
		})

	if err != nil {
		if attempted {
			h.reconcileCapability(plan.name, "update rollback")

			if removeErr := os.RemoveAll(plan.stagedDir); removeErr != nil {
				h.logger.Warn("failed to remove failed staged update", "plugin", plan.name, "path", plan.stagedDir, "error", removeErr)
			}
		}

		if errors.Is(err, backend.ErrForceStopTerminal) {
			return httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
				"update failed and automatic rollback failed; plugin is stopped — reinstall required").WithDetail(err.Error())
		}

		return h.lifecycleError(plan.name, "update", err, http.StatusBadGateway, httpx.CodeBackendUnavailable, "updated service failed readiness")
	}

	if err := h.removePluginFiles(plan.name, plan.backupDir); err != nil {
		h.logger.Warn("failed to remove previous plugin backup", "plugin", plan.name, "path", plan.backupDir, "error", err)
	}

	h.events.publish("plugin.installed", func(publisher ManagementEventPublisher) error {
		return publisher.PublishPluginInstalled(contractEvents.PluginInstalledPayload{Name: plan.name, Version: m.Version})
	})
	h.reconcileCapability(plan.name, "plugin update")

	return nil
}

func (h *pluginsAPI) executeUpdate(
	ctx context.Context,
	ctrl backend.LifecycleControl,
	plan *updatePlan,
	previous *state.Plugin,
	pending *state.PendingUpdate,
	m *manifest.Manifest,
) error {
	fail := func(cause error) error {
		restartErr, restoreErr := h.rollbackUpdate(ctrl, plan, previous, pending)

		if restoreErr != nil {
			h.logger.Error("update rollback failed", "plugin", plan.name, "updateError", cause, "rollbackError", restoreErr)

			return fmt.Errorf("%w: update failed: %v; rollback failed: %v", backend.ErrForceStopTerminal, cause, restoreErr)
		}

		if restartErr != nil {
			h.logger.Warn("previous plugin did not start after update rollback", "plugin", plan.name, "error", restartErr)
		}

		if restartErr != nil {
			return errors.Join(cause, fmt.Errorf("previous plugin restart failed: %w", restartErr))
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

		record.Manifest = append(json.RawMessage(nil), plan.manifestJSON...)
		record.Version = m.Version
		record.Label = m.Label
		record.Type = string(m.Type)
		record.InstalledVersion = m.Version
		record.ActiveVersion = m.Version
		record.ActiveVersionDir = plan.activeDir
		record.InstalledAt = time.Now().UTC()
		record.RemovalPending = false
		record.PendingUpdate = nil

		st.AppendAudit("update", plan.name, "plugin version activated")

		return nil
	}); err != nil {
		return fail(httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal, "failed to record update"))
	}

	desired := &registry.Plugin{
		Name: plan.name, Dir: plan.activeDir, Manifest: m, Source: previous.Source,
		Approval: state.ApprovalApproved, Enabled: previous.Enabled,
	}

	if err := ctrl.StartPlugin(desired); err != nil {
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

func (h *pluginsAPI) rollbackUpdate(
	ctrl backend.LifecycleControl,
	plan *updatePlan,
	previous *state.Plugin,
	pending *state.PendingUpdate,
) (error, error) {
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

	if err := ctrl.StopService(); err != nil {
		return nil, fmt.Errorf("stop service before update rollback: %w", err)
	}

	if _, err := os.Stat(plan.backupDir); err == nil {
		if _, activeErr := os.Stat(plan.activeDir); activeErr == nil {
			if err := moveDirAndSync(plan.activeDir, plan.stagedDir); err != nil {
				return nil, fmt.Errorf("move failed version out of active directory: %w", err)
			}
		} else if !errors.Is(activeErr, fs.ErrNotExist) {
			return nil, fmt.Errorf("inspect active update directory: %w", activeErr)
		}

		if err := moveDirAndSync(plan.backupDir, plan.activeDir); err != nil {
			return nil, fmt.Errorf("restore previous plugin directory: %w", err)
		}
	} else if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
		return nil, fmt.Errorf("inspect previous plugin directory: %w", err)
	} else if _, err := os.Stat(plan.activeDir); err != nil {
		return nil, fmt.Errorf("previous and active plugin directories are missing: %w", err)
	}

	previousManifest, err := manifest.Validate(previous.Manifest)
	if err != nil {
		return nil, fmt.Errorf("validate previous manifest: %w", err)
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
