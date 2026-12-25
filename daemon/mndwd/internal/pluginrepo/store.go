package pluginrepo

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	indexFilename              = "index.json"
	signatureFilename          = "index.json.sig"
	metaFilename               = "meta.json"
	maxStoredRevocations       = 64
	maxStoredRevocationEntries = 256
)

type storedSerial struct {
	Serial int64  `json:"serial"`
	SHA256 string `json:"sha256"`
}

type storeMeta struct {
	ETag      string                  `json:"etag,omitempty"`
	ETagURL   string                  `json:"etagUrl,omitempty"`
	RepoHash  string                  `json:"repoHash,omitempty"`
	Serials   map[string]storedSerial `json:"serials,omitempty"`
	Revoked   map[string][]string     `json:"revoked,omitempty"`
	IndexHash string                  `json:"indexHash,omitempty"`
	SigHash   string                  `json:"sigHash,omitempty"`
	Result    Result                  `json:"result,omitempty"`
	CheckedAt *time.Time              `json:"checkedAt,omitempty"`
	KeyID     string                  `json:"keyId,omitempty"`
}

type diskStore struct {
	mu    sync.Mutex
	dir   string
	meta  storeMeta
	index *Index
	raw   []byte
	sig   []byte
}

func openStore(dir string, activeKeyIDs ...string) (*diskStore, error) {
	if dir == "" {
		return nil, errors.New("repository store directory is required")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}

	store := &diskStore{dir: dir, meta: storeMeta{Serials: map[string]storedSerial{}, Revoked: map[string][]string{}}}
	metaBytes, err := os.ReadFile(filepath.Join(dir, metaFilename))
	if err == nil {
		if decodeErr := json.Unmarshal(metaBytes, &store.meta); decodeErr != nil {
			store.meta = storeMeta{Result: ResultInvalid, Serials: map[string]storedSerial{}, Revoked: map[string][]string{}}
			return store, nil
		}
		if store.meta.Serials == nil {
			store.meta.Serials = map[string]storedSerial{}
		}
		if store.meta.Revoked == nil {
			store.meta.Revoked = map[string][]string{}
		}
		if len(store.meta.Revoked) > maxStoredRevocationEntries {
			store.meta.Revoked = pruneInactiveRevocations(store.meta.Revoked, activeKeyIDs)
		}
		if len(store.meta.Revoked) > maxStoredRevocationEntries || activeRevocationCount(store.meta.Revoked, activeKeyIDs) > maxStoredRevocations {
			store.meta.Result = ResultInvalid
			store.meta.KeyID = ""
			return store, nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}

	raw, indexErr := os.ReadFile(filepath.Join(dir, indexFilename))
	sig, signatureErr := os.ReadFile(filepath.Join(dir, signatureFilename))
	if errors.Is(indexErr, os.ErrNotExist) && errors.Is(signatureErr, os.ErrNotExist) {
		if store.meta.IndexHash != "" || store.meta.SigHash != "" || store.meta.Result == ResultOK {
			store.meta.Result = ResultInvalid
		}
		store.meta.KeyID = ""
		return store, nil
	}
	if indexErr != nil || signatureErr != nil {
		store.meta.Result = ResultInvalid
		store.meta.KeyID = ""
		return store, nil
	}
	if store.meta.IndexHash == "" || store.meta.SigHash == "" || digest(raw) != store.meta.IndexHash || digest(sig) != store.meta.SigHash {
		store.meta.Result = ResultInvalid
		store.meta.KeyID = ""
		return store, nil
	}

	index, parseErr := ParseIndex(raw)
	if parseErr != nil {
		store.meta.Result = ResultInvalid
		store.meta.KeyID = ""
		return store, nil
	}
	store.index = index
	store.raw = raw
	store.sig = sig

	return store, nil
}

func (s *diskStore) snapshot() (*Index, []byte, storeMeta) {
	s.mu.Lock()
	defer s.mu.Unlock()

	return cloneIndex(s.index), append([]byte(nil), s.raw...), cloneMeta(s.meta)
}

func (s *diskStore) save(index *Index, raw, signature []byte, meta storeMeta) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	meta.IndexHash = digest(raw)
	meta.SigHash = digest(signature)
	if meta.Serials == nil {
		meta.Serials = map[string]storedSerial{}
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return err
	}

	if err := atomicWrite(filepath.Join(s.dir, signatureFilename), signature); err != nil {
		return err
	}
	if err := atomicWrite(filepath.Join(s.dir, indexFilename), raw); err != nil {
		return err
	}
	if err := atomicWrite(filepath.Join(s.dir, metaFilename), metaBytes); err != nil {
		return err
	}

	s.index = index
	s.raw = append([]byte(nil), raw...)
	s.sig = append([]byte(nil), signature...)
	s.meta = meta

	return nil
}

