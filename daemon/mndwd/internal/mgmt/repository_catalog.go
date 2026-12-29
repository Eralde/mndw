package mgmt

import (
	"cmp"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/manifest"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

var repositorySemverPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)

type repositoryCatalogResponse struct {
	CheckedAt *time.Time               `json:"checkedAt"`
	ExpiresAt *time.Time               `json:"expiresAt"`
	Stale     bool                     `json:"stale"`
	Result    pluginrepo.Result        `json:"result"`
	Plugins   []repositoryCatalogEntry `json:"plugins"`
}

type repositoryCatalogEntry struct {
	Name             string                            `json:"name"`
	Author           pluginrepo.Author                 `json:"author"`
	Source           string                            `json:"source"`
	License          string                            `json:"license"`
	Version          string                            `json:"version"`
	Mndw             string                            `json:"mndw"`
	Texts            map[string]pluginrepo.VersionText `json:"texts"`
	Archive          *repositoryCatalogArchive         `json:"archive"`
	Compatibility    string                            `json:"compatibility"`
	InstallState     string                            `json:"installState"`
	InstalledVersion *string                           `json:"installedVersion"`
	UpdateAvailable  bool                              `json:"updateAvailable"`
	// Levels lists each mndw level that has an installable version of the plugin for this device, oldest first.
	Levels []string `json:"levels"`
}

type repositoryCatalogArchive struct {
	Target string `json:"target"`
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type repositoryCandidate struct {
	plugin        *pluginrepo.Plugin
	version       *pluginrepo.Version
	compatibility string
	compatRank    int
	archive       *repositoryCatalogArchive
}

func (h *pluginsAPI) buildRepositoryCatalog(index *pluginrepo.Index, status pluginrepo.Status, repo pluginrepo.Repo) (repositoryCatalogResponse, *httpx.APIError) {
	result := status.Result

	if result == "" {
		result = pluginrepo.ResultNever
	}

	if !repositoryConfigured(repo) {
		result = pluginrepo.ResultNotConfigured
	}

	response := repositoryCatalogResponse{
		CheckedAt: repositoryWireTime(status.CheckedAt),
		ExpiresAt: repositoryWireTime(status.ExpiresAt),
		Stale:     status.Stale,
		Result:    result,
		Plugins:   []repositoryCatalogEntry{},
	}

	if index == nil {
		return response, nil
	}

	builtinPlugins, err := h.pluginSource.ListBuiltins()
	if err != nil {
		return repositoryCatalogResponse{}, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
			"cannot read builtin plugins dir")
	}

	builtins := make(map[string]struct{}, len(builtinPlugins))

	for _, plugin := range builtinPlugins {
		builtins[plugin.Name] = struct{}{}
	}

	snapshot := h.store.Snapshot()
	activeKeyIDs := make(map[string]struct{}, len(repo.Keys))

	for _, key := range repo.Keys {
		if id, keyErr := pluginrepo.PublicKeyID(key); keyErr == nil {
			activeKeyIDs[id] = struct{}{}
		}
	}

	deviceLevel, deviceLevelOK := pluginrepo.CompatibilityLevel(h.daemonVersion)

	for pluginIndex := range index.Plugins {
		catalogPlugin := &index.Plugins[pluginIndex]
		installState, installedVersion := catalogInstallState(snapshot.Plugins[catalogPlugin.Name], catalogPlugin.Name, builtins, activeKeyIDs)
		candidates := h.repositoryCandidates(catalogPlugin, installedVersion, deviceLevel, deviceLevelOK)

		if len(candidates) == 0 {
			continue
		}

		chosen := candidates[0]
		updateAvailable := false

		// A first install that still waits for the confirmation cannot be updated: the name is taken until the person
		// approves or denies it, and an install of the same name would be refused as a duplicate.
		waiting := snapshot.Plugins[catalogPlugin.Name] != nil && snapshot.Plugins[catalogPlugin.Name].Approval != state.ApprovalApproved

		if installState == "installed" && !waiting && installedSemver(installedVersion) {
			updateAvailable = compareSemver(chosen.version.Version, *installedVersion) > 0
		}

		response.Plugins = append(response.Plugins, repositoryCatalogEntry{
			Name: catalogPlugin.Name, Author: catalogPlugin.Author, Source: catalogPlugin.Source, License: catalogPlugin.License,
			Version: chosen.version.Version, Mndw: chosen.version.Mndw, Texts: chosen.version.Texts, Archive: chosen.archive,
			Compatibility: chosen.compatibility, InstallState: installState, InstalledVersion: installedVersion,
			UpdateAvailable: updateAvailable, Levels: candidateLevels(candidates),
		})
	}

	return response, nil
}

