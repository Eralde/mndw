package repository

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"path"
	"reflect"

	manifestcontract "github.com/eralde/mndw/daemon/contracts-go/manifest"
)

const maxManifestBytes = 1 << 20

var ErrArchiveMismatch = errors.New("repository archive does not match the signed index")

// VerifyArchiveBytes checks archive data against its declared size and SHA-256.
func VerifyArchiveBytes(data []byte, archive Archive) error {
	if int64(len(data)) != archive.Size || int64(len(data)) > MaxArchiveBytes {
		return ErrArchiveMismatch
	}

	sum := sha256.Sum256(data)

	if hex.EncodeToString(sum[:]) != archive.SHA256 {
		return ErrArchiveMismatch
	}

	return nil
}

// CheckArchive compares archive identity and manifest contents with the signed index version.
// It does not check the archive size or SHA-256; VerifyArchiveBytes does that.
func CheckArchive(data []byte, version Version, name, wantVersion string) error {
	if version.Name != "" && version.Name != name || version.Version != wantVersion {
		return ErrArchiveMismatch
	}

	reader, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return ErrArchiveMismatch
	}

	var manifestBytes []byte
	var manifestFile *zip.File
	manifestEntries := 0

	for _, file := range reader.File {
		if path.Clean(file.Name) != "manifest.json" {
			continue
		}

		manifestEntries++

		if file.Name != "manifest.json" {
			return ErrArchiveMismatch
		}

		manifestFile = file
	}

	if manifestEntries != 1 || manifestFile == nil {
		return ErrArchiveMismatch
	}

	if manifestFile.UncompressedSize64 > maxManifestBytes {
		return ErrArchiveMismatch
	}

	opened, openErr := manifestFile.Open()

	if openErr != nil {
		return ErrArchiveMismatch
	}

	manifestBytes, openErr = io.ReadAll(io.LimitReader(opened, maxManifestBytes+1))
	closeErr := opened.Close()

	if openErr != nil || closeErr != nil || len(manifestBytes) > maxManifestBytes {
		return ErrArchiveMismatch
	}

	if len(manifestBytes) == 0 {
		return ErrArchiveMismatch
	}

	if len(version.Manifest) > maxManifestBytes || manifestcontract.CheckJSONDocument(manifestBytes) != nil ||
		manifestcontract.CheckJSONDocument(version.Manifest) != nil {
		return ErrArchiveMismatch
	}

	actual, validObject := jsonObject(manifestBytes)
	actualName, nameOK := readObjectString(actual, "name")
	actualVersion, versionOK := readObjectString(actual, "version")

	if !validObject || !nameOK || !versionOK || actualName != name || actualVersion != wantVersion {
		return ErrArchiveMismatch
	}

	equal, compareErr := equalJSON(manifestBytes, version.Manifest)

	if compareErr != nil || !equal {
		return ErrArchiveMismatch
	}

	return nil
}

func decodeJSON(data []byte, destination any) error {
	decoder := json.NewDecoder(bytes.NewReader(data))

	decoder.UseNumber()

	if err := decoder.Decode(destination); err != nil {
		return err
	}

	var extra any

	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return ErrArchiveMismatch
	}

	return nil
}

func equalJSON(left, right []byte) (bool, error) {
	var leftValue any

	if err := decodeJSON(left, &leftValue); err != nil {
		return false, err
	}

	var rightValue any

	if err := decodeJSON(right, &rightValue); err != nil {
		return false, err
	}

	return equalJSONValue(leftValue, rightValue), nil
}

func equalJSONValue(left, right any) bool {
	switch leftValue := left.(type) {
	case json.Number:
		rightValue, ok := right.(json.Number)

		if !ok {
			return false
		}

		leftRat, leftOK := new(big.Rat).SetString(string(leftValue))
		rightRat, rightOK := new(big.Rat).SetString(string(rightValue))

		if !leftOK || !rightOK {
			return leftValue == rightValue
		}

		return leftRat.Cmp(rightRat) == 0
	case map[string]any:
		rightValue, ok := right.(map[string]any)

		if !ok || len(leftValue) != len(rightValue) {
			return false
		}

		for key, value := range leftValue {
			other, exists := rightValue[key]

			if !exists || !equalJSONValue(value, other) {
				return false
			}
		}

		return true
	case []any:
		rightValue, ok := right.([]any)

		if !ok || len(leftValue) != len(rightValue) {
			return false
		}

		for index, value := range leftValue {
			if !equalJSONValue(value, rightValue[index]) {
				return false
			}
		}

		return true
	default:
		return reflect.DeepEqual(left, right)
	}
}
