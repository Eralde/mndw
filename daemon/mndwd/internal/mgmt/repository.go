package mgmt

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"mndwd/internal/httpx"
	"mndwd/internal/pluginrepo"
	"mndwd/internal/state"
)

const repositorySettingsBodyLimit = 4096

// RepositoryService is the D1 repository store and bounded network client used by management routes.
type RepositoryService interface {
	Refresh(context.Context, pluginrepo.Repo) pluginrepo.Status
	Status() pluginrepo.Status
	Snapshot() (*pluginrepo.Index, pluginrepo.Status)
	Download(context.Context, pluginrepo.Repo, string, string, string) ([]byte, error)
	Forget() error
	ForgetRepo(pluginrepo.Repo) error
}

type repositoryStatusResponse struct {
	Address   *string           `json:"address"`
	KeyID     *string           `json:"keyId"`
	IsDefault bool              `json:"isDefault"`
	CheckedAt *time.Time        `json:"checkedAt"`
	ExpiresAt *time.Time        `json:"expiresAt"`
	Result    pluginrepo.Result `json:"result"`
	Stale     bool              `json:"stale"`
}

type repositorySettingsRequest struct {
	Address    json.RawMessage `json:"address"`
	PublicKey  json.RawMessage `json:"publicKey"`
	UseDefault json.RawMessage `json:"useDefault"`
}

type repositoryInstallRequest struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

func (h *pluginsAPI) handleRepositoryStatus(w http.ResponseWriter, _ *http.Request) {
	var repo pluginrepo.Repo
	var isDefault bool
	var status pluginrepo.Status

	func() {
		h.repositoryMu.Lock()

		defer h.repositoryMu.Unlock()

		repo, isDefault = h.activeRepository()
		status = h.repositoryServiceStatus(repo)
	}()

	httpx.WriteJSON(w, h.logger, http.StatusOK, h.repositoryStatus(repo, isDefault, status))
}

func (h *pluginsAPI) handleRepositorySettings(w http.ResponseWriter, r *http.Request) {
	if !httpx.RequireCSRF(w, h.logger, r) {
		return
	}

	var incoming repositorySettingsRequest

	if !h.decodeRepositoryJSON(w, r, &incoming) {
		return
	}

	var next *state.RepositorySettings

	if len(incoming.UseDefault) > 0 {
		var useDefault bool

		if json.Unmarshal(incoming.UseDefault, &useDefault) != nil || !useDefault || len(incoming.Address) > 0 || len(incoming.PublicKey) > 0 {
			h.repositoryBadRequest(w, "useDefault")

			return
		}
	} else {
		var address string

		if len(incoming.Address) == 0 || json.Unmarshal(incoming.Address, &address) != nil || !validRepositoryAddress(address) {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest,
				"repository address must be an http or https base address ending in /").WithDetail("address"))

			return
		}

		var publicKey string

		if len(incoming.PublicKey) > 0 {
			if json.Unmarshal(incoming.PublicKey, &publicKey) != nil {
				httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest,
					"repository publicKey must be a parseable usign public key").WithDetail("publicKey"))

				return
			}

			if _, err := pluginrepo.PublicKeyID(publicKey); err != nil {
				httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest,
					"repository publicKey must be a parseable usign public key").WithDetail("publicKey"))

				return
			}
		} else if len(h.repositoryDefault.Keys) == 0 {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest,
				"a public key is required because this device has no default repository key").WithDetail("publicKey"))

			return
		}

		next = &state.RepositorySettings{URL: address, PublicKey: publicKey}
	}

	h.repositoryMu.Lock()

	defer h.repositoryMu.Unlock()

	oldRepo, _ := h.activeRepository()
	nextRepo, _ := ResolveRepository(next, h.repositoryDefault)

	if err := h.store.Mutate(func(st *state.State) error {
		st.Settings.Repository = next

		return nil
	}); err != nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusInternalServerError, httpx.CodeInternal,
			"could not save repository settings"))

		return
	}

	if !sameRepository(oldRepo, nextRepo) {
		h.repositoryGeneration++

		if h.repository != nil {
			if err := h.repository.Forget(); err != nil {
				h.logger.Warn("could not clear the previous repository catalog after saving settings", "error", err)
			}
		}
	}

	repo, isDefault := h.activeRepository()
	status := h.repositoryServiceStatus(repo)

	httpx.WriteJSON(w, h.logger, http.StatusOK, h.repositoryStatus(repo, isDefault, status))
}

func (h *pluginsAPI) handleRepositoryRefresh(w http.ResponseWriter, r *http.Request) {
	if !httpx.RequireCSRF(w, h.logger, r) {
		return
	}

	var repo pluginrepo.Repo
	var isDefault bool
	var service RepositoryService
	var generation uint64

	func() {
		h.repositoryMu.Lock()

		defer h.repositoryMu.Unlock()

		repo, isDefault = h.activeRepository()
		service = h.repository
		generation = h.repositoryGeneration
	}()

	status := repositoryStatusWithoutService(repo)

	if service != nil {
		status = service.Refresh(r.Context(), repo)

		func() {
			h.repositoryMu.Lock()

			defer h.repositoryMu.Unlock()

			if generation != h.repositoryGeneration {
				if err := service.ForgetRepo(repo); err != nil {
					h.logger.Warn("could not clear stale repository refresh after settings changed", "error", err)
				}

				repo, isDefault = h.activeRepository()
				status = service.Status()
			}
		}()
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, h.repositoryStatus(repo, isDefault, status))
}

