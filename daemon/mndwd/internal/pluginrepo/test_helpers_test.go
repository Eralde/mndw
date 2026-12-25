package pluginrepo

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func readRepositoryFixture(t *testing.T, name string) []byte {
	t.Helper()

	data, err := os.ReadFile(filepath.Join("testdata", "repository", name))
	if err != nil {
		t.Fatal(err)
	}

	return data
}

func generatedRepositoryKey(name string) (string, string, func([]byte) []byte) {
	seed := sha256.Sum256([]byte("pluginrepo generated test seed:" + name))
	private := ed25519.NewKeyFromSeed(seed[:])
	idDigest := sha256.Sum256([]byte("pluginrepo generated test id:" + name))
	idBytes := append([]byte(nil), idDigest[:8]...)
	id := hex.EncodeToString(idBytes)
	publicPayload := append([]byte("Ed"), idBytes...)
	publicPayload = append(publicPayload, private.Public().(ed25519.PublicKey)...)
	public := "untrusted comment: generated test repository key\n" + base64.StdEncoding.EncodeToString(publicPayload) + "\n"
	sign := func(message []byte) []byte {
		payload := append([]byte("Ed"), idBytes...)
		payload = append(payload, ed25519.Sign(private, message)...)
		return []byte("untrusted comment: generated test signature\n" + base64.StdEncoding.EncodeToString(payload) + "\n")
	}

	return public, id, sign
}

func repositoryPublicKey(t *testing.T, name string) string {
	t.Helper()

	return string(readRepositoryFixture(t, filepath.Join("signatures", name)))
}

func signRepositoryMessage(t *testing.T, message []byte, keyName string) []byte {
	t.Helper()

	secret := readRepositoryFixture(t, filepath.Join("signatures", keyName+".sec"))
	secretPayload, err := decodeUsignFile(secret, 104)
	if err != nil {
		t.Fatal(err)
	}
	public := readRepositoryFixture(t, filepath.Join("signatures", keyName+".pub"))
	publicPayload, err := decodeUsignFile(public, 42)
	if err != nil {
		t.Fatal(err)
	}

	private := ed25519.NewKeyFromSeed(secretPayload[40:72])
	payload := append([]byte("Ed"), publicPayload[2:10]...)
	payload = append(payload, ed25519.Sign(private, message)...)

	return []byte("untrusted comment: repository test signature\n" + base64.StdEncoding.EncodeToString(payload) + "\n")
}

func signedIndex(t *testing.T, data []byte, keyName string) []byte {
	t.Helper()

	return signRepositoryMessage(t, data, keyName)
}

func indexWithSerial(t *testing.T, serial int64) []byte {
	t.Helper()

	var index map[string]any
	if err := json.Unmarshal(readRepositoryFixture(t, "index/valid/complete.json"), &index); err != nil {
		t.Fatal(err)
	}
	index["serial"] = serial
	data, err := json.Marshal(index)
	if err != nil {
		t.Fatal(err)
	}

	return data
}

func updateIndexJSON(t *testing.T, data []byte, update func(map[string]any)) []byte {
	t.Helper()

	var index map[string]any
	if err := json.Unmarshal(data, &index); err != nil {
		t.Fatal(err)
	}
	update(index)
	updated, err := json.Marshal(index)
	if err != nil {
		t.Fatal(err)
	}

	return updated
}
