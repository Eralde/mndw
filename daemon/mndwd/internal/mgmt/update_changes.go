package mgmt

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/state"
)

type updateChanges struct {
	NeedsApproval bool `json:"needsApproval"`
	BackendFiles  bool `json:"backendFiles"`
	OtherFiles    bool `json:"otherFiles"`
	// AuthorChanged: both sides come from the same repository key but name different authors.
	AuthorChanged bool `json:"authorChanged,omitempty"`
	// SourceChanged: the repository key differs, or only one side comes from a repository.
	SourceChanged       bool     `json:"sourceChanged,omitempty"`
	BackendSettings     []string `json:"backendSettings,omitempty"`
	AddedCapabilities   []string `json:"addedCapabilities,omitempty"`
	RemovedCapabilities []string `json:"removedCapabilities,omitempty"`
	// HistoryChanged: the update declares other history series than the installed version. It asks for no review of
	// its own: a plugin's history only fills the space the person gave to history.
	HistoryChanged bool `json:"historyChanged,omitempty"`
	// HistoryReset: the new layout cannot read part of recorded history; those records may reappear if the old layout returns.
	HistoryReset bool `json:"historyReset,omitempty"`
}

type pendingUpdateView struct {
	Digest        string        `json:"digest"`
	Version       string        `json:"version"`
	UploadedAt    string        `json:"uploadedAt"`
	Size          int64         `json:"size"`
	NeedsApproval bool          `json:"needsApproval"`
	Changes       updateChanges `json:"changes"`
	Entry         ListEntry     `json:"entry"`
}

func pendingChanges(pending *state.PendingUpdate) updateChanges {
	if pending == nil {
		return updateChanges{NeedsApproval: true}
	}

	var changes updateChanges

	if len(pending.Changes) == 0 || json.Unmarshal(pending.Changes, &changes) != nil {
		return updateChanges{NeedsApproval: true}
	}

	return changes
}

// updateChangesFor compares an installed plugin with a staged update. A nil origin means the plugin did not come from
// a repository. When both sides come from the same repository key and author, changed files alone do not need a
// review: the user already trusted that author, and the review stays for what widens the plugin's reach.
func updateChangesFor(
	oldDir string,
	oldManifest *manifest.Manifest,
	oldOrigin *state.PluginOrigin,
	newDir string,
	newManifest *manifest.Manifest,
	newOrigin *state.PluginOrigin,
) (updateChanges, error) {
	changes := updateChanges{}

	if oldManifest == nil || newManifest == nil {
		return changes, errors.New("update manifests are required")
	}

	changes, trusted := declaredChanges(oldManifest, oldOrigin, newManifest, newOrigin)

	if newManifest.Backend.Kind == manifest.BackendKindNone {
		return changes, nil
	}

	// A Lua plugin without exec: cannot start a program, so only its backend/ files matter. A removal script is a
	// program that root runs at the delete, and it can read any file of the plugin, so such a plugin is not narrow.
	narrow := oldManifest.Backend.Runtime == manifest.BackendRuntimeEmbeddedLua &&
		newManifest.Backend.Runtime == manifest.BackendRuntimeEmbeddedLua &&
		!hasExecCapability(oldManifest.Capabilities) && !hasExecCapability(newManifest.Capabilities) &&
		oldManifest.Backend.RemoveCommand == "" && newManifest.Backend.RemoveCommand == ""

	oldBackend, err := hashPluginFiles(oldDir, func(path string) bool { return strings.HasPrefix(path, "backend/") })
	if err != nil {
		return changes, err
	}

	newBackend, err := hashPluginFiles(newDir, func(path string) bool { return strings.HasPrefix(path, "backend/") })
	if err != nil {
		return changes, err
	}

	changes.BackendFiles = oldBackend != newBackend

	if !narrow {
		oldOther, err := hashPluginFiles(oldDir, func(path string) bool {
			return path != "manifest.json" && path != "mndw.lock.json" && !strings.HasPrefix(path, "backend/")
		})
		if err != nil {
			return changes, err
		}

		newOther, err := hashPluginFiles(newDir, func(path string) bool {
			return path != "manifest.json" && path != "mndw.lock.json" && !strings.HasPrefix(path, "backend/")
		})
		if err != nil {
			return changes, err
		}

		changes.OtherFiles = oldOther != newOther
	}

	if !trusted {
		changes.NeedsApproval = changes.NeedsApproval || changes.BackendFiles || changes.OtherFiles
	}

	return changes, nil
}

