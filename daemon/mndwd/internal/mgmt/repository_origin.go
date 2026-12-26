package mgmt

import (
	"crypto/sha256"
	"encoding/hex"

	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

func (h *pluginsAPI) recognizeRepositoryArchive(name, version string, data []byte) installOrigin {
	upload := installOrigin{source: state.SourceUpload}

	h.repositoryMu.Lock()

	repo, _ := h.activeRepository()
	var index *pluginrepo.Index
	var status pluginrepo.Status

	if h.repository != nil {
		index, status = h.repository.Snapshot()
	}

	h.repositoryMu.Unlock()

	if index == nil || !repositoryKeyIsActive(repo, status.KeyID) {
		return upload
	}

	digest := sha256.Sum256(data)
	digestText := hex.EncodeToString(digest[:])

	for _, indexedPlugin := range index.Plugins {
		if indexedPlugin.Name != name {
			continue
		}

		for _, indexedVersion := range indexedPlugin.Versions {
			if indexedVersion.Version != version || indexedVersion.Yanked != nil {
				continue
			}

			archive := repositoryArchiveForTarget(indexedVersion.Archives, h.repositoryTarget)

			if archive == nil {
				continue
			}

			if archive.Size != int64(len(data)) || archive.SHA256 != digestText ||
				pluginrepo.CheckArchive(data, indexedVersion, name, version) != nil {
				continue
			}

			return installOrigin{
				source: state.SourceRegistry,
				origin: &state.PluginOrigin{
					KeyID:      status.KeyID,
					AuthorID:   indexedPlugin.Author.ID,
					AuthorName: capAuthorName(indexedPlugin.Author.Name),
					SHA256:     archive.SHA256,
				},
				recognizedRepositoryArchive: true,
			}
		}
	}

	return upload
}

func repositoryKeyIsActive(repo pluginrepo.Repo, keyID string) bool {
	if keyID == "" {
		return false
	}

	for _, publicKey := range repo.Keys {
		activeKeyID, err := pluginrepo.PublicKeyID(publicKey)

		if err == nil && activeKeyID == keyID {
			return true
		}
	}

	return false
}
