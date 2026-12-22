package mgmt

import (
	"archive/zip"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// maxUncompressedBytes caps the total extracted size of an upload, guarding against
// zip bombs even after the 10 MB compressed cap is honored.
const maxUncompressedBytes = 64 << 20 // 64 MiB

// maxZipEntries caps the number of files in an upload.
const maxZipEntries = 2000

// manifestFileName is the fixed name of the manifest at the zip root.
const manifestFileName = "manifest.json"

// readManifestFromZip locates and reads manifest.json at the archive root without
// extracting anything (validation happens before we touch the filesystem).
func readManifestFromZip(zr *zip.Reader) ([]byte, error) {
	for _, f := range zr.File {
		if f.Name == manifestFileName {
			rc, err := f.Open()
			if err != nil {
				return nil, err
			}

			defer func() {
				_ = rc.Close()
			}()

			return io.ReadAll(io.LimitReader(rc, maxUncompressedBytes))
		}
	}

	return nil, errNoManifest
}

var errNoManifest = errors.New("manifest.json not found at archive root")

// validateArchivePaths rejects ambiguous archive layouts before any entry is read or extracted.
func validateArchivePaths(zr *zip.Reader) error {
	paths := make(map[string]string, len(zr.File))
	files := make(map[string]struct{}, len(zr.File))
	allPaths := make([]string, 0, len(zr.File))

	for _, f := range zr.File {
		relative, err := safeArchivePath(f.Name)
		if err != nil {
			return err
		}
		isDir := f.FileInfo().IsDir()

		if previous, exists := paths[relative]; exists {
			return fmt.Errorf("archive entries %q and %q clean to the same path %q", previous, f.Name, relative)
		}

		if relative == manifestFileName && (f.Name != manifestFileName || isDir) {
			return fmt.Errorf("manifest entry must be a regular file named exactly %q: %q", manifestFileName, f.Name)
		}

		if isDir != strings.HasSuffix(f.Name, "/") {
			return fmt.Errorf("archive entry directory flag does not match trailing slash: %q", f.Name)
		}

		paths[relative] = f.Name
		allPaths = append(allPaths, relative)

		if !isDir {
			files[relative] = struct{}{}
		}
	}

	for _, path := range allPaths {
		for parent := filepath.Dir(path); parent != path; parent = filepath.Dir(parent) {
			if _, isFile := files[parent]; isFile {
				return fmt.Errorf("archive file %q is also a parent directory", parent)
			}

			if parent == "." {
				break
			}
		}
	}

	return nil
}

// extractZip writes entries through a Root opened for dest and rejects entries that escape that root.
func extractZip(zr *zip.Reader, dest string) error {
	if err := os.MkdirAll(dest, 0o755); err != nil {
		return err
	}

	root, err := os.OpenRoot(dest)
	if err != nil {
		return err
	}

	defer func() {
		_ = root.Close()
	}()

	if len(zr.File) > maxZipEntries {
		return fmt.Errorf("archive has too many entries (%d > %d)", len(zr.File), maxZipEntries)
	}

	var written int64

	for _, f := range zr.File {
		relative, pathErr := safeArchivePath(f.Name)

		if pathErr != nil {
			return pathErr
		}

		if f.FileInfo().IsDir() {
			if mkdirErr := root.MkdirAll(relative, 0o755); mkdirErr != nil {
				return mkdirErr
			}

			continue
		}

		if parent := filepath.Dir(relative); parent != "." {
			if mkdirErr := root.MkdirAll(parent, 0o755); mkdirErr != nil {
				return mkdirErr
			}
		}

		var copyErr error

		written, copyErr = copyZipFile(root, f, relative, written)

		if copyErr != nil {
			return copyErr
		}
	}

	return nil
}

func copyZipFile(root *os.Root, f *zip.File, target string, written int64) (int64, error) {
	rc, err := f.Open()
	if err != nil {
		return written, err
	}

	defer func() {
		_ = rc.Close()
	}()

	// Uploaded plugins are stored without write/exec bits. Approval applies +x
	// only to statically validated backend commands.
	out, err := root.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		return written, err
	}

	defer func() {
		_ = out.Close()
	}()

	remaining := maxUncompressedBytes - written
	n, err := io.Copy(out, io.LimitReader(rc, remaining+1))
	written += n

	if err != nil {
		return written, err
	}

	if written > maxUncompressedBytes {
		return written, fmt.Errorf("archive exceeds uncompressed size limit (%d bytes)", maxUncompressedBytes)
	}

	return written, nil
}

// safeArchivePath rejects paths that are not local to the extraction root and Windows-style separators.
func safeArchivePath(name string) (string, error) {
	if strings.Contains(name, `\`) {
		return "", fmt.Errorf("illegal path in archive: %q", name)
	}

	relative := filepath.FromSlash(name)

	if !filepath.IsLocal(relative) {
		return "", fmt.Errorf("illegal path in archive escapes plugin dir: %q", name)
	}

	return filepath.Clean(relative), nil
}

// safeJoin validates paths for chmodExecutable, which operates by path after extraction.
func safeJoin(base, name string) (string, error) {
	relative, err := safeArchivePath(name)
	if err != nil {
		return "", err
	}

	return filepath.Join(base, relative), nil
}

// moveDir moves src to dst, falling back to copy+remove when a plain rename fails
// (e.g. staging and user dirs on different filesystems in a dev layout).
func moveDir(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}

	_ = os.RemoveAll(dst)

	if err := os.Rename(src, dst); err == nil {
		return nil
	}

	if err := copyTree(src, dst); err != nil {
		_ = os.RemoveAll(dst)

		return err
	}

	return os.RemoveAll(src)
}

func moveDirAndSync(src, dst string) error {
	if err := moveDir(src, dst); err != nil {
		return err
	}

	parents := []string{filepath.Dir(src), filepath.Dir(dst)}

	for index, parent := range parents {
		if index > 0 && parent == parents[0] {
			continue
		}

		if err := syncDirectory(parent); err != nil {
			return fmt.Errorf("sync moved directory parent %q: %w", parent, err)
		}
	}

	return nil
}

func removeDirAndSync(path string) error {
	if err := os.RemoveAll(path); err != nil {
		return err
	}

	return syncDirectory(filepath.Dir(path))
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}

	syncErr := directory.Sync()
	closeErr := directory.Close()

	return errors.Join(syncErr, closeErr)
}

func copyTree(src, dst string) error {
	return filepath.Walk(src, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}

		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}

		target := filepath.Join(dst, rel)

		if info.IsDir() {
			return os.MkdirAll(target, 0o755)
		}

		in, err := os.Open(path)
		if err != nil {
			return err
		}

		defer func() {
			_ = in.Close()
		}()

		out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, info.Mode().Perm())
		if err != nil {
			return err
		}

		defer func() {
			_ = out.Close()
		}()

		_, err = io.Copy(out, in)

		return err
	})
}

// chmodExecutable sets the executable bits on a file that must be run as a script.
func chmodExecutable(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}

	return os.Chmod(path, info.Mode().Perm()|0o111)
}
