package pluginrepo

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStorePersistsVerifiedIndexAndRejectsMismatchedFiles(t *testing.T) {
	dir := t.TempDir()
	store, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}

	raw := readRepositoryFixture(t, "index/valid/complete.json")
	index, err := ParseIndex(raw)
	if err != nil {
		t.Fatal(err)
	}

	signature := readRepositoryFixture(t, "signatures/valid.sig")
	checkedAt := time.Date(2026, time.December, 22, 10, 0, 0, 0, time.UTC)
	meta := storeMeta{
		Serials:   map[string]storedSerial{"7af2c35dafbd16ba": {Serial: index.Serial, SHA256: digest(raw)}},
		Revoked:   map[string][]string{"1edfc8533db5c487": {"7af2c35dafbd16ba"}},
		Result:    ResultOK,
		CheckedAt: &checkedAt,
		KeyID:     "7af2c35dafbd16ba",
	}

	if err = store.save(index, raw, signature, meta); err != nil {
		t.Fatal(err)
	}

	reopened, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}

	gotIndex, gotRaw, gotMeta := reopened.snapshot()

	if gotIndex == nil || gotIndex.Serial != index.Serial || string(gotRaw) != string(raw) {
		t.Fatalf("reopened index = %#v, raw match = %t", gotIndex, string(gotRaw) == string(raw))
	}

	if len(gotMeta.Revoked["1edfc8533db5c487"]) != 1 || gotMeta.Revoked["1edfc8533db5c487"][0] != "7af2c35dafbd16ba" {
		t.Fatalf("stored revoked keys = %v", gotMeta.Revoked)
	}

	gotIndex.Plugins[0].Name = "caller mutation"
	unchanged, _, _ := reopened.snapshot()

	if unchanged.Plugins[0].Name == "caller mutation" {
		t.Fatal("snapshot exposed the store's mutable index")
	}

	if err = os.WriteFile(filepath.Join(dir, indexFilename), []byte("tampered"), 0o600); err != nil {
		t.Fatal(err)
	}

	tampered, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}

	if stored, _, tamperedMeta := tampered.snapshot(); stored != nil || tamperedMeta.KeyID != "" {
		t.Fatal("store loaded index whose bytes did not match persisted digest")
	}
}

func TestStoreIncompleteCopiesAndMissingMetadataFailClosed(t *testing.T) {
	raw := readRepositoryFixture(t, "index/valid/complete.json")
	signature := readRepositoryFixture(t, "signatures/valid.sig")

	for _, test := range []struct {
		name       string
		writeMeta  bool
		writeIndex bool
		writeSig   bool
	}{
		{name: "signature missing", writeMeta: true, writeIndex: true},
		{name: "meta missing", writeIndex: true, writeSig: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			meta := storeMeta{IndexHash: digest(raw), SigHash: digest(signature), Result: ResultOK}

			if test.writeMeta {
				metaBytes, err := json.Marshal(meta)
				if err != nil {
					t.Fatal(err)
				}

				if err := os.WriteFile(filepath.Join(dir, metaFilename), metaBytes, 0o600); err != nil {
					t.Fatal(err)
				}
			}

			if test.writeIndex {
				if err := os.WriteFile(filepath.Join(dir, indexFilename), raw, 0o600); err != nil {
					t.Fatal(err)
				}
			}

			if test.writeSig {
				if err := os.WriteFile(filepath.Join(dir, signatureFilename), signature, 0o600); err != nil {
					t.Fatal(err)
				}
			}

			store, err := openStore(dir)
			if err != nil {
				t.Fatal(err)
			}

			index, _, gotMeta := store.snapshot()

			if index != nil || gotMeta.Result != ResultInvalid {
				t.Fatalf("incomplete store = %#v, %+v", index, gotMeta)
			}
		})
	}
}