// declaredChanges applies the manifest and origin part of the update review rule. File hashes are added by
// updateChangesFor; repositoryUpdate uses this same result without downloading files.
func declaredChanges(
	oldManifest *manifest.Manifest,
	oldOrigin *state.PluginOrigin,
	newManifest *manifest.Manifest,
	newOrigin *state.PluginOrigin,
) (updateChanges, bool) {
	changes := updateChanges{}
	trusted := false

	switch {
	case oldOrigin == nil && newOrigin == nil:
	case oldOrigin == nil || newOrigin == nil || oldOrigin.KeyID != newOrigin.KeyID:
		changes.SourceChanged = true
	case oldOrigin.AuthorID != newOrigin.AuthorID:
		changes.AuthorChanged = true
	default:
		trusted = true
	}

	changes.AddedCapabilities, changes.RemovedCapabilities = compareCapabilities(oldManifest.Capabilities, newManifest.Capabilities)

	if newManifest.Backend.Kind != manifest.BackendKindNone {
		changes.BackendSettings = compareBackendSettings(oldManifest.Backend, newManifest.Backend)
	}

	changes.HistoryChanged, changes.HistoryReset = compareHistory(oldManifest, newManifest)

	changes.NeedsApproval = len(changes.reviewReasons()) > 0

	return changes, trusted
}

// reviewReason is a word a list entry uses to say why an update needs a review.
type reviewReason string

const (
	reviewReasonCapabilities reviewReason = "capabilities"
	reviewReasonBackend      reviewReason = "backend"
	reviewReasonAuthor       reviewReason = "author"
	reviewReasonSource       reviewReason = "source"
)

// reviewReasons is the one rule for what the declared manifest and origin ask a review for. declaredChanges sets
// NeedsApproval from it, so the list's reasons and its boolean cannot disagree. updateChangesFor can still ask for a
// review because of changed files alone, which has no word here.
func (c updateChanges) reviewReasons() []reviewReason {
	var reasons []reviewReason

	if len(c.AddedCapabilities) > 0 {
		reasons = append(reasons, reviewReasonCapabilities)
	}

	if len(c.BackendSettings) > 0 {
		reasons = append(reasons, reviewReasonBackend)
	}

	if c.AuthorChanged {
		reasons = append(reasons, reviewReasonAuthor)
	}

	if c.SourceChanged {
		reasons = append(reasons, reviewReasonSource)
	}

	return reasons
}

func hasExecCapability(capabilities []string) bool {
	for _, capability := range capabilities {
		if strings.HasPrefix(capability, "exec:") {
			return true
		}
	}

	return false
}

func compareCapabilities(oldCapabilities, newCapabilities []string) ([]string, []string) {
	oldSet := make(map[string]struct{}, len(oldCapabilities))
	newSet := make(map[string]struct{}, len(newCapabilities))

	for _, capability := range oldCapabilities {
		oldSet[capability] = struct{}{}
	}

	for _, capability := range newCapabilities {
		newSet[capability] = struct{}{}
	}

	added := make([]string, 0)
	removed := make([]string, 0)

	for capability := range newSet {
		if _, ok := oldSet[capability]; !ok {
			added = append(added, capability)
		}
	}

	for capability := range oldSet {
		if _, ok := newSet[capability]; !ok {
			removed = append(removed, capability)
		}
	}

	slices.Sort(added)
	slices.Sort(removed)

	return added, removed
}

// compareHistory compares the validated declarations by series id, so a different order is no change. changed: the
// update declares other series. reset: recorded data becomes unreadable or goes, because a series the installed
// version declares is gone (a renamed one counts) or differs in anything but maxKeys, which loses nothing. An added
// series loses nothing.
func compareHistory(oldManifest, newManifest *manifest.Manifest) (changed, reset bool) {
	oldSeries := oldManifest.History.Series
	newSeries := newManifest.History.Series
	newByID := make(map[string]int, len(newSeries))

	for index, series := range newSeries {
		newByID[series.ID] = index
	}

	changed = len(oldSeries) != len(newSeries)

	for _, before := range oldSeries {
		index, kept := newByID[before.ID]

		if !kept {
			return true, true
		}

		after := newSeries[index]

		if reflect.DeepEqual(before, after) {
			continue
		}

		changed = true
		before.MaxKeys = 0
		after.MaxKeys = 0

		if !reflect.DeepEqual(before, after) {
			reset = true
		}
	}

	return changed, reset
}

func compareBackendSettings(oldBackend, newBackend manifest.Backend) []string {
	changed := make([]string, 0)
	addIf := func(name string, differs bool) {
		if differs {
			changed = append(changed, name)
		}
	}

	addIf("kind", oldBackend.Kind != newBackend.Kind)
	addIf("runtime", oldBackend.Runtime != newBackend.Runtime)
	addIf("protocolVersion", oldBackend.ProtocolVersion != newBackend.ProtocolVersion)
	addIf("command", oldBackend.Command != newBackend.Command)
	// Dropping the script gives the plugin less to run, so only a new or different one asks for approval.
	addIf("removeCommand", newBackend.RemoveCommand != "" && oldBackend.RemoveCommand != newBackend.RemoveCommand)
	addIf("args", !slices.Equal(oldBackend.Args, newBackend.Args))
	addIf("packages", !sameStringSet(oldBackend.Packages, newBackend.Packages))
	addIf("hostServices", !maps.Equal(oldBackend.HostServices, newBackend.HostServices))
	addIf("routes", routeApprovalSettingsChanged(oldBackend.Routes, newBackend.Routes))

	return changed
}

