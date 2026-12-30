package mgmt

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

type recoveryClear struct {
	digest string
	detail string
	path   string
	apply  bool
}

// RecoverPendingUpdates repairs each plugin independently before backend reconciliation starts.
func (h *Handler) RecoverPendingUpdates() {
	h.plugins.clearStaleRemovalCleanup()
	h.plugins.recoverPendingUpdates()
}

func (h *pluginsAPI) recoverPendingUpdates() {
	snapshot := h.store.Snapshot()
	names := make([]string, 0, len(snapshot.Plugins))

	for name := range snapshot.Plugins {
		names = append(names, name)
	}

	slices.Sort(names)

	keepStaged := make(map[string]struct{})
	keepInstallStages := make(map[string]struct{})
	clears := make(map[string]recoveryClear)
	grantManifests := make(map[string]map[string]struct{})

	for _, name := range names {
		record := snapshot.Plugins[name]

		if record == nil || record.Source == state.SourceBuiltin {
			continue
		}

		if record.RemovalPending {
			h.removeStagedUpdatesForRecovery(name)

			if record.InstallDigest != "" {
				keepInstallStages[installStagePath(h.stagingDir, record)] = struct{}{}
			}

			// An update that stopped halfway leaves the new, never approved files in the folder. The delete repairs
			// them before it runs the plugin's removal script, so the marker stays until then.
			if record.PendingUpdate != nil && record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
				clears[name] = recoveryClear{
					digest: record.PendingUpdate.Digest, detail: "update removed for pending plugin deletion",
				}
			}

			continue
		}

		if record.Approval == state.ApprovalPending && record.InstallDigest != "" {
			stagedDir := installStagePath(h.stagingDir, record)
			info, err := os.Stat(stagedDir)

			if errors.Is(err, fs.ErrNotExist) {
				activeDir := filepath.Join(h.userPluginsDir, name)

				if activeInfo, activeErr := os.Stat(activeDir); activeErr == nil && activeInfo.IsDir() {
					if moveErr := moveDirAndSync(activeDir, stagedDir); moveErr != nil {
						h.logger.Error("failed to return interrupted first install to staging", "plugin", name,
							"path", activeDir, "error", moveErr)
					} else {
						info, err = os.Stat(stagedDir)
					}
				}
			}

			if err == nil && info.IsDir() {
				keepInstallStages[stagedDir] = struct{}{}
			} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
				h.logger.Warn("failed to inspect staged first install during recovery", "plugin", name, "path", stagedDir, "error", err)
			}
		}

		if record.PendingUpdate != nil && record.PendingUpdate.Phase == state.PendingUpdatePhaseApplying {
			if err := h.restoreInterruptedUpdate(name, record); err != nil {
				h.logger.Error("plugin update recovery failed", "plugin", name,
					"path", filepath.Join(h.userPluginsDir, name), "error", err)

				continue
			}

			clears[name] = recoveryClear{
				digest: record.PendingUpdate.Digest,
				detail: "restored previous plugin version after interrupted update",
				path:   filepath.Join(h.userPluginsDir, name),
				apply:  true,
			}

			h.removeStagedUpdatesForRecovery(name)
		} else if record.PendingUpdate != nil {
			stagedDir := filepath.Join(h.stagingDir, updateStageName(name, record.PendingUpdate.Digest))
			info, err := os.Stat(stagedDir)

			if err == nil && info.IsDir() {
				keepStaged[stagedDir] = struct{}{}
			} else if errors.Is(err, fs.ErrNotExist) || (err == nil && !info.IsDir()) {
				clears[name] = recoveryClear{
					digest: record.PendingUpdate.Digest, detail: "staged update directory missing", path: stagedDir,
				}
			} else if err != nil {
				h.logger.Warn("failed to inspect staged update during recovery", "plugin", name, "path", stagedDir, "error", err)
			}
		}

		h.removePluginBackupsForRecovery(name)

		grantManifests[name] = declaredCapabilitiesForRecovery(h, name, record.Manifest)
	}

	h.removeOrphanedStagedUpdatesForRecovery(keepStaged)
	h.removeOrphanedStagedInstallsForRecovery(keepInstallStages)

	grantsChanged := false

	for name, declared := range grantManifests {
		if hasUndeclaredGrants(snapshot.CapabilityGrants[name], declared) {
			grantsChanged = true

			break
		}
	}

	if len(clears) == 0 && !grantsChanged {
		return
	}

	if err := h.store.Mutate(func(st *state.State) error {
		for name, clear := range clears {
			record := st.Plugins[name]

			if record == nil || record.PendingUpdate == nil || record.PendingUpdate.Digest != clear.digest {
				continue
			}

			record.PendingUpdate = nil

			st.AppendAudit("update-recovered", name, clear.detail)
		}

		for name, declared := range grantManifests {
			purgeUndeclaredGrantsFromState(st, name, declared)
		}

		return nil
	}); err != nil {
		for name, clear := range clears {
			if clear.apply {
				h.logger.Error("failed to persist plugin update recovery", "plugin", name, "path", clear.path, "error", err)
			} else {
				h.logger.Warn("failed to persist recovered update cleanup", "plugin", name, "path", clear.path, "error", err)
			}
		}

		if grantsChanged {
			h.logger.Warn("failed to purge stale capability grants during update recovery", "error", err)
		}
	}
}

