package pluginrepo

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
)

// Result describes the most recent repository check.
type Result string

const (
	ResultNever             Result = "never"
	ResultOK                Result = "ok"
	ResultNotConfigured     Result = "not-configured"
	ResultUnreachable       Result = "unreachable"
	ResultTLSRootsMissing   Result = "tls-roots-missing"
	ResultClockNotSet       Result = "clock-not-set"
	ResultBadSignature      Result = "bad-signature"
	ResultInvalid           Result = "invalid"
	ResultUnsupportedFormat Result = "unsupported-format"
	ResultOlderThanSeen     Result = "older-than-seen"
)

// Status describes one repository check and the last verified index.
type Status struct {
	Result    Result     `json:"result"`
	CheckedAt *time.Time `json:"checkedAt,omitempty"`
	ExpiresAt *time.Time `json:"expiresAt,omitempty"`
	Stale     bool       `json:"stale"`
	KeyID     string     `json:"keyId,omitempty"`
}

// Repo is an address and the public keys trusted for that repository.
type Repo struct {
	URL  string
	Keys []string
}

// Config contains the repository storage, trust roots, timeout and test transport settings.
type Config struct {
	Dir             string
	RootsFile       string
	ActiveRepo      Repo
	Now             func() time.Time
	ClockFloor      time.Time
	IndexTimeout    time.Duration
	ArchiveTimeout  time.Duration
	MaxArchiveBytes int64
	Transport       http.RoundTripper
	Debugf          func(string, ...any)
}

type refreshFlight struct {
	repoHash string
	done     chan struct{}
	status   Status
}

// Service owns the verified local repository copy and performs bounded fetches.
type Service struct {
	cfg                Config
	store              *diskStore
	mu                 sync.Mutex
	flight             *refreshFlight
	activeRepoHash     string
	lastStatus         Status
	lastStatusRepoHash string
	transport          http.RoundTripper
}

// New opens a repository store and loads any previously verified copy.
func New(config Config) (*Service, error) {
	var activeKeyIDs []string

	if config.ActiveRepo.URL != "" && len(config.ActiveRepo.Keys) > 0 {
		activeKeyIDs = publicKeyIDs(config.ActiveRepo.Keys)
	}

	store, err := openStore(config.Dir, activeKeyIDs...)
	if err != nil {
		return nil, err
	}

	if config.Now == nil {
		config.Now = time.Now
	}

	if config.ClockFloor.IsZero() {
		floor, parseErr := time.Parse(time.RFC3339, defaultClockFloor)

		if parseErr != nil {
			return nil, parseErr
		}

		config.ClockFloor = floor
	}

	if config.IndexTimeout <= 0 {
		config.IndexTimeout = 20 * time.Second
	}

	if config.ArchiveTimeout <= 0 {
		config.ArchiveTimeout = 120 * time.Second
	}

	if config.MaxArchiveBytes <= 0 || config.MaxArchiveBytes > maxContractArchiveBytes {
		config.MaxArchiveBytes = maxContractArchiveBytes
	}

	service := &Service{cfg: config, store: store, transport: config.Transport}

	if config.ActiveRepo.URL != "" && len(config.ActiveRepo.Keys) > 0 {
		service.activeRepoHash = fingerprintRepo(config.ActiveRepo)
	}

	return service, nil
}

// Refresh fetches, verifies and stores the current index. Concurrent identical requests share one fetch.
// D3 calls Forget before refreshing a different repository; without it, the old catalog stays hidden while the new
// repository's check result remains available.
func (s *Service) Refresh(ctx context.Context, repo Repo) Status {
	repoHash := fingerprintRepo(repo)

	for {
		s.mu.Lock()

		if s.flight == nil {
			flight := &refreshFlight{repoHash: repoHash, done: make(chan struct{})}
			s.flight = flight
			s.activeRepoHash = repoHash

			s.mu.Unlock()

			var status Status

			func() {
				defer func() {
					s.mu.Lock()

					if status.Result == "" {
						status = s.statusLocked()
					}

					flight.status = status

					close(flight.done)

					if s.flight == flight {
						s.flight = nil
					}

					s.mu.Unlock()
				}()

				refreshContext, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.cfg.IndexTimeout)

				defer cancel()

				status = s.refresh(refreshContext, repo, repoHash)
			}()

			return status
		}

		flight := s.flight

		if flight.repoHash == repoHash {
			s.mu.Unlock()

			select {
			case <-ctx.Done():
				return s.Status()
			case <-flight.done:
				return flight.status
			}
		}

		done := flight.done

		s.mu.Unlock()

		select {
		case <-ctx.Done():
			return s.Status()
		case <-done:
		}
	}
}