// repositoryCandidates lists the offerable versions of one index plugin, best first: compatible with this device's
// level before older levels before newer ones, then the highest version. Yanked versions and versions below an
// installed semantic version are left out. The catalog and the installed list both resolve their offer through it.
func (h *pluginsAPI) repositoryCandidates(
	plugin *pluginrepo.Plugin,
	installedVersion *string,
	deviceLevel string,
	deviceLevelOK bool,
) []repositoryCandidate {
	filterInstalledVersions := installedSemver(installedVersion)
	candidates := make([]repositoryCandidate, 0, len(plugin.Versions))

	for versionIndex := range plugin.Versions {
		version := &plugin.Versions[versionIndex]

		if version.Yanked != nil {
			continue
		}

		if filterInstalledVersions && compareSemver(version.Version, *installedVersion) < 0 {
			continue
		}

		compatibility, rank := h.repositoryCompatibility(version, deviceLevel, deviceLevelOK)
		archive := repositoryArchiveForTarget(version.Archives, h.repositoryTarget)

		if archive == nil {
			compatibility = "no-archive-for-this-device"
			rank = 3
		}

		candidates = append(candidates, repositoryCandidate{
			plugin: plugin, version: version, compatibility: compatibility, compatRank: rank, archive: archive,
		})
	}

	slices.SortFunc(candidates, func(left, right repositoryCandidate) int {
		if left.compatRank != right.compatRank {
			return cmp.Compare(left.compatRank, right.compatRank)
		}

		return -compareSemver(left.version.Version, right.version.Version)
	})

	return candidates
}

func installedSemver(installedVersion *string) bool {
	return installedVersion != nil && repositorySemverPattern.MatchString(*installedVersion)
}

// candidateLevels returns each mndw level once, oldest first, for the candidates that have an archive for this
// device. A device on an older mndw can tell from it which plugins have no version for the level it will update to.
func candidateLevels(candidates []repositoryCandidate) []string {
	levels := make([]string, 0, len(candidates))

	for _, candidate := range candidates {
		if candidate.archive == nil {
			continue
		}

		level, ok := pluginrepo.CompatibilityLevel(candidate.version.Mndw)

		if !ok || slices.Contains(levels, level) {
			continue
		}

		levels = append(levels, level)
	}

	slices.SortFunc(levels, compareLevel)

	return levels
}

func catalogInstallState(installed *state.Plugin, name string, builtins, activeKeyIDs map[string]struct{}) (string, *string) {
	if _, exists := builtins[name]; exists || (installed != nil && installed.Source == state.SourceBuiltin) {
		return "builtin", nil
	}

	if installed == nil {
		return "not-installed", nil
	}

	installedVersion := installedRecordVersion(installed)

	if installed.Source == state.SourceRegistry {
		if installed.Origin != nil {
			if _, ok := activeKeyIDs[installed.Origin.KeyID]; ok {
				return "installed", installedVersion
			}
		}

		return "other-repository", installedVersion
	}

	return "installed-from-file", installedVersion
}

// installedRecordVersion is the version of an installed record: the stored field, or the manifest's for records
// written before the field existed.
func installedRecordVersion(installed *state.Plugin) *string {
	version := installed.Version

	if version == "" {
		if parsed, err := manifest.Validate(installed.Manifest); err == nil {
			version = parsed.Version
		}
	}

	if version == "" {
		return nil
	}

	return &version
}

func (h *pluginsAPI) repositoryCompatibility(version *pluginrepo.Version, deviceLevel string, deviceLevelOK bool) (string, int) {
	if _, err := manifest.Validate(version.Manifest); err != nil {
		return "needs-newer-mndw", 2
	}

	if h.daemonVersion == "dev" {
		return "ok", 0
	}

	versionLevel, versionLevelOK := pluginrepo.CompatibilityLevel(version.Mndw)

	if !deviceLevelOK || !versionLevelOK {
		return "needs-newer-mndw", 2
	}

	comparison := compareLevel(versionLevel, deviceLevel)

	if comparison == 0 {
		return "ok", 0
	}

	if comparison < 0 {
		return "built-for-older-mndw", 1
	}

	return "needs-newer-mndw", 2
}

