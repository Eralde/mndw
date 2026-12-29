package mgmt

import (
	"mndwd/internal/manifest"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

// repositoryUpdateView is the update the stored repository index offers for an installed plugin.
// ReviewRequired predicts, from the index manifest, whether staging it will ask for a review, and Reasons says why, in
// the words of reviewReasons. Staging decides: the prediction only lets the host group rows and name the reasons
// before anything is downloaded.
type repositoryUpdateView struct {
	Version        string         `json:"version"`
	ReviewRequired bool           `json:"reviewRequired"`
	Reasons        []reviewReason `json:"reasons,omitempty"`
}

// withdrawnView tells that the repository withdrew the installed version, and why.
type withdrawnView struct {
	Reason   string `json:"reason"`
	Security bool   `json:"security"`
}

// repositoryListData is the stored index and what the installed list needs to read it, taken once per list request.
// It never touches the network.
type repositoryListData struct {
	handler       *pluginsAPI
	index         *pluginrepo.Index
	signingKeyID  string
	activeKeyIDs  map[string]struct{}
	builtins      map[string]struct{}
	deviceLevel   string
	deviceLevelOK bool
}

// repositoryListData returns nil when there is no stored index for the active repository.
func (h *pluginsAPI) repositoryListData(builtins map[string]struct{}) *repositoryListData {
	var repo pluginrepo.Repo
	var index *pluginrepo.Index
	var status pluginrepo.Status

	func() {
		h.repositoryMu.Lock()

		defer h.repositoryMu.Unlock()

		repo, _ = h.activeRepository()

		if h.repository != nil {
			index, status = h.repository.Snapshot()
		}
	}()

	if index == nil || !repositoryConfigured(repo) {
		return nil
	}

	data := &repositoryListData{
		handler:      h,
		index:        index,
		signingKeyID: status.KeyID,
		activeKeyIDs: make(map[string]struct{}, len(repo.Keys)),
		builtins:     builtins,
	}

	for _, key := range repo.Keys {
		if id, err := pluginrepo.PublicKeyID(key); err == nil {
			data.activeKeyIDs[id] = struct{}{}
		}
	}

	data.deviceLevel, data.deviceLevelOK = pluginrepo.CompatibilityLevel(h.daemonVersion)

	return data
}

// annotate sets repositoryUpdate and withdrawn on an approved plugin installed from the active repository.
func (d *repositoryListData) annotate(entry *ListEntry, record *state.Plugin) {
	if d == nil || record.Approval != state.ApprovalApproved || record.RemovalPending {
		return
	}

	installState, installedVersion := catalogInstallState(record, record.Name, d.builtins, d.activeKeyIDs)

	if installState != "installed" || installedVersion == nil {
		return
	}

	plugin := d.plugin(record.Name)

	if plugin == nil {
		return
	}

	for versionIndex := range plugin.Versions {
		version := &plugin.Versions[versionIndex]

		if version.Version == *installedVersion && version.Yanked != nil {
			entry.Withdrawn = &withdrawnView{Reason: version.Yanked.Reason, Security: version.Yanked.Security}
		}
	}

	entry.RepositoryUpdate = d.offeredUpdate(record, plugin, *installedVersion)
}

func (d *repositoryListData) plugin(name string) *pluginrepo.Plugin {
	for pluginIndex := range d.index.Plugins {
		if d.index.Plugins[pluginIndex].Name == name {
			return &d.index.Plugins[pluginIndex]
		}
	}

	return nil
}

// offeredUpdate is a newer version built for this mndw level, with an archive for this device.
func (d *repositoryListData) offeredUpdate(record *state.Plugin, plugin *pluginrepo.Plugin, installedVersion string) *repositoryUpdateView {
	if d.signingKeyID == "" || !repositorySemverPattern.MatchString(installedVersion) {
		return nil
	}

	candidates := d.handler.repositoryCandidates(plugin, &installedVersion, d.deviceLevel, d.deviceLevelOK)

	if len(candidates) == 0 {
		return nil
	}

	chosen := candidates[0]

	if chosen.archive == nil || chosen.compatibility != "ok" ||
		compareSemver(chosen.version.Version, installedVersion) <= 0 {
		return nil
	}

	newManifest, err := manifest.Validate(chosen.version.Manifest)

	if err != nil {
		return nil
	}

	view := &repositoryUpdateView{Version: chosen.version.Version}
	view.ReviewRequired, view.Reasons = d.review(record, plugin, newManifest)

	return view
}

// review applies the manifest and origin part of the update review rule to what the index declares. An installed
// manifest that cannot be read asks for a review without a reason; the list skips such a plugin before it gets here.
func (d *repositoryListData) review(record *state.Plugin, plugin *pluginrepo.Plugin, newManifest *manifest.Manifest) (bool, []reviewReason) {
	oldManifest, err := manifest.Validate(record.Manifest)

	if err != nil {
		return true, nil
	}

	newOrigin := &state.PluginOrigin{KeyID: d.signingKeyID, AuthorID: plugin.Author.ID}
	changes, _ := declaredChanges(oldManifest, record.Origin, newManifest, newOrigin)

	return changes.NeedsApproval, changes.reviewReasons()
}