func routeApprovalSettingsChanged(oldRoutes, newRoutes []manifest.BackendRoute) bool {
	oldByID := make(map[string]manifest.BackendRoute, len(oldRoutes))
	newByID := make(map[string]manifest.BackendRoute, len(newRoutes))

	for _, route := range oldRoutes {
		oldByID[route.ID] = route
	}

	for _, route := range newRoutes {
		newByID[route.ID] = route
	}

	for id, oldRoute := range oldByID {
		newRoute, exists := newByID[id]

		if !exists {
			if oldRoute.Command != "" || oldRoute.Access == manifest.BackendAccessPublic {
				return true
			}

			continue
		}

		if oldRoute.Command != newRoute.Command {
			return true
		}

		if oldRoute.Access == manifest.BackendAccessPublic || newRoute.Access == manifest.BackendAccessPublic {
			if oldRoute.Access != newRoute.Access || oldRoute.ID != newRoute.ID || oldRoute.Path != newRoute.Path ||
				oldRoute.Method != newRoute.Method || oldRoute.Transport != newRoute.Transport ||
				!slices.Equal(oldRoute.Protocols, newRoute.Protocols) {
				return true
			}
		}
	}

	for id, route := range newByID {
		if _, exists := oldByID[id]; !exists {
			if route.Command != "" || route.Access == manifest.BackendAccessPublic {
				return true
			}
		}
	}

	return false
}

func sameStringSet(left, right []string) bool {
	if len(left) != len(right) {
		leftSet := make(map[string]struct{}, len(left))
		rightSet := make(map[string]struct{}, len(right))

		for _, value := range left {
			leftSet[value] = struct{}{}
		}

		for _, value := range right {
			rightSet[value] = struct{}{}
		}

		if len(leftSet) != len(rightSet) {
			return false
		}

		for value := range leftSet {
			if _, exists := rightSet[value]; !exists {
				return false
			}
		}

		return true
	}

	leftCopy := slices.Clone(left)
	rightCopy := slices.Clone(right)

	slices.Sort(leftCopy)
	slices.Sort(rightCopy)

	return slices.Equal(leftCopy, rightCopy)
}

func hashPluginFiles(root string, include func(string) bool) (string, error) {
	paths := make([]string, 0)
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() {
			return nil
		}

		info, err := entry.Info()
		if err != nil {
			return err
		}

		if !info.Mode().IsRegular() {
			return nil
		}

		relative, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}

		relative = filepath.ToSlash(relative)

		if include(relative) {
			paths = append(paths, relative)
		}

		return nil
	})
	if err != nil {
		return "", err
	}

	slices.Sort(paths)

	hash := sha256.New()

	for _, relative := range paths {
		contents, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(relative)))
		if err != nil {
			return "", err
		}

		_, _ = hash.Write([]byte(relative))
		_, _ = hash.Write([]byte{0})
		_, _ = hash.Write(contents)
		_, _ = hash.Write([]byte{0})
	}

	return hex.EncodeToString(hash.Sum(nil)), nil
}

func validateDeclaredBackendFiles(dir string, m *manifest.Manifest) *httpx.APIError {
	if m == nil || m.Backend.Kind == manifest.BackendKindNone {
		return nil
	}

	for _, declared := range declaredBackendFiles(m) {
		path, err := safeJoin(dir, declared.path)
		if err != nil {
			return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "declared backend file path is invalid: "+declared.name)
		}

		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() {
			return httpx.NewError(http.StatusBadRequest, httpx.CodeManifestInvalid, "declared backend file missing or unreadable: "+declared.name)
		}
	}

	return nil
}

type declaredBackendFile struct {
	path string
	name string
}

func declaredBackendFiles(m *manifest.Manifest) []declaredBackendFile {
	commands := backendCommands(m)
	files := make([]declaredBackendFile, 0, len(commands))

	for _, command := range commands {
		files = append(files, declaredBackendFile{path: command, name: command})
	}

	for _, capability := range m.Capabilities {
		list, isExec := strings.CutPrefix(capability, "exec:")

		if !isExec {
			continue
		}

		for _, name := range strings.Split(list, ",") {
			if own, ok := strings.CutPrefix(name, "./"); ok {
				files = append(files, declaredBackendFile{path: "backend/" + own, name: name})
			}
		}
	}

	return files
}