func (h *pluginsAPI) handleRepositoryCatalog(w http.ResponseWriter, _ *http.Request) {
	var repo pluginrepo.Repo
	var index *pluginrepo.Index
	var status pluginrepo.Status

	func() {
		h.repositoryMu.Lock()

		defer h.repositoryMu.Unlock()

		repo, _ = h.activeRepository()

		if h.repository != nil {
			index, status = h.repository.Snapshot()
		} else {
			status = repositoryStatusWithoutService(repo)
		}
	}()

	catalog, apiErr := h.buildRepositoryCatalog(index, status, repo)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	httpx.WriteJSON(w, h.logger, http.StatusOK, catalog)
}

func (h *pluginsAPI) handleRepositoryInstall(w http.ResponseWriter, r *http.Request) {
	if !httpx.RequireCSRF(w, h.logger, r) {
		return
	}

	var request repositoryInstallRequest

	if !h.decodeRepositoryJSON(w, r, &request) {
		return
	}

	if strings.TrimSpace(request.Name) == "" || strings.TrimSpace(request.Version) == "" {
		h.repositoryBadRequest(w, "request body must contain name and version")

		return
	}

	var repo pluginrepo.Repo
	var service RepositoryService
	var index *pluginrepo.Index
	var status pluginrepo.Status
	var generation uint64

	func() {
		h.repositoryMu.Lock()

		defer h.repositoryMu.Unlock()

		repo, _ = h.activeRepository()
		service = h.repository
		generation = h.repositoryGeneration
		status = repositoryStatusWithoutService(repo)

		if service != nil {
			index, status = service.Snapshot()
		}
	}()

	if !repositoryConfigured(repo) {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusConflict, httpx.CodeRepositoryNotConfigured,
			"plugin repository is not configured"))

		return
	}

	if service == nil {
		h.repositoryUnavailable(w, pluginrepo.ResultInvalid)

		return
	}

	if index == nil {
		h.repositoryUnavailable(w, status.Result)

		return
	}

	catalog, apiErr := h.buildRepositoryCatalog(index, status, repo)

	if apiErr != nil {
		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	var offered *repositoryCatalogEntry

	for i := range catalog.Plugins {
		if catalog.Plugins[i].Name == request.Name {
			offered = &catalog.Plugins[i]

			break
		}
	}

	if offered == nil || offered.Version != request.Version {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusNotFound, httpx.CodeRepositoryVersionNotFound,
			"requested repository version is not the current offer"))

		return
	}

	if offered.InstallState == "builtin" {
		apiErr = h.ensureNameFree(request.Name)

		if apiErr == nil {
			apiErr = httpx.NewError(http.StatusConflict, httpx.CodeConflict, "a builtin plugin with this name exists")
		}

		httpx.WriteError(w, h.logger, apiErr)

		return
	}

	if offered.Compatibility == "needs-newer-mndw" || offered.Compatibility == "no-archive-for-this-device" || offered.Archive == nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusUnprocessableEntity, httpx.CodeRepositoryIncompatible,
			"repository version is not installable on this device"))

		return
	}

	indexPlugin, version := findRepositoryVersion(index, request.Name, request.Version)

	if indexPlugin == nil || version == nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusNotFound, httpx.CodeRepositoryVersionNotFound,
			"requested repository version is not in the stored index"))

		return
	}

	data, downloadErr := service.Download(r.Context(), repo, request.Name, request.Version, h.repositoryTarget)

	if downloadErr != nil {
		if errors.Is(downloadErr, pluginrepo.ErrArchiveMismatch) {
			httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadGateway, httpx.CodeRepositoryArchiveMismatch,
				"downloaded archive differs from the signed repository index"))

			return
		}

		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadGateway, httpx.CodeRepositoryDownloadFailed,
			"could not download repository archive"))

		return
	}

	if err := pluginrepo.CheckArchive(data, *version, request.Name, request.Version); err != nil {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadGateway, httpx.CodeRepositoryArchiveMismatch,
			"downloaded archive differs from the signed repository index"))

		return
	}

	if status.KeyID == "" {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadGateway, httpx.CodeRepositoryArchiveMismatch,
			"verified repository index has no signing key id"))

		return
	}

	archive := offered.Archive
	digest := sha256.Sum256(data)
	digestText := hex.EncodeToString(digest[:])

	if digestText != archive.SHA256 {
		httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadGateway, httpx.CodeRepositoryArchiveMismatch,
			"downloaded archive differs from the signed repository index"))

		return
	}

	origin := &state.PluginOrigin{
		KeyID:      status.KeyID,
		AuthorID:   indexPlugin.Author.ID,
		AuthorName: capAuthorName(indexPlugin.Author.Name),
		SHA256:     archive.SHA256,
	}
	var settingsCurrent bool

	func() {
		h.repositoryMu.Lock()

		defer h.repositoryMu.Unlock()

		settingsCurrent = generation == h.repositoryGeneration
	}()

	if !settingsCurrent {
		h.repositoryUnavailable(w, pluginrepo.ResultNever)

		return
	}

	h.install(w, data, installOrigin{source: state.SourceRegistry, origin: origin})
}