func declaredCapabilitiesForRecovery(h *pluginsAPI, name string, manifestJSON []byte) map[string]struct{} {
	m, err := manifest.Validate(manifestJSON)
	if err != nil {
		h.logger.Warn("skipping capability grant recovery for invalid plugin manifest", "plugin", name, "error", err)

		return nil
	}

	declared := make(map[string]struct{}, len(m.Capabilities))

	for _, capability := range m.Capabilities {
		declared[capability] = struct{}{}
	}

	return declared
}

func hasUndeclaredGrants(grants map[string]bool, declared map[string]struct{}) bool {
	if declared == nil {
		return false
	}

	for capability := range grants {
		if _, ok := declared[capability]; !ok {
			return true
		}
	}

	return false
}

func purgeUndeclaredGrantsFromState(st *state.State, name string, declared map[string]struct{}) {
	if declared == nil {
		return
	}

	grants := st.CapabilityGrants[name]

	for capability := range grants {
		if _, ok := declared[capability]; !ok {
			delete(grants, capability)
		}
	}

	if len(grants) == 0 {
		delete(st.CapabilityGrants, name)
	}
}

func (h *pluginsAPI) recoverOneApplyingUpdate(name string) error {
	record, exists := h.store.Get(name)

	if !exists || record.PendingUpdate == nil || record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
		return nil
	}

	if err := h.restoreInterruptedUpdate(name, record); err != nil {
		return err
	}

	declared := declaredCapabilitiesForRecovery(h, name, record.Manifest)
	err := h.store.Mutate(func(st *state.State) error {
		current := st.Plugins[name]

		if current == nil || current.PendingUpdate == nil || current.PendingUpdate.Digest != record.PendingUpdate.Digest ||
			current.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
			return fmt.Errorf("applying update changed during recovery")
		}

		current.PendingUpdate = nil

		st.AppendAudit("update-recovered", name, "restored previous plugin version before staging another update")
		purgeUndeclaredGrantsFromState(st, name, declared)

		return nil
	})
	if err != nil {
		return fmt.Errorf("persist recovered update: %w", err)
	}

	// A failed rollback left the update in phase applying, which kept the plugin out of the registry's backend list and
	// closed its event socket; the repair puts it back.
	h.reconcileEventSockets()
	h.restoreHistory(name)

	h.removeStagedUpdatesForRecovery(name)
	h.removePluginBackupsForRecovery(name)

	return nil
}

func (h *pluginsAPI) recoverApplyingUpdateForRequest(name string) (bool, *httpx.APIError) {
	record, exists := h.store.Get(name)

	if !exists || record.PendingUpdate == nil || record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
		return false, nil
	}

	if !h.nameLocks.tryLock(name) {
		return false, httpx.NewError(409, httpx.CodeBackendMaintenance, "plugin lifecycle operation already in progress")
	}

	defer h.nameLocks.unlock(name)

	record, exists = h.store.Get(name)

	if !exists || record.PendingUpdate == nil || record.PendingUpdate.Phase != state.PendingUpdatePhaseApplying {
		return false, nil
	}

	if err := h.recoverOneApplyingUpdate(name); err != nil {
		h.logger.Error("plugin update recovery failed", "plugin", name,
			"path", filepath.Join(h.userPluginsDir, name), "error", err)

		return false, httpx.NewError(409, httpx.CodeBackendBlocked,
			"plugin update recovery failed; delete the plugin to restore availability").WithDetail(err.Error())
	}

	return true, nil
}