func repositoryArchiveForTarget(archives map[string]pluginrepo.Archive, target string) *repositoryCatalogArchive {
	archive, ok := archives[target]
	archiveTarget := target

	if !ok {
		archive, ok = archives["any"]
		archiveTarget = "any"
	}

	if !ok {
		return nil
	}

	return &repositoryCatalogArchive{Target: archiveTarget, Path: archive.Path, Size: archive.Size, SHA256: archive.SHA256}
}

func findRepositoryVersion(index *pluginrepo.Index, name, versionText string) (*pluginrepo.Plugin, *pluginrepo.Version) {
	for pluginIndex := range index.Plugins {
		plugin := &index.Plugins[pluginIndex]

		if plugin.Name != name {
			continue
		}

		for versionIndex := range plugin.Versions {
			version := &plugin.Versions[versionIndex]

			if version.Version == versionText {
				version.Name = plugin.Name

				return plugin, version
			}
		}

		return nil, nil
	}

	return nil, nil
}

func repositoryTargetForGOARCH(goarch string) string {
	switch goarch {
	case "arm64":
		return "aarch64"
	case "mips":
		return "mips"
	case "mipsle":
		return "mipsel"
	default:
		return goarch
	}
}

func compareLevel(left, right string) int {
	leftParts := strings.Split(left, ".")
	rightParts := strings.Split(right, ".")

	for index := 0; index < max(len(leftParts), len(rightParts)); index++ {
		leftPart, rightPart := "0", "0"

		if index < len(leftParts) {
			leftPart = leftParts[index]
		}

		if index < len(rightParts) {
			rightPart = rightParts[index]
		}

		if comparison := compareNumericString(leftPart, rightPart); comparison != 0 {
			return comparison
		}
	}

	return 0
}

func compareSemver(left, right string) int {
	if !repositorySemverPattern.MatchString(left) || !repositorySemverPattern.MatchString(right) {
		return cmp.Compare(left, right)
	}

	leftCore, _, _ := strings.Cut(left, "+")
	rightCore, _, _ := strings.Cut(right, "+")
	leftBase, leftPre, leftHasPre := strings.Cut(leftCore, "-")
	rightBase, rightPre, rightHasPre := strings.Cut(rightCore, "-")
	leftParts := strings.Split(leftBase, ".")
	rightParts := strings.Split(rightBase, ".")

	if len(leftParts) != 3 || len(rightParts) != 3 {
		return cmp.Compare(left, right)
	}

	for index := range 3 {
		if comparison := compareNumericString(leftParts[index], rightParts[index]); comparison != 0 {
			return comparison
		}
	}

	if leftHasPre != rightHasPre {
		if leftHasPre {
			return -1
		}

		return 1
	}

	if !leftHasPre {
		return 0
	}

	leftIdentifiers := strings.Split(leftPre, ".")
	rightIdentifiers := strings.Split(rightPre, ".")

	for index := 0; index < min(len(leftIdentifiers), len(rightIdentifiers)); index++ {
		leftIdentifier, rightIdentifier := leftIdentifiers[index], rightIdentifiers[index]
		leftNumeric, rightNumeric := isNumericIdentifier(leftIdentifier), isNumericIdentifier(rightIdentifier)

		if leftNumeric && rightNumeric {
			if comparison := compareNumericString(leftIdentifier, rightIdentifier); comparison != 0 {
				return comparison
			}

			continue
		}

		if leftNumeric != rightNumeric {
			if leftNumeric {
				return -1
			}

			return 1
		}

		if comparison := cmp.Compare(leftIdentifier, rightIdentifier); comparison != 0 {
			return comparison
		}
	}

	return cmp.Compare(len(leftIdentifiers), len(rightIdentifiers))
}

func compareNumericString(left, right string) int {
	left = strings.TrimLeft(left, "0")
	right = strings.TrimLeft(right, "0")

	if left == "" {
		left = "0"
	}

	if right == "" {
		right = "0"
	}

	if len(left) != len(right) {
		return cmp.Compare(len(left), len(right))
	}

	return cmp.Compare(left, right)
}

func isNumericIdentifier(value string) bool {
	if value == "" {
		return false
	}

	for _, char := range value {
		if char < '0' || char > '9' {
			return false
		}
	}

	return true
}