// capAuthorName cuts a display name from the index to what the state accepts: the index does not bound it, and a
// long name must not make the install fail.
func capAuthorName(name string) string {
	runes := []rune(name)

	if len(runes) <= state.MaxAuthorNameRunes {
		return name
	}

	return string(runes[:state.MaxAuthorNameRunes])
}

func (h *pluginsAPI) activeRepository() (pluginrepo.Repo, bool) {
	return ResolveRepository(h.store.Snapshot().Settings.Repository, h.repositoryDefault)
}

// ResolveRepository applies saved settings to the compiled repository defaults.
func ResolveRepository(settings *state.RepositorySettings, defaultRepo pluginrepo.Repo) (pluginrepo.Repo, bool) {
	repo := pluginrepo.Repo{URL: defaultRepo.URL, Keys: append([]string(nil), defaultRepo.Keys...)}

	if settings == nil {
		return repo, true
	}

	repo.URL = settings.URL

	if settings.PublicKey != "" {
		repo.Keys = []string{settings.PublicKey}
	}

	return repo, false
}

func (h *pluginsAPI) repositoryStatus(repo pluginrepo.Repo, isDefault bool, status pluginrepo.Status) repositoryStatusResponse {
	result := status.Result

	if result == "" {
		result = pluginrepo.ResultNever
	}

	address := repo.URL
	var addressPtr *string

	if address != "" {
		addressPtr = &address
	}

	var keyID *string

	if status.KeyID != "" {
		value := status.KeyID
		keyID = &value
	}

	if !repositoryConfigured(repo) {
		result = pluginrepo.ResultNotConfigured
		keyID = nil
	}

	return repositoryStatusResponse{
		Address: addressPtr, KeyID: keyID, IsDefault: isDefault, CheckedAt: repositoryWireTime(status.CheckedAt),
		ExpiresAt: repositoryWireTime(status.ExpiresAt), Result: result, Stale: status.Stale,
	}
}

func (h *pluginsAPI) repositoryServiceStatus(repo pluginrepo.Repo) pluginrepo.Status {
	if h.repository == nil {
		return repositoryStatusWithoutService(repo)
	}

	return h.repository.Status()
}

func repositoryStatusWithoutService(repo pluginrepo.Repo) pluginrepo.Status {
	result := pluginrepo.ResultInvalid

	if !repositoryConfigured(repo) {
		result = pluginrepo.ResultNotConfigured
	}

	return pluginrepo.Status{Result: result}
}

func repositoryWireTime(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}

	wireTime := value.UTC().Truncate(time.Second)

	return &wireTime
}

func (h *pluginsAPI) decodeRepositoryJSON(w http.ResponseWriter, r *http.Request, destination any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, repositorySettingsBodyLimit)

	defer func() { _ = r.Body.Close() }()

	decoder := json.NewDecoder(r.Body)

	decoder.DisallowUnknownFields()

	if err := decoder.Decode(destination); err != nil {
		h.repositoryBadRequest(w, "request body must be valid JSON")

		return false
	}

	var trailing any

	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		h.repositoryBadRequest(w, "request body must contain one JSON value")

		return false
	}

	return true
}

func (h *pluginsAPI) repositoryBadRequest(w http.ResponseWriter, detail string) {
	httpx.WriteError(w, h.logger, httpx.NewError(http.StatusBadRequest, httpx.CodeBadRequest,
		"invalid repository request").WithDetail(detail))
}

func (h *pluginsAPI) repositoryUnavailable(w http.ResponseWriter, result pluginrepo.Result) {
	if result == "" {
		result = pluginrepo.ResultNever
	}

	httpx.WriteError(w, h.logger, httpx.NewError(http.StatusServiceUnavailable, httpx.CodeRepositoryUnavailable,
		"no verified repository index is stored").WithDetail(string(result)))
}

func repositoryConfigured(repo pluginrepo.Repo) bool {
	return repo.URL != "" && len(repo.Keys) > 0
}

func sameRepository(left, right pluginrepo.Repo) bool {
	if left.URL != right.URL || len(left.Keys) != len(right.Keys) {
		return false
	}

	used := make([]bool, len(right.Keys))

	for _, key := range left.Keys {
		found := false

		for i, other := range right.Keys {
			if !used[i] && key == other {
				used[i] = true
				found = true

				break
			}
		}

		if !found {
			return false
		}
	}

	return true
}

func validRepositoryAddress(address string) bool {
	parsed, err := url.Parse(address)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Opaque != "" {
		return false
	}

	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}

	return strings.HasSuffix(address, "/") && !strings.ContainsAny(address, "?#")
}