func TestStoreCorruptMetadataStartsInvalidWithoutIndex(t *testing.T) {
	dir := t.TempDir()

	if err := os.WriteFile(filepath.Join(dir, metaFilename), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := openStore(dir)
	if err != nil {
		t.Fatalf("openStore() rejected corrupt metadata: %v", err)
	}

	index, _, meta := store.snapshot()

	if index != nil || meta.Result != ResultInvalid {
		t.Fatalf("corrupt metadata state = %#v, %+v", index, meta)
	}

	service := newTestService(t, Config{
		Dir:        dir,
		ActiveRepo: Repo{URL: "http://example.org/", Keys: []string{repositoryPublicKey(t, "test.pub")}},
	})

	if index, status := service.Snapshot(); index != nil || status.Result != ResultInvalid {
		t.Fatalf("New() with corrupt metadata = %#v, %+v", index, status)
	}
}

func TestStoreRevocationLoadCountsActiveIdsAndBoundsForeignMap(t *testing.T) {
	const activeRevoker = "aaaaaaaaaaaaaaaa"
	const foreignRevoker = "bbbbbbbbbbbbbbbb"
	makeRevocations := func(length int, activeCount int) map[string][]string {
		result := make(map[string][]string, length)

		for i := 0; i < length; i++ {
			revoker := foreignRevoker

			if i < activeCount {
				revoker = activeRevoker
			}

			result[fmt.Sprintf("%016x", i+1)] = []string{revoker}
		}

		return result
	}
	writeMeta := func(t *testing.T, dir string, revoked map[string][]string) {
		t.Helper()

		data, err := json.Marshal(storeMeta{Revoked: revoked})
		if err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(filepath.Join(dir, metaFilename), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("more than 64 foreign ids are allowed", func(t *testing.T) {
		dir := t.TempDir()

		writeMeta(t, dir, makeRevocations(65, 1))

		store, err := openStore(dir, activeRevoker)
		if err != nil {
			t.Fatal(err)
		}

		_, _, meta := store.snapshot()

		if meta.Result == ResultInvalid || len(meta.Revoked) != 65 {
			t.Fatalf("loaded revocations = %d, result = %q", len(meta.Revoked), meta.Result)
		}
	})

	t.Run("foreign entries are pruned above 256", func(t *testing.T) {
		dir := t.TempDir()

		writeMeta(t, dir, makeRevocations(maxStoredRevocationEntries+1, 1))

		store, err := openStore(dir, activeRevoker)
		if err != nil {
			t.Fatal(err)
		}

		_, _, meta := store.snapshot()

		if meta.Result == ResultInvalid || len(meta.Revoked) != 1 {
			t.Fatalf("loaded oversized foreign map = %d, result = %q", len(meta.Revoked), meta.Result)
		}
	})

	t.Run("more than 64 active ids are invalid", func(t *testing.T) {
		dir := t.TempDir()

		writeMeta(t, dir, makeRevocations(maxStoredRevocations+1, maxStoredRevocations+1))

		store, err := openStore(dir, activeRevoker)
		if err != nil {
			t.Fatal(err)
		}

		_, _, meta := store.snapshot()

		if meta.Result != ResultInvalid {
			t.Fatalf("active revocation count result = %q, want invalid", meta.Result)
		}
	})
}

func TestStorePruningKeepsDefaultRevocations(t *testing.T) {
	previousDefaultKeys := append([]string(nil), DefaultKeys...)
	DefaultKeys = []string{repositoryPublicKey(t, "test.pub"), repositoryPublicKey(t, "other.pub")}

	defer func() { DefaultKeys = previousDefaultKeys }()

	defaultRevokerID, err := PublicKeyID(DefaultKeys[1])
	if err != nil {
		t.Fatal(err)
	}

	_, activeRevokerID, _ := generatedRepositoryKey("store-active-repository")
	const inactiveRevokerID = "cccccccccccccccc"
	revoked := map[string][]string{"aaaaaaaaaaaaaaaa": {defaultRevokerID}}

	for index := 0; index < maxStoredRevocations; index++ {
		revoked[fmt.Sprintf("%016x", 0x1000+index)] = []string{activeRevokerID}
	}

	for index := 0; index < maxStoredRevocationEntries-maxStoredRevocations; index++ {
		revoked[fmt.Sprintf("%016x", 0x2000+index)] = []string{inactiveRevokerID}
	}

	if len(revoked) != maxStoredRevocationEntries+1 {
		t.Fatalf("test revocation map size = %d", len(revoked))
	}

	dir := t.TempDir()
	metaBytes, err := json.Marshal(storeMeta{Revoked: revoked})
	if err != nil {
		t.Fatal(err)
	}

	if err = os.WriteFile(filepath.Join(dir, metaFilename), metaBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	store, err := openStore(dir, activeRevokerID)
	if err != nil {
		t.Fatal(err)
	}

	_, _, meta := store.snapshot()

	if meta.Result == ResultInvalid || len(meta.Revoked) != maxStoredRevocations+1 || len(meta.Revoked["aaaaaaaaaaaaaaaa"]) == 0 {
		t.Fatalf("store pruning removed default revocation or kept foreign ids: size=%d result=%q", len(meta.Revoked), meta.Result)
	}
}