// Status returns the latest in-memory check status without fetching.
func (s *Service) Status() Status {
	s.mu.Lock()

	defer s.mu.Unlock()

	return s.statusLocked()
}

func (s *Service) statusLocked() Status {
	index, _, meta := s.store.snapshot()

	if s.activeRepoHash == "" {
		return Status{Result: ResultNever}
	}

	if meta.RepoHash == s.activeRepoHash {
		if meta.Result == "" {
			meta.Result = ResultNever
		}

		return s.statusFrom(index, meta.Result, meta.CheckedAt, meta.KeyID)
	}

	if s.lastStatusRepoHash == s.activeRepoHash {
		return s.statusFrom(nil, s.lastStatus.Result, s.lastStatus.CheckedAt, "")
	}

	if meta.RepoHash == "" && meta.Result != "" {
		return s.statusFrom(nil, meta.Result, meta.CheckedAt, "")
	}

	return Status{Result: ResultNever}
}

// Snapshot returns the last verified catalog and current check status.
func (s *Service) Snapshot() (*Index, Status) {
	s.mu.Lock()

	defer s.mu.Unlock()

	index, _, meta := s.store.snapshot()

	if s.activeRepoHash == "" {
		return nil, Status{Result: ResultNever}
	}

	if meta.RepoHash == s.activeRepoHash {
		if meta.Result == "" {
			meta.Result = ResultNever
		}

		return index, s.statusFrom(index, meta.Result, meta.CheckedAt, meta.KeyID)
	}

	if s.lastStatusRepoHash == s.activeRepoHash {
		return nil, s.statusFrom(nil, s.lastStatus.Result, s.lastStatus.CheckedAt, "")
	}

	if meta.RepoHash == "" && meta.Result != "" {
		return nil, s.statusFrom(nil, meta.Result, meta.CheckedAt, "")
	}

	return nil, Status{Result: ResultNever}
}

// Forget waits for an in-flight check, removes its catalog and request metadata, and retains replay protection.
func (s *Service) Forget() error {
	return s.forget("")
}

// ForgetRepo removes a catalog only when it still belongs to repo. A stale refresh must not erase a newer catalog.
func (s *Service) ForgetRepo(repo Repo) error {
	return s.forget(fingerprintRepo(repo))
}

func (s *Service) forget(repoHash string) error {
	for {
		s.mu.Lock()

		if s.flight != nil {
			done := s.flight.done

			s.mu.Unlock()
			<-done

			continue
		}

		_, _, meta := s.store.snapshot()

		var err error

		if repoHash == "" || meta.RepoHash == repoHash {
			err = s.store.forget()
		}

		if repoHash == "" || s.activeRepoHash == repoHash {
			s.activeRepoHash = ""
		}

		if repoHash == "" || s.lastStatusRepoHash == repoHash {
			s.lastStatus = Status{Result: ResultNever}
			s.lastStatusRepoHash = ""
		}

		s.mu.Unlock()

		return err
	}
}

// Download fetches a signed version's archive for a target and checks its archive metadata.
func (s *Service) Download(ctx context.Context, repo Repo, name, versionText, target string) ([]byte, error) {
	index, _, meta := s.store.snapshot()

	s.mu.Lock()

	activeRepoHash := s.activeRepoHash

	s.mu.Unlock()

	if index == nil || meta.RepoHash != fingerprintRepo(repo) || meta.RepoHash != activeRepoHash {
		return nil, ErrDownloadFailed
	}

	var version *Version

	for pluginIndex := range index.Plugins {
		plugin := &index.Plugins[pluginIndex]

		if plugin.Name != name {
			continue
		}

		for versionIndex := range plugin.Versions {
			candidate := &plugin.Versions[versionIndex]

			if candidate.Version == versionText {
				version = candidate

				break
			}
		}

		break
	}

	if version == nil || version.Yanked != nil {
		return nil, ErrDownloadFailed
	}

	archive, ok := version.Archives[target]

	if !ok {
		archive, ok = version.Archives["any"]
	}

	if !ok || archive.Size > s.cfg.MaxArchiveBytes {
		return nil, ErrDownloadFailed
	}

	base := repo.URL

	if index.Repository.ArchiveBase != "" {
		base = index.Repository.ArchiveBase
	}

	archiveURL := base + archive.Path
	parsed, err := url.Parse(archiveURL)
	if err != nil || !validRepositoryAddress(repo.URL) {
		return nil, ErrDownloadFailed
	}

	client, result, err := s.client(parsed.String(), s.cfg.ArchiveTimeout)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDownloadFailed, err)
	}

	if result != "" {
		return nil, fmt.Errorf("%w: %s", ErrDownloadFailed, result)
	}

	response, err := getBounded(ctx, client, parsed.String(), "", archive.Size)
	if err != nil || response.status != http.StatusOK {
		return nil, ErrDownloadFailed
	}

	if err := verifyArchiveBytes(response.data, archive); err != nil {
		return nil, ErrArchiveMismatch
	}

	if err := CheckArchive(response.data, *version, version.Name, version.Version); err != nil {
		return nil, err
	}

	return response.data, nil
}

