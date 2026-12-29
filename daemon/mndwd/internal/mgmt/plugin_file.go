package mgmt

import (
	"compress/gzip"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
)

// readPluginFile reads a bounded plugin file from its root, using a gzip sibling only when the plain file is absent.
// Limiting the reader keeps compressed files bounded by their expanded size.
func readPluginFile(dir, path string, maxBytes int) ([]byte, error) {
	file, err := os.OpenInRoot(dir, filepath.FromSlash(path))

	if errors.Is(err, fs.ErrNotExist) {
		file, err = os.OpenInRoot(dir, filepath.FromSlash(path+".gz"))
		if err != nil {
			return nil, err
		}

		defer func() {
			_ = file.Close()
		}()

		reader, gzipErr := gzip.NewReader(file)

		if gzipErr != nil {
			return nil, gzipErr
		}

		defer func() {
			_ = reader.Close()
		}()

		return io.ReadAll(io.LimitReader(reader, int64(maxBytes)+1))
	}

	if err != nil {
		return nil, err
	}

	defer func() {
		_ = file.Close()
	}()

	return io.ReadAll(io.LimitReader(file, int64(maxBytes)+1))
}

// pluginHasFile reports whether a regular file, or its gzip sibling, exists in the plugin root. The host serves a
// gzip-only file as the plain one, so the sibling counts.
func pluginHasFile(dir, path string) bool {
	for _, name := range []string{path, path + ".gz"} {
		file, err := os.OpenInRoot(dir, filepath.FromSlash(name))
		if err != nil {
			continue
		}

		info, statErr := file.Stat()
		closeErr := file.Close()

		if statErr == nil && closeErr == nil && info.Mode().IsRegular() {
			return true
		}
	}

	return false
}
