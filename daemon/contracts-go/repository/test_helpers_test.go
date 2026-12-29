package repository

import (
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

func repositoryPublicKey(t *testing.T, name string) string {
	t.Helper()

	return string(readRepositoryFixture(t, filepath.Join("signatures", name)))
}