func (s *Service) refresh(ctx context.Context, repo Repo, repoHash string) Status {
	if !validRepositoryAddress(repo.URL) || len(repo.Keys) == 0 {
		return s.finish(ResultNotConfigured)
	}

	for _, key := range repo.Keys {
		if _, err := PublicKeyID(key); err != nil {
			return s.finish(ResultBadSignature)
		}
	}

	client, clientResult, err := s.client(repo.URL, s.cfg.IndexTimeout)
	if err != nil {
		return s.finish(ResultUnreachable)
	}

	if clientResult != "" {
		return s.finish(Result(clientResult))
	}

	_, oldRaw, oldMeta := s.store.snapshot()
	etag := ""

	if len(oldRaw) > 0 && oldMeta.ETagURL == repo.URL && oldMeta.RepoHash == repoHash {
		etag = oldMeta.ETag
	}

	indexResponse, err := getBounded(ctx, client, repo.URL+"index.json", etag, maxIndexBytes)
	if err != nil {
		if certificateTimeError(err, s.cfg.Now(), s.cfg.ClockFloor) {
			return s.finish(ResultClockNotSet)
		}

		if errors.Is(err, errResponseTooLarge) {
			return s.finish(ResultInvalid)
		}

		return s.finish(ResultUnreachable)
	}

	if indexResponse.status == http.StatusNotModified {
		if etag == "" || len(oldRaw) == 0 || oldMeta.ETagURL != repo.URL || oldMeta.RepoHash != repoHash {
			return s.finish(ResultInvalid)
		}

		return s.finishIndex(ResultOK, nil)
	}

	signatureResponse, err := getBounded(ctx, client, repo.URL+"index.json.sig", "", maxSignatureBytes)
	if err != nil {
		if certificateTimeError(err, s.cfg.Now(), s.cfg.ClockFloor) {
			return s.finish(ResultClockNotSet)
		}

		if errors.Is(err, errResponseTooLarge) {
			return s.finish(ResultBadSignature)
		}

		return s.finish(ResultUnreachable)
	}

	_, _, meta := s.store.snapshot()
	activeRevocations := activeRevokedIDs(meta.Revoked, repo.Keys)
	keyID, verifyErr := VerifySignature(indexResponse.data, signatureResponse.data, repo.Keys, activeRevocations)

	if verifyErr != nil {
		return s.finish(ResultBadSignature)
	}

	index, parseErr := ParseIndex(indexResponse.data)

	if errors.Is(parseErr, errUnsupportedFormat) {
		return s.finish(ResultUnsupportedFormat)
	}

	if parseErr != nil {
		if path := InvalidIndexPath(parseErr); path != "" && s.cfg.Debugf != nil {
			s.cfg.Debugf("repository index rejected at %s", path)
		}

		return s.finish(ResultInvalid)
	}

	indexHash := digest(indexResponse.data)
	maxSerial := int64(0)
	var maxRecords []storedSerial

	for _, configuredKey := range repo.Keys {
		configuredID, idErr := PublicKeyID(configuredKey)

		if idErr != nil {
			return s.finish(ResultBadSignature)
		}

		if previous, exists := meta.Serials[configuredID]; exists {
			if previous.Serial > maxSerial {
				maxSerial = previous.Serial
				maxRecords = []storedSerial{previous}
			} else if previous.Serial == maxSerial {
				maxRecords = append(maxRecords, previous)
			}
		}
	}

	if index.Serial < maxSerial {
		return s.finish(ResultOlderThanSeen)
	}

	if index.Serial == maxSerial && maxSerial > 0 {
		matches := false

		for _, record := range maxRecords {
			if record.SHA256 == indexHash {
				matches = true

				break
			}
		}

		if !matches {
			return s.finish(ResultInvalid)
		}
	}

	meta.Serials[keyID] = storedSerial{Serial: index.Serial, SHA256: indexHash}
	revoked, revokedErr := addRevocations(meta.Revoked, index.RevokedKeys, keyID, repo.Keys)

	if revokedErr != nil {
		return s.finish(ResultInvalid)
	}

	meta.Revoked = revoked
	meta.ETag = usableETag(indexResponse.etag)
	meta.ETagURL = repo.URL
	meta.RepoHash = repoHash
	meta.KeyID = keyID
	now := s.cfg.Now().UTC()
	meta.CheckedAt = &now
	meta.Result = ResultOK

	if s.store.sameFiles(indexResponse.data, signatureResponse.data) &&
		oldMeta.RepoHash == repoHash && oldMeta.ETagURL == repo.URL && oldMeta.KeyID == keyID &&
		serialMapsEqual(meta.Serials, oldMeta.Serials) && revocationsEqual(meta.Revoked, oldMeta.Revoked) {
		s.store.updateCheckCache(meta.ETag, repo.URL, repoHash, ResultOK, &now)

		return s.finishIndex(ResultOK, &now)
	}

	if err := s.store.save(index, indexResponse.data, signatureResponse.data, meta); err != nil {
		s.store.rememberReplay(meta.Serials, meta.Revoked)

		return s.finish(ResultUnreachable)
	}

	return s.finishIndex(ResultOK, &now)
}