func (s *diskStore) updateStatus(result Result, checkedAt *time.Time) {
	s.mu.Lock()
	s.meta.Result = result
	s.meta.CheckedAt = checkedAt
	s.mu.Unlock()
}

func (s *diskStore) updateCheckCache(etag, address, repoHash string, result Result, checkedAt *time.Time) {
	s.mu.Lock()
	s.meta.ETag = etag
	s.meta.ETagURL = address
	s.meta.RepoHash = repoHash
	s.meta.Result = result
	s.meta.CheckedAt = checkedAt
	s.mu.Unlock()
}

func (s *diskStore) sameFiles(index, signature []byte) bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	return len(s.raw) > 0 && bytes.Equal(s.raw, index) && bytes.Equal(s.sig, signature)
}

func (s *diskStore) rememberReplay(serials map[string]storedSerial, revoked map[string][]string) {
	s.mu.Lock()
	s.meta.Serials = cloneSerials(serials)
	s.meta.Revoked = cloneRevocations(revoked)
	s.mu.Unlock()
}

func (s *diskStore) forget() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	meta := cloneMeta(s.meta)
	meta.ETag = ""
	meta.ETagURL = ""
	meta.RepoHash = ""
	meta.IndexHash = ""
	meta.SigHash = ""
	meta.Result = ""
	meta.CheckedAt = nil
	meta.KeyID = ""
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	if err := atomicWrite(filepath.Join(s.dir, metaFilename), metaBytes); err != nil {
		return err
	}

	s.index = nil
	s.raw = nil
	s.sig = nil
	s.meta = meta
	for _, name := range []string{indexFilename, signatureFilename} {
		if err := os.Remove(filepath.Join(s.dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}

	return nil
}

func atomicWrite(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".repository-*")
	if err != nil {
		return err
	}
	tempPath := file.Name()
	defer func() {
		_ = os.Remove(tempPath)
	}()

	if err := file.Chmod(0o600); err != nil {
		_ = file.Close()
		return err
	}
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}

	return os.Rename(tempPath, path)
}

func cloneMeta(meta storeMeta) storeMeta {
	clone := meta
	clone.Revoked = cloneRevocations(meta.Revoked)
	clone.Serials = make(map[string]storedSerial, len(meta.Serials))
	for key, value := range meta.Serials {
		clone.Serials[key] = value
	}
	if meta.CheckedAt != nil {
		checkedAt := *meta.CheckedAt
		clone.CheckedAt = &checkedAt
	}

	return clone
}

func cloneSerials(serials map[string]storedSerial) map[string]storedSerial {
	clone := make(map[string]storedSerial, len(serials))
	for key, value := range serials {
		clone[key] = value
	}

	return clone
}

func cloneRevocations(revoked map[string][]string) map[string][]string {
	clone := make(map[string][]string, len(revoked))
	for key, revokers := range revoked {
		clone[key] = append([]string(nil), revokers...)
	}

	return clone
}

func cloneIndex(index *Index) *Index {
	if index == nil {
		return nil
	}

	clone := *index
	clone.RevokedKeys = append([]string(nil), index.RevokedKeys...)
	clone.Plugins = make([]Plugin, len(index.Plugins))
	for pluginPosition, plugin := range index.Plugins {
		clone.Plugins[pluginPosition] = plugin
		clone.Plugins[pluginPosition].Versions = make([]Version, len(plugin.Versions))
		for versionPosition, version := range plugin.Versions {
			versionCopy := version
			versionCopy.Manifest = append([]byte(nil), version.Manifest...)
			versionCopy.Texts = make(map[string]VersionText, len(version.Texts))
			for locale, text := range version.Texts {
				versionCopy.Texts[locale] = text
			}
			versionCopy.Archives = make(map[string]Archive, len(version.Archives))
			for target, archive := range version.Archives {
				versionCopy.Archives[target] = archive
			}
			if version.Yanked != nil {
				yanked := *version.Yanked
				versionCopy.Yanked = &yanked
			}
			clone.Plugins[pluginPosition].Versions[versionPosition] = versionCopy
		}
	}

	return &clone
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
