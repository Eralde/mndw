package repository

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

var (
	errSignatureFile = errors.New("invalid usign signature file")
	errUnknownKeyID  = errors.New("signature key id is not configured")
	errRevokedKey    = errors.New("signature key id is revoked")
	errBadSignature  = errors.New("Ed25519 signature is invalid")
	errBadPublicKey  = errors.New("invalid usign public key")
)

// PublicKey is a validated usign public key: its key id and raw Ed25519 key bytes.
type PublicKey struct {
	ID  string
	Key ed25519.PublicKey
}

// VerifySignature checks a detached usign signature against configured base64 public-key payloads.
func VerifySignature(message, signature []byte, keys, revoked []string) (string, error) {
	payload, err := decodeSignatureFile(signature)
	if err != nil {
		return "", errSignatureFile
	}

	if string(payload[:2]) != "Ed" {
		return "", errSignatureFile
	}

	id := hex.EncodeToString(payload[2:10])

	for _, revokedID := range revoked {
		if id == revokedID {
			return id, errRevokedKey
		}
	}

	parsedKeys := make([]PublicKey, 0, len(keys))
	seenIDs := make(map[string]struct{}, len(keys))

	for _, encoded := range keys {
		key, keyErr := ParsePublicKey(encoded)

		if keyErr != nil {
			return "", errBadPublicKey
		}

		if _, exists := seenIDs[key.ID]; exists {
			return "", errBadPublicKey
		}

		seenIDs[key.ID] = struct{}{}
		parsedKeys = append(parsedKeys, key)
	}

	for _, key := range parsedKeys {
		if key.ID != id {
			continue
		}

		if !ed25519.Verify(key.Key, message, payload[10:]) {
			return id, errBadSignature
		}

		return id, nil
	}

	return id, errUnknownKeyID
}

func decodeSignatureFile(data []byte) ([]byte, error) {
	text := strings.TrimSuffix(string(data), "\n")
	lines := strings.Split(text, "\n")

	if len(lines) != 2 || !strings.HasPrefix(lines[0], "untrusted comment: ") {
		return nil, errSignatureFile
	}

	payload, err := base64.StdEncoding.DecodeString(lines[1])
	if err != nil || base64.StdEncoding.EncodeToString(payload) != lines[1] || len(payload) != 74 {
		return nil, errSignatureFile
	}

	return payload, nil
}

// PublicKeyID validates one base64 usign public-key payload and returns its key id.
func PublicKeyID(encoded string) (string, error) {
	key, err := ParsePublicKey(encoded)
	if err != nil {
		return "", errBadPublicKey
	}

	return key.ID, nil
}

// ParsePublicKey validates one base64 usign public-key payload.
func ParsePublicKey(encoded string) (PublicKey, error) {
	payload, err := decodeUsignFile([]byte(encoded), 42)
	if err != nil || string(payload[:2]) != "Ed" {
		return PublicKey{}, errBadPublicKey
	}

	return PublicKey{
		ID:  hex.EncodeToString(payload[2:10]),
		Key: ed25519.PublicKey(append([]byte(nil), payload[10:]...)),
	}, nil
}

func decodeUsignFile(data []byte, wantBytes int) ([]byte, error) {
	text := string(data)
	text = strings.TrimSuffix(text, "\n")
	line := text

	if strings.Contains(text, "\n") {
		lines := strings.Split(text, "\n")

		if len(lines) != 2 || !strings.HasPrefix(lines[0], "untrusted comment: ") {
			return nil, errSignatureFile
		}

		line = lines[1]
	}

	payload, err := base64.StdEncoding.DecodeString(line)
	if err != nil || base64.StdEncoding.EncodeToString(payload) != line || len(payload) != wantBytes {
		return nil, fmt.Errorf("usign payload must be canonical base64 for %d bytes", wantBytes)
	}

	return payload, nil
}