func (s *Service) client(address string, timeout time.Duration) (*http.Client, string, error) {
	transport := s.transport
	defaultTransport, ok := http.DefaultTransport.(*http.Transport)

	if transport == nil {
		if !ok {
			return nil, "", errors.New("default HTTP transport has unexpected type")
		}

		transport = defaultTransport.Clone()
	}

	if configuredTransport, ok := transport.(*http.Transport); ok {
		clone := configuredTransport.Clone()
		roots := x509.NewCertPool()

		if s.cfg.RootsFile != "" {
			if configuredRoots, rootsErr := tlsRoots(s.cfg.RootsFile); rootsErr == nil {
				roots = configuredRoots
			} else if isHTTPS(address) {
				return nil, string(ResultTLSRootsMissing), nil
			}
		} else if isHTTPS(address) {
			return nil, string(ResultTLSRootsMissing), nil
		}

		clone.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
		transport = clone
	}

	return makeClient(transport, timeout), "", nil
}

func (s *Service) finish(result Result) Status {
	now := s.cfg.Now().UTC()

	s.mu.Lock()

	activeRepoHash := s.activeRepoHash

	s.mu.Unlock()

	index, _, meta := s.store.snapshot()

	if activeRepoHash == "" || meta.RepoHash != activeRepoHash {
		index = nil
	}

	if meta.RepoHash == "" {
		s.store.updateStatus(result, &now)
	}

	keyID := ""

	if meta.RepoHash == activeRepoHash && activeRepoHash != "" {
		keyID = meta.KeyID

		s.store.updateStatus(result, &now)
	}

	status := s.statusFrom(index, result, &now, keyID)

	s.mu.Lock()

	s.lastStatus = status
	s.lastStatusRepoHash = activeRepoHash

	s.mu.Unlock()

	return status
}

func (s *Service) finishIndex(result Result, checkedAt *time.Time) Status {
	if checkedAt == nil {
		now := s.cfg.Now().UTC()
		checkedAt = &now
	}

	s.store.updateStatus(result, checkedAt)

	status := s.Status()

	s.mu.Lock()

	s.lastStatus = status
	s.lastStatusRepoHash = s.activeRepoHash

	s.mu.Unlock()

	return status
}

func (s *Service) statusFrom(index *Index, result Result, checkedAt *time.Time, keyID string) Status {
	status := Status{Result: result, KeyID: keyID}

	if checkedAt != nil {
		value := checkedAt.UTC()
		status.CheckedAt = &value
	}

	if index != nil {
		expiresAt := index.ExpiresAt.UTC()
		status.ExpiresAt = &expiresAt
		now := s.cfg.Now().UTC()

		if status.Result == ResultOK && !clockIsSet(now, s.cfg.ClockFloor) {
			status.Result = ResultClockNotSet
		}

		status.Stale = clockIsSet(now, s.cfg.ClockFloor) && isExpired(now, expiresAt)
	}

	return status
}

