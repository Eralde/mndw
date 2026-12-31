package plugincatalog

import (
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const MaxCatalogBytes = 1 << 20

var errNotRegular = errors.New("plugin catalog is not a regular file")

// ReadMessages reads one bounded plugin catalog and flattens nested keys with dot separators.
func ReadMessages(dir, localePath string) (map[string]string, error) {
	contents, err := ReadFile(dir, localePath, MaxCatalogBytes)
	if err != nil {
		return nil, err
	}

	if len(contents) > MaxCatalogBytes {
		return nil, fmt.Errorf("catalog exceeds %d bytes", MaxCatalogBytes)
	}

	var catalog map[string]any

	if err := json.Unmarshal(contents, &catalog); err != nil {
		return nil, fmt.Errorf("catalog must be a JSON object: %w", err)
	}

	if catalog == nil {
		return nil, errors.New("catalog must be a non-null JSON object")
	}

	messages := make(map[string]string)

	if err := flatten(catalog, "", messages); err != nil {
		return nil, err
	}

	return messages, nil
}

// ReadFile reads a plugin file and one byte over its expanded-size limit, using a gzip sibling only when the plain
// file is absent.
func ReadFile(dir, localePath string, maxBytes int) ([]byte, error) {
	if maxBytes < 0 {
		return nil, errors.New("plugin file limit cannot be negative")
	}

	root, err := openPluginRoot(dir)
	if err != nil {
		return nil, err
	}

	defer func() { _ = root.Close() }()

	name, err := relativeName(localePath)
	if err != nil {
		return nil, err
	}

	return readCatalog(root, name, maxBytes)
}

// HasRegularFile reports whether a plugin file or its gzip sibling is a regular file.
func HasRegularFile(dir, localePath string) bool {
	root, err := openPluginRoot(dir)
	if err != nil {
		return false
	}

	defer func() { _ = root.Close() }()

	name, err := relativeName(localePath)
	if err != nil {
		return false
	}

	for _, candidate := range []string{name, name + ".gz"} {
		file, err := openRegular(root, candidate)
		if err != nil {
			continue
		}

		_ = file.Close()

		return true
	}

	return false
}

func openPluginRoot(dir string) (*os.Root, error) {
	if dir == "" {
		return nil, errors.New("plugin directory is empty")
	}

	info, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}

	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("plugin root is not a directory")
	}

	return os.OpenRoot(dir)
}

func relativeName(name string) (string, error) {
	if name == "" || strings.Contains(name, "\\") {
		return "", errors.New("catalog path must be relative")
	}

	name = filepath.FromSlash(name)

	if filepath.IsAbs(name) || filepath.VolumeName(name) != "" {
		return "", errors.New("catalog path must be relative")
	}

	clean := filepath.Clean(name)

	if clean == "." || clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", errors.New("catalog path escapes plugin root")
	}

	return clean, nil
}

func readCatalog(root *os.Root, name string, maxBytes int) ([]byte, error) {
	file, err := openRegular(root, name)
	compressed := false

	if errors.Is(err, fs.ErrNotExist) {
		file, err = openRegular(root, name+".gz")
		compressed = true
	}

	if err != nil {
		return nil, err
	}

	defer func() { _ = file.Close() }()

	var reader io.Reader = file
	var gzipReader *gzip.Reader

	if compressed {
		gzipReader, err = gzip.NewReader(file)
		if err != nil {
			return nil, err
		}

		defer func() { _ = gzipReader.Close() }()

		reader = gzipReader
	}

	contents, err := io.ReadAll(io.LimitReader(reader, int64(maxBytes)+1))
	if err != nil {
		return nil, err
	}

	return contents, nil
}

func openRegular(root *os.Root, name string) (*os.File, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}

	if !info.Mode().IsRegular() {
		return nil, errNotRegular
	}

	file, err := openCatalogFile(root, name)
	if err != nil {
		return nil, err
	}

	info, err = file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = file.Close()

		if err != nil {
			return nil, err
		}

		return nil, errNotRegular
	}

	return file, nil
}

func flatten(value map[string]any, prefix string, messages map[string]string) error {
	for key, message := range value {
		fullKey := key

		if prefix != "" {
			fullKey = prefix + "." + key
		}

		switch typed := message.(type) {
		case string:
			if _, exists := messages[fullKey]; exists {
				return fmt.Errorf("catalog contains duplicate key %q", fullKey)
			}

			messages[fullKey] = typed
		case map[string]any:
			if err := flatten(typed, fullKey, messages); err != nil {
				return err
			}
		default:
			return fmt.Errorf("catalog key %q must be a string or object", fullKey)
		}
	}

	return nil
}