func (h *pluginsAPI) restoreInterruptedUpdate(name string, record *state.Plugin) error {
	backupDir := filepath.Join(h.userPluginsDir, name+".previous-"+safeVersion(record.Version))
	activeDir := filepath.Join(h.userPluginsDir, name)

	if _, err := os.Stat(backupDir); err == nil {
		if _, activeErr := os.Stat(activeDir); activeErr == nil {
			if removeErr := removeDirAndSync(activeDir); removeErr != nil {
				return fmt.Errorf("remove failed active update directory %q: %w", activeDir, removeErr)
			}
		} else if !errors.Is(activeErr, fs.ErrNotExist) {
			return fmt.Errorf("inspect active update directory %q: %w", activeDir, activeErr)
		}

		if moveErr := moveDirAndSync(backupDir, activeDir); moveErr != nil {
			return fmt.Errorf("restore previous directory from %q: %w", backupDir, moveErr)
		}
	} else if !errors.Is(err, fs.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
		return fmt.Errorf("inspect previous directory %q: %w", backupDir, err)
	} else if _, activeErr := os.Stat(activeDir); activeErr != nil {
		return fmt.Errorf("previous directory %q and active directory %q are missing: %w", backupDir, activeDir, activeErr)
	}

	return nil
}

func (h *pluginsAPI) removeStagedUpdatesForRecovery(name string) {
	if err := h.removeStagedUpdates(name); err != nil {
		h.logger.Warn("failed to remove staged updates during recovery", "plugin", name,
			"path", h.stagingDir, "error", err)
	}
}

func (h *pluginsAPI) removePluginBackupsForRecovery(name string) {
	entries, err := os.ReadDir(h.userPluginsDir)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			h.logger.Warn("failed to inspect previous plugin versions during recovery", "plugin", name,
				"path", h.userPluginsDir, "error", err)
		}

		return
	}

	prefix := name + ".previous-"

	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}

		path := filepath.Join(h.userPluginsDir, entry.Name())

		if err := removeDirAndSync(path); err != nil {
			h.logger.Warn("failed to remove previous plugin version during recovery", "plugin", name, "path", path, "error", err)
		}
	}
}

func (h *pluginsAPI) removeOrphanedStagedUpdatesForRecovery(keep map[string]struct{}) {
	entries, err := os.ReadDir(h.stagingDir)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			h.logger.Warn("failed to inspect staged updates during recovery", "path", h.stagingDir, "error", err)
		}

		return
	}

	for _, entry := range entries {
		if !entry.IsDir() || !strings.Contains(entry.Name(), ".update-") {
			continue
		}

		path := filepath.Join(h.stagingDir, entry.Name())

		if _, ok := keep[path]; ok {
			continue
		}

		if err := removeDirAndSync(path); err != nil {
			h.logger.Warn("failed to remove orphaned staged update during recovery", "path", path, "error", err)
		}
	}
}

func (h *pluginsAPI) removeOrphanedStagedInstallsForRecovery(keep map[string]struct{}) {
	entries, err := os.ReadDir(h.stagingDir)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			h.logger.Warn("failed to inspect staged first installs during recovery", "path", h.stagingDir, "error", err)
		}

		return
	}

	for _, entry := range entries {
		if !entry.IsDir() || !strings.Contains(entry.Name(), ".install-") {
			continue
		}

		path := filepath.Join(h.stagingDir, entry.Name())

		if _, ok := keep[path]; ok {
			continue
		}

		if err := removeDirAndSync(path); err != nil {
			h.logger.Warn("failed to remove orphaned staged first install during recovery", "path", path, "error", err)
		}
	}
}

func (h *pluginsAPI) removeStagedUpdates(name string) error {
	return h.removeOtherStagedUpdates(name, "")
}