func fingerprintRepo(repo Repo) string {
	keys := make([]string, 0, len(repo.Keys))

	for _, encoded := range repo.Keys {
		key, err := parsePublicKey(encoded)
		if err != nil {
			keys = append(keys, "invalid:"+encoded)

			continue
		}

		keys = append(keys, key.id+":"+hex.EncodeToString(key.key))
	}

	sort.Strings(keys)

	sum := sha256.Sum256([]byte(repo.URL + "\x00" + strings.Join(keys, "\x00")))

	return hex.EncodeToString(sum[:])
}

func addRevocations(existing map[string][]string, added []string, revoker string, activeKeys []string) (map[string][]string, error) {
	result := cloneRevocations(existing)

	for _, revokedID := range added {
		revokers := result[revokedID]
		found := false

		for _, current := range revokers {
			if current == revoker {
				found = true

				break
			}
		}

		if !found {
			result[revokedID] = append(revokers, revoker)

			sort.Strings(result[revokedID])
		}
	}

	activeKeyIDs := publicKeyIDs(activeKeys)

	if activeRevocationCount(result, activeKeyIDs) > maxStoredRevocations {
		return nil, errors.New("repository revocation list exceeds limit")
	}

	if len(result) > maxStoredRevocationEntries {
		result = pruneInactiveRevocations(result, activeKeyIDs)
	}

	if len(result) > maxStoredRevocationEntries {
		return nil, errors.New("repository revocation storage exceeds limit")
	}

	return result, nil
}

func activeRevokedIDs(revoked map[string][]string, keys []string) []string {
	active := make(map[string]struct{}, len(keys))

	for _, id := range publicKeyIDs(keys) {
		active[id] = struct{}{}
	}

	return revokedIDsForKeys(revoked, active)
}

func publicKeyIDs(keys []string) []string {
	set := make(map[string]struct{}, len(keys))

	for _, encoded := range keys {
		if id, err := PublicKeyID(encoded); err == nil {
			set[id] = struct{}{}
		}
	}

	result := make([]string, 0, len(set))

	for id := range set {
		result = append(result, id)
	}

	sort.Strings(result)

	return result
}

func activeRevocationCount(revoked map[string][]string, activeKeyIDs []string) int {
	active := make(map[string]struct{}, len(activeKeyIDs))

	for _, id := range activeKeyIDs {
		active[id] = struct{}{}
	}

	return len(revokedIDsForKeys(revoked, active))
}

func pruneInactiveRevocations(revoked map[string][]string, activeKeyIDs []string) map[string][]string {
	active := make(map[string]struct{}, len(activeKeyIDs)+len(DefaultKeys))

	for _, id := range activeKeyIDs {
		active[id] = struct{}{}
	}

	for _, id := range publicKeyIDs(DefaultKeys) {
		active[id] = struct{}{}
	}

	result := cloneRevocations(revoked)

	for revokedID, revokers := range result {
		isActive := false

		for _, revokerID := range revokers {
			if _, ok := active[revokerID]; ok {
				isActive = true

				break
			}
		}

		if !isActive {
			delete(result, revokedID)
		}
	}

	return result
}

func revokedIDsForKeys(revoked map[string][]string, active map[string]struct{}) []string {
	result := make([]string, 0, len(revoked))

	for revokedID, revokers := range revoked {
		for _, revokerID := range revokers {
			if _, ok := active[revokerID]; ok {
				result = append(result, revokedID)

				break
			}
		}
	}

	sort.Strings(result)

	return result
}

func serialMapsEqual(left, right map[string]storedSerial) bool {
	if len(left) != len(right) {
		return false
	}

	for key, value := range left {
		if right[key] != value {
			return false
		}
	}

	return true
}

func revocationsEqual(left, right map[string][]string) bool {
	if len(left) != len(right) {
		return false
	}

	for key, leftRevokers := range left {
		rightRevokers, ok := right[key]

		if !ok || len(leftRevokers) != len(rightRevokers) {
			return false
		}

		for index := range leftRevokers {
			if leftRevokers[index] != rightRevokers[index] {
				return false
			}
		}
	}

	return true
}

func usableETag(etag string) string {
	if len(etag) > maxETagBytes {
		return ""
	}

	return etag
}

func cloneStatus(status Status) Status {
	if status.CheckedAt != nil {
		value := *status.CheckedAt
		status.CheckedAt = &value
	}

	if status.ExpiresAt != nil {
		value := *status.ExpiresAt
		status.ExpiresAt = &value
	}

	return status
}
