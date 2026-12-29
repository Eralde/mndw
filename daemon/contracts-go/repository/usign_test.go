package repository

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestVerifySignatureContractVectors(t *testing.T) {
	var corpus struct {
		Vectors []struct {
			Name      string   `json:"name"`
			Signature string   `json:"signature"`
			Message   string   `json:"message"`
			Keys      []string `json:"keys"`
			Revoked   []string `json:"revoked"`
			Result    string   `json:"result"`
			Reason    string   `json:"reason"`
		} `json:"vectors"`
	}

	if err := json.Unmarshal(readRepositoryFixture(t, "signatures/expected.json"), &corpus); err != nil {
		t.Fatal(err)
	}

	for _, vector := range corpus.Vectors {
		t.Run(vector.Name, func(t *testing.T) {
			message, err := os.ReadFile(filepath.Join("testdata", "repository", "signatures", vector.Message))
			if err != nil {
				t.Fatal(err)
			}

			signature, err := os.ReadFile(filepath.Join("testdata", "repository", "signatures", vector.Signature))
			if err != nil {
				t.Fatal(err)
			}

			keys := make([]string, 0, len(vector.Keys))

			for _, keyName := range vector.Keys {
				keys = append(keys, repositoryPublicKey(t, keyName))
			}

			keyID, verifyErr := VerifySignature(message, signature, keys, vector.Revoked)

			if vector.Result == "accept" && verifyErr != nil {
				t.Fatalf("VerifySignature() error = %v", verifyErr)
			}

			if vector.Result == "reject" && verifyErr == nil {
				t.Fatal("VerifySignature() accepted rejected vector")
			}

			if vector.Result == "reject" {
				want := map[string]error{
					"signature-file": errSignatureFile,
					"unknown-key-id": errUnknownKeyID,
					"bad-signature":  errBadSignature,
					"revoked-key":    errRevokedKey,
					"bad-public-key": errBadPublicKey,
				}[vector.Reason]

				if !errors.Is(verifyErr, want) {
					t.Fatalf("VerifySignature() error = %v, want %v", verifyErr, want)
				}
			}

			if vector.Name == "valid" && keyID != "7af2c35dafbd16ba" {
				t.Fatalf("key id = %q, want test key id", keyID)
			}
		})
	}
}
